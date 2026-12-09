/**
 * 账号访问控制 —— 私聊白名单与配对码（微信用户 id 语义）
 *
 * 个人微信没有群聊（iLink 只处理单聊），因此只有两类名单：
 * - 斜杠命令白名单（owner）：能在私聊里用 /model /new 等命令的人
 * - 私聊白名单（allow-c2c）：c2cMode=allowlist 时允许对话的用户
 *
 * 配对码是给「用户拿不到自己 id」准备的：Web 生成限时 6 位码，用户在微信
 * 里直接发送该码，机器人把这条消息的 fromUserId 记入目标名单。扫码绑定时
 * 扫码者会被自动并入 c2cAllow（见 setup/persist.js），所以配对码主要用于
 * 追加其他人或把别人加入命令白名单。
 */
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { MemberStore } from './member-store.js';
import { PairingService } from './pairing-service.js';
import { openidTail, parseWhitelistEntries } from '../shared/pairing-protocol.js';
import { getProfileDir } from '../shared/index.js';
import { PLUGIN_HOME } from '../shared/dirs.js';
import { updateProfileConfig, readProfileAccess, readProfileAccessSnapshot } from '../setup/persist.js';

/** 配对码随机源：均匀分布于 [0, 1)。配对码是白名单授权凭据，必须使用密码学随机数。 */
const secureRandom = () => randomBytes(4).readUInt32BE(0) / 2 ** 32;

/** 把 OpenID 时代的措辞换成本插件的说法（parseWhitelistEntries 的报错文案） */
function weixinWording(message) {
    return message.replaceAll('OpenID', '微信用户 id');
}

export class AccountAccessService {
    config;
    logger;
    store;
    pairing;

    constructor(config, logger, deps = {}) {
        this.config = config;
        this.logger = logger;
        const accountId = accountKey(config);
        this.pairing = deps.pairing ?? new PairingService({
            stateFile: join(PLUGIN_HOME, `pairing-${createHash('sha256').update(accountId).digest('hex')}.json`),
            random: deps.random ?? secureRandom,
        });
        // 首次创建名单文件时不预填任何成员：扫码绑定已经把扫码者写进
        // access.c2cAllow，命令白名单必须是显式授予的（不由白名单推导）。
        this.store = deps.store ?? new MemberStore(PLUGIN_HOME, accountId);
    }

    // ── 配对码认领（Web 生成码 / 微信里发送核销） ──────────────────────
    /** Web：为一种名单生成限时配对批次，替换时旧码失效。 */
    issuePairCode(purpose, previousCode) {
        return this.pairing.issue(purpose, previousCode);
    }

    endPairCode(code, purpose) { this.pairing.end(code, purpose); }

    /** 读取已认领成员：命令白名单来自 store.owners；私聊白名单来自 store 的 access。 */
    pairStatus() {
        const profiles = this.store.memberProfiles();
        const toMember = (userId) => {
            const profile = profiles[userId];
            return {
                userId,
                nickname: profile?.nickname ?? '',
                scene: 'c2c',
                sceneName: profile?.sceneName ?? '微信私聊',
                claimedAt: profile?.claimedAt ?? 0,
            };
        };
        const owners = this.store.ownerIds().map((userId) => toMember(userId));
        const access = this.currentAccess();
        const allowC2c = [...access.c2cAllow].map((userId) => toMember(userId));
        const challenges = this.pairing.listChallenges().map((challenge) => {
            const members = challenge.purpose === 'owner' ? owners : allowC2c;
            return {
                ...challenge,
                claims: challenge.claims.map((claim) => {
                    const member = members.find((item) => item.userId === claim.openid);
                    return member ? { ...claim, ...member } : { ...claim, state: 'revoked' };
                }),
            };
        });
        // allowGroup 恒为空数组：保留键是为了让旧前端渲染逻辑不因缺字段报错
        return { challenges, owners, allowC2c, allowGroup: [] };
    }

