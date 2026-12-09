/**
 * 问题渲染：把 `ask_user_question` 的一道题渲染成微信纯文本。
 *
 * 微信没有按钮（qqbot 用 QQ 的 inline keyboard），选项统一带编号，用户回复
 * 数字或直接说想法；多选时提示可以回复多个编号。发送前 `WeixinSender` 还会
 * 去掉 Markdown，所以这里只用纯文本，避免加粗星号漏到用户眼前。
 */

/** 选项列表的单行文本：`1. label · description` */
function optionLine(option, index) {
    const label = String(option?.label ?? '').trim() || `选项 ${index + 1}`;
    const description = String(option?.description ?? '').trim();
    return `${index + 1}. ${label}${description ? ` · ${description}` : ''}`;
}

/**
 * 渲染一道题。
 * @param {object} question 宿主 AskUserQuestionItem
 */
export function formatQuestion(question) {
    const lines = [];
    const header = String(question?.header ?? '').trim();
    if (header)
        lines.push(`【${header}】`);
    const multi = question?.multiSelect === true;
    const text = String(question?.question ?? '').trim();
    lines.push(multi ? `${text}（可多选）` : text);
    const detail = String(question?.detail ?? '').trim();
    if (detail)
        lines.push('', detail);
    const options = Array.isArray(question?.options) ? question.options : [];
    if (options.length > 0) {
        lines.push('');
        options.forEach((option, index) => lines.push(optionLine(option, index)));
        lines.push('');
        lines.push(multi
            ? '💡 回复编号多选（如 1,3），或直接输入你的想法'
            : '💡 回复编号选择，或直接输入你的想法');
    }
    else {
        lines.push('');
        lines.push('💡 直接回复你的答案');
    }
    return lines.join('\n');
}
