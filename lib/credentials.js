/**
 * 凭据解析 — config.token / accountFile / 环境变量。
 *
 * accountFile 是扫码登录脚本（或手动）写出的 JSON：
 *   { token, baseUrl, accountId, userId }
 * 相对路径按插件数据目录解析；也接受 `~` 展开。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { PLUGIN_HOME } from './shared/dirs.js';
import { apiBase } from './protocol/login.js';

function expandHome(value) {
    if (value === '~')
        return homedir();
    if (value.startsWith('~/'))
        return resolve(homedir(), `./${value.slice(2)}`);
    return value;
}

/** accountFile 解析成绝对路径 */
export function resolveAccountFile(accountFile) {
    const configured = String(accountFile ?? '').trim();
    if (!configured)
        return undefined;
    const expanded = expandHome(configured);
    return isAbsolute(expanded) ? expanded : resolve(PLUGIN_HOME, expanded);
}

/** 读 accountFile；损坏时返回 undefined 并给出原因 */
export function readAccountFile(accountFile, logger) {
    const path = resolveAccountFile(accountFile);
    if (path === undefined)
        return undefined;
    try {
        if (!existsSync(path))
            return undefined;
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        if (typeof parsed.token !== 'string' || !parsed.token.trim())
            return undefined;
        return {
            token: parsed.token.trim(),
            baseUrl: apiBase(parsed.baseUrl),
            accountId: typeof parsed.accountId === 'string' ? parsed.accountId : undefined,
            userId: typeof parsed.userId === 'string' ? parsed.userId : undefined,
        };
    }
    catch (error) {
        logger?.warn?.(`weixin: accountFile 读取失败 (${path}): ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }
}

/**
 * 解析出可用的凭据；没有 token 时返回 undefined（进入扫码绑定）。
 */
export function resolveCredentials(config) {
    const direct = String(config?.token ?? '').trim();
    if (direct) {
        return {
            token: direct,
            baseUrl: apiBase(config.baseUrl),
            accountId: config.accountId || undefined,
        };
    }
    const fromEnv = String(process.env.WEIXIN_TOKEN ?? '').trim();
    if (fromEnv) {
        return {
            token: fromEnv,
            baseUrl: apiBase(config.baseUrl),
            accountId: config.accountId || process.env.WEIXIN_ACCOUNT_ID || undefined,
        };
    }
    const fromFile = readAccountFile(config.accountFile);
    if (fromFile)
        return fromFile;
    return undefined;
}
