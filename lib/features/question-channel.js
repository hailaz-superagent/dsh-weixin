/**
 * 问答通道：把宿主的 `ask_user_question` 变成微信文本问答。
 *
 * 与 qqbot 的差异：
 * - 没有按钮/keyboard，题目与选项都用纯文本发出去（选项带编号）；
 *   用户的**下一条文本回复**由 gateway 管线交给 `tryConsume` 解析。
 * - pending 的 key 用「用户会话键」（`manager.keyOf` / `weixin:<userId>`），
 *   与 sessionId 解耦：会话被重建（/new、resume）后仍能按用户找到待答项。
 * - 投递目标统一由 `TurnTracker.planFor(sessionId)` 给出 `{userId}`；
 *   拿不到 plan（例如桌面发起的回合按策略不推微信）就把这一题留给宿主
 *   （Web 面板）作答，绝不抛错打断回合。
 *
 * 与宿主 answerer（Web）仍是 race 关系：谁先答谁赢，输方清理见 route()。
 */
import { parseAnswer } from './answer-parser.js';
import { formatQuestion } from './question-renderer.js';
import { recordBySessionId, sessionKeyOf } from '../commands/manager-bridge.js';
import { isCommandLine } from '../shared/command-protocol.js';

// ── 错误语义（code 约定与宿主 user-questions 一致） ──
/** 问答中断错误码：上层（如 plan-mode）按 code 区分「用户未作答」与普通发送/网络错误 */
const ASK_ABORTED = 'ASK_ABORTED';

class QuestionChannelError extends Error {
    code;

    constructor(message, code) {
        super(message);
        this.code = code;
        this.name = 'QuestionChannelError';
    }
}

/** 把任意目标形状归一成微信的 `{userId}`；不合法返回 undefined */
function weixinTarget(target) {
    const userId = target?.userId ?? target?.targetId;
    if (typeof userId !== 'string' || !userId.trim())
        return undefined;
    return { userId: userId.trim() };
}

export class QuestionChannel {
    pending = new Map();

    offListen;

