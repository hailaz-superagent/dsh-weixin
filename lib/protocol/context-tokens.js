/**
 * 轮询游标与会话 context_token 的持久化。
 *
 * - `get_updates_buf` 按账号保存：重启后从上次位置继续，网关重投的消息由
 *   消息 id 去重兜底；
 * - 每个微信用户最近一条消息的 `context_token`：回复必须带回它，重启后
 *   仍要能回话；
 * - 出站媒体清理等状态也续存于此。
 *
 * 文件 0600，写盘原子（临时文件 + rename）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const EMPTY = { account: {}, tokens: {}, media: {} };

function readState(file) {
    try {
        if (!existsSync(file))
            return structuredClone(EMPTY);
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return {
            account: parsed.account ?? {},
            tokens: parsed.tokens ?? {},
            media: parsed.media ?? {},
        };
    }
    catch {
        // 损坏的状态只丢掉缓存语义，不影响收发
        return structuredClone(EMPTY);
    }
}

export class WeixinStateStore {
    constructor(file, logger) {
        this.file = file;
        this.logger = logger;
        this.state = readState(file);
        this.dirty = false;
        this.timer = undefined;
    }

    /** 账号维度的轮询游标 */
    getBuffer(account) {
        return this.state.account[account]?.buffer ?? '';
    }

    setBuffer(account, buffer) {
        if (typeof buffer !== 'string' || !buffer)
            return;
        if (this.state.account[account]?.buffer === buffer)
            return;
        this.state.account[account] = {
            ...(this.state.account[account] ?? {}),
            buffer,
            updatedAt: new Date().toISOString(),
        };
        this.touch();
    }

    /** 会话最新的 context_token */
    contextToken(userId) {
        return this.state.tokens[userId]?.token;
    }

    setContextToken(userId, token) {
        if (!token)
            return;
        if (this.state.tokens[userId]?.token === token)
            return;
        this.state.tokens[userId] = { token, updatedAt: new Date().toISOString() };
        this.touch();
    }

    /** 记录媒体目录（过期清理用） */
    setMediaEntry(key, entry) {
        this.state.media[key] = entry;
        this.touch();
    }

    pruneMedia(before) {
        let changed = false;
        for (const [key, entry] of Object.entries(this.state.media)) {
            if (entry?.createdAt && entry.createdAt < before) {
                delete this.state.media[key];
                changed = true;
            }
        }
        if (changed)
            this.touch();
    }

    touch() {
        this.dirty = true;
        if (this.timer !== undefined)
            return;
        // 合并 200ms 内的多次写入，避免每条消息都 fsync 一个文件
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.flush();
        }, 200);
        if (typeof this.timer.unref === 'function')
            this.timer.unref();
    }

    flush() {
        if (!this.dirty)
            return;
        try {
            mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
            const tmp = `${this.file}.tmp`;
            writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
            chmodSync(tmp, 0o600);
            renameSync(tmp, this.file);
            this.dirty = false;
        }
        catch (error) {
            this.logger?.warn?.(`weixin state write failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    dispose() {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        this.flush();
    }
}

/** 状态文件路径（插件数据目录下） */
export function stateFile(pluginHome) {
    return resolve(pluginHome, 'state.json');
}

/** 媒体根目录 mtime 判定辅助（清理时用） */
export function directoryAge(path) {
    try {
        return Date.now() - statSync(path).mtimeMs;
    }
    catch {
        return 0;
    }
}
