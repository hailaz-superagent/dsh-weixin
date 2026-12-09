/**
 * 共享的媒体文件发送 —— 按扩展名分类，交给微信媒体发送器。
 *
 * 单一事实源：`weixin_send_file` 工具与交付物投递（present 声明的文件）共用
 * 同一套扩展名分类与路径白名单，行为不会漂移。
 *
 * 发送器契约（`lib/sender.js` 的 `WeixinMediaSender`）：
 *   `await mediaSender.send({ userId }, { kind, file, name })`
 * kind 取 'image' | 'video' | 'voice' | 'file'，由发送器决定 iLink 的 item 类型。
 */
import { stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { MEDIA_ROOT } from './media-cleaner.js';
import { resolveAgentCwd, resolveAllowedRoot } from '../shared/dirs.js';

export { resolveAgentCwd };

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm']);
const VOICE_EXTS = new Set(['.mp3', '.wav', '.ogg', '.aac', '.silk', '.amr']);

/** 扩展名 → 发送类型（未知扩展名按普通文件发） */
export function mediaKindOf(filePath) {
    const ext = extname(filePath).toLowerCase();
    if (IMAGE_EXTS.has(ext))
        return 'image';
    if (VIDEO_EXTS.has(ext))
        return 'video';
    if (VOICE_EXTS.has(ext))
        return 'voice';
    return 'file';
}

/**
 * 解析路径的真实形态：存在的部分全部 realpath（防目录级符号链接逃逸），
 * 不存在的尾部段保持词法拼接（macOS 的 /var → /private/var 等系统级
 * symlink 前缀因此被正确展开，不会与 root 的真实前缀错位）。
 */
function realishPath(p) {
    try {
        return realpathSync(p);
    }
    catch {
        const abs = resolve(p);
        const segments = abs.split('/').filter(Boolean);
        for (let i = segments.length; i > 0; i -= 1) {
            const prefix = `/${segments.slice(0, i).join('/')}`;
            try {
                return join(realpathSync(prefix), ...segments.slice(i));
            }
            catch {
                continue;
            }
        }
        return abs;
    }
}

/**
 * 判断 filePath 是否位于 root 目录内（含 root 本身）。
 *
 * root 侧 realpath 解析符号链接；file 不存在时按最近存在祖先解析
 * （存在性由调用方 stat 兜底，不应把「文件不存在」误报成「路径不允许」）；
 * root 不存在则该 root 无效。
 */
export function isWithinRoot(filePath, root) {
    let realRoot;
    try {
        realRoot = realpathSync(root);
    }
    catch {
        return false; // root 不可解析（不存在/坏链接）→ 该 root 无效
    }
    const rel = relative(realRoot, realishPath(filePath));
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** 路径白名单校验：restrictPaths 关闭时放行任意路径，否则限定媒体目录 + agent cwd + extraRoots */
export function isPathAllowed(filePath, config, cwd) {
    if (!config?.restrictPaths)
        return true;
    const roots = [MEDIA_ROOT, cwd, ...(config.extraRoots ?? []).map(resolveAllowedRoot)];
    return roots.some((root) => isWithinRoot(filePath, root));
}

/**
 * 按扩展名分类发送一个本地文件。
 *
 * 文件不存在、不是普通文件时返回 missing（不抛错，调用方决定降级文案）；
 * 发送失败返回 failed，错误文本进日志与调用方提示。
 */
export async function sendMediaFile(mediaSender, target, filePath, opts = {}) {
    let size;
    try {
        const info = await stat(filePath);
        if (!info.isFile())
            return { outcome: 'missing' };
        size = info.size;
    }
    catch {
        return { outcome: 'missing' };
    }
    if (typeof mediaSender?.send !== 'function')
        return { outcome: 'failed', error: 'no media sender is available' };
    const fileName = opts.fileName ?? basename(filePath);
    try {
        const sent = await mediaSender.send(target, {
            kind: mediaKindOf(filePath),
            file: filePath,
            name: fileName,
        });
        return {
            outcome: 'sent',
            size,
            // 微信发送器目前返回布尔；未来返回 message_id 时直接透传，调用方无需改动
            ...(typeof sent === 'string' ? { messageId: sent } : {}),
        };
    }
    catch (err) {
        return { outcome: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
}
