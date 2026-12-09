/**
 * 回合跟踪：把「一个会话的一次 turn」映射成「发给哪个微信用户」。
 *
 * 入站登记表（WeixinInputRegistry）说明某条 user/message 是不是本插件送进去的；
 * 主动回合（桌面续聊、定时任务）需要按策略决定要不要推到微信。
 */
import { classifyTurnInput, createTurnState, deliveryMode, noteTurnInput } from './turn-origin.js';

export class TurnTracker {
    constructor(manager, inputs, options, logger) {
        this.manager = manager;
        this.inputs = inputs;
        this.options = options;
        this.logger = logger;
        this.turns = new Map();
    }

    /**
     * turn/start：开启新回合。
     * @returns true 表示确实换了一轮（调用方据此清理上一轮的出站状态）
     */
    begin(sessionId, turn) {
        if (turn === undefined)
            return false;
        const current = this.turns.get(sessionId);
        if (current?.state.turn === turn)
            return false;
        if (this.addressOf(sessionId) === undefined)
            return false;
        if (current !== undefined)
            this.release(current);
        this.turns.set(sessionId, { state: createTurnState(turn), inputs: new Set() });
        return true;
    }

    /** user/message：按这一条消息归类，不发送 */
    note(sessionId, data) {
        const tracked = this.turns.get(sessionId);
        if (tracked === undefined)
            return;
        const { messageId, source } = readUserMessage(data);
        const owned = this.inputs.has(messageId);
        if (owned && messageId !== undefined)
            tracked.inputs.add(messageId);
        const before = deliveryMode(tracked.state);
        noteTurnInput(tracked.state, classifyTurnInput(source, owned));
        if (before === 'proactive' || deliveryMode(tracked.state) !== 'proactive')
            return;
        const plan = this.planFor(sessionId);
        if (plan === undefined) {
            this.logger.info(`weixin: turn not delivered (externalTurns=${this.options.externalTurns}): sessionId=${sessionId}`);
            return;
        }
        this.logger.info(`weixin: turn will be pushed proactively: sessionId=${sessionId} userId=${plan.target.userId}`);
    }

    /**
     * 事件是否属于当前回合。
     * - 没有回合状态时放行，兼容不带 turn 的旧事件；
     * - turn/end 没有回合号也算没对上，避免迟到的结束清掉新一轮。
     */
    isCurrent(sessionId, type, turn) {
        const tracked = this.turns.get(sessionId);
        if (tracked === undefined)
            return true;
        if (type === 'turn/end')
            return turn === tracked.state.turn;
        return turn === undefined || turn === tracked.state.turn;
    }

    /** turn/end：结束回合并释放本回合认领的入站登记 */
    end(sessionId) {
        const tracked = this.turns.get(sessionId);
        if (tracked === undefined)
            return;
        this.turns.delete(sessionId);
        this.release(tracked);
    }

    /**
     * 本回合怎么发。
     * - 不是微信会话 → undefined；
     * - 无回合状态或被动回合 → 沿用会话的 replyTarget；
     * - 主动回合 → 地址 + forceProactive；external 回合按策略可能不投递。
     */
    planFor(sessionId) {
        const base = this.addressOf(sessionId);
        if (base === undefined)
            return undefined;
        const tracked = this.turns.get(sessionId);
        if (tracked === undefined || deliveryMode(tracked.state) === 'passive')
            return { target: base, proactive: false };
        if (tracked.state.origin === 'external' && !this.allowsExternal(base))
            return undefined;
        return { target: { ...base, forceProactive: true }, proactive: true };
    }

    targetFor(sessionId) {
        return this.planFor(sessionId)?.target;
    }

    /** 当前跟踪中的回合数（可观测性/测试用） */
    get activeTurns() {
        return this.turns.size;
    }

    allowsExternal(target) {
        const policy = this.options.externalTurns;
        if (policy === 'all')
            return true;
        if (policy === 'c2c')
            return true; // 个人微信只有私聊一种会话
        return false;
    }

    addressOf(sessionId) {
        const record = this.manager.findBySessionId(sessionId);
        if (record !== undefined)
            return record.replyTarget;
        return this.manager.deliveryAddress?.(sessionId);
    }

    release(tracked) {
        for (const id of tracked.inputs)
            this.inputs.release(id);
    }
}

function readUserMessage(data) {
    const raw = data;
    const id = raw.id ?? raw.message?.id;
    return {
        messageId: typeof id === 'string' && id !== '' ? id : undefined,
        source: raw.source ?? raw.message?.source,
    };
}
