/**
 * 连接状态 — 设置页展示用。
 *
 * 微信侧没有 WebSocket；「连接」由长轮询是否持续成功来定义：
 *   connecting → connected（首次成功轮询）→ error（连续失败）→ connected（恢复）
 *   staleToken：网关返回 token 过期（-14），必须重新扫码。
 *
 * 这里只维护状态与原因文案，不做任何网络动作。
 */
const REASON_MAX_LENGTH = 200;

function clip(text) {
    const value = String(text ?? '');
    return value.length > REASON_MAX_LENGTH ? `${value.slice(0, REASON_MAX_LENGTH)}…` : value;
}

export function createConnectionStatus() {
    let view = { state: 'connecting', since: Date.now() };
    let attempts = 0;
    let lastPollAt;
    let lastMessageAt;
    let account;

    const enter = (state, patch = {}) => {
        const changed = state !== view.state;
        if (changed) {
            if (state === 'connected')
                attempts = 0;
            view = { state, since: Date.now() };
        }
        if (Object.keys(patch).length > 0)
            view = { ...view, ...patch };
        return changed;
    };

    return {
        get() {
            return {
                ...view,
                ...(attempts > 0 ? { attempts } : {}),
                ...(lastPollAt !== undefined ? { lastPollAt } : {}),
                ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
                ...(account !== undefined ? { account } : {}),
            };
        },
        /** 启动时记录账号，设置页可先显示「正在连接 …」 */
        setAccount(value) {
            account = value;
        },
        /** 一次成功的长轮询（即使没有新消息） */
        poll() {
            lastPollAt = Date.now();
            enter('connected');
        },
        /** 成功处理一条消息 */
        message() {
            lastMessageAt = Date.now();
        },
        /** 轮询失败：第一次失败就降级为 error，原因取最后一条错误 */
        failure(error) {
            attempts += 1;
            const message = error instanceof Error ? error.message : String(error);
            enter('error', { reason: clip(message), attempts });
        },
        /** token 失效：必须重新扫码 */
        staleToken() {
            enter('stale', { reason: '登录凭证已失效，请重新扫码绑定', action: 'rebind' });
        },
        /** 凭据缺失（未绑定） */
        unbound() {
            enter('unbound');
        },
    };
}
