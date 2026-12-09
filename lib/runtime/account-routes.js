/**
 * 账号端点的方法处理器（bootstrap 经 registerPluginRpc 注册）
 *
 * 只做访问控制：配对码与两份名单（斜杠命令白名单 / 私聊白名单）。
 * 个人微信没有群聊，旧协议里的 allow-group 一律拒绝并给出可读原因。
 * 入参用微信用户 id 语义：`userId`（兼容旧字段名 `openid`）。
 */
import { ACCOUNT_METHODS, RPC_ERROR_CODES } from '../shared/rpc-protocol.js';
import { rpcFailure, rpcOk } from '../rpc-carrier.js';

function field(payload, name, empty = false) {
    const value = payload?.[name];
    if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > 100_000)
        throw new Error(`${name} 无效`);
    return value;
}

/** 微信用户 id（旧前端可能仍传 openid，两者等价） */
function userIdField(payload, empty = false) {
    const value = payload?.userId ?? payload?.openid;
    if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > 100_000)
        throw new Error('微信用户 id 无效');
    return value;
}

function pairPurpose(payload) {
    const purpose = payload?.purpose;
    if (purpose === 'allow-group')
        throw new Error('微信没有群聊，群白名单不可用');
    if (purpose !== 'owner' && purpose !== 'allow-c2c')
        throw new Error('认领用途无效');
    return purpose;
}

function pairPayload(payload) {
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload))
        return payload;
    throw new Error('请求参数无效');
}

/**
 * 创建账号端点的方法处理器。
 *
 * @param service - 账号访问服务（配对码与名单）
 * @param logger - 日志（可选；用于记录被拒绝的请求）
 */
export function createAccountRpcHandler(service, logger) {
    return async (method, payload) => {
        try {
            switch (method) {
                case ACCOUNT_METHODS.pairStatus:
                    return rpcOk(service.pairStatus());
                case ACCOUNT_METHODS.pairIssue: {
                    const body = pairPayload(payload);
                    const purpose = pairPurpose(body);
                    const previousCode = body.previousCode === undefined ? undefined : field(body, 'previousCode');
                    const previousClaims = previousCode
                        ? service.pairStatus().challenges.find(challenge => challenge.code === previousCode && challenge.purpose === purpose)?.claims ?? []
                        : [];
                    return rpcOk({ ...service.issuePairCode(purpose, previousCode), previousClaims, ...service.pairStatus() });
                }
                case ACCOUNT_METHODS.pairEnd: {
                    const body = pairPayload(payload);
                    const purpose = pairPurpose(body);
                    service.endPairCode(field(body, 'code'), purpose);
                    return rpcOk(service.pairStatus());
                }
                case ACCOUNT_METHODS.pairManual: {
                    const body = pairPayload(payload);
                    const purpose = pairPurpose(body);
                    const result = service.addManualMember(purpose, userIdField(body, true));
                    if (!result.ok)
                        return rpcFailure('pair/rejected', result.message);
                    return rpcOk({ ...result, ...service.pairStatus() });
                }
                case ACCOUNT_METHODS.pairRename: {
                    const body = pairPayload(payload);
                    const userId = userIdField(body);
                    const nickname = typeof body.nickname === 'string' ? body.nickname : '';
                    const result = service.renameMember(userId, nickname);
                    if (!result.ok)
                        return rpcFailure('pair/rejected', result.message);
                    return rpcOk({ ...result, ...service.pairStatus() });
                }
                case ACCOUNT_METHODS.pairRevoke: {
                    const body = pairPayload(payload);
                    const purpose = pairPurpose(body);
                    const result = service.revokePair(userIdField(body), purpose);
                    if (!result.ok)
                        return rpcFailure('pair/rejected', result.message);
                    return rpcOk({ ...result, ...service.pairStatus() });
                }
                default:
                    return rpcFailure(RPC_ERROR_CODES.unknownMethod, `未知方法: ${method}`);
            }
        }
        catch (error) {
            const message = error instanceof Error ? error.message : '配对操作失败';
            logger?.warn?.(`账号端点请求被拒绝（${method}）: ${message}`);
            return rpcFailure('pair/invalid', message);
        }
    };
}
