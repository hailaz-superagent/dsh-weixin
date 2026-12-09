/**
 * 补充提示词：私聊的 config.directPrompt。由调用方每步现读 settings，即时生效。
 *
 * 个人微信只有单聊，原来按 group/direct 分离的取值收敛成单一路径。
 */
export const EXTRA_SECTION_NAME = 'weixin:extra';
export const EXTRA_ORDER = 460;
export const EXTRA_MAX_CHARS = 80_000;

/**
 * 取本场景的补充提示词；长度已在设置写入时校验，注入时保留完整内容。
 * @param prompts `{ direct?: string }`
 */
export function selectExtraPrompt(prompts) {
    const raw = prompts?.direct ?? '';
    return raw.trim();
}
