/**
 * iLink 原始消息 → WeixinInbound。
 *
 * 网关的 item_list 是「图文混排按原顺序」的数组；这里把它拆成：
 *   - text：纯文本（媒体位置保留 marker，便于模型知道顺序）
 *   - media：待下载的媒体引用（下载后由 protocol/media.js 回填 marker 与本地路径）
 *   - quote：引用消息（有内联内容就直接渲染；只有 svr_id 时查进程内缓存）
 */
import { recallQuote, rememberQuote, weixinAccountKey } from '../protocol/quotes.js';

const IMAGE_EXT = { 1: '.png', 2: '.jpg', 3: '.gif', 4: '.webp' };

function mediaOf(item, kind, index) {
    const container = kind === 'image' ? item.image_item
        : kind === 'file' ? item.file_item
            : kind === 'video' ? item.video_item
                : item.voice_item;
    if (!container)
        return undefined;
    const media = container.media ?? {};
    const query = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param : undefined;
    const url = typeof media.full_url === 'string' ? media.full_url : undefined;
    if (!query && !url)
        return undefined;
    // 图片的 aeskey 在 image_item.aeskey（hex），其余在 media.aes_key（base64）
    const aeskey = kind === 'image' && typeof container.aeskey === 'string' && container.aeskey.trim()
        ? container.aeskey.trim()
        : typeof media.aes_key === 'string' && media.aes_key.trim() ? media.aes_key.trim() : undefined;
    const keyEncoding = kind === 'image' && typeof container.aeskey === 'string' && container.aeskey.trim() ? 'hex' : 'base64';
    const name = typeof container.file_name === 'string' && container.file_name.trim()
        ? container.file_name.trim()
        : kind === 'image' ? `image_${index}${IMAGE_EXT[container.image_ext] ?? '.jpg'}`
            : kind === 'video' ? `video_${index}.mp4`
                : undefined;
    return {
        key: `${kind}_${index}`,
        kind,
        query,
        url,
        aeskey,
        keyEncoding,
        name,
        marker: kind === 'image' ? '[图片]' : kind === 'video' ? '[视频]' : kind === 'voice' ? '[语音]' : `[文件${name ? ` ${name}` : ''}]`,
    };
}

/** 把 ref_msg 渲染成引用文本；内联内容优先，其次进程内缓存 */
export function renderQuote(quoteItem, options) {
    if (!quoteItem)
        return undefined;
    const inline = quoteItem.message_item;
    const parts = [];
    const media = [];
    if (inline) {
        const text = inline.text_item?.text;
        if (typeof text === 'string' && text.trim())
            parts.push(text.trim());
        if (inline.image_item)
            media.push({ kind: 'image', ...mediaOf({ image_item: inline.image_item }, 'image', 'q') });
        if (inline.voice_item?.text)
            parts.push(`[语音] ${inline.voice_item.text}`);
        if (inline.file_item)
            parts.push(`[文件${inline.file_item.file_name ? ` ${inline.file_item.file_name}` : ''}]`);
        if (inline.video_item)
            parts.push('[视频]');
    }
    const title = typeof quoteItem.title === 'string' ? quoteItem.title.trim() : '';
    const svrId = typeof quoteItem.svr_id === 'string' ? quoteItem.svr_id : undefined;
    let text = parts.join('\n');
    if (!text && svrId && options?.account && options?.userId) {
        const cached = recallQuote(options.account, options.userId, svrId);
        if (cached)
            text = cached;
    }
    if (!text && title)
        text = title;
    if (!text)
        text = '[引用消息内容未缓存]';
    return { text, media: media.filter(ref => ref.query || ref.url) };
}

/**
 * 转换一条 getupdates 消息；机器人自己的消息（message_type===2）返回 undefined。
 */
export function toInbound(raw, options = {}) {
    if (!raw || typeof raw !== 'object')
        return undefined;
    if (raw.message_type === 2)
        return undefined;
    const fromUserId = typeof raw.from_user_id === 'string' ? raw.from_user_id : undefined;
    if (!fromUserId)
        return undefined;
    const items = Array.isArray(raw.item_list) ? raw.item_list : [];
    const parts = [];
    const media = [];
    let index = 0;
    for (const item of items) {
        switch (item?.type) {
            case 1: {
                const text = item.text_item?.text;
                if (typeof text === 'string' && text.trim())
                    parts.push(text.trim());
                break;
            }
            case 2: {
                const ref = mediaOf(item, 'image', index++);
                if (ref) {
                    media.push(ref);
                    parts.push(ref.marker);
                }
                break;
            }
            case 3: {
                const voice = item.voice_item;
                if (typeof voice?.text === 'string' && voice.text.trim())
                    parts.push(`[语音] ${voice.text.trim()}`);
                else
                    parts.push('[语音消息，微信未提供转写文本]');
                break;
            }
            case 4: {
                const ref = mediaOf(item, 'file', index++);
                if (ref) {
                    media.push(ref);
                    parts.push(ref.marker);
                }
                break;
            }
            case 5: {
                const ref = mediaOf(item, 'video', index++);
                if (ref) {
                    media.push(ref);
                    parts.push(ref.marker);
                }
                break;
            }
            default:
                break;
        }
    }
    const quote = renderQuote(items.find(item => item?.ref_msg)?.ref_msg, {
        account: options.account,
        userId: fromUserId,
    });
    const text = parts.join('\n').trim();
    if (!text && media.length === 0 && quote === undefined)
        return undefined;
    const inbound = {
        msgId: typeof raw.message_id === 'string' ? raw.message_id : `${fromUserId}:${raw.seq ?? raw.create_time_ms ?? Date.now()}`,
        seq: typeof raw.seq === 'number' ? raw.seq : undefined,
        fromUserId,
        toUserId: typeof raw.to_user_id === 'string' ? raw.to_user_id : undefined,
        createTimeMs: typeof raw.create_time_ms === 'number' ? raw.create_time_ms : undefined,
        messageType: raw.message_type,
        text,
        media,
        quote,
        contextToken: typeof raw.context_token === 'string' ? raw.context_token : undefined,
        clientId: typeof raw.client_id === 'string' ? raw.client_id : undefined,
    };
    // 入站文本进引用缓存：别人引用这条消息时能还原
    if (options.account) {
        const cacheText = [quote ? `[引用] ${quote.text}` : '', text].filter(Boolean).join('\n');
        if (cacheText)
            rememberQuote(options.account, fromUserId, inbound.msgId, cacheText);
    }
    return inbound;
}

/** 账号缓存键（与 sender 使用同一套） */
export function accountKeyOf(credentials) {
    return weixinAccountKey(credentials);
}
