import { isAbsolute } from 'node:path';
import { rpcFailure, rpcOk } from "../rpc-carrier.js";
import { updateProfileConfig, readProfileAccessSnapshot, AccessConfigConflict, } from "../setup/persist.js";
import { getProfileDir } from "../shared/index.js";
import { AccessControlSchema } from "../config.js";
import { CONFIG_METHODS, RPC_ERROR_CODES } from "../shared/rpc-protocol.js";
import { MESSAGE_HANDLING_MODES } from "../shared/message-handling-mode.js";

/** 设置页可编辑的配置键（白名单：只收用户必要的字段，其余走 patch/env） */
const EDITABLE_CONFIG_KEYS = new Set([
    'showToolResults', 'debug',
    'provider', 'model', 'preset',
    'directPrompt',
    'messageHandlingMode',
    'access',
    'cwd',
    'vision',
    'sendFile',
]);

/** 凭据类字段：只能走扫码绑定/解绑，不允许从设置页写 */
const CREDENTIAL_KEYS = new Set(['token', 'accountFile', 'accountId', 'baseUrl']);

/**
 * 设置页只编辑其子集的嵌套对象：线上只传输子集键（见下方 wire 投影），
 * 写入时与当前生效对象合并，保留 restrictPaths / defaultPrompt 等未在设置页暴露的手写项。
 */
const NESTED_MERGE_KEYS = ['vision', 'sendFile'];
/** vision 在设置页可编辑的子集 */
const VISION_WIRE_KEYS = ['enabled', 'provider', 'model'];
/** sendFile 在设置页可编辑的子集 */
const SENDFILE_WIRE_KEYS = ['extraRoots'];
/** extraRoots 条目数上限（每条都会做一次 realpath，过长只会拖慢每次发文件） */
const MAX_EXTRA_ROOTS = 32;
/** 白名单键的子 Schema（服务端校验：客户端校验仅为体验） */
const EDITABLE_CONFIG_SCHEMAS = {
    showToolResults: (v) => booleanSchema(v, 'showToolResults'),
    debug: (v) => booleanSchema(v, 'debug'),
    provider: stringSchema('provider'),
    model: stringSchema('model'),
    preset: stringSchema('preset'),
    directPrompt: stringSchema('directPrompt'),
    messageHandlingMode: messageHandlingModeSchema,
    access: (v) => AccessControlSchema(v),
    cwd: (v) => pathSchema(v, 'cwd'),
    vision: visionSchema,
    sendFile: sendFileSchema,
};

function messageHandlingModeSchema(value) {
    if (typeof value !== 'string' || !MESSAGE_HANDLING_MODES.includes(value)) {
        throw new TypeError(`messageHandlingMode 必须是 ${MESSAGE_HANDLING_MODES.join(' 或 ')}`);
    }
    return value;
}

/**
 * 目录路径校验（cwd 与 extraRoots 条目共用）：空串表示未配置；其余必须是绝对路径，
 * 或以 `~` / `~/` 开头（使用时展开为家目录）。相对路径会落在宿主进程的启动目录下，
 * 难以预期，故拒绝。含控制字符的路径能通过路径校验，但创建目录时会失败，
 * 导致后续会话都无法建立，故一并拒绝。
 */
function pathSchema(value, name) {
    if (typeof value !== 'string')
        throw new TypeError(`${name} 必须是字符串`);
    const path = value.trim();
    if (path.length > 4096)
        throw new TypeError(`${name} 过长`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(path))
        throw new TypeError(`${name} 不能包含控制字符`);
    if (path === '' || path === '~' || path.startsWith('~/') || isAbsolute(path))
        return path;
    throw new TypeError(`${name} 必须是绝对路径或以 ~ 开头`);
}

/** 嵌套对象的子集校验：非对象、或含子集之外的键都拒绝 */
function subsetSchema(value, name, keys) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new TypeError(`${name} 必须是对象`);
    for (const key of Object.keys(value)) {
        if (!keys.includes(key))
            throw new TypeError(`${name} 不支持修改字段: ${key}`);
    }
    return { ...value };
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * vision 子集：enabled / provider / model。
 * 启用时必须同时给出 provider 与 model —— 否则 weixin_describe_image 工具不会注册，
 * 用户却以为已经开启。
 */
function visionSchema(value) {
    const vision = subsetSchema(value, 'vision', VISION_WIRE_KEYS);
    if (vision.enabled !== undefined)
        vision.enabled = booleanSchema(vision.enabled, 'vision.enabled');
    for (const key of ['provider', 'model']) {
        if (vision[key] === undefined)
            continue;
        const text = stringSchema(`vision.${key}`)(vision[key]);
        vision[key] = text.trim();
    }
    if (vision.enabled === true && ((vision.provider ?? '') === '' || (vision.model ?? '') === '')) {
        throw new TypeError('启用视觉理解需要先选择视觉模型（提供方/模型）');
    }
    return vision;
}

