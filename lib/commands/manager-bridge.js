/**
 * SessionManager 兼容桥 —— 命令与问答/审批文本通道共用的「会话定位」。
 *
 * 微信版 manager（session-core）把 qqbot 的 `(scope, peerId)` 双参收敛成单参
 * `userId`；热重载、分批合入或测试替身期间，两种形态可能同时存在。本文件把
 * 判定收在一处，调用方只写 `callSession(manager, 'remove', userId)`。
 *
 * 判定依据是 `sessionKey` 的形参个数（微信版 1 个，QQ 版 2 个），不能按各方法
 * 自己的 arity 判：`setModelOverride(scope, peerId, route)` 与微信版
 * `setModelOverride(userId, route)` 都是多参，分不出来。
 *
 * 这里不 import 任何宿主包，纯函数，便于单测。
 */

/** manager 是否仍是 qqbot 的 (scope, peerId) 形态 */
export function usesScopePairs(manager) {
    const fn = manager?.sessionKey;
    return typeof fn === 'function' && fn.length >= 2;
}

/**
 * 该微信用户的会话键。
 *
 * 优先用 manager.keyOf（lead 的 gateway 与 session-core 也按它对齐）；没有时
 * 退回 sessionKey，再没有就按 SPEC 第 1 节的 `weixin:<userId>` 兜底。
 * pending 表（问答/审批）与 cancelPending 必须用同一个函数算键，否则会话回收
 * 时清不掉待答项。
 */
export function sessionKeyOf(manager, userId) {
    const id = String(userId ?? '').trim();
    if (typeof manager?.keyOf === 'function') {
        try {
            return manager.keyOf(id);
        }
        catch {
            // 落到下面的推导
        }
    }
    if (typeof manager?.sessionKey === 'function') {
        try {
            return usesScopePairs(manager) ? manager.sessionKey('c2c', id) : manager.sessionKey(id);
        }
        catch {
            // 落到下面的兜底
        }
    }
    return `weixin:${id}`;
}

/**
 * 调用 manager 上的会话方法，自动适配单参/双参形态。
 * 方法不存在时返回 undefined（命令据此给「能力不可用」文案，不抛错打断回合）。
 */
export function callSession(manager, method, userId, ...rest) {
    const fn = manager?.[method];
    if (typeof fn !== 'function')
        return undefined;
    return usesScopePairs(manager)
        ? fn.call(manager, 'c2c', userId, ...rest)
        : fn.call(manager, userId, ...rest);
}

/** 按微信用户 id 取会话记录；没有会话时 undefined。 */
export function recordOf(manager, userId) {
    const record = callSession(manager, 'getSessionRecord', userId);
    if (record !== undefined)
        return record;
    // 新 manager 若只暴露按用户查的入口，再试一次（不改变主路径语义）
    const byUser = manager?.findByUserId;
    if (typeof byUser === 'function') {
        try {
            return byUser.call(manager, String(userId ?? ''));
        }
        catch {
            return undefined;
        }
    }
    return undefined;
}

/** 按 sessionId 取会话记录（waterfall answerer 只拿得到 agent 身份）。 */
export function recordBySessionId(manager, sessionId) {
    const fn = manager?.findBySessionId;
    if (typeof fn !== 'function' || !sessionId)
        return undefined;
    try {
        return fn.call(manager, sessionId);
    }
    catch {
        return undefined;
    }
}

/** 记录的会话键；record 字段名在 qqbot/微信两版间可能不同，统一在这里收口。 */
export function recordKeyOf(manager, record, userId) {
    return record?.sessionKey ?? record?.key ?? sessionKeyOf(manager, userId);
}
