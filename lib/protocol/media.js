/**
 * 入站媒体：趁 CDN 链接过期前下载、AES-128-ECB 解密，按魔数校验图片类型。
 *
 * 语音只使用网关返回的转写文本（voice_item.text），不下载/转码 SILK 音频。
 */
import { createDecipheriv } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { DEFAULT_CDN_URL } from './ilink.js';

export const MAX_WEIXIN_MEDIA_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;

const MEDIA_TYPES = {
    'image/png': { ext: '.png' },
    'image/jpeg': { ext: '.jpg' },
    'image/webp': { ext: '.webp' },
    'image/gif': { ext: '.gif' },
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 按魔数识别图片（不信任 URL 或文件名） */
export function weixinImageType(data) {
    if (data.length >= 8 && data.subarray(0, 8).equals(PNG))
        return { mediaType: 'image/png', ...MEDIA_TYPES['image/png'] };
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
        return { mediaType: 'image/jpeg', ...MEDIA_TYPES['image/jpeg'] };
    if (data.length >= 6 && data.subarray(0, 6).toString('ascii').startsWith('GIF8'))
        return { mediaType: 'image/gif', ...MEDIA_TYPES['image/gif'] };
    if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP')
        return { mediaType: 'image/webp', ...MEDIA_TYPES['image/webp'] };
    return undefined;
}

/** 解出 AES key：16 原始字节，或「hex 字符串被当 base64 保留」这一形态 */
export function parseWeixinAesKey(raw, encoding) {
    const decoded = encoding === 'hex' ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (decoded.length === 16)
        return decoded;
    if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii')))
        return Buffer.from(decoded.toString('ascii'), 'hex');
    throw new Error(`Weixin media AES key has an unexpected length (${decoded.length} bytes)`);
}

function decrypt(data, key) {
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    return Buffer.concat([decipher.update(data), decipher.final()]);
}

async function withDeadline(work, signal, ms = DOWNLOAD_TIMEOUT_MS) {
    let timer;
    let stop;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('media download timed out')), ms);
    });
    const aborted = new Promise((_, reject) => {
        stop = () => reject(signal.reason);
        if (signal.aborted)
            stop();
        else
            signal.addEventListener('abort', stop, { once: true });
    });
    try {
        return await Promise.race([work, timeout, aborted]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
        if (stop)
            signal.removeEventListener('abort', stop);
    }
}

/** 拉取一个 CDN 对象；消息带 key 时解密 */
export async function downloadWeixinMedia(ref, signal) {
    const url = ref.url || (ref.query ? `${DEFAULT_CDN_URL}/download?encrypted_query_param=${encodeURIComponent(ref.query)}` : '');
    if (!url)
        throw new Error('the message has no media URL');
    const response = await withDeadline(fetch(url, { signal }), signal);
    if (!response.ok)
        throw new Error(`CDN download returned HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length === 0 || data.length > MAX_WEIXIN_MEDIA_BYTES)
        throw new Error('media is empty or exceeds 20 MB');
    if (!ref.aeskey)
        return data;
    return decrypt(data, parseWeixinAesKey(ref.aeskey, ref.keyEncoding ?? 'base64'));
}

const safePart = (value) => value.replace(/[^A-Za-z0-9_-]/g, '_');
const labelOf = (kind) => (kind === 'image' ? '图片' : kind === 'video' ? '视频' : '文件');

function extension(...candidates) {
    for (const candidate of candidates) {
        const ext = candidate ? extname(candidate).toLowerCase() : '';
        if (/^\.[a-z0-9]{1,8}$/.test(ext))
            return ext;
    }
    return '.bin';
}

/**
 * 下载全部媒体引用。失败不丢消息：标记变成 `[图片不可用]` / `[文件不可用]` / `[视频不可用]`。
 *
 * @returns {{images: Array<{key:string,file:string,mediaType:string,size:number,name?:string}>,
 *            stored: Array<{key:string,kind:'file'|'video',file:string,size:number,name?:string}>}}
 */
export async function prepareWeixinMedia(refs, options) {
    const images = [];
    const stored = [];
    if (!refs?.length)
        return { images, stored };
    const directory = join(options.root, safePart(String(options.messageId ?? 'unknown')));
    for (const ref of refs) {
        if (options.signal?.aborted)
            break;
        const label = labelOf(ref.kind);
        try {
            const buffer = await downloadWeixinMedia(ref, options.signal);
            await mkdir(directory, { recursive: true, mode: 0o700 });
            if (ref.kind === 'image') {
                const type = weixinImageType(buffer);
                if (!type) {
                    ref.marker = `[${label}不可用]`;
                    continue;
                }
                const file = join(directory, `${safePart(ref.key)}${type.ext}`);
                await writeFile(file, buffer, { mode: 0o600 });
                images.push({ key: ref.key, file, mediaType: type.mediaType, size: buffer.length, name: ref.name });
                ref.marker = `[图片 ${file}]`;
                continue;
            }
            const file = join(directory, `${safePart(ref.key)}${extension(ref.name)}`);
            await writeFile(file, buffer, { mode: 0o600 });
            stored.push({ key: ref.key, kind: ref.kind, file, size: buffer.length, name: ref.name });
            ref.marker = `[${label} ${file}]`;
        }
        catch (error) {
            options.logger?.warn?.(`weixin media download failed (${ref.kind}): ${error instanceof Error ? error.message : String(error)}`);
            ref.marker = `[${label}不可用]`;
        }
    }
    return { images, stored };
}