/** sendFile 子集：extraRoots。逐条按目录路径校验，去首尾空白、丢弃空行、去重 */
function sendFileSchema(value) {
    const sendFile = subsetSchema(value, 'sendFile', SENDFILE_WIRE_KEYS);
    const roots = sendFile.extraRoots;
    if (roots === undefined)
        return sendFile;
    if (!Array.isArray(roots))
        throw new TypeError('sendFile.extraRoots 必须是字符串数组');
    if (roots.length > MAX_EXTRA_ROOTS)
        throw new TypeError(`sendFile.extraRoots 最多 ${MAX_EXTRA_ROOTS} 条`);
    const extraRoots = [...new Set(roots.map((root) => pathSchema(root, 'sendFile.extraRoots')).filter((root) => root !== ''))];
    return { extraRoots };
}

function booleanSchema(value, name) {
    if (typeof value !== 'boolean')
        throw new TypeError(`${name} 必须是布尔值`);
    return value;
}

function stringSchema(name) {
    return (value) => {
        if (typeof value !== 'string')
            throw new TypeError(`${name} 必须是字符串`);
        if (value.length > 20000)
            throw new TypeError(`${name} 过长`);
        return value;
    };
}

/**
 * 读取 profile 里的访问快照。
 *
 * setup/persist.js（setup 组写入范围）正在从旧版 appId 字段迁到 accountId，
 * 返回字段名可能是 accountId（新）或 appId（旧），两者都收，避免设置页因字段名
 * 对不齐而读不到访问控制。
 */
function readSnapshot(access, profileDir, expectedAccountId) {
    const snapshot = readProfileAccessSnapshot(access, profileDir, expectedAccountId);
    const accountId = typeof snapshot.accountId === 'string'
        ? snapshot.accountId
        : (typeof snapshot.appId === 'string' ? snapshot.appId : '');
    return { access: snapshot.access, accountId, revision: snapshot.revision };
}

/**
 * 当前绑定账号 id：优先用调用方注入的 getter，退回当前配置。
 *
 * 注入键兼容两种写法：boundAccountId（新）与 boundAppId（既有调用方
 * gateway/bootstrap.js 与 setup/index.js 仍传这个），前者优先。
 */
function boundAccountIdOf(options, current) {
    const injected = options.boundAccountId?.() ?? options.boundAppId?.();
    if (typeof injected === 'string' && injected.length > 0)
        return injected;
    return typeof current.accountId === 'string' ? current.accountId : '';
}

/**
 * 创建配置端点的方法处理器（bootstrap / setup 经 registerPluginRpc 注册）。
 *
 * @param logger - 日志
 * @param options - 行为注入（配置回显/写入、命令清单、模型候选、绑定账号）
 */
export function createConfigRpcHandler(logger, options = {}) {
    return async (method, payload) => {
        switch (method) {
            case CONFIG_METHODS.configGet:
                return handleConfigGet(options);
            case CONFIG_METHODS.configSet:
                return handleConfigSet(payload, options, logger);
            case CONFIG_METHODS.commands:
                return rpcOk({ commands: options.commands?.() ?? [] });
            case CONFIG_METHODS.modelOptions:
                return rpcOk({
                    providers: options.modelOptions?.providers() ?? [],
                    presets: options.modelOptions === undefined ? [] : await options.modelOptions.presets(),
                });
            case CONFIG_METHODS.modelCatalog: {
                const modelOptions = options.modelOptions;
                if (modelOptions === undefined)
                    return rpcOk({ providers: [] });
                // 一次 RPC 聚合全部提供方：逐组 fail-soft，单个失败只缺该组
                const providers = modelOptions.providers();
                const catalog = await Promise.all(providers.map(async (provider) => ({
                    id: provider.id,
                    name: provider.name,
                    models: await modelOptions.models(provider.id).catch(() => []),
                })));
                return rpcOk({ providers: catalog });
            }
            default:
                return rpcFailure(RPC_ERROR_CODES.unknownMethod, `未知方法: ${method}`);
        }
    };
}

