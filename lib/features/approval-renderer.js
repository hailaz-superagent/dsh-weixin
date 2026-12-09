/**
 * 审批渲染：把 `approval/request` 渲染成微信纯文本 + 编号选项。
 *
 * dsh 的审批 outcome 是闭合集合（allowed-once / rejected / cancelled /
 * unavailable），没有 QQ 那种按钮，也没有 allow-always，因此固定两个选项：
 *   1. 允许一次 → allowed-once
 *   2. 拒绝     → rejected
 * 用户回复 1/2（或 y/n、同意/拒绝）即可。
 */

/** 命令原文的展示上限：完整命令可能很长，超出截断，避免刷屏 */
const COMMAND_CLIP = 1500;

/**
 * 把审批请求渲染成文本。
 * @param {object} request ApprovalRequestEvent
 * @param {string} [command] 被 gate 的命令原文（从 session log 按 callId 找回）
 */
export function buildApprovalText(request, command) {
    const lines = ['🔐 执行审批', ''];
    lines.push(`🔧 工具：${request?.toolName ?? '未知工具'}`);
    const clipped = typeof command === 'string' && command.trim() ? command.trim() : '';
    if (clipped) {
        lines.push('');
        lines.push(clipped.length <= COMMAND_CLIP ? clipped : `${clipped.slice(0, COMMAND_CLIP)}…`);
    }
    const reason = String(request?.reason ?? '').trim();
    if (reason)
        lines.push('', `📝 ${reason}`);
    lines.push('');
    lines.push('1. ✅ 允许一次');
    lines.push('2. ❌ 拒绝');
    lines.push('');
    lines.push('回复 1 或 y 同意，回复 2 或 n 拒绝。');
    return lines.join('\n');
}

/** 审批结论的确认回执 */
export function formatApprovalAck(outcome) {
    return outcome === 'allowed-once' ? '✅ 已允许执行。' : '❌ 已拒绝执行。';
}

/** 用户回复了看不懂的内容时的提示（不改变待批状态） */
export const APPROVAL_HINT = '还有一条审批在等你决定：回复 1（或 y）允许，回复 2（或 n）拒绝。';
