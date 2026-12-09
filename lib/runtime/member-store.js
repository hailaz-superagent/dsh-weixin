/**
 * 微信成员名单（命令白名单 + 成员资料）持久化
 *
 * 这里只保存「账号身份」：谁在斜杠命令白名单里、某人的显示昵称。
 * 会话偏好与聊天记录不在这里（Session 与媒体清理各自管理）。
 *
 * 身份键格式（与 qqbot 的 `qqbot:${appId}:${scope}:${peerId}` 对齐）：
 * `weixin:${accountId}:${userId}` —— 个人微信只有单聊，scope 维度整体删除。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../shared/atomic-file.js';

/** 名单文件的 schema 版本（结构变化时递增，旧版本文件拒绝加载而非误读） */
const FILE_VERSION = 1;

/** 身份键：一条微信用户在一个账号下的唯一标识 */
export function memberKey(accountId, userId) {
    return `weixin:${accountId}:${userId}`;
}

function object(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new TypeError('微信名单数据无效');
    return Object.fromEntries(Object.entries(value));
}

function text(value, max = 1024) {
    if (typeof value !== 'string' || value.length > max || value.includes('\0'))
        throw new TypeError('微信用户资料无效');
    return value;
}

function ownerIds(value) {
    if (!Array.isArray(value))
        throw new TypeError('微信命令白名单无效');
    return [...new Set(value.map(id => text(id).trim()).filter(Boolean))];
}

/**
 * 成员资料：昵称 + 认领时间。
 *
 * 旧文件可能带 scene/sceneName（QQ 时代群/私聊两套）；个人微信只有私聊，
 * 读入时忽略多余维度，写出时只保留场景名（展示用）。
 */
function memberProfile(value) {
    const data = object(value);
    if (typeof data.claimedAt !== 'number' || !Number.isSafeInteger(data.claimedAt) || data.claimedAt < 0)
        throw new TypeError('微信用户资料无效');
    const sceneName = typeof data.sceneName === 'string' ? data.sceneName : '微信私聊';
    return { nickname: text(data.nickname, 100_000), sceneName: text(sceneName, 100_000), claimedAt: data.claimedAt };
}

function profiles(value) {
    return Object.fromEntries(Object.entries(object(value)).map(([id, input]) => {
        if (!text(id))
            throw new TypeError('微信用户身份无效');
        return [id, memberProfile(input)];
    }));
}

/** 账号身份名单：命令白名单 + 成员资料。 */
export class MemberStore {
    dataDir;
    accountId;
    path;

    /**
     * @param dataDir - 插件数据目录（PLUGIN_HOME）
     * @param accountId - 微信账号 id（区分不同微信账号的名单）
     * @param initialOwners - 仅在首次创建名单文件时用于初始化命令白名单（迁移/测试用）
     */
    constructor(dataDir, accountId, initialOwners = () => []) {
        this.dataDir = dataDir;
        this.accountId = accountId;
        if (!accountId)
            throw new TypeError('微信账号 id 不能为空');
        const hash = createHash('sha256').update(accountId).digest('hex');
        this.path = join(dataDir, `members-${hash}.json`);
        if (existsSync(this.path)) {
            this.load();
            return;
        }
        // 即使初始化为空也立即落盘：重启不得重新导入已撤销的成员。
        this.save({ version: FILE_VERSION, accountId, owners: ownerIds([...initialOwners()]), profiles: {} });
    }

    ownerIds() { return [...this.load().owners]; }

    memberProfiles() { return { ...this.load().profiles }; }

    /** 写入成员资料（身份键是微信用户 id，不可变） */
    setMemberProfile(userId, profile) {
        if (!text(userId).trim())
            throw new TypeError('微信用户身份无效');
        const current = this.load();
        this.save({ ...current, profiles: { ...current.profiles, [userId]: memberProfile(profile) } });
    }

    setMemberNickname(userId, nickname) {
        const previous = this.memberProfiles()[userId];
        this.setMemberProfile(userId, {
            nickname,
            sceneName: previous?.sceneName ?? '微信私聊',
            claimedAt: previous?.claimedAt ?? Date.now(),
        });
    }

    claimOwner(userId, profile) {
        const current = this.load();
        this.save({
            ...current,
            owners: ownerIds([...current.owners, userId]),
            profiles: { ...current.profiles, [userId]: memberProfile(profile) },
        });
    }

    revokeOwner(userId) {
        const current = this.load();
        this.save({ ...current, owners: current.owners.filter(id => id !== userId) });
    }

    /**
     * 解析结果缓存，以文件身份（ino + mtime + size）为键；其他实例的写入靠 stat 变化检测重读。
     * atomicWrite 经 rename 落盘，每次写入都换 inode，因此 ino 能覆盖秒级 mtime 文件系统上
     * 「同一秒写入等长内容」的误命中。缓存的 state 只读，变更方法一律构造新对象。
     */
    cache;

    load() {
        const stats = statSync(this.path); // 文件缺失时抛错：已初始化的名单不可再生
        const hit = this.cache;
        if (hit !== undefined && hit.ino === stats.ino && hit.mtimeMs === stats.mtimeMs && hit.size === stats.size) {
            return hit.state;
        }
        const data = object(JSON.parse(readFileSync(this.path, 'utf8')));
        if (data.version !== FILE_VERSION || data.accountId !== this.accountId)
            throw new TypeError('微信名单账号或版本无效');
        const state = {
            version: FILE_VERSION,
            accountId: this.accountId,
            owners: ownerIds(data.owners),
            profiles: profiles(data.profiles),
        };
        for (const profile of Object.values(state.profiles))
            Object.freeze(profile);
        Object.freeze(state.owners);
        this.cache = { ino: stats.ino, mtimeMs: stats.mtimeMs, size: stats.size, state: Object.freeze(state) };
        return state;
    }

    save(state) {
        try {
            atomicWrite(this.path, [JSON.stringify(state)]);
        }
        finally {
            // 成功或失败都失效：失败时内存不得领先磁盘（授权状态以落盘为准）
            this.cache = undefined;
        }
    }
}