    /** 把（userId + 展示资料）写入指定名单（命令白名单 / 私聊白名单）。返回是否成功。 */
    applyMember(purpose, userId, nickname, _scene, sceneName) {
        nickname = (nickname ?? '').trim() || this.store.memberProfiles()[userId]?.nickname || '';
        const member = { userId, nickname, scene: 'c2c', sceneName: sceneName || '微信私聊', claimedAt: Date.now() };
        if (purpose === 'owner') {
            this.store.claimOwner(userId, { nickname, sceneName: member.sceneName, claimedAt: member.claimedAt });
            return { ok: true, message: `✅ 已把「${nickname || openidTail(userId)}」加入斜杠命令白名单。`, member };
        }
        this.store.setMemberProfile(userId, { nickname, sceneName: member.sceneName, claimedAt: member.claimedAt });
        const persisted = this.updateMembership(purpose, list => [...new Set([...list, userId])]);
        const label = nickname ? `「${nickname}」` : `「${openidTail(userId)}」`;
        if (!persisted)
            return { ok: false, message: `⚠️ 已匹配 ${label}，但写入 profile 失败（源码直载？）。请手动加入白名单。` };
        return { ok: true, message: `✅ 已将${label}加入私聊白名单。`, member };
    }

    /** 该文本是否是一个进行中的配对码（供“裸 token”拦截判断，不核销）。 */
    isActivePairCode(text) { return this.pairing.hasActiveCode(text); }

    /**
     * 由微信侧发起认领（私聊里直接发送配对码）。
     *
     * 保留 qqbot 的签名（scope, peerId, code, senderId, senderName）以兼容
     * 既有调用点；个人微信只有单聊，scope 恒为 c2c。
     */
    beginClaimFromMessage(_scope, _peerId, code, senderId, senderName) {
        const validation = this.pairing.validate(code);
        if (!validation.ok) {
            return {
                ok: false,
                message: validation.reason === 'expired'
                    ? '❌ 配对码已过期，请在网页重新生成。'
                    : '❌ 配对码无效或已结束，请在网页重新生成。',
            };
        }
        const { purpose } = validation;
        if (purpose === 'allow-group')
            return { ok: false, message: '微信没有群聊，群白名单配对码在这里不可用。' };
        const access = this.currentAccess();
        if (purpose === 'allow-c2c' && access.c2cMode === 'disabled')
            return { ok: false, message: '私聊接入已关闭，无法认领配对码。' };
        const savedName = this.store.memberProfiles()[senderId]?.nickname;
        return this.claimMember(code, purpose, {
            openid: senderId,
            nickname: senderName?.trim() || savedName || '',
            scene: 'c2c',
            sceneName: '微信私聊',
        });
    }

    claimMember(code, purpose, actor) {
        if (this.pairing.isRevoked(code, actor.openid))
            return { ok: false, message: '该身份已被移出白名单，请使用新的配对码。' };
        const status = this.pairStatus();
        const members = purpose === 'owner' ? status.owners : status.allowC2c;
        const existing = members.find((member) => member.userId === actor.openid);
        if (this.pairing.claimResult(code, actor.openid) && !existing)
            return { ok: false, message: '该身份已被移出白名单，请使用新的配对码。' };
        if (existing) {
            this.pairing.recordResult(code, { ...toClaimMember(existing), state: 'existing' });
            return { ok: true, message: `✅ ${existing.nickname || openidTail(existing.userId)}已在白名单中，无需重复添加。` };
        }
        const applied = this.applyMember(purpose, actor.openid, actor.nickname, actor.scene, actor.sceneName);
        if (applied.ok)
            this.pairing.recordResult(code, { ...toClaimMember(applied.member), state: 'added' });
        return { ok: applied.ok, message: applied.message };
    }

