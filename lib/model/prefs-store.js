/**
 * PrefsStore — per-peer 会话偏好持久化（模型 + preset）
 *
 * 隔离文件 I/O 操作，便于单元测试时 mock。
 * 存储路径：$WEIXIN_DATA_DIR/model-prefs.json，缺省 ~/.dsh-weixin/model-prefs.json（全局共享，多实例/多进程共存）。
 *
 * 并发安全（该文件存在多个写者——同进程多 bot 实例、跨进程多 profile）：
 * - 原子写：同目录临时文件 + rename，崩溃不留半份文件；
 * - 写前合并：重读磁盘，保留其他写者的条目，内存覆盖同 key（本进程视角权威）；
 * - 删除墓碑：本进程显式删除的 key 在合并时压住磁盘旧值，防止「删除被并发写复活」。
 */
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { PLUGIN_HOME } from "../shared/dirs.js";
/** 校验并规范化一条会话目录条目；非法条目返回 undefined（丢弃而不是整份放弃） */
function normalizeItem(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const id = typeof value.id === 'string' && value.id ? value.id : undefined;
    if (id === undefined)
        return undefined;
    const title = typeof value.title === 'string' ? value.title.slice(0, 80) : '';
    const createdAt = Number.isFinite(value.createdAt) ? value.createdAt : 0;
    const lastUsedAt = Number.isFinite(value.lastUsedAt) ? value.lastUsedAt : createdAt;
    return { id, title, createdAt, lastUsedAt };
}

