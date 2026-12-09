/**
 * 出站缓冲：累积一次 assistant 回复的文本，回合末统一发送。
 *
 * 微信没有「编辑已发消息」的接口，因此没有流式改写路径：bufffer 只累积，
 * flush 时按 textChunkLimit 切分逐条发送。
 */
import { chunkMarkdownText } from './chunker.js';

export class OutboundBuffer {
    constructor(target, sender, limit, logger) {
        this.target = target;
        this.sender = sender;
        this.limit = limit;
        this.logger = logger ?? console;
        this.buffer = '';
        this.flushing = false;
    }

    /** 追加文本增量 */
    append(text) {
        this.buffer += text;
    }

    /** 获取当前累积文本 */
    get text() {
        return this.buffer;
    }

    /** 重置累积文本（LLM 重试的新 attempt） */
    reset() {
        this.buffer = '';
    }

    /** 发送所有累积文本 */
    async flush() {
        if (this.flushing || !this.buffer.trim())
            return;
        this.flushing = true;
        try {
            const chunks = chunkMarkdownText(this.buffer, this.limit);
            for (const chunk of chunks)
                await this.sender.sendMarkdown(this.target, chunk);
        }
        catch (err) {
            this.logger.error(`weixin: flush failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        finally {
            this.buffer = '';
            this.flushing = false;
        }
    }

    /** 取消（异常/丢弃），清空缓冲 */
    cancel() {
        this.buffer = '';
    }
}