    /**
     * @param {object} manager  SessionManager（提供 findBySessionId / keyOf）
     * @param {object} sender   WeixinSender（sendText / sendMarkdown）
     * @param {object} config   插件配置（askTimeoutMs / textChunkLimit）
     * @param {object} logger   cordis logger
     * @param {object} tracker  TurnTracker（planFor(sessionId) → {target:{userId},proactive}）
     */
    constructor(manager, sender, config, logger, tracker) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.tracker = tracker;
    }

    /**
     * 注册 `user-questions/request` waterfall answerer。
     *
     * 监听不依赖服务激活：宿主校验完请求才经 waterfall 派发，未挂载时无请求到达。
     * `global` 必需（事件按 agent 作用域派发）；`prepend` 排链首——route 会替换
     * request.signal，须先于其他 answerer 收到请求。
     *
     * @returns {() => void} disposer（重复调用安全）
     */
    install(ctx) {
        const off = ctx.on('user-questions/request', (request, next) => {
            return this.route(request, next);
        }, { global: true, prepend: true });
        this.offListen = typeof off === 'function' ? off : () => off?.dispose?.();
        this.logger.info('im-weixin: 微信问答通道已注册');
        return this.offListen;
    }

    uninstall() {
        this.offListen?.();
        this.offListen = undefined;
        for (const [, entry] of this.pending) {
            this.clearTimer(entry);
            this.removeAbort(entry);
            entry.reject(new QuestionChannelError('微信问答通道已卸载，用户没有作答', ASK_ABORTED));
        }
        this.pending.clear();
    }

    /** 会话回收时清理其待答问题，避免 pending 悬挂导致 Promise 与闭包泄漏 */
    cancelPending(key) {
        const entry = this.pending.get(key);
        if (!entry)
            return;
        this.pending.delete(key);
        this.clearTimer(entry);
        this.removeAbort(entry);
        entry.reject(new QuestionChannelError('ask_user_question 在用户作答前被取消', ASK_ABORTED));
    }

    /**
     * 入站文本作答：该用户有待答问题时，把这条文本当答案消费掉。
     *
     * gateway/pipeline.js 在普通消息进入 agent 之前调用：
     *   `if (await questionChannel.tryConsume(userId, text)) return;`
     * 纯图片/表情等空文本不消费（返回 false），消息照常走常规流程。
     *
     * @returns {boolean} 是否已消费这条消息
     */
    tryConsume(userId, text) {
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
        // 斜杠命令优先：qqbot 的 slashCommand 中间件也排在 questionAnswer 之前，
        // 待答时用户仍能 /stop、/new；命令由 gateway 分发器处理。
        if (isCommandLine(trimmed))
            return false;
        const current = entry.request.questions[entry.index];
        if (!current)
            return false;
        const answer = parseAnswer(current, trimmed);
        this.log(`收到问答作答 key=${key} question=${current.id}`);
        this.advance(entry, key, answer);
        return true;
    }

    /** 走微信通道：发送首题 + 挂起 Promise，等待逐题作答 */
    async askViaWeixin(target, request) {
        const key = sessionKeyOf(this.manager, target.userId);
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败，避免悬挂
        if (request.signal?.aborted) {
            throw new QuestionChannelError('ask_user_question 在投递前已被取消', ASK_ABORTED);
        }
        // 同会话已有待答问题（回合阻塞在第一个问题上，理论上不会发生）→ 拒绝旧的
        this.dismissPending(key, '被新的提问取代');
        const first = request.questions[0];
        if (!first)
            throw new Error('ask_user_question 没有任何问题');
        await this.sendQuestion(target, first);
        return new Promise((resolve, reject) => {
            const entry = { target, request, resolve, reject, index: 0, collected: [] };
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(key) !== entry)
                        return;
                    this.pending.delete(key);
                    this.clearTimer(entry);
                    reject(new QuestionChannelError('ask_user_question 在用户作答前被取消', ASK_ABORTED));
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            entry.timer = setTimeout(() => this.onTimeout(key), this.config.askTimeoutMs);
            this.pending.set(key, entry);
            this.logger.info(`im-weixin: 提问已发到微信，等待作答 key=${key}`);
        });
    }

    /** 推进状态机：收集答案 → 有下一题则发送，否则 resolve 全部答案 */
    advance(entry, key, answer) {
        entry.collected.push(answer);
        entry.index += 1;
        if (entry.index < entry.request.questions.length) {
            const next = entry.request.questions[entry.index];
            this.resetTimer(entry, key);
            // 后续题继续发到同一个用户
            void this.sendQuestion(entry.target, next).catch((err) => {
                if (this.pending.get(key) !== entry)
                    return;
                this.pending.delete(key);
                this.clearTimer(entry);
                this.removeAbort(entry);
                entry.reject(err instanceof Error ? err : new Error(String(err)));
            });
            return;
        }
        this.pending.delete(key);
        this.clearTimer(entry);
        this.removeAbort(entry);
        this.logger.info(`im-weixin: 用户已在微信作答 key=${key}`);
        entry.resolve({ answers: entry.collected });
    }

    /** 发送单个问题（纯文本；微信没有按钮可降级） */
    async sendQuestion(target, question) {
        const text = formatQuestion(question);
        try {
            await this.sender.sendText(target, text);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.error(`im-weixin: 提问发送失败：${msg}`);
            throw new Error(`failed to deliver question to weixin: ${msg}`);
        }
    }

    onTimeout(key) {
        const entry = this.pending.get(key);
        if (!entry)
            return;
        this.dismissPending(key, 'ask_user_question 等待作答超时');
        void this.sender
            .sendText(entry.target, '⚠️ 提问超时了，先按未作答处理。想继续的话重新发一条消息即可。')
            .catch(() => { });
    }

    /**
     * waterfall 路由：微信通道与宿主 answerer（Web）race，先答先赢。
     *
     * - 问题持有私有 AbortController：turn signal 为本轮所有工具共享，透传会让
     *   撤卡误杀同轮其他工具；只转发真实取消进来。request 是 per-call 副本，
     *   替换 signal 使链上 answerer 与本问题共生命周期——微信先答时 abort 即撤宿主卡片。
     * - NO_PROVIDER / ASK_ABORTED 是预期态（无 Web answerer、撤卡），挂起等微信
     *   作答；其余宿主错误记 warn，问题在微信保持可答。
     * - 微信投递失败（普通 Error）不输掉 race：宿主仍可作答；宿主已败则透传其错误，
     *   避免双挂起。仲裁撤销（uninstall / superseded / 超时）穿透 race，让工具调用如实失败。
     *
     * 输方清理（finally，幂等）：宿主先答 → 撤微信 pending；
     * 微信先答 → abort 问题生命周期撤宿主卡片。
     */
    async route(request, next) {
        const sessionId = request?.agent?.id;
        const record = sessionId ? recordBySessionId(this.manager, sessionId) : undefined;
        if (!record)
            return next();
        const target = this.resolveTarget(sessionId);
        // 本回合按策略不投递到微信（如桌面发起的回合）→ 委托宿主 answerer
        if (!target) {
            this.logger.info(`im-weixin: 提问不投递到微信（无投递 plan）sessionId=${sessionId}`);
            return next();
        }
        const turnSignal = request.signal;
        if (turnSignal?.aborted) {
            throw new QuestionChannelError('ask_user_question 在投递前已被取消', ASK_ABORTED);
        }
        const question = new AbortController();
        const forwardAbort = () => { question.abort(turnSignal?.reason); };
        turnSignal?.addEventListener('abort', forwardAbort, { once: true });
        request.signal = question.signal;
        const key = sessionKeyOf(this.manager, target.userId);
        let weixinAvailable = true;
        let nativeError;
        const errorText = (err) => (err instanceof Error ? err.message : String(err));
        const weixinPromise = this.askViaWeixin(target, request).then((value) => value, (err) => {
            if (err instanceof QuestionChannelError)
                throw err;
            weixinAvailable = false;
            if (nativeError !== undefined)
                throw nativeError;
            return new Promise(() => { });
        });
        const native = Promise.resolve().then(() => next()).catch((err) => {
            nativeError = err;
            if (!weixinAvailable)
                throw err;
            const code = err.code;
            if (code !== 'NO_PROVIDER' && code !== 'ASK_ABORTED') {
                this.logger.warn(`im-weixin: 宿主问答 answerer 失败，继续等微信作答：${errorText(err)}`);
            }
            return new Promise(() => { });
        });
        let answeredByWeixin = false;
        try {
            return await Promise.race([
                native,
                weixinPromise.then((value) => { answeredByWeixin = true; return value; }),
            ]);
        }
        finally {
            this.dismissPending(key, '另一个客户端已经回答了这个问题');
            turnSignal?.removeEventListener('abort', forwardAbort);
            if (answeredByWeixin) {
                question.abort(new QuestionChannelError('用户已经在微信回答了这个问题', ASK_ABORTED));
            }
        }
    }

    /** 撤销指定会话的待答问题（race 输方 / 仲裁复用）；幂等。 */
    dismissPending(key, reason) {
        const entry = this.pending.get(key);
        if (!entry)
            return;
        this.pending.delete(key);
        this.clearTimer(entry);
        this.removeAbort(entry);
        entry.reject(new QuestionChannelError(reason, ASK_ABORTED));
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

    resetTimer(entry, key) {
        if (entry.timer)
            clearTimeout(entry.timer);
        entry.timer = setTimeout(() => this.onTimeout(key), this.config.askTimeoutMs);
    }

    clearTimer(entry) {
        if (entry.timer)
            clearTimeout(entry.timer);
        entry.timer = undefined;
    }

    removeAbort(entry) {
        if (entry.onAbort && entry.request.signal) {
            entry.request.signal.removeEventListener('abort', entry.onAbort);
        }
    }

    log(line) {
        if (typeof this.logger?.info === 'function')
            this.logger.info(`im-weixin: ${line}`);
    }
}