export class PrefsStore {
    /** per-peer 模型偏好（内存态） */
    overrides = new Map();
    /** per-peer 最新 sessionId（fork 后更新，内存态） */
    sessionIds = new Map();
    /** sessionIds 的反向索引（sessionId → sessionKey），与 sessionIds 同步维护 */
    sessionKeys = new Map();
    /** per-peer preset 偏好（内存态） */
    presets = new Map();
    /** per-peer 会话目录（多会话：一条微信可挂多条 DSH 会话） */
    sessionLists = new Map();
    /** 本进程显式删除的 key（防止并发合并把删除复活） */
    deleted = { overrides: new Set(), sessionIds: new Set(), presets: new Set(), sessionLists: new Set() };
    /** 隔离偏好文件路径 */
    prefsPath;
    debugLog;
    onError;
    constructor(debugLog, options) {
        this.prefsPath = options?.path ?? resolve(PLUGIN_HOME, 'model-prefs.json');
        this.debugLog = debugLog;
        this.onError = options?.onError;
        this.load();
    }
    // ── Override 操作 ──
    getOverride(sessionKey) {
        return this.overrides.get(sessionKey);
    }
    setOverride(sessionKey, route) {
        this.overrides.set(sessionKey, route);
        this.deleted.overrides.delete(sessionKey);
        this.write();
    }
    clearOverride(sessionKey) {
        const deleted = this.overrides.delete(sessionKey);
        if (deleted) {
            this.deleted.overrides.add(sessionKey);
            this.write();
        }
        return deleted;
    }
    hasOverride(sessionKey) {
        return this.overrides.has(sessionKey);
    }
    // ── SessionId 操作 ──
    getSessionId(sessionKey) {
        return this.sessionIds.get(sessionKey);
    }
    /**
     * sessionId → sessionKey（O(1) 反向索引）。出站只拿到会话 id 时，用来找回微信对端。
     * 只反映本进程内存视角；其他写者后写入的映射在下次 load 前不可见。
     */
    findSessionKey(sessionId) {
        return this.sessionKeys.get(sessionId);
    }
    setSessionId(sessionKey, sessionId) {
        this.unindexSessionId(sessionKey);
        this.sessionIds.set(sessionKey, sessionId);
        this.sessionKeys.set(sessionId, sessionKey);
        this.deleted.sessionIds.delete(sessionKey);
        this.write();
    }
    clearSessionId(sessionKey) {
        this.unindexSessionId(sessionKey);
        const deleted = this.sessionIds.delete(sessionKey);
        if (deleted) {
            this.deleted.sessionIds.add(sessionKey);
            this.write();
        }
        return deleted;
    }
    // ── 会话目录操作（一个微信用户可持有多条会话）──
    /**
     * 读会话目录：`{ active, items: [{ id, title, createdAt, lastUsedAt }] }`。
     * 返回深拷贝，调用方修改后必须经 setSessionList 落盘。
     */
    getSessionList(sessionKey) {
        const list = this.sessionLists.get(sessionKey);
        if (list === undefined)
            return undefined;
        return {
            active: typeof list.active === 'string' ? list.active : '',
            items: Array.isArray(list.items) ? list.items.map(normalizeItem).filter(Boolean) : [],
        };
    }
    setSessionList(sessionKey, list) {
        const items = Array.isArray(list?.items) ? list.items.map(normalizeItem).filter(Boolean) : [];
        const active = typeof list?.active === 'string' && items.some(i => i.id === list.active)
            ? list.active
            : (items.at(-1)?.id ?? '');
        this.sessionLists.set(sessionKey, { active, items });
        this.deleted.sessionLists.delete(sessionKey);
        this.write();
    }
    clearSessionList(sessionKey) {
        const removed = this.sessionLists.delete(sessionKey);
        if (removed) {
            this.deleted.sessionLists.add(sessionKey);
            this.write();
        }
        return removed;
    }
    // ── Preset 操作 ──
    getPreset(sessionKey) {
        return this.presets.get(sessionKey);
    }
    setPreset(sessionKey, presetId) {
        this.presets.set(sessionKey, presetId);
        this.deleted.presets.delete(sessionKey);
        this.write();
    }
    clearPreset(sessionKey) {
        const deleted = this.presets.delete(sessionKey);
        if (deleted) {
            this.deleted.presets.add(sessionKey);
            this.write();
        }
        return deleted;
    }
    // ── 私有方法 ──
    /** 移除 sessionKey 当前指向的反向索引（仅当索引仍归属该 key） */
    unindexSessionId(sessionKey) {
        const previous = this.sessionIds.get(sessionKey);
        if (previous !== undefined && this.sessionKeys.get(previous) === sessionKey) {
            this.sessionKeys.delete(previous);
        }
    }
    load() {
        try {
            if (!existsSync(this.prefsPath))
                return;
            const content = readFileSync(this.prefsPath, 'utf8');
            const data = JSON.parse(content);
            if (data.overrides && typeof data.overrides === 'object') {
                for (const [key, route] of Object.entries(data.overrides)) {
                    if (route.provider && route.model) {
                        this.overrides.set(key, { provider: route.provider, model: route.model });
                    }
                }
            }
            if (data.sessionIds && typeof data.sessionIds === 'object') {
                for (const [key, sessionId] of Object.entries(data.sessionIds)) {
                    if (typeof sessionId === 'string' && sessionId) {
                        this.sessionIds.set(key, sessionId);
                        this.sessionKeys.set(sessionId, key);
                    }
                }
            }
            if (data.sessionLists && typeof data.sessionLists === 'object') {
                for (const [key, list] of Object.entries(data.sessionLists)) {
                    const items = Array.isArray(list?.items) ? list.items.map(normalizeItem).filter(Boolean) : [];
                    if (items.length === 0)
                        continue;
                    this.sessionLists.set(key, {
                        active: typeof list.active === 'string' && items.some(i => i.id === list.active) ? list.active : items.at(-1).id,
                        items,
                    });
                }
            }
            if (data.presets && typeof data.presets === 'object') {
                for (const [key, presetId] of Object.entries(data.presets)) {
                    if (typeof presetId === 'string' && presetId) {
                        this.presets.set(key, presetId);
                    }
                }
            }
        }
        catch (err) {
            const msg = `loadPrefs failed: ${err instanceof Error ? err.message : String(err)}`;
            // 解析失败（半截 JSON 等）意味着 sessionKey→sessionId 映射丢失，
            // 会话将回退固定 id——影响连续性，必须可见而非仅 debug
            this.onError?.(msg);
            this.debugLog?.(msg);
        }
    }
    /**
     * 读取磁盘当前状态用于合并。
     *
     * 不存在 → null（首次写）；损坏（半截 JSON 等）→ 先备份原文件再返回 null：
     * 损坏文件通常只是尾部截断，前面的映射条目往往完好，直接覆盖会把它们一并
     * 丢掉（用户表现为「微信里丢上下文」且无从恢复）。备份保留一份人工可救的证据。
     */
    readDiskState() {
        if (!existsSync(this.prefsPath))
            return null;
        let raw;
        try {
            raw = readFileSync(this.prefsPath, 'utf8');
        }
        catch {
            return null; // 读不到（权限/并发删除）：按首次写处理，不备份
        }
        try {
            const data = JSON.parse(raw);
            if (typeof data !== 'object' || data === null)
                throw new Error('not an object');
            return data;
        }
        catch {
            this.backupCorrupted(raw);
            return null;
        }
    }
    /** 损坏文件只备份一次（避免每次写入都产生新备份），失败不阻断写入 */
    corruptedBackedUp = false;
    backupCorrupted(raw) {
        if (this.corruptedBackedUp)
            return;
        this.corruptedBackedUp = true;
        const backupPath = `${this.prefsPath}.corrupted.${Date.now()}`;
        try {
            writeFileSync(backupPath, raw, 'utf8');
            this.onError?.(`model-prefs.json 损坏，已备份原文件到 ${backupPath}（会话映射可能丢失，可从备份人工恢复）`);
        }
        catch (err) {
            this.onError?.(`model-prefs.json 损坏且备份失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    /** 合并内存与磁盘（内存覆盖同 key，磁盘独有的其他写者条目保留，墓碑 key 除外） */
    mergeDisk(disk) {
        const pick = (mem, diskMap, tomb) => {
            const out = Object.fromEntries(mem.entries());
            if (diskMap && typeof diskMap === 'object') {
                for (const [key, value] of Object.entries(diskMap)) {
                    if (key in out || tomb.has(key))
                        continue;
                    out[key] = value;
                }
            }
            return out;
        };
        return {
            overrides: pick(this.overrides, disk?.overrides, this.deleted.overrides),
            sessionIds: pick(this.sessionIds, disk?.sessionIds, this.deleted.sessionIds),
            sessionLists: pick(this.sessionLists, disk?.sessionLists, this.deleted.sessionLists),
            presets: pick(this.presets, disk?.presets, this.deleted.presets),
        };
    }
    write() {
        try {
            mkdirSync(dirname(this.prefsPath), { recursive: true });
            const data = this.mergeDisk(this.readDiskState());
            // 原子写：同目录临时文件 + rename（同分区保证原子，崩溃不留半份文件）。
            // tmp 名带进程+随机后缀：跨进程并发写时各自的临时文件互不覆盖，
            // rename 只会带走自己写的那份（固定名会让 A 的 rename 落盘 B 的内容）
            const tmpPath = `${this.prefsPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
            try {
                writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
                renameSync(tmpPath, this.prefsPath);
            }
            catch (err) {
                try {
                    unlinkSync(tmpPath);
                }
                catch { /* 临时文件可能不存在 */ }
                throw err;
            }
        }
        catch (err) {
            const msg = `writePrefs failed: ${err instanceof Error ? err.message : String(err)}`;
            this.onError?.(msg);
            this.debugLog?.(msg);
        }
    }
}
//# sourceMappingURL=prefs-store.js.map