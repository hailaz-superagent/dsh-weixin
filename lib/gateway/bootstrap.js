/**
 * 微信网关启动：长轮询 → 消息管线 → agent；会话事件 → 微信回复。
 *
 * 与 qqbot 的 bootstrap 一一对应，只是把 QQBot SDK 换成 ILinkClient，
 * 把 SDK 事件换成 getupdates 循环。
 */
import { SessionManager } from '../session/index.js';
import { createOutboundHandler, createTurnTracker } from '../transport/outbound.js';
import { WeixinInputRegistry, inputOriginTtlMs } from '../transport/input-origin.js';
import { handleInbound as handleInboundMessage } from '../transport/inbound.js';
import { toInbound, accountKeyOf } from '../transport/message-mapper.js';
import { QuestionChannel } from '../features/question-channel.js';
import { ApprovalChannel } from '../features/approval-channel.js';
import { AccountAccessService } from '../runtime/account-service.js';
import { createAccountRpcHandler } from '../runtime/account-routes.js';
import { createConfigRpcHandler } from '../runtime/config-routes.js';
import { createModelOptionsProvider } from '../runtime/model-options.js';
import { registerPluginRpc } from '../rpc-carrier.js';
import { ACCOUNT_RPC_ENDPOINT, CONFIG_RPC_ENDPOINT } from '../shared/rpc-protocol.js';
import { describeCommands, buildCommandList } from '../commands/index.js';
import { startMediaCleanup } from '../media/media-cleaner.js';
import { ensureVisionInputModal, registerDescribeImageTool } from '../media/vision-tool.js';
import { registerSendFileTool } from '../media/send-file-tool.js';
import { DeliverablesDeliverer } from '../transport/deliverables.js';
import { WeixinSender, WeixinMediaSender } from '../sender.js';
import { ILinkClient, STALE_TOKEN_ERRCODE } from '../protocol/ilink.js';
import { WeixinStateStore, stateFile } from '../protocol/context-tokens.js';
import { PLUGIN_HOME } from '../shared/dirs.js';
import { createMessagePipeline } from './pipeline.js';

const sleep = (ms, signal) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function')
        timer.unref();
    signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
    }, { once: true });
});

export async function bootstrapGateway(ctx, agents, config, logger, connection) {
    const manager = new SessionManager(ctx, agents, config, logger);
    manager.accountAccess = new AccountAccessService(config, logger);

    // ── 传输层：客户端、状态、发送器 ──
    const client = new ILinkClient({
        baseUrl: config.baseUrl,
        token: config.token,
        accountId: config.accountId,
        logger,
    });
    const store = new WeixinStateStore(stateFile(PLUGIN_HOME), logger);
    const account = accountKeyOf({ accountId: config.accountId, token: config.token });
    const sender = new WeixinSender({
        client,
        store,
        account,
        textChunkLimit: config.textChunkLimit,
        logger,
    });
    const mediaSender = new WeixinMediaSender({ client, store, logger });
    // 会话层只依赖这个窄接口发提示（会话创建失败、命令回执等）
    manager.sendNotice = (userId, text) => sender.sendText({ userId }, text);

    // ── 配置与访问控制端点 ──
    registerPluginRpc(ctx, CONFIG_RPC_ENDPOINT, createConfigRpcHandler(logger, {
        currentConfig: () => config,
        boundAppId: () => config.accountId || null,
        commands: () => {
            try {
                return describeCommands({ manager, config, logger });
            }
            catch {
                return [];
            }
        },
        modelOptions: createModelOptionsProvider(ctx, logger),
    }));
    registerPluginRpc(ctx, ACCOUNT_RPC_ENDPOINT, createAccountRpcHandler(manager.accountAccess));

    // ── 回合归属：入站登记 + 回合跟踪，出站/提问/审批/发文件共享同一投递目标 ──
    const inputs = new WeixinInputRegistry({ ttlMs: inputOriginTtlMs(config.processingTimeoutMs) });
    const turnTracker = createTurnTracker(manager, config, logger, inputs);

    // ── 出站：session/event → 微信 ──
    let toolsRegistry;
    try {
        toolsRegistry = ctx.get('tools');
    }
    catch {
        toolsRegistry = undefined;
    }
    const deliverablesDeliverer = new DeliverablesDeliverer(sender, mediaSender, config, logger);
    const outbound = createOutboundHandler(manager, sender, config, logger, toolsRegistry, deliverablesDeliverer, turnTracker);
    // 全局监听：根作用域不带 global 收不到桌面恢复出来的 agent
    ctx.on('session/event', outbound.routeSessionEvent, { global: true });

    // ── 问答 / 审批：微信只能文本应答 ──
    const questionChannel = new QuestionChannel(manager, sender, config, logger, turnTracker);
    manager.questionChannel = questionChannel;
    questionChannel.install(ctx);
    const approvalChannel = new ApprovalChannel(manager, sender, config, logger, turnTracker);
    manager.approvalChannel = approvalChannel;
    approvalChannel.install(ctx);

    // ── 工具：发文件 / 视觉理解 ──
    ensureVisionInputModal(config.vision, logger);
    registerDescribeImageTool(ctx, config.vision, logger);
    registerSendFileTool(ctx, mediaSender, manager, config, logger, turnTracker);

    // ── 媒体过期清理 ──
    if (config.media.enabled)
        startMediaCleanup(ctx, config.media.ttlHours, logger);

    // ── 消息管线 ──
    let commands;
    try {
        commands = buildCommandList({ manager, config, logger });
    }
    catch (error) {
        logger.warn?.(`weixin: command list unavailable: ${error instanceof Error ? error.message : String(error)}`);
        commands = [];
    }
    const pipeline = createMessagePipeline({
        config,
        logger,
        manager,
        sender,
        commands,
        questionChannel,
        approvalChannel,
        handleInbound: inbound => handleInboundMessage(inbound, manager, config, logger, inputs),
    });

    // ── 生命周期：长轮询循环 ──
    const controller = new AbortController();
    ctx.effect(() => {
        const signal = controller.signal;
        connection?.setAccount(config.accountId);
        logger.info(`starting weixin polling (account=${config.accountId || 'unknown'})`);
        void pollLoop({ client, store, account, config, logger, connection, pipeline, signal });
        return async () => {
            controller.abort();
            questionChannel?.uninstall?.();
            approvalChannel?.uninstall?.();
            store.dispose();
            await manager.disposeAll();
            logger.info('weixin polling stopped');
        };
    }, 'im-weixin.lifecycle');
}

/**
 * 轮询主循环。
 *
 * - 每轮把游标写回状态文件（崩溃重启后从上次位置继续）；
 * - 单条消息处理失败只记日志，不中断整批；
 * - token 失效（-14）进入 stale 状态并停止轮询，等待重新扫码（HMR 重载后重启）。
 */
async function pollLoop({ client, store, account, config, logger, connection, pipeline, signal }) {
    let backoff = 1000;
    let first = true;
    while (!signal.aborted) {
        try {
            const timeoutMs = Math.max(5, config.pollTimeoutSeconds ?? 35) * 1000;
            const page = await client.getUpdates(store.getBuffer(account), signal, timeoutMs);
            if (signal.aborted)
                break;
            if (page.ret === STALE_TOKEN_ERRCODE || page.errcode === STALE_TOKEN_ERRCODE) {
                connection?.staleToken?.();
                logger.error('weixin: token expired (errcode -14); rebind required');
                return;
            }
            if (page.ret !== undefined && page.ret !== 0)
                throw new Error(`getupdates ret=${page.ret} ${page.errmsg ?? ''}`.trim());
            if (page.errcode !== undefined && page.errcode !== 0)
                throw new Error(`getupdates errcode=${page.errcode} ${page.errmsg ?? ''}`.trim());
            connection?.poll?.();
            if (first) {
                logger.info('weixin: long polling connected');
                first = false;
            }
            backoff = 1000;
            for (const raw of page.msgs) {
                if (signal.aborted)
                    break;
                const inbound = toInbound(raw, { account });
                if (inbound === undefined) {
                    // 机器人自己的回声：只更新 context_token，不进入 agent
                    if (typeof raw?.context_token === 'string' && typeof raw?.from_user_id === 'string')
                        store.setContextToken(raw.from_user_id, raw.context_token);
                    continue;
                }
                if (inbound.contextToken)
                    store.setContextToken(inbound.fromUserId, inbound.contextToken);
                connection?.message?.();
                if (config.debug)
                    logger.debug(`← inbound ${inbound.msgId} from=${inbound.fromUserId} text="${inbound.text.slice(0, 120)}"`);
                try {
                    await pipeline.dispatch(inbound);
                }
                catch (error) {
                    logger.error(`weixin: inbound handling failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            // 游标只在整批处理完后推进：中途崩溃时网关会重投，未处理的消息不丢
            store.setBuffer(account, page.buffer);
        }
        catch (error) {
            if (signal.aborted)
                break;
            const message = error instanceof Error ? error.message : String(error);
            logger.warn?.(`weixin: poll failed: ${message}`);
            connection?.failure?.(error);
            await sleep(backoff, signal);
            backoff = Math.min(backoff * 2, 60_000);
        }
    }
}
