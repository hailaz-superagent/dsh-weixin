/**
 * 绑定端点的 RPC 方法处理器（setup/index 经 registerPluginRpc 注册）
 *
 * 方法（shared/rpc-protocol.js 的 BIND_METHODS）：
 * - bind.state    当前快照：未绑定→扫码相位；已绑定→账号信息 + 网关连接状态
 * - bind.qr-start 启动扫码（幂等）；已绑定时拒绝，提示先解绑
 * - bind.qr-poll  读取快照；带 verifyCode 时同时提交手机上的验证码
 * - bind.refresh  废弃当前二维码并重取（重置自动刷新计数）
 * - bind.manual   手动粘贴 token/accountId/baseUrl 落盘（扫码不可用时的兜底）
 * - bind.unbind   删除 profile patch 里的凭据并强制写回，触发 HMR 回到未绑定
 *
 * 所有返回都是宿主信封（rpcOk/rpcFailure）：客户端只渲染 value，不解析
 * 传输层细节；凭据字段（token）只在 manual 的入参里出现，任何响应都不回传。
 */
import { rpcFailure, rpcOk } from '../rpc-carrier.js';
import { persistCredentialsToProfile, readProfileAccessSnapshot, removeCredentialsFromProfile } from './persist.js';
import { getProfileDir } from '../shared/index.js';
import { BIND_METHODS, RPC_ERROR_CODES } from '../shared/rpc-protocol.js';

/** 手动 token 的长度上限（iLink token 约百余字符，留足余量） */
const MAX_TOKEN_LENGTH = 4096;
/** 账号 id / 网关地址长度上限 */
const MAX_ACCOUNT_ID_LENGTH = 256;
const MAX_BASE_URL_LENGTH = 512;

/**
 * @param service - 绑定状态机；已绑定 fiber 传 null（无扫码流程）
 * @param logger - 日志
 * @param options - 行为注入
 * @param {() => (string|{accountId?: string, baseUrl?: string}|null)} [options.boundAccount]
 *        已绑定账号（未绑定返回 null）
 * @param {() => object} [options.connection] 网关连接状态（{state,reason,ping}）
 * @param {() => object} [options.config] 当前生效配置（读 access 兜底）
 * @param {(credentials) => {persisted: boolean, error?: string}} [options.onManualCredentials]
 * @param {() => {persisted: boolean, error?: string}} [options.onUnbind]
 */
export function createBindRpcHandler(service, logger, options = {}) {
    const defaultManual = (credentials) => {
        const persisted = persistCredentialsToProfile(credentials, getProfileDir() ?? undefined, logger);
        return persisted ? { persisted: true } : { persisted: false, error: '无法定位 profile 目录或写入失败，请改用环境变量配置' };
    };
    const handleManualSubmit = options.onManualCredentials ?? defaultManual;

    return async (method, payload) => {
        switch (method) {
            case BIND_METHODS.state:
                return rpcOk(buildState(service, options, logger));
            case BIND_METHODS.qrStart:
                return handleQrStart(service, options, logger);
            case BIND_METHODS.qrPoll:
                return handleQrPoll(service, payload, options, logger);
            case BIND_METHODS.refresh:
                service?.refresh();
                return rpcOk(buildState(service, options, logger));
            case BIND_METHODS.manual:
                return handleManual(payload, handleManualSubmit);
            case BIND_METHODS.unbind:
                return handleUnbind(options, logger);
            default:
                return rpcFailure(RPC_ERROR_CODES.unknownMethod, `未知方法: ${method}`);
        }
    };
}

/** 未绑定：扫码相位投影；已绑定：账号 + 连接状态 */
function buildState(service, options, logger) {
    const account = resolveAccount(options);
    if (account !== null) {
        return { phase: 'bound', account: describeAccount(account, options, logger), connection: readConnection(options) };
    }
    if (service === null)
        return { phase: 'starting', hint: '绑定服务尚未就绪，请稍后重试。' };
    // 相位由状态机给出（starting/waiting/scanned/need-verify/saving/failed）；
    // 客户端把「非 bound」一律按未绑定渲染。
    return service.wireState();
}

function handleQrStart(service, options, logger) {
    if (resolveAccount(options) !== null) {
        return rpcFailure('bind/already-bound', '当前已绑定微信账号；如需换号请先解绑，再重新扫码。');
    }
    if (service === null)
        return rpcFailure('bind/not-ready', '绑定服务尚未就绪，请稍后重试。');
    // 幂等：已启动则只返回当前快照
    void service.start();
    return rpcOk(buildState(service, options, logger));
}

function handleQrPoll(service, payload, options, logger) {
    if (service === null)
        return rpcFailure('bind/not-ready', '绑定服务尚未就绪，请稍后重试。');
    const verifyCode = payload?.verifyCode;
    if (verifyCode !== undefined) {
        const accepted = service.submitVerifyCode(verifyCode);
        if (!accepted)
            return rpcFailure('bind/verify-code', '验证码无效或当前不需要验证码。');
    }
    void service.start();
    return rpcOk(buildState(service, options, logger));
}

