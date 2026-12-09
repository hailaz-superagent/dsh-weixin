/**
 * 斜杠命令的访问门禁判定（纯函数，account-service 与命令表共用）。
 *
 * `mode` 来自配置 access.commandMode；`allowed` 由调用方按白名单算好
 * （QQ 版是 owner 名单，微信版沿用同一语义）。返回字符串即拒绝原因。
 */
export function commandAccessError(mode, userId, allowed) {
    if (mode === 'disabled')
        return '微信斜杠命令已关闭。';
    if (!userId)
        return '无法确认发送者身份，不能执行斜杠命令。';
    if (mode === undefined || mode === 'open')
        return undefined;
    if (mode === 'allowlist' && allowed)
        return undefined;
    return '你不在斜杠命令白名单中，请联系插件管理者。';
}
