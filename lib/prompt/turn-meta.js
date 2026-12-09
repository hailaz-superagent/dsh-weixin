export const TURN_META_CONTEXT_NAME = 'weixin:turn-meta';
export const TURN_META_ORDER = 100;

/** 相对时间：历史或未知返回空串，刚刚/近未来返回"刚刚"，否则 N 秒/分钟/小时/天前。 */
export function relTime(at, now) {
    if (at === undefined || now === undefined || !Number.isFinite(at) || !Number.isFinite(now))
        return '';
    const diff = Math.max(0, Math.floor((now - at) / 1000));
    if (diff < 60)
        return '刚刚';
    if (diff < 3600)
        return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400)
        return `${Math.floor(diff / 3600)} 小时前`;
    return `${Math.floor(diff / 86400)} 天前`;
}

/** 消息发出时刻的本地时间（HH:mm），仅在有 at 时给出。 */
export function clockOf(at) {
    if (at === undefined || !Number.isFinite(at))
        return '';
    const d = new Date(at);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

/**
 * 生成本轮元信息文本；无有效信息时返回空串（空 section 会被丢弃）。
 *
 * 个人微信只有单聊，没有 @、群背景、未读数这类维度：
 * 只说明「来源是微信单聊」「谁发的」「什么时候发的」。
 *
 * @param meta `{ senderName?, senderId?, at?, now? }`
 */
export function turnMetaText(meta) {
    const parts = ['来源：微信单聊'];
    const name = meta.senderName?.trim() ?? '';
    const id = meta.senderId?.trim() ?? '';
    const who = name ? (id ? `${name}（${id}）` : name) : id;
    if (who)
        parts.push(`发送者：${who}`);
    const rel = relTime(meta.at, meta.now);
    const clock = clockOf(meta.at);
    if (rel)
        parts.push(clock ? `时间：${clock}（${rel}）` : `时间：${rel}`);
    return parts.join('\n');
}
