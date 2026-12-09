import { ConfigSchema } from './config.js';
import { bootstrapGateway } from './gateway/bootstrap.js';
import { createConnectionStatus } from './gateway/connection-status.js';
import { ensureCredentials, registerBoundCredentialRoutes } from './setup/index.js';
import { resolveCredentials } from './credentials.js';

// ── Cordis 插件元数据 ──
export const name = 'im-weixin';
export const inject = ['agents'];
export const Config = ConfigSchema;

// ── 插件主体 ──
export async function apply(ctx, config) {
    const agents = ctx.agents;
    const logger = ctx.logger ?? console;

    // 凭据来源优先级：config.token > accountFile（扫码登录脚本写出的 JSON）> 环境变量
    const resolved = resolveCredentials(config);
    if (resolved === undefined) {
        logger.info('微信凭据未配置，启动扫码绑定…');
        // 关键：不 await 扫码结果。boot 会等 Loader 树稳定（loader.await()），
        // 无限期等待用户扫码会阻塞 Host ready——Web 的 URL 延迟输出。
        // 绑定编排（路由/呈现/生命周期）在 ensureCredentials 的同步阶段完成。
        void ensureCredentials(ctx, { logger, config: { ...config } })
            .then((outcome) => {
                if (!outcome) {
                    logger.info('扫码绑定流程结束（未获取凭据或已手动配置）');
                    return;
                }
                // 凭据持久化在 ensureCredentials 内部完成：成功则等热更新重载，
                // 失败才用本进程的扫码结果启动。不写 process.env——解绑后 HMR
                // 重载的新 fiber 会从 env 读到旧凭据。
                if (outcome.persisted) {
                    logger.info('配置已保存，等待热更新重新加载…');
                    return;
                }
                const { credentials } = outcome;
                logger.warn('凭据未能持久化，本次进程将使用扫码结果启动（重启后需重新绑定）');
                const resolvedNow = { ...config, token: credentials.token, accountId: credentials.accountId, baseUrl: credentials.baseUrl };
                void bootstrapGateway(ctx, agents, resolvedNow, logger).catch((err) => {
                    logger.error(`网关启动失败: ${err instanceof Error ? err.message : String(err)}`);
                });
            })
            .catch((err) => {
                // 全兜：unhandled rejection 会被宿主 fail-loud 判致命
                logger.error(`扫码绑定流程异常: ${err instanceof Error ? err.message : String(err)}`);
            });
        // apply 立即完成，插件 fiber 进入 ACTIVE，Host ready 不被阻塞
        return;
    }

    // 已绑定：注册常驻路由（状态回显 + 手动编辑/更换凭据 + 配置编辑）。
    const connection = createConnectionStatus();
    registerBoundCredentialRoutes(ctx, logger, resolved, connection);
    const resolvedConfig = { ...config, ...resolved };
    await bootstrapGateway(ctx, agents, resolvedConfig, logger, connection);
}
