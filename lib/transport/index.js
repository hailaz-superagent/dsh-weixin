/**
 * 传输层
 *
 * 协议对接：微信入站 / 出站 / 文本切分。
 */
export { handleInbound } from './inbound.js';
export { createOutboundHandler, createTurnTracker } from './outbound.js';
export { TurnTracker } from './turn-tracker.js';
export { WeixinInputRegistry, inputOriginTtlMs } from './input-origin.js';
export { OutboundBuffer } from './outbound-buffer.js';
export { chunkMarkdownText } from './chunker.js';
export { toInbound, renderQuote } from './message-mapper.js';
