/**
 * 分块发送 markdown（长内容自动切分）。
 *
 * 切分本身由 WeixinSender 内部完成（按 config.textChunkLimit 调
 * `splitWeixinText`），这里只负责取发送器与投递目标：
 * 命令层只拿到 cmdCtx，不知道 sender 挂在哪个字段上（新网关用 `sender`，
 * 旧 SDK 上下文用 `bot`），两种都兼容。
 *
 * @param cmdCtx `{ sender|bot, replyTarget: {userId} }`
 * @param content markdown 文本
 */
export async function sendMarkdownChunked(cmdCtx, content) {
    const sender = cmdCtx.sender ?? cmdCtx.bot;
    if (!sender || typeof sender.sendMarkdown !== 'function')
        return;
    const replyTarget = cmdCtx.replyTarget;
    await sender.sendMarkdown(replyTarget, content);
}
