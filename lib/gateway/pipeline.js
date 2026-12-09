/**
 * 消息管线：访问控制 → 待答/待批拦截 → 斜杠命令 → 排队/插话 → agent。
 *
 * qqbot 把这些放在 SDK 的中间件链里（errorHandler/messageFilter/accessPolicy/
 * slashCommand/questionAnswer/rateLimiter…）；微信侧没有 SDK，等价的顺序与
 * 短路语义由这里显式实现，便于逐条对照。
 */
import { messageSenderName } from '../shared/message-sender-name.js';

const SEEN_LIMIT = 512;

/** 最近消息 id 去重（网关会重投；TTL 由条数上限兜底） */
class SeenSet {
    constructor(limit = SEEN_LIMIT) {
        this.limit = limit;
        this.map = new Map();
    }

    /** true 表示已见过（调用方应丢弃） */
    check(id) {
        if (!id)
            return false;
        if (this.map.has(id))
            return true;
        this.map.set(id, Date.now());
        while (this.map.size > this.limit) {
            const oldest = this.map.keys().next().value;
            if (oldest === undefined)
                break;
            this.map.delete(oldest);
        }
        return false;
    }

    clear() {
        this.map.clear();
    }
}

/** 未授权用户的提示节流：同一用户 10 分钟一次，避免每条都回 */
class NoticeThrottle {
    constructor(intervalMs = 10 * 60 * 1000) {
        this.intervalMs = intervalMs;
        this.last = new Map();
    }

    shouldSend(userId) {
        const now = Date.now();
        const previous = this.last.get(userId) ?? 0;
        if (now - previous < this.intervalMs)
            return false;
        this.last.set(userId, now);
        if (this.last.size > 1000) {
            for (const [key, at] of this.last) {
                if (now - at > this.intervalMs)
                    this.last.delete(key);
            }
        }
        return true;
    }
}

/** 每个用户一条串行队列（排队模式） */
const userQueues = new Map();

