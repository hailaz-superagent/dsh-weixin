/**
 * 微信入站 —— 把一条 iLink `getupdates` 消息变成 DSH 的一轮用户输入。
 *
 * 流程：下载媒体（CDN 链接会过期）→ 组装 agentBody → 取/建会话 →
 * 登记 DSH 消息 id → followup / steer。
 *
 * 与 QQ 版的差异：
 * - 只有单聊，没有群历史、@ 门控与引用附件中间件；引用块与媒体都由
 *   `WeixinInbound` 自带（见 SPEC 第 2 节），媒体下载交给 protocol/media.js。
 * - 会话键是微信用户 id；会话创建失败时用 `manager.sendNotice` 回一句，
 *   没有投递通道就只记日志（bootstrap 负责注入 sendNotice）。
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { prepareWeixinMedia } from '../protocol/media.js';
import { MEDIA_ROOT } from '../media/media-cleaner.js';
import { classifySessionError } from '../session/errors.js';
import { ARCHIVED_SESSION_NOTICE, SESSION_BUSY_NOTICE } from '../shared/session-notice.js';

/**
 * 一条消息的媒体下载总预算：CDN 自有 30s/文件超时，这里兜住「很多附件」的
 * 极端情况，避免入站处理长时间挂在下载上。
 */
const MEDIA_BUDGET_MS = 120_000;

/** 模型可见图片附件的兜底上限（宿主 attachments 提供 imageLimits 时以宿主为准） */
const FALLBACK_MAX_IMAGES = 4;
const FALLBACK_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const MAX_LOG_BODY = 200;

// ── 主处理函数 ──

/**
 * 入站失败时的用户可见提示。
 *
 * 归档与占用都要说清「消息没有处理」并给出下一步；其余失败原因未知，
 * 只说没成功、请重发，不把内部错误文本抛给用户。
 */
export function sessionFailureReply(err) {
    switch (classifySessionError(err)) {
        case 'session-archived':
            return ARCHIVED_SESSION_NOTICE;
        case 'session-busy':
            return SESSION_BUSY_NOTICE;
        default:
            return '⚠️ 这条消息没有处理成功，请稍后再发一次。\n'
                + '如果一直这样，可以在 DSH 里看看服务是否正常。';
    }
}

/**
 * 处理一条微信入站消息。
 *
 * @param {object} inbound 见 SPEC 第 2 节 `WeixinInbound`
 * @param {object} manager  SessionManager（`getOrCreate(userId, replyTarget)`）
 * @param {object} config   插件配置（lib/config.js）
 * @param {object} logger   cordis logger
 * @param {{register(id:string):void}} inputs 入站登记表（WeixinInputRegistry）
 * @param {object} [tools]  保留参数：宿主 tools 服务（当前入站不使用）
 */
