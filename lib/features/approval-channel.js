/**
 * 审批通道：把宿主的 `approval/request` 变成微信文本审批。
 *
 * 注册/注销方式与 qqbot 完全一致（`approval/request` waterfall，`{global:true,
 * prepend:true}`）：approval/request 按 agent 作用域派发，根作用域监听不带
 * global 会被过滤掉；prepend 让本通道先于其他 answerer 收到请求。
 *
 * 与 qqbot 的差异：没有按钮/keyboard，改成「回复 1 允许 / 2 拒绝（也认 y/n）」；
 * 用户的回复由 gateway 管线交给 `tryConsume` 判定并 settle pending。
 *
 * 投递目标由 `TurnTracker.planFor(sessionId)` 给出 `{userId}`；拿不到 plan 就
 * 交给链上其他 answerer（Web/TUI），不抛错打断回合。
 */
import { buildApprovalText, APPROVAL_HINT, formatApprovalAck } from './approval-renderer.js';
import { recordBySessionId, sessionKeyOf } from '../commands/manager-bridge.js';
import { isCommandLine } from '../shared/command-protocol.js';

const COMMAND_CLIP = 500;

/** 同意/拒绝关键词（大小写、全角空格、中英文标点都在 normalize 里归一） */
const ALLOW_WORDS = new Set(['y', 'yes', 'ok', '1', '同意', '允许', '允许一次', '可以', '好', '是']);
const DENY_WORDS = new Set(['n', 'no', '2', '拒绝', '不同意', '不行', '否', '不要']);

/**
 * 从 session log 按 callId 找回被 gate 的命令（审批请求本身不重复携带 arguments）。
 * 对齐 TUI/web 的 `commandOf` 语义。
 */
function commandOf(req) {
    if (req.callId === undefined)
        return undefined;
    // 审批请求可能来自没有 live session 的上下文（例如跨进程/投影后的 Agent），
    // 此时只是拿不到命令原文，不能因此让整个审批失败。
    const events = req.agent.session?.snapshotEvents?.();
    if (!Array.isArray(events))
        return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (!event || event.type !== 'tool/call')
            continue;
        const data = event.data;
        if (String(data?.callId) !== String(req.callId))
            continue;
        const raw = data?.arguments;
        if (typeof raw !== 'string')
            return undefined;
        try {
            const parsed = JSON.parse(raw);
            if (parsed !== null && typeof parsed === 'object' && 'command' in parsed) {
                const command = parsed.command;
                if (typeof command === 'string')
                    return command;
            }
        }
        catch {
            // 非 JSON，回退到原始字符串
        }
        return raw.length <= COMMAND_CLIP ? raw : `${raw.slice(0, COMMAND_CLIP)}…`;
    }
    return undefined;
}

