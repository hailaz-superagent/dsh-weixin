/**
 * 会话状态相关的用户可见文案（入站兜底与出站回合失败共用一份）。
 *
 * 微信没有可点击的指令标签（QQ 的 `<qqbot-cmd-input>` 是 QQ 官方 markdown
 * 能力），因此这里只用纯文本给出下一步动作，用户手打命令即可。
 */
/** 取消归档命令（commands/session.js 的 /unarchive） */
export const UNARCHIVE_COMMAND = '/unarchive';
/** 新会话命令（commands/session.js 的 /new，另有 /reset、/clear 别名） */
export const NEW_SESSION_COMMAND = '/new';

/**
 * 归档会话的提示。
 *
 * 面向普通用户：只说"对话被归档、消息没处理"，以及两条下一步动作，
 * 不出现归档门禁、写句柄这类内部术语。归档门禁在 `agent/pre-step` 就拒绝
 * 该会话的回合，本轮消息被丢弃（不进会话、模型没跑），所以必须说明"没处理"。
 */
export const ARCHIVED_SESSION_NOTICE = [
    '📦 这条对话已经归档，刚才的消息没有处理。',
    '',
    `想继续原来的内容，发送「${UNARCHIVE_COMMAND}」恢复对话；想重新开始，发送「${NEW_SESSION_COMMAND}」。`,
].join('\n');

/**
 * 会话被另一个窗口占用时的提示。
 *
 * 常见于电脑上的 DSH 开着同一条对话；不解释进程与句柄，只给可执行动作。
 */
export const SESSION_BUSY_NOTICE = [
    '⏳ 这条对话正被另一个窗口打开着（通常是电脑上的 DSH 还开着它），刚才的消息没有处理。',
    '',
    `在那边关掉这条对话后再发一次；也可以先开一段新对话：发送「${NEW_SESSION_COMMAND}」。`,
].join('\n');