    /**
     * Web：手动按微信用户 id 直接添加成员（命令白名单 / 私聊白名单）。
     * 显示昵称留空，待日后其在微信发言或认领时补全。
     */
    addManualMember(purpose, input) {
        const entries = parseWhitelistEntries(input);
        if (entries.length === 0)
            return { ok: false, message: '请填写微信用户 id（形如 xxx@im.wechat）', added: 0, results: [], errors: [] };
        const results = [];
        const errors = [];
        const status = this.pairStatus();
        const members = purpose === 'owner' ? status.owners : status.allowC2c;
        const existing = new Set(members.map((member) => member.userId));
        const processed = new Set();
        for (const entry of entries) {
            if ('message' in entry) {
                errors.push({ ...entry, message: weixinWording(entry.message) });
                continue;
            }
            const { input: part, openid, nickname } = entry;
            if (processed.has(openid))
                continue;
            try {
                const result = this.applyMember(purpose, openid, nickname, 'c2c', '微信私聊');
                if (result.ok) {
                    processed.add(openid);
                    results.push({ ...result.member, state: existing.has(openid) ? 'existing' : 'added' });
                }
                else {
                    errors.push({ input: part, message: result.message });
                }
            }
            catch (err) {
                this.logger.warn(`微信名单写入失败: ${err instanceof Error ? err.message : String(err)}`);
                errors.push({ input: part, message: '名单写入失败，请重试此项。' });
            }
        }
        const added = results.length;
        if (added === 0)
            return { ok: false, message: errors[0]?.message ?? '添加失败', added: 0, results, errors };
        return { ok: true, added, results, errors, message: `已处理 ${added} 项${errors.length ? `；${errors.length} 项失败` : ''}` };
    }

    /** Web：修改成员显示昵称（微信用户 id 不变）。 */
    renameMember(userId, nickname) {
        const id = (userId ?? '').trim();
        if (!id)
            return { ok: false, message: '微信用户 id 无效' };
        this.store.setMemberNickname(id, (nickname ?? '').trim());
        return { ok: true, message: '昵称已更新' };
    }

    /** Web：撤销一个已认领身份（命令白名单 / 私聊白名单）。 */
    revokePair(userId, purpose) {
        // 先落「撤销栅栏」：栅栏写失败时不得报告移除成功。
        this.pairing.revokeIdentity(purpose, userId);
        if (purpose === 'owner') {
            this.store.revokeOwner(userId);
            return { ok: true, message: '已从命令白名单移除' };
        }
        const persisted = this.updateMembership(purpose, list => list.filter(id => id !== userId));
        return { ok: persisted, message: persisted ? '已从白名单移除' : '写入失败，请手动移除' };
    }

    updateMembership(purpose, change) {
        const profileDir = getProfileDir() ?? undefined;
        const { access: fallback, accountId } = this.config;
        const { access, revision } = readProfileAccessSnapshot(fallback, profileDir, accountId);
        const next = { ...access, c2cAllow: change(access.c2cAllow) };
        const persisted = updateProfileConfig({ access: next }, profileDir, this.logger, { appId: accountId, fallback, revision });
        if (persisted)
            this.syncConfigAccess(next);
        return persisted;
    }

    /**
     * 把最新 access 写回宿主持有的 config 对象。这是刻意的 HMR 窗口同步：
     * updateProfileConfig 触发宿主重载之前，旧 fiber 仍在服务微信消息，
     * 必须立即看到新名单，否则会按旧名单放行/拒绝。
     */
    syncConfigAccess(access) {
        this.config.access = access;
    }

    currentAccess() {
        return readProfileAccess(this.config.access, getProfileDir() ?? undefined, this.config.accountId);
    }

    /** 斜杠命令的准入判断（weixin 语境文案；commands 层只负责展示） */
    commandAccessError(actor) {
        const mode = this.currentAccess().commandMode;
        if (mode === 'disabled')
            return '斜杠命令已关闭。';
        if (!actor)
            return '无法确认发送者身份，不能执行斜杠命令。';
        if (mode === undefined || mode === 'open')
            return undefined;
        if (mode === 'allowlist' && this.isOwner(actor))
            return undefined;
        return '你不在斜杠命令白名单中，请联系机器人管理者。';
    }

    isOwner(actor) { return !!actor && this.store.ownerIds().includes(actor); }
}

/** 成员对象 → 配对码 claim 记录（配对服务内部仍用 openid 字段名，单一事实源） */
function toClaimMember(member) {
    return {
        openid: member.userId,
        nickname: member.nickname,
        scene: 'c2c',
        sceneName: member.sceneName,
        claimedAt: member.claimedAt,
    };
}

/** 账号键：账号 id 未配置（未绑定）时用固定占位，保证名单文件路径稳定 */
function accountKey(config) {
    const accountId = typeof config?.accountId === 'string' ? config.accountId.trim() : '';
    return accountId === '' ? 'weixin' : accountId;
}
