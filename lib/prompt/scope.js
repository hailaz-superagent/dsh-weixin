/**
 * 会话场景标记 —— 个人微信只有单聊这一种场景。
 *
 * 保留独立常量而不是到处写字面量：persona 卡片的场景标记、补充提示词取值、
 * session-manager 安装 prompt 时的 scope 都引用这里，改一处即可一致。
 */
export const SINGLE_CHAT_SCOPE = 'direct';