function enqueue(userId, task) {
    const previous = userQueues.get(userId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tracked = next.catch(() => {});
    userQueues.set(userId, tracked);
    void tracked.finally(() => {
        if (userQueues.get(userId) === tracked)
            userQueues.delete(userId);
    });
    return next;
}

/**
 * @param {object} deps
 * @param {object} deps.config
 * @param {object} deps.logger
 * @param {object} deps.manager        SessionManager（accountAccess 挂在上面）
 * @param {object} deps.sender         WeixinSender
 * @param {Function} deps.commands     buildCommandList() 的返回值
 * @param {object} [deps.questionChannel]
 * @param {object} [deps.approvalChannel]
 * @param {Function} deps.handleInbound (inbound) => Promise<void>
 */
export function createMessagePipeline(deps) {
    const { config, logger, manager, sender, commands, questionChannel, approvalChannel, handleInbound } = deps;
    const seen = new SeenSet();
    const throttle = new NoticeThrottle();
    const accessService = () => manager.accountAccess;

    const currentAccess = () => accessService()?.currentAccess?.() ?? config.access ?? { c2cMode: 'open', c2cAllow: [] };

    /** 斜杠命令分发；返回 true 表示已处理 */
    async function dispatchCommand(inbound) {
        const line = inbound.text.trim();
        if (!line.startsWith('/'))
            return false;
        const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(line);
        const rawName = match?.[1]?.toLowerCase();
        const args = (match?.[2] ?? '').trim() ? (match[2] ?? '').trim().split(/\s+/) : [];
        const command = commands.find(cmd => {
            const names = Array.isArray(cmd.name) ? cmd.name : [cmd.name];
            return names.some(name => String(name).toLowerCase() === rawName);
        });
        if (command === undefined) {
            await sender.sendText({ userId: inbound.fromUserId }, '未知命令，发送 /help 查看可用指令。');
            return true;
        }
        const denied = accessService()?.commandAccessError?.(inbound.fromUserId);
        if (denied) {
            await sender.sendText({ userId: inbound.fromUserId }, denied);
            return true;
        }
        const record = manager.getSessionRecord?.(inbound.fromUserId);
        const cmdCtx = {
            userId: inbound.fromUserId,
            replyTarget: { userId: inbound.fromUserId },
            args,
            line,
            text: (match?.[2] ?? '').trim(),
            bot: sender,
            manager,
            config,
            logger,
            sessionId: record?.sessionId,
            agent: record?.agent,
            send: text => sender.sendMarkdown({ userId: inbound.fromUserId }, text),
        };
        try {
            const result = await command.handler(cmdCtx);
            if (typeof result === 'string' && result.trim())
                await sender.sendMarkdown({ userId: inbound.fromUserId }, result);
        }
        catch (error) {
            logger.error(`weixin: command /${rawName} failed: ${error instanceof Error ? error.message : String(error)}`);
            await sender.sendText({ userId: inbound.fromUserId }, '⚠️ 命令执行失败，请稍后再试。').catch(() => {});
        }
        return true;
    }

    /** 未授权提示与配对码认领 */
    async function handleBlocked(inbound) {
        const service = accessService();
        const text = inbound.text.trim();
        if (service?.isActivePairCode?.(text) && text.length <= 32) {
            try {
                const result = service.beginClaimFromMessage?.('c2c', inbound.fromUserId, text, inbound.fromUserId, messageSenderName(inbound.fromUserId));
                await sender.sendText({ userId: inbound.fromUserId }, result?.message ?? '配对码无效或已过期。');
            }
            catch (error) {
                logger.error(`weixin: pair claim failed: ${error instanceof Error ? error.message : String(error)}`);
                await sender.sendText({ userId: inbound.fromUserId }, '⚠️ 认领失败，请稍后重试。').catch(() => {});
            }
            return;
        }
        if (!throttle.shouldSend(inbound.fromUserId))
            return;
        const mode = currentAccess().c2cMode;
        const hint = mode === 'disabled'
            ? '这个微信号暂时不接受消息。'
            : '你还不在允许名单里。把这句提示发给管理员，或在 DSH 设置页生成配对码后，把配对码发过来。';
        await sender.sendText({ userId: inbound.fromUserId }, hint).catch(() => {});
    }

    /** 「收到，正在处理…」：处理超过 ackDelaySeconds 且尚未发送任何回复时补一条 */
    function withAck(userId, task) {
        const delayMs = (config.ackDelaySeconds ?? 4) * 1000;
        if (delayMs <= 0)
            return task();
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            void sender.sendText({ userId }, '收到，正在处理…').catch(() => {});
        }, delayMs);
        if (typeof timer.unref === 'function')
            timer.unref();
        const done = () => {
            settled = true;
            clearTimeout(timer);
        };
        return task().finally(done);
    }

    /** 入口：一条已解析的入站消息 */
    async function dispatch(inbound) {
        if (seen.check(inbound.msgId)) {
            logger.debug?.(`weixin: duplicate message dropped ${inbound.msgId}`);
            return;
        }
        const access = currentAccess();
        if (access.c2cMode === 'disabled')
            return;
        const allowed = access.c2cMode !== 'allowlist'
            || (Array.isArray(access.c2cAllow) && access.c2cAllow.includes(inbound.fromUserId));
        if (!allowed) {
            await handleBlocked(inbound);
            return;
        }
        // 待答问题 / 待批审批：答案不排队，直接消费
        if (inbound.text && await questionChannel?.tryConsume?.(inbound.fromUserId, inbound.text)) {
            logger.debug?.('weixin: consumed as question answer');
            return;
        }
        if (inbound.text && await approvalChannel?.tryConsume?.(inbound.fromUserId, inbound.text)) {
            logger.debug?.('weixin: consumed as approval answer');
            return;
        }
        if (await dispatchCommand(inbound))
            return;
        const run = () => withAck(inbound.fromUserId, () => handleInbound(inbound));
        if (config.messageHandlingMode === 'interrupt')
            return run();
        return enqueue(inbound.fromUserId, run);
    }

    return { dispatch, seen };
}