/** 配置回显：当前生效配置（token 剔除）；设置页只编辑子集的嵌套对象仅回显子集键。 */
function handleConfigGet(options) {
    const current = options.currentConfig?.() ?? {};
    // Never return the bot token or the credentials-file path to the browser.
    const { token: _token, accountFile: _accountFile, ...safe } = current;
    const { vision: _fullVision, sendFile: _fullSendFile, ...flat } = safe;
    const config = { ...flat };
    if (isRecord(_fullVision)) {
        config.vision = Object.fromEntries(VISION_WIRE_KEYS.filter((key) => _fullVision[key] !== undefined).map((key) => [key, _fullVision[key]]));
    }
    if (isRecord(_fullSendFile)) {
        config.sendFile = Object.fromEntries(SENDFILE_WIRE_KEYS.filter((key) => _fullSendFile[key] !== undefined).map((key) => [key, _fullSendFile[key]]));
    }
    try {
        const expectedAccountId = boundAccountIdOf(options, current) || undefined;
        const { access, accountId, revision } = readSnapshot(current.access, getProfileDir() ?? undefined, expectedAccountId);
        return rpcOk({ config: { ...config, ...(accountId ? { accountId } : {}), access, accessRevision: revision } });
    }
    catch (error) {
        return rpcFailure('config/unreadable', error instanceof AccessConfigConflict ? error.message : '无法读取访问设置，请检查 profile 配置文件。');
    }
}

/**
 * 配置写入：白名单 + 子 Schema 校验 → 最小写入 profile patch → HMR 重载。
 */
function handleConfigSet(payload, options, logger) {
    // 兼容两种客户端字段名：新客户端传 expectedAccountId，旧版（0.5.x）传 expectedAppId。
    const expectedAccountId = payload.expectedAccountId !== undefined ? payload.expectedAccountId : payload.expectedAppId;
    const expectedKeys = new Set(['accessRevision', 'expectedAccountId', 'expectedAppId']);
    if (expectedAccountId !== null && (typeof expectedAccountId !== 'string'
        || expectedAccountId.length === 0
        || expectedAccountId.length > 128)) {
        return rpcFailure('config/invalid', '配置保存必须携带预期账号，请刷新配置后重试。');
    }
    // 白名单与凭据字段拦截
    for (const key of Object.keys(payload)) {
        if (expectedKeys.has(key))
            continue;
        if (CREDENTIAL_KEYS.has(key)) {
            return rpcFailure('config/invalid', `凭据请使用绑定/更换/解绑功能: ${key}`);
        }
        if (!EDITABLE_CONFIG_KEYS.has(key)) {
            return rpcFailure('config/invalid', `不支持的字段: ${key}`);
        }
    }
    // 逐键 Schema 校验（非法值拒绝，返回首个错误）
    let validated;
    try {
        validated = Object.fromEntries(Object.entries(payload).filter(([key]) => !expectedKeys.has(key)).map(([key, value]) => {
            const check = EDITABLE_CONFIG_SCHEMAS[key];
            if (check === undefined)
                throw new TypeError(`不支持的字段: ${key}`);
            return [key, check(value)];
        }));
    }
    catch (err) {
        return rpcFailure('config/invalid', err instanceof TypeError ? err.message : String(err));
    }
    // 嵌套对象：子集键覆盖到当前生效对象上，未在设置页暴露的手写项原样保留
    const current = options.currentConfig?.() ?? {};
    for (const key of NESTED_MERGE_KEYS) {
        if (validated[key] !== undefined)
            validated[key] = { ...(isRecord(current[key]) ? current[key] : {}), ...validated[key] };
    }
    let persisted;
    try {
        const profileDir = getProfileDir() ?? undefined;
        const expected = boundAccountIdOf(options, current) || undefined;
        const { revision, accountId } = readSnapshot(current.access, profileDir, expected);
        if (expectedAccountId !== (accountId.length === 0 ? null : accountId)) {
            return rpcFailure(RPC_ERROR_CODES.accountChanged, '微信账号已变化，请刷新配置后重试。');
        }
        if (validated.access !== undefined && payload.accessRevision !== revision) {
            return rpcFailure(RPC_ERROR_CODES.configConflict, new AccessConfigConflict().message);
        }
        // accessCondition 的账号字段同时给 accountId 与旧名 appId：setup/persist.js 由
        // setup 组改写，字段名可能尚未对齐，两边都传保证版本校验可比。
        const accessCondition = validated.access === undefined
            ? undefined
            : { revision, fallback: current.access, accountId: expected, appId: expected };
        persisted = options.onUpdateConfig === undefined
            ? updateProfileConfig(validated, profileDir, undefined, accessCondition)
            : options.onUpdateConfig(validated);
    }
    catch (error) {
        if (error instanceof AccessConfigConflict) {
            return rpcFailure(RPC_ERROR_CODES.configConflict, error.message);
        }
        return rpcFailure('config/persist-failed', '无法读取或保存配置，请检查 profile 配置文件。');
    }
    if (!persisted) {
        return rpcFailure('config/persist-failed', '无法定位 profile 目录或写入失败');
    }
    logger.info('配置已保存，插件将自动重载');
    return rpcOk({ ok: true, message: '配置已保存，插件将自动重载（进行中的对话将重置）' });
}
