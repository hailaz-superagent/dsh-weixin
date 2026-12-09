/**
 * 从命令上下文提取会话键。
 *
 * 个人微信只有单聊，会话键的唯一维度就是用户 id（入站 `from_user_id`，
 * 形如 `wxid_xxxx@im.wechat`），因此不再有 scope 概念；这里返回 `{ userId }`。
 *
 * 入站对象由 transport/inbound 组装，字段名可能是 fromUserId / userId / senderId
 * 之一（命令上下文历史上沿用 senderId），按优先级逐个兜。
 *
 * 名称保留 getScopePeer 以维持 `shared/index.js` 的既有导出（同文件是其它组的
 * 写入范围），语义已收敛为「取 peer」。
 */
export function getScopePeer(cmdCtx) {
    const msg = cmdCtx?.message ?? {};
    const userId = msg.fromUserId ?? msg.userId ?? msg.senderId ?? cmdCtx?.userId ?? '';
    return { userId: String(userId) };
}