/** 校验手动提交的凭据形态（不打印内容） */
function parseManualCredentials(body) {
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
    const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : '';
    if (token === '' || accountId === '')
        return null;
    if (token.length > MAX_TOKEN_LENGTH || accountId.length > MAX_ACCOUNT_ID_LENGTH || baseUrl.length > MAX_BASE_URL_LENGTH)
        return null;
    if (/[\s\u0000-\u001f]/.test(token) || /[\s\u0000-\u001f]/.test(accountId))
        return null;
    return { token, accountId, ...(baseUrl === '' ? {} : { baseUrl }) };
}

function handleManual(payload, submit) {
    const credentials = parseManualCredentials(payload);
    if (credentials === null) {
        return rpcFailure('bind/invalid-credentials', 'token 与账号 id 不能为空，且不能包含空白字符。');
    }
    const result = submit(credentials);
    if (!result.persisted) {
        return rpcFailure('bind/persist-failed', result.error ?? '保存失败');
    }
    // 写入 profile patch 触发 HMR 重载，新 fiber 以新凭据启动网关
    return rpcOk({ ok: true, message: '凭据已保存，插件将自动重载' });
}

/** 解绑：仅已绑定态可执行；移除 profile patch 中的凭据并触发 HMR 重载 */
function handleUnbind(options, logger) {
    if (resolveAccount(options) === null) {
        return rpcFailure('bind/not-bound', '当前未绑定微信账号。');
    }
    const result = options.onUnbind === undefined
        ? (() => {
            const removed = removeCredentialsFromProfile(getProfileDir() ?? undefined, logger);
            if (removed) {
                // 清除进程内环境变量：若用户用 WEIXIN_TOKEN 显式配置过，不清则
                // HMR 重载后的新 fiber 仍从 env 读到凭据，解绑不生效（停在 bound）
                delete process.env.WEIXIN_TOKEN;
                delete process.env.WEIXIN_ACCOUNT_ID;
                delete process.env.WEIXIN_BASE_URL;
            }
            return removed
                ? { persisted: true }
                : { persisted: false, error: '无法定位 profile 目录或写入失败，请手动编辑 cordis.patch.yml' };
        })()
        : options.onUnbind();
    if (!result.persisted) {
        return rpcFailure('bind/persist-failed', result.error ?? '解绑失败');
    }
    // 移除后写入触发 HMR 重载，插件回到未绑定态（扫码绑定重新可用）
    return rpcOk({ ok: true, message: '已解绑，插件将重载并重新进入扫码绑定流程' });
}

/**
 * 归一化已绑定账号：接受字符串（accountId）或对象。
 *
 * 有 token 但 accountId 缺失（手工只配了 token）也算已绑定：此时必须
 * 禁用扫码入口，否则会起第二个消费者抢同一个 token（iLink 的 token 只能
 * 有一个消费者）。账号 id 显示为空，由面板呈现为「—」。
 */
function resolveAccount(options) {
    let raw;
    try {
        raw = options.boundAccount?.() ?? null;
    }
    catch {
        return null;
    }
    if (raw === null || raw === undefined)
        return null;
    if (typeof raw === 'string') {
        const accountId = raw.trim();
        return accountId === '' ? null : { accountId, baseUrl: readConfigBaseUrl(options) };
    }
    const accountId = typeof raw.accountId === 'string' ? raw.accountId.trim() : '';
    const hasToken = typeof raw.token === 'string' && raw.token.trim() !== '';
    if (accountId === '' && !hasToken)
        return null;
    const baseUrl = typeof raw.baseUrl === 'string' && raw.baseUrl.trim() !== ''
        ? raw.baseUrl.trim() : readConfigBaseUrl(options);
    return { accountId, baseUrl };
}

function readConfigBaseUrl(options) {
    try {
        const config = options.config?.();
        return typeof config?.baseUrl === 'string' ? config.baseUrl.trim() : '';
    }
    catch {
        return '';
    }
}

/** 账号信息卡：账 id / 网关 / 私聊白名单规模（白名单明细走 account 端点） */
function describeAccount(account, options, logger) {
    const fallback = readConfigAccess(options);
    let access = fallback;
    try {
        access = readProfileAccessSnapshot(fallback, getProfileDir() ?? undefined, account.accountId).access;
    }
    catch (error) {
        logger?.warn?.(`读取 profile 访问设置失败（改用运行时配置）: ${error instanceof Error ? error.message : String(error)}`);
    }
    const allow = Array.isArray(access?.c2cAllow) ? access.c2cAllow : [];
    return {
        accountId: account.accountId,
        baseUrl: account.baseUrl,
        c2cMode: access?.c2cMode ?? 'open',
        commandMode: access?.commandMode ?? 'open',
        allowCount: allow.length,
        /** 扫码者：绑定流程会把扫码用户并入 c2cAllow 首位；多白名单时仅供参考 */
        boundUserId: allow.length === 1 ? allow[0] : '',
    };
}

function readConfigAccess(options) {
    try {
        const config = options.config?.();
        return config?.access ?? { c2cMode: 'open', commandMode: 'open', c2cAllow: [] };
    }
    catch {
        return { c2cMode: 'open', commandMode: 'open', c2cAllow: [] };
    }
}

/** 网关心跳状态（qqbot 同款投影：state/reason/attempts/ping/action） */
function readConnection(options) {
    if (options.connection === undefined)
        return undefined;
    try {
        const source = options.connection;
        const view = typeof source === 'function' ? source() : typeof source?.get === 'function' ? source.get() : source;
        return view === null || typeof view !== 'object' ? undefined : view;
    }
    catch {
        return undefined;
    }
}
