/**
 * 微信发送器 —— 把「回复文本」翻译成 iLink 的发送序列。
 *
 * - 文本：去 Markdown → 按 textChunkLimit 切分 → 逐条 sendmessage（带 context_token）
 * - 媒体：回复里用 Markdown 图片/链接或 `MEDIA:` 指明的本地文件，先上传 CDN 再发 item
 * - 超长代码块：超过阈值的围栏代码块改发文件，正文只留一行说明
 * - 引用缓存：出站消息 id 记进进程内缓存，用户引用它时能还原正文
 *
 * 微信没有「编辑已发消息」的接口，因此不提供流式改写：`openStream` 恒为
 * undefined，上层 OutboundBuffer 自动走静态发送路径。
 */
import { extractWeixinMedia, mediaItem, outboundMediaType, readOutboundMedia } from './protocol/outbound-media.js';
import { plainWeixinText, splitWeixinText } from './protocol/text.js';
import { rememberQuote } from './protocol/quotes.js';
import { extractCodeBlocks } from './protocol/code-blocks.js';

export class WeixinSender {
    constructor(options) {
        this.client = options.client;
        this.store = options.store;
        this.account = options.account;
        this.limit = options.textChunkLimit ?? 2_000;
        this.logger = options.logger ?? console;
    }

    /** 会话目标 → { userId } */
    userIdOf(target) {
        return target?.userId ?? target?.targetId;
    }

    contextTokenOf(userId) {
        return this.store.contextToken(userId);
    }

    /**
     * 发送一段回复（可含本地媒体引用）。
     * @param {{userId: string}} target
     * @param {string} text
     * @param {{sourceMessageId?: string}} [opts]
     */
    async sendMarkdown(target, text, opts = {}) {
        const userId = this.userIdOf(target);
        if (!userId)
            return;
        const parts = extractWeixinMedia(text ?? '');
        // 超长代码块先抽成文件：正文里只留一行「已作为文件发送」，避免切成碎片
        const blocks = extractCodeBlocks(parts.text);
        const caption = plainWeixinText(blocks.text).trim();
        const chunks = caption ? splitWeixinText(caption, this.limit) : [];
        let index = 0;
        for (const chunk of chunks) {
            await this.sendTextChunk(userId, chunk, opts);
            index += 1;
        }
        for (const block of blocks.files) {
            try {
                await this.sendFileBuffer(userId, block.name, Buffer.from(block.content, 'utf8'), opts);
            }
            catch (error) {
                this.logger.error(`weixin: send code file failed: ${error instanceof Error ? error.message : String(error)}`);
                await this.sendTextChunk(userId, `（${block.name} 发送失败，代码在原会话里可查看）`, opts).catch(() => { });
            }
        }
        for (const media of parts.media) {
            try {
                const data = readOutboundMedia(media);
                const upload = await this.client.uploadMedia({
                    data,
                    to: userId,
                    mediaType: outboundMediaType(media.kind),
                    filename: media.name,
                    signal: opts.signal,
                });
                const sent = await this.client.sendItem({
                    to: userId,
                    item: mediaItem(media, upload),
                    contextToken: this.contextTokenOf(userId),
                    clientId: opts.sourceMessageId ? `${opts.sourceMessageId}:${index++}` : undefined,
                    signal: opts.signal,
                });
                if (sent)
                    rememberQuote(this.account, userId, sent, media.kind === 'image' ? '[图片]' : `[${media.kind}] ${media.name}`);
            }
            catch (error) {
                this.logger.error(`weixin: send media failed: ${error instanceof Error ? error.message : String(error)}`);
                await this.sendTextChunk(userId, `（${media.name} 发送失败，文件留在服务器上）`, opts).catch(() => { });
            }
        }
    }

    /** 发一个内存里的文件（代码块转存等场景）；不走路径白名单，内容由调用方负责 */
    async sendFileBuffer(userId, name, buffer, opts = {}) {
        const upload = await this.client.uploadMedia({
            data: buffer,
            to: userId,
            mediaType: 3,
            filename: name,
            signal: opts.signal,
        });
        const sent = await this.client.sendItem({
            to: userId,
            item: mediaItem({ kind: 'file', name, file: '' }, upload),
            contextToken: this.contextTokenOf(userId),
            signal: opts.signal,
        });
        if (sent)
            rememberQuote(this.account, userId, sent, `[文件] ${name}`);
    }

    /** 纯文本发送（不解析媒体引用，用于提示语/命令回执） */
    async sendText(target, text, opts = {}) {
        const userId = this.userIdOf(target ?? {});
        if (!userId || !text)
            return;
        for (const chunk of splitWeixinText(plainWeixinText(String(text)).trim(), this.limit))
            await this.sendTextChunk(userId, chunk, opts);
    }

    async sendTextChunk(userId, text, opts) {
        const sent = await this.client.sendText({
            to: userId,
            text,
            contextToken: this.contextTokenOf(userId),
            clientId: opts.sourceMessageId ? `${opts.sourceMessageId}:${text.length}` : undefined,
            signal: opts.signal,
        });
        if (sent)
            rememberQuote(this.account, userId, sent, text);
        return sent;
    }

    /** 微信无流式改写能力：恒返回 undefined，让上层走静态发送 */
    openStream() {
        return undefined;
    }
}

/** 媒体发送器（附件工具与交付物投递共用） */
export class WeixinMediaSender {
    constructor(options) {
        this.client = options.client;
        this.store = options.store;
        this.logger = options.logger ?? console;
    }

    async send(target, media) {
        const userId = target?.userId ?? target?.targetId;
        if (!userId)
            return false;
        const data = readOutboundMedia(media);
        const upload = await this.client.uploadMedia({
            data,
            to: userId,
            mediaType: outboundMediaType(media.kind),
            filename: media.name,
            signal: target?.signal,
        });
        await this.client.sendItem({
            to: userId,
            item: mediaItem(media, upload),
            contextToken: this.store.contextToken(userId),
            signal: target?.signal,
        });
        return true;
    }
}
