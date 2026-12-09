/**
 * 出站路由器：把会话事件翻译成微信消息。
 *
 * 回合归属与投递目标委托给 TurnTracker（与提问/审批/发文件共享）；
 * 文本切分与媒体上传由 WeixinSender 完成。
 */
import { ARCHIVED_SESSION_NOTICE } from '../shared/session-notice.js';
import { OutboundBuffer } from './outbound-buffer.js';
import { formatToolResult } from './tool-presenter.js';
import { WeixinInputRegistry } from './input-origin.js';
import { TurnTracker } from './turn-tracker.js';
import { parseEvent, extractTurnError } from './events.js';

export { parseStreamFrame } from './events.js';

/** 不展示给用户的轮次错误码（底层传输/网络错误，对用户无意义，且常被重试兜住） */
const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);

class OutboundRouter {
    constructor(manager, sender, config, logger, tracker, toolsRegistry, deliverer) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.tracker = tracker;
        this.toolsRegistry = toolsRegistry;
        this.deliverer = deliverer;
        this.buffers = new Map();
        this.toolCalls = new Map();
        this.presentedFiles = new Map();
        this.presentedCalls = new Map();
        this.pendingText = new Map();
    }

    /** 事件分发入口 */
    route(session, raw) {
        const sessionId = session.header.id;
        if (raw.type === 'turn/start') {
            if (this.tracker.begin(sessionId, eventTurn(raw.data)))
                this.resetTurnState(sessionId);
            return;
        }
        if (raw.type === 'user/message') {
            this.tracker.note(sessionId, raw.data);
            return;
        }
        if (!this.tracker.isCurrent(sessionId, raw.type, eventTurn(raw.data)))
            return;
        const event = parseEvent(raw);
        if (event === undefined)
            return;
        const plan = this.tracker.planFor(sessionId);
        if (event.type === 'turn/end') {
            this.tracker.end(sessionId);
            this.finishTurn(sessionId, event, plan);
            return;
        }
        if (plan === undefined)
            return;
        const record = this.manager.findBySessionId(sessionId);
        switch (event.type) {
            case 'assistant/chunk':
                this.appendChunk(sessionId, plan, event.text);
                break;
            case 'assistant/message':
                this.onMessage(sessionId, plan, event);
                break;
            case 'tool/call':
                if (record !== undefined)
                    this.onToolCall(event);
                break;
            case 'tool/result':
                if (record !== undefined)
                    this.onToolResult(record, plan, event);
                break;
            case 'deliverables/presented':
                this.onPresented(sessionId, event);
                break;
        }
    }

    /** 实时流式帧入口：微信不能改写已发消息，直接忽略（outbound 走静态路径） */
    routeStreamFrame() {
        // no-op
    }

    /** 获取或创建会话 buffer 并追加增量 */
    appendChunk(sessionId, plan, text) {
        let buffer = this.buffers.get(sessionId);
        if (buffer === undefined) {
            buffer = new OutboundBuffer(plan.target, this.sender, this.config.textChunkLimit, this.logger);
            this.buffers.set(sessionId, buffer);
        }
        buffer.append(text);
    }

    resetTurnState(sessionId) {
        this.buffers.get(sessionId)?.cancel();
        this.buffers.delete(sessionId);
        this.presentedFiles.delete(sessionId);
        this.presentedCalls.delete(sessionId);
    }

    onMessage(sessionId, plan, event) {
        const buffer = this.buffers.get(sessionId);
        if (buffer !== undefined && buffer.text.trim()) {
            this.trackText(sessionId, buffer.flush());
            this.buffers.delete(sessionId);
            return;
        }
        const parts = [];
        for (const block of event.content) {
            if (block.type === 'text' && block.text)
                parts.push(block.text);
        }
        const fullText = parts.join('\n');
        if (!fullText.trim())
            return;
        this.trackText(sessionId, this.send(plan.target, fullText, 'assistant message'));
        this.buffers.delete(sessionId);
    }

    trackText(sessionId, task) {
        this.pendingText.set(sessionId, task.catch(() => {}));
    }

    onToolCall(event) {
        this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
    }

    onToolResult(record, plan, event) {
        const call = this.toolCalls.get(event.callId);
        this.toolCalls.delete(event.callId);
        if (call === undefined)
            return;
        if (event.error === undefined && !event.isError && !this.config.showToolResults)
            return;
        const text = formatToolResult(call.name, call.args, event.raw, this.toolsRegistry, record.agent);
        if (!text)
            return;
        void this.send(plan.target, text, 'tool result');
    }

    onPresented(sessionId, event) {
        if (this.config.sendFile?.sendPresentedFiles === false)
            return;
        let calls = this.presentedCalls.get(sessionId);
        if (calls === undefined) {
            calls = new Set();
            this.presentedCalls.set(sessionId, calls);
        }
        if (calls.has(event.callId))
            return;
        calls.add(event.callId);
        const files = this.presentedFiles.get(sessionId) ?? [];
        files.push(...event.files);
        this.presentedFiles.set(sessionId, files);
    }

    finishTurn(sessionId, event, plan) {
        const buffer = this.buffers.get(sessionId);
        let flushTask = Promise.resolve();
        if (buffer !== undefined) {
            if (buffer.text.trim())
                flushTask = buffer.flush();
            else
                buffer.cancel();
            this.buffers.delete(sessionId);
        }
        const files = this.presentedFiles.get(sessionId) ?? [];
        this.presentedFiles.delete(sessionId);
        this.presentedCalls.delete(sessionId);
        const pending = this.pendingText.get(sessionId) ?? Promise.resolve();
        this.pendingText.delete(sessionId);
        const failure = extractTurnError(event.reason);
        const archived = failure?.code === 'TURN_BLOCKED' && this.sessionArchived(sessionId);
        void (async () => {
            await Promise.all([flushTask, pending]);
            if (plan !== undefined && failure !== undefined && !SILENT_TURN_ERROR_CODES.has(failure.code))
                await this.send(plan.target, turnFailureNotice(failure, archived), 'turn end error');
            if (files.length > 0 && this.deliverer !== undefined && plan !== undefined)
                await this.deliverer.deliver(plan.target, files);
            this.logger.debug(`weixin: turn/end sessionId=${sessionId}`);
        })();
    }

    sessionArchived(sessionId) {
        return this.manager.isSessionArchived?.(sessionId) === true;
    }

    async send(target, text, tag) {
        try {
            await this.sender.sendMarkdown(target, text);
        }
        catch (err) {
            this.logger.error(`weixin: ${tag} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}

function eventTurn(data) {
    return Number.isSafeInteger(data.turn) ? data.turn : undefined;
}

/**
 * 回合失败的用户可见文案。
 * `blocked` 只有归档门禁这一条成因是确定的，其余仍按通用「被阻止」表述。
 */
function turnFailureNotice(failure, archived) {
    if (failure.code === 'TURN_BLOCKED') {
        return archived
            ? ARCHIVED_SESSION_NOTICE
            : '⚠️ 这一轮没有处理成功，请重新发一次。\n'
                + '如果一直这样，可以在 DSH 里看看这条对话的状态。';
    }
    return `⚠️ 本轮异常结束\n${failure.code}: ${failure.message}`;
}

/** 按配置组装回合跟踪器（入站登记表需与 handleInbound 共享同一实例） */
export function createTurnTracker(manager, config, logger, inputs = new WeixinInputRegistry()) {
    return new TurnTracker(manager, inputs, { externalTurns: config.proactiveDelivery?.externalTurns ?? 'c2c' }, logger);
}

/**
 * 创建出站事件处理器。
 *
 * 返回 durable 事件入口，注册到 `ctx.on('session/event', ..., {global:true})`。
 */
export function createOutboundHandler(manager, sender, config, logger, toolsRegistry, deliverer, tracker) {
    const turns = tracker ?? createTurnTracker(manager, config, logger);
    const router = new OutboundRouter(manager, sender, config, logger, turns, toolsRegistry, deliverer);
    return {
        routeSessionEvent: (session, event) => router.route(session, event),
        routeStreamFrame: () => {},
    };
}
