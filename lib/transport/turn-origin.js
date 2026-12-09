/**
 * 回合来源。一条 user/message 只说明它自己。
 *
 * - weixin：本插件入站的 user 消息。
 * - external：读者在别的界面输入。kind 仍是 user，但消息 id 不是本插件登记的。
 * - internal：宿主自己发起的一条消息，例如 schedule、已回答的提问、notice，
 *   或每轮注入的上下文。它不锁定回合；整轮都没有读者输入时，按服务回合主动推送到微信。
 *
 * 已知边界：一个 external 回合中途插入微信入站时会改判为被动，但本回合已创建的
 * 出站缓冲仍按创建时的目标发送（目标在缓冲创建时拍下，回合内不改）。
 */

/** 宿主自己发起的回合，不是读者在某个界面打的字。 */
const INTERNAL_KINDS = new Set(['schedule', 'user-question-reply']);

export function createTurnState(turn) {
    return { turn, origin: null, sawInternal: false };
}

/**
 * 按这一条消息自己的 source 归类。
 * `weixinOwned` 只在这条消息的 id 是本插件入站登记过的时候为真。
 */
export function classifyTurnInput(source, weixinOwned) {
    if (source?.form === 'notice')
        return 'internal';
    if (source?.kind !== undefined && INTERNAL_KINDS.has(source.kind))
        return 'internal';
    if (source?.kind !== 'user')
        return 'internal';
    return weixinOwned ? 'weixin' : 'external';
}

/** 把一条消息记进当前回合。internal 不抢归属；weixin 可以改判已经记成 external 的回合。 */
export function noteTurnInput(state, origin) {
    if (origin === 'weixin') {
        state.origin = 'weixin';
        return;
    }
    if (origin === 'external') {
        if (state.origin !== 'weixin')
            state.origin = 'external';
        return;
    }
    state.sawInternal = true;
}

/**
 * 本回合怎么发。
 * 尚无任何输入时保持被动：这是微信入站回合在第一条 user/message 之前的既有路径。
 */
export function deliveryMode(state) {
    if (state.origin === 'weixin')
        return 'passive';
    if (state.origin === 'external')
        return 'proactive';
    if (state.sawInternal)
        return 'proactive';
    return 'passive';
}
