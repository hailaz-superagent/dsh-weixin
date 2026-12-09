/**
 * 进程内引用消息缓存。
 *
 * 新版微信客户端有时只发被引用消息的 server id、不带正文。把最近入站与本
 * 插件出站的文本按该 id 缓存，后续引用就能还原内容，而不是显示
 * `[引用消息内容未缓存]`。缓存按会话限长、仅存活于本进程。
 */
import { createHash } from 'node:crypto';

const quotes = new Map();
const QUOTE_LIMIT = 500;

/** Cache one message's text under its server id. */
export function rememberQuote(account, chat, id, text) {
    const bucket = `${account}:${chat}`;
    let entries = quotes.get(bucket);
    if (!entries) {
        entries = new Map();
        quotes.set(bucket, entries);
    }
    entries.set(id, text);
    if (entries.size > QUOTE_LIMIT)
        entries.delete(entries.keys().next().value);
}

/** Read cached text for a quoted message id, if this process still has it. */
export function recallQuote(account, chat, id) {
    return quotes.get(`${account}:${chat}`)?.get(id);
}

/** Clears the cache; tests use it so one case cannot see another's messages. */
export function clearWeixinQuotes() {
    quotes.clear();
}

/** Stable account namespace for cache entries when no account id is configured. */
export function weixinAccountKey(credentials) {
    if (credentials.accountId)
        return credentials.accountId;
    return createHash('sha256').update(credentials.token).digest('hex').slice(0, 16);
}
