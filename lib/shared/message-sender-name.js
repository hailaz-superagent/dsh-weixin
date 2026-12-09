/**
 * 发送者显示名 —— 供配对码认领/白名单记录显示用。
 *
 * 个人微信的 iLink 入站消息只带 `from_user_id`（形如 `wxid_xxxx@im.wechat`），
 * 没有昵称字段；qqbot 从 QQ SDK 的 `message.raw.author` 里取 username/nickname
 * 的做法在这里没有等价来源，因此改成「能拿到就原样用，拿不到就用 id 尾号」：
 * 白名单里至少能看出是哪个人，完整 id 仍由条目自身保存。
 */
import { openidTail } from './pairing-protocol.js';

function nonBlank(value) {
    if (typeof value !== 'string')
        return undefined;
    return value.trim().slice(0, 300) || undefined;
}

/**
 * 取发送者显示名。
 *
 * 兼容三种入参：微信用户 id 字符串、WeixinInbound 结构、以及旧调用方传的
 * `{senderName, senderId}` 形态（热重载期间可能并存）。
 *
 * @param {string | {fromUserId?: string, userId?: string, senderId?: string, senderName?: string}} source
 * @returns {string | undefined}
 */
export function messageSenderName(source) {
    if (typeof source === 'string')
        return source.trim() ? openidTail(source.trim()) : undefined;
    const explicit = nonBlank(source?.senderName);
    if (explicit)
        return explicit;
    const userId = nonBlank(source?.fromUserId)
        ?? nonBlank(source?.userId)
        ?? nonBlank(source?.senderId);
    return userId ? openidTail(userId) : undefined;
}