/** 归一化用户回复：去空白/标点、小写、全角转半角数字 */
function normalizeAnswer(text) {
    return String(text ?? '')
        .trim()
        .toLowerCase()
        .replace(/[\s\u3000]+/g, '')
        .replace(/[。．.,，!！?？:：;；、]+/g, '')
        .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/** 解析审批回复 → outcome；不是有效答复返回 undefined */
export function parseApprovalAnswer(text) {
    const normalized = normalizeAnswer(text);
    if (!normalized)
        return undefined;
    if (ALLOW_WORDS.has(normalized))
        return 'allowed-once';
    if (DENY_WORDS.has(normalized))
        return 'rejected';
    return undefined;
}

/** 把任意目标形状归一成微信的 `{userId}`；不合法返回 undefined */
function weixinTarget(target) {
    const userId = target?.userId ?? target?.targetId;
    if (typeof userId !== 'string' || !userId.trim())
        return undefined;
    return { userId: userId.trim() };
}

export class ApprovalChannel {
    pending = new Map();

    offListen;

    /**
     * @param {object} manager  SessionManager（findBySessionId / keyOf）
     * @param {object} sender   WeixinSender（sendText）
     * @param {object} config   插件配置
     * @param {object} logger   cordis logger
     * @param {object} tracker  TurnTracker（planFor(sessionId)）
     */
    constructor(manager, sender, config, logger, tracker) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.tracker = tracker;
    }

    /**
     * 注册 approval/request waterfall answerer。
     *
     * 不探测 approval 服务是否已挂载：它是 optional peer，挂载时机可能晚于本插件
     * 的 apply，一次性探测失败会让通道永久失效；监听事件本身不依赖服务存在。
     *
     * @returns {() => void} disposer（重复调用安全）
     */
    install(ctx) {
        const off = ctx.on('approval/request', (request, next) => {
            return this.route(request, next);
        }, { global: true, prepend: true });
        this.offListen = typeof off === 'function' ? off : () => off?.dispose?.();
        this.logger.info('im-weixin: 微信审批通道已注册');
        return this.offListen;
    }

    uninstall() {
        this.offListen?.();
        this.offListen = undefined;
        for (const [, entry] of this.pending) {
            this.removeAbort(entry);
            entry.resolve('cancelled');
        }
        this.pending.clear();
    }

    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */
    cancelPending(key) {
        const entry = this.pending.get(key);
        if (!entry)
            return;
        this.pending.delete(key);
        this.removeAbort(entry);
        entry.resolve('cancelled');
    }

    /**
     * 入站文本判定：该用户有待批审批时，把这条文本当决策消费掉。
     *
     * gateway/pipeline.js 在普通消息进入 agent 之前调用：
     *   `if (await approvalChannel.tryConsume(userId, text)) return;`
     * - 认出 y/n/1/2/同意/拒绝 → settle 审批并回执，返回 true；
     * - 认不出 → 回一句提示、保持待批（不把用户的普通聊天吞掉又无能为力），
     *   仍返回 true，避免这条消息在审批未决时进入 agent 造成两个回合交错。
     *
     * @returns {Promise<boolean>} 是否已消费这条消息
     */
    async tryConsume(userId, text) {
        const id = String(userId ?? '').trim();
        if (!id)
            return false;
        const key = sessionKeyOf(this.manager, id);
        const entry = this.pending.get(key);
        if (!entry)
            return false;
        const trimmed = String(text ?? '').trim();
        if (!trimmed)
            return false;
        // 斜杠命令优先（如 /stop 取消本轮），与 qqbot 的中间件顺序一致
        if (isCommandLine(trimmed))
            return false;
        const outcome = parseApprovalAnswer(trimmed);
        if (!outcome) {
            await this.sender.sendText(entry.target, APPROVAL_HINT).catch(() => { });
            return true;
        }
        this.pending.delete(key);
        this.removeAbort(entry);
        this.logger.info(`im-weixin: 用户在微信给出审批结论 key=${key} outcome=${outcome}`);
        entry.resolve(outcome);
        await this.sender.sendText(entry.target, formatApprovalAck(outcome)).catch(() => { });
        return true;
    }

    /** waterfall 路由：只处理本插件的会话，其余交给链上其他 answerer */
    async route(request, next) {
        const sessionId = request?.agent?.id;
        const record = sessionId ? recordBySessionId(this.manager, sessionId) : undefined;
        if (!record)
            return next();
        const target = this.resolveTarget(sessionId);
        if (!target) {
            this.logger.info(`im-weixin: 审批不投递到微信（无投递 plan）sessionId=${sessionId}`);
            return next();
        }
        return this.park(target, request);
    }

    /** 走微信通道：发审批消息 + 挂起 Promise，等待用户决策 */
    async park(target, request) {
        const key = sessionKeyOf(this.manager, target.userId);
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
        if (request.signal?.aborted)
            return 'cancelled';
        // 同一用户已有待批（理论上不会并发，阻塞在第一个审批上）→ 旧请求按取消处理
        this.cancelPending(key);
        const command = commandOf(request);
        try {
            await this.sender.sendText(target, buildApprovalText(request, command));
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.error(`im-weixin: 审批发送失败 key=${key}: ${msg}`);
            return 'unavailable'; // 无法呈现审批，fail-closed
        }
        return new Promise((resolve) => {
            const entry = { target, request, resolve };
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(key) !== entry)
                        return;
                    this.pending.delete(key);
                    resolve('cancelled');
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            this.pending.set(key, entry);
            this.logger.info(`im-weixin: 审批已发到微信，等待回复 key=${key}`);
        });
    }

    /**
     * 本回合的投递目标。
     * 注入 TurnTracker 时只认 planFor（拿不到 plan 就丢弃本通道）；
     * 未注入（单测/旧装配）时退回会话 replyTarget，保持可测性。
     */
    resolveTarget(sessionId) {
        if (typeof this.tracker?.planFor !== 'function')
            return weixinTarget(this.manager?.findBySessionId?.(sessionId)?.replyTarget);
        const plan = this.tracker.planFor(sessionId);
        if (plan === undefined || plan === null)
            return undefined;
        return weixinTarget(plan.target ?? plan);
    }

    removeAbort(entry) {
        if (entry.onAbort && entry.request.signal) {
            entry.request.signal.removeEventListener('abort', entry.onAbort);
        }
    }
}
