/**
 * 出站媒体：DSH 的回复正文是文本，所以用 Markdown 图片/链接或 `MEDIA:` 行
 * 指明本地文件；发送器把每个存在的文件上传到微信 CDN，再作为
 * 图片/视频/语音/文件 item 发送，其余文本作为说明。
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute } from 'node:path';

const MAX_OUTBOUND_BYTES = 20 * 1024 * 1024;
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const VIDEO = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi']);
const VOICE = new Set(['.mp3', '.ogg', '.wav', '.silk', '.amr']);
const ENCODE_TYPES = { '.mp3': 7, '.ogg': 8, '.wav': 1, '.silk': 6, '.amr': 5 };

/** 解析成可发送的常规文件；否则 undefined（保持原文本） */
function localFile(raw) {
    let value = raw.trim().replace(/^<|>$/g, '');
    if (value.startsWith('file://')) {
        try {
            value = decodeURIComponent(new URL(value).pathname);
        }
        catch {
            return undefined;
        }
    }
    if (!isAbsolute(value))
        return undefined;
    try {
        const stat = statSync(value);
        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_OUTBOUND_BYTES)
            return undefined;
        return value;
    }
    catch {
        return undefined;
    }
}

function kindOf(file) {
    const ext = extname(file).toLowerCase();
    if (IMAGE.has(ext))
        return 'image';
    if (VIDEO.has(ext))
        return 'video';
    if (VOICE.has(ext))
        return 'voice';
    return 'file';
}

/**
 * 从回复文本中抽出本地媒体：Markdown 图片、Markdown 链接、`MEDIA:` 行。
 * URL 或不存在的路径原样留在文本里。
 */
export function extractWeixinMedia(input) {
    const media = [];
    const add = (raw) => {
        const file = localFile(raw);
        if (!file)
            return false;
        if (media.some(item => item.file === file))
            return true;
        media.push({ kind: kindOf(file), file, name: basename(file) });
        return true;
    };
    let text = input.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (whole, _alt, target) => (add(target) ? '' : whole));
    text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (whole, _label, target) => (add(target) ? '' : whole));
    text = text.replace(/^[ \t]*MEDIA:[ \t]*(\S+)[ \t]*$/gm, (whole, target) => (add(target) ? '' : whole));
    return { text: text.replace(/\n{3,}/g, '\n\n').trim(), media };
}

/** 网关期望的媒体 item 形状 */
export function mediaItem(media, upload, voice) {
    const ref = {
        media: {
            encrypt_query_param: upload.downloadParam,
            // 网关期望 32 位 hex key 的 base64，与官方插件一致
            aes_key: Buffer.from(upload.aeskey).toString('base64'),
            encrypt_type: 1,
        },
    };
    if (media.kind === 'image')
        return { type: 2, image_item: { ...ref, mid_size: upload.cipherSize } };
    if (media.kind === 'video')
        return { type: 5, video_item: { ...ref, video_size: upload.cipherSize } };
    if (media.kind === 'voice')
        return { type: 3, voice_item: { ...ref, encode_type: voice?.encodeType ?? ENCODE_TYPES[extname(media.file).toLowerCase()] ?? 7 } };
    return { type: 4, file_item: { ...ref, file_name: media.name, len: String(upload.rawSize) } };
}

/** media_type：1 图片 / 2 视频 / 3 文件 / 4 语音 */
export const outboundMediaType = (kind) => (kind === 'image' ? 1 : kind === 'video' ? 2 : kind === 'voice' ? 4 : 3);

/** 读取文件字节；调用方已确认路径在白名单内且存在 */
export function readOutboundMedia(media) {
    return readFileSync(media.file);
}
