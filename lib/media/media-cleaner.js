/**
 * 入站媒体过期清理 —— 避免下载文件持续膨胀。
 *
 * 落盘布局：`PLUGIN_HOME/media/<msgId>/<key>.<ext>`（protocol/media.js 写入）。
 * 文件写入后不再变更，所以「目录 mtime + 子文件 mtime 的最大值」就是这批
 * 媒体最后一次写入的时间；超过 `media.ttlHours` 就整批删掉。
 *
 * 兼容早期形态：直接躺在 media/ 根下的散文件也按 mtime 单独清理。
 */
import { existsSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PLUGIN_HOME } from '../shared/dirs.js';

/** 微信媒体根目录（入站下载与出站白名单共用这一份） */
export const MEDIA_ROOT = resolve(PLUGIN_HOME, 'media');

/** 定期清理间隔（毫秒），固定 1 小时 */
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * 一个目录批次里最后一次写入的时间：目录自身 mtime 与其直接子项的 mtime 最大值。
 *
 * 子项在目录创建后才写入时目录 mtime 不会变（Linux 只在增删目录项时更新），
 * 只看目录 mtime 会把「刚写进旧目录的文件」一起删掉，所以取最大值。
 */
async function batchMtime(directory, directoryMtimeMs) {
    let newest = directoryMtimeMs;
    let children;
    try {
        children = await readdir(directory, { withFileTypes: true });
    }
    catch {
        return newest;
    }
    for (const child of children) {
        try {
            const info = await stat(join(directory, child.name));
            if (info.mtimeMs > newest)
                newest = info.mtimeMs;
        }
        catch {
            // 读到一半被删掉：忽略该子项，不影响本批次按已知时间判断
        }
    }
    return newest;
}

/**
 * 清理过期的媒体（异步并发，不阻塞事件循环）。
 *
 * @param ttlHours 保留时长（小时），<=0 表示永不过期（跳过清理）
 * @returns 删除的条目数（文件 + 目录批次）
 */
export async function cleanupExpiredMedia(ttlHours, logger) {
    if (!Number.isFinite(ttlHours) || ttlHours <= 0)
        return 0;
    if (!existsSync(MEDIA_ROOT))
        return 0;
    const now = Date.now();
    const ttlMs = ttlHours * 60 * 60 * 1000;
    let entries;
    try {
        entries = await readdir(MEDIA_ROOT, { withFileTypes: true });
    }
    catch (err) {
        logger?.warn(`im-weixin: media cleanup cannot read ${MEDIA_ROOT}: ${err instanceof Error ? err.message : String(err)}`);
        return 0;
    }
    const results = await Promise.all(entries.map(async (entry) => {
        const target = join(MEDIA_ROOT, entry.name);
        try {
            const info = await stat(target);
            if (entry.isDirectory()) {
                const lastWrite = await batchMtime(target, info.mtimeMs);
                if (now - lastWrite <= ttlMs)
                    return false;
                await rm(target, { recursive: true, force: true });
                logger?.debug(`im-weixin: cleaned expired media batch: ${entry.name}`);
                return true;
            }
            if (now - info.mtimeMs <= ttlMs)
                return false;
            await rm(target, { force: true });
            logger?.debug(`im-weixin: cleaned expired media file: ${entry.name}`);
            return true;
        }
        catch (err) {
            logger?.warn(`im-weixin: media cleanup failed for ${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }));
    return results.filter(Boolean).length;
}

/**
 * 启动媒体过期清理：启动时清理一次 + 定期清理（每 1 小时）。
 *
 * 用 ctx.effect 挂载定时器，插件卸载时自动 clearInterval。
 * ttlHours <= 0 时不启动（永不过期）。
 */
export function startMediaCleanup(ctx, ttlHours, logger) {
    if (!Number.isFinite(ttlHours) || ttlHours <= 0)
        return;
    logger.info(`im-weixin: media cleanup started (ttl=${ttlHours}h, interval=1h, root=${MEDIA_ROOT})`);
    const run = () => {
        void cleanupExpiredMedia(ttlHours, logger)
            .then((cleaned) => {
            if (cleaned > 0)
                logger.info(`im-weixin: cleaned ${cleaned} expired media entries`);
        })
            .catch((err) => {
            logger.warn(`im-weixin: media cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    };
    // 启动时立即清理一次（异步，不阻塞启动流程）
    run();
    ctx
        .effect(() => {
        const timer = setInterval(run, CLEANUP_INTERVAL_MS);
        return async () => { clearInterval(timer); };
    }, 'im-weixin.media-cleanup');
}