export async function handleInbound(inbound, manager, config, logger, inputs, tools) {
    void tools;
    if (!inbound || typeof inbound !== 'object')
        return;
    // 机器人自己的消息（message_type=2）不该回到 agent；轮询层也会滤，
    // 这里再挡一次，避免 message-mapper 之外的回放路径自激。
    if (inbound.messageType === 2)
        return;
    const userId = String(inbound.fromUserId ?? '').trim();
    if (!userId) {
        logger.warn('weixin inbound skipped: message has no from_user_id');
        return;
    }
    const replyTarget = { userId };
    const prepared = await prepareMedia(inbound, config, logger);

    const agentBody = assembleAgentBody(inbound, prepared);
    if (!agentBody) {
        logger.debug?.(`weixin inbound skipped: empty message (msgId=${inbound.msgId ?? '?'})`);
        return;
    }
    logger.info(`Processing weixin inbound: userId=${userId} msgId=${inbound.msgId ?? '?'} body="${agentBody.slice(0, MAX_LOG_BODY)}"`);

    // ── 获取或创建会话 ──
    let record;
    try {
        record = await manager.getOrCreate(userId, replyTarget);
        // 首条消息给会话命名（只在没有标题时写一次），/list 才有可读的名字
        if (inbound.text)
            manager.noteSessionTitle?.(userId, inbound.text);
    }
    catch (err) {
        logger.error(`weixin: ERROR creating session: ${err instanceof Error ? err.message : String(err)}`);
        await notifySessionFailure(manager, userId, err, logger);
        return;
    }

    // ── 构建 UserMessage → followup / steer ──
    // 图片除了正文里的本地路径，再尽量作为模型可见附件挂上；
    // 附件不可用/失败时只给路径，绝不因此丢消息。
    const imageBlocks = await attachImages(manager, prepared.images, config, logger);
    const content = [{ type: 'text', text: agentBody }, ...imageBlocks];
    const message = createUserMessage({
        content,
        source: { kind: 'user' },
    });
    // 宿主保证 Message.id 跨表示边界不变：登记本插件的入站消息，
    // 出站据此认领回合归属（TurnTracker → planFor）。
    inputs.register(String(message.id));

    // 插话模式且任务运行中 → steer 补充到当前任务；否则 followup 开新任务
    const interject = config.messageHandlingMode === 'interrupt' && record?.agent?.status === 'running';
    if (interject) {
        record.agent.steer(message);
        logger.info(`→ steer sent: userId=${userId}`);
        return; // fire-and-forget：宿主在下一步边界消费
    }
    record.agent.followup(message);
    logger.info(`→ followup sent: userId=${userId}`);
    // 等待 turn 收敛：排队模式下 pipeline 按 userId 串行的语义就建立在这个 await 上
    try {
        await record.agent.whenIdle();
    }
    catch (err) {
        logger.warn(`whenIdle rejected: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/**
 * 会话创建失败的兜底提示。
 *
 * 同一会话同一种原因连续失败时只提示一次（`manager.shouldNotifyFailure`）：
 * 用户刚收到过同样的说明，再刷几条只会淹没有效信息（日志仍逐条记录）。
 */
async function notifySessionFailure(manager, userId, err, logger) {
    const kind = classifySessionError(err);
    if (!shouldNotifyFailure(manager, userId, kind)) {
        logger.info(`weixin: failure notice suppressed (repeated ${kind}): userId=${userId}`);
        return;
    }
    const text = sessionFailureReply(err);
    if (typeof manager.sendNotice !== 'function') {
        logger.error(`weixin: no notice channel, failure reply not delivered: ${text.split('\n')[0]}`);
        return;
    }
    try {
        await manager.sendNotice(userId, text);
    }
    catch (sendErr) {
        logger.error(`weixin: fallback reply failed: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`);
    }
}

/** 失败提示去重（`shouldNotifyFailure(userId, kind)`；实现缺失时按「应提示」处理） */
function shouldNotifyFailure(manager, userId, kind) {
    if (typeof manager.shouldNotifyFailure !== 'function')
        return true;
    return manager.shouldNotifyFailure(userId, kind) !== false;
}

// ══════════════════════════════════════════════════════════════
// 媒体准备
// ══════════════════════════════════════════════════════════════

/**
 * 下载当前消息与引用消息里的媒体，并把下载结果回填到各自的文本里。
 *
 * `prepareWeixinMedia` 只回填 `ref.marker`（`[图片 <绝对路径>]` /
 * `[文件不可用]`…），不改文本；入站文本里的原始 marker 才是占位符，
 * 所以先记下「原 marker → 新 marker」，再按消息顺序替换。
 *
 * 每条媒体单独一条映射（保留重复 marker 的顺序），不能按 marker 字符串去重：
 * message-mapper 给同一条消息里的多张图片都用 `[图片]`。
 *
 * @returns {{currentMarkers: Array<{old:string,new:string}>,
 *            quoteMarkers: Array<{old:string,new:string}>,
 *            images: object[], stored: object[]}}
 */
async function prepareMedia(inbound, config, logger) {
    const current = Array.isArray(inbound.media) ? inbound.media : [];
    const quoted = Array.isArray(inbound.quote?.media) ? inbound.quote.media : [];
    const enabled = config.media?.enabled !== false;
    const result = {
        currentMarkers: [],
        quoteMarkers: [],
        images: [],
        stored: [],
    };
    if (current.length === 0 && quoted.length === 0)
        return result;
    // 富媒体关闭：不下载，只把原始 marker（`[图片] img_weixin_0` 这类带内部 key 的
    // 形态）降级成类型标签，免得模型把内部 key 当成用户说的话。
    if (!enabled) {
        for (const ref of current) {
            const marker = plainMarker(ref);
            if (marker !== undefined)
                result.currentMarkers.push({ old: ref.marker, new: marker });
        }
        for (const ref of quoted) {
            const marker = plainMarker(ref);
            if (marker !== undefined)
                result.quoteMarkers.push({ old: ref.marker, new: marker });
        }
        return result;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('media preparation timed out')), MEDIA_BUDGET_MS);
    try {
        const groups = [
            { refs: current, prefix: '', markers: result.currentMarkers, quote: false },
            { refs: quoted, prefix: 'q_', markers: result.quoteMarkers, quote: true },
        ];
        for (const group of groups) {
            if (group.refs.length === 0)
                continue;
            // 引用媒体与当前媒体共享落盘目录：给引用键加前缀，避免同名文件互相覆盖。
            const copies = group.refs.map(ref => (group.prefix
                ? { ...ref, key: `${group.prefix}${ref.key}` }
                : { ...ref }));
            const originals = group.refs.map((ref, index) => ({ old: ref.marker, copy: copies[index] }));
            const downloaded = await prepareWeixinMedia(copies, {
                root: MEDIA_ROOT,
                messageId: inbound.msgId,
                signal: controller.signal,
                logger,
            });
            for (const { old, copy } of originals) {
                if (typeof old !== 'string' || typeof copy.marker !== 'string')
                    continue;
                if (copy.marker !== old)
                    group.markers.push({ old, new: copy.marker });
            }
            if (group.quote) {
                // 引用里的图片同样只留路径，不挂模型可见附件（用户问的是当前消息）
                continue;
            }
            result.images.push(...downloaded.images);
            result.stored.push(...downloaded.stored);
        }
    }
    catch (err) {
        logger.warn(`weixin: media preparation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    finally {
        clearTimeout(timer);
    }
    return result;
}

/** 富媒体关闭时的降级标签 */
function plainMarker(ref) {
    if (typeof ref?.marker !== 'string')
        return undefined;
    switch (ref.kind) {
        case 'image': return '[图片]';
        case 'video': return '[视频]';
        case 'file': return ref.name ? `[文件 ${ref.name}]` : '[文件]';
        default: return undefined;
    }
}

// ══════════════════════════════════════════════════════════════
// agentBody 组装：引用块 → 用户文本 → 媒体标记/本地路径
// ══════════════════════════════════════════════════════════════

/**
 * 组装 agentBody；空消息（无文本、无媒体、无引用）返回 undefined。
 */
function assembleAgentBody(inbound, prepared) {
    const user = applyMarkers(inbound.text, prepared.currentMarkers);
    const quote = assembleQuote(inbound.quote, prepared.quoteMarkers);
    const parts = [];
    if (quote)
        parts.push(quote);
    const body = [];
    if (user.text.trim())
        body.push(user.text.trim());
    // 文本里没有占位符的媒体（例如引用附件，或 bootstrap 只填了 media 数组）按顺序补在文本后
    body.push(...user.missing);
    if (body.length > 0)
        parts.push(body.join('\n'));
    const agentBody = parts.join('\n').trim();
    return agentBody || undefined;
}

/**
 * 引用块：`[引用消息开始] … [引用消息结束] / [当前消息]`。
 *
 * 引用的正文与媒体都来自 `inbound.quote`；`inbound.text` 里若已带
 * `[引用] …` 行也不会重复——那种形态下 inbound.quote 通常为空。
 */
function assembleQuote(quote, markers) {
    if (!quote)
        return '';
    const body = applyMarkers(quote.text, markers);
    const title = typeof quote.title === 'string' ? quote.title.trim() : '';
    const lines = [];
    if (title)
        lines.push(title);
    if (body.text.trim())
        lines.push(body.text.trim());
    lines.push(...body.missing);
    if (lines.length === 0)
        return '';
    return ['[引用消息开始]', ...lines, '[引用消息结束]', '[当前消息]'].join('\n');
}

/**
 * 把文本里的原始 marker 换成下载后的形态（带本地绝对路径或「不可用」）。
 *
 * 按顺序逐条扫描：同一条消息里多张图片的原始 marker 都是 `[图片]`，
 * 用「从上次位置继续找」而不是全局替换，才能把路径按图文顺序一一对上。
 *
 * @returns {{text: string, missing: string[]}} missing 是文本里没出现的 marker，
 *   由调用方按消息顺序补在文本末尾，保证媒体信息不会丢。
 */
function applyMarkers(text, markers) {
    const source = typeof text === 'string' ? text : '';
    const missing = [];
    let output = '';
    let cursor = 0;
    for (const { old: oldMarker, new: replacement } of markers) {
        const at = oldMarker ? source.indexOf(oldMarker, cursor) : -1;
        if (at === -1) {
            missing.push(replacement);
            continue;
        }
        output += source.slice(cursor, at) + replacement;
        cursor = at + oldMarker.length;
    }
    output += source.slice(cursor);
    return { text: output, missing };
}

// ══════════════════════════════════════════════════════════════
// 可选增强：把图片作为模型可见附件
// ══════════════════════════════════════════════════════════════

/**
 * 尝试把已落盘的图片挂成模型可见附件（`ImageBlock`）。
 *
 * 这是可选增强：任何一步不可用都返回空数组，正文里的本地路径照旧可用。
 * 只有在能静态判定「配置的模型声明了 image 输入」时才挂——纯文本模型收到
 * image block 会让整轮失败，比看不到图严重得多。宿主默认路由（配置里没写
 * provider/model）无法在此判定，因此一律只给路径，由模型用
 * `weixin_describe_image` 主动看图。
 */
async function attachImages(manager, images, config, logger) {
    if (!Array.isArray(images) || images.length === 0)
        return [];
    const provider = typeof config.provider === 'string' ? config.provider.trim() : '';
    const model = typeof config.model === 'string' ? config.model.trim() : '';
    if (!provider || !model)
        return [];
    let ctx;
    try {
        ctx = manager.ctx;
    }
    catch {
        return [];
    }
    const attachments = ctx?.get?.('attachments');
    const llm = ctx?.get?.('llm');
    if (typeof attachments?.saveImage !== 'function' || typeof llm?.resolveModelInfo !== 'function')
        return [];
    try {
        const info = await llm.resolveModelInfo(provider, model);
        if (!Array.isArray(info?.inputModalities) || !info.inputModalities.includes('image'))
            return [];
        const limits = attachments.imageLimits;
        const maxImages = Math.max(1, Math.min(images.length, limits?.maxImagesPerMessage ?? FALLBACK_MAX_IMAGES));
        const maxBytes = Math.min(limits?.maxImageBytes ?? FALLBACK_MAX_IMAGE_BYTES,
            limits?.maxMessageImageBytes ?? FALLBACK_MAX_IMAGE_BYTES);
        const blocks = [];
        let total = 0;
        for (const image of images.slice(0, maxImages)) {
            if (image.size <= 0 || image.size > maxBytes || total + image.size > maxBytes)
                continue;
            const data = new Uint8Array(await readFile(image.file));
            const ref = await attachments.saveImage({
                data,
                mediaType: image.mediaType,
                name: image.name ?? basename(image.file),
            });
            total += data.length;
            blocks.push({ type: 'image', attachment: ref });
        }
        return blocks;
    }
    catch (err) {
        logger.warn(`weixin: image attachment unavailable, falling back to local paths: ${err instanceof Error ? err.message : String(err)}`);
        return [];
    }
}
