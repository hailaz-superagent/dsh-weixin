/**
 * 插件数据目录 — 单一事实源
 *
 * workspace / media / 模型偏好等子路径统一从 PLUGIN_HOME 派生，
 * 避免各模块各自 `resolve(homedir(), '.dsh-weixin', ...)` 造成漂移。
 */
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

/** A dedicated data root isolates preferences and media between Host instances. */
export function resolvePluginHome(dataDir, userHome) {
    if (dataDir === undefined || dataDir.trim() === '')
        return resolve(userHome, '.dsh-weixin');
    if (!isAbsolute(dataDir))
        throw new Error('WEIXIN_DATA_DIR must be an absolute path');
    return resolve(dataDir);
}

/** 默认保持已有数据路径；隔离实例通过 WEIXIN_DATA_DIR 指定独立目录。 */
export const PLUGIN_HOME = resolvePluginHome(process.env.WEIXIN_DATA_DIR, homedir());

/**
 * agent 工作目录：显式配置优先（空串视为未配置），缺省 PLUGIN_HOME/workspace。
 * 前导 `~` / `~/...` 展开为家目录；`~user` 等其余写法按字面路径解析。
 */
export function resolveAgentCwd(cwdConfig) {
    const configured = cwdConfig?.trim();
    if (!configured)
        return resolve(PLUGIN_HOME, 'workspace');
    if (configured === '~')
        return homedir();
    if (configured.startsWith('~/'))
        return resolve(homedir(), `./${configured.slice(2)}`);
    return resolve(configured);
}

/**
 * 路径白名单根目录（sendFile.extraRoots）的解析 — 发送附件与交付物投递共用。
 * `~` / `~/…` 展开为家目录：调用方随后对根做 realpath，
 * 字面的 `~` 解析不到，会让这条白名单静默失效。
 */
export function resolveAllowedRoot(root) {
    const configured = root.trim();
    if (configured === '~')
        return homedir();
    if (configured.startsWith('~/'))
        return resolve(homedir(), `./${configured.slice(2)}`);
    return configured;
}
