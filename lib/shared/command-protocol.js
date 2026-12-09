/**
 * 斜杠命令的纯文本协议 —— gateway 分发器与命令表共用的最小解析。
 *
 * 微信没有按钮、也没有 QQ 的 `<qqbot-cmd-input>` 标签，命令一律是用户手打的
 * 「/命令 参数…」。这里只做归一化：全角斜杠、首尾空白、中文全角空格都按普通
 * 输入处理；命令名统一小写匹配（大小写不敏感）。
 *
 * 本模块零依赖，供 gateway/pipeline.js 与 lib/commands/* 共用。
 */

/** 可接受的前缀字符：半角 `/` 与全角 `／`（手机中文输入法常见）。 */
const COMMAND_PREFIXES = ['/', '／'];

/** 这条文本看起来是不是一条斜杠命令。 */
export function isCommandLine(text) {
    if (typeof text !== 'string')
        return false;
    const trimmed = text.trim();
    return trimmed.length > 1 && COMMAND_PREFIXES.includes(trimmed[0]);
}

/**
 * 解析一行命令文本。
 *
 * @param {string} text 用户原始输入
 * @returns {{name: string, args: string[], raw: string} | undefined}
 *   `name` 不含前缀且已小写；`args` 按空白切分（全角空格也算分隔）；
 *   不是命令行、或有前缀无命令名时返回 undefined。
 */
export function parseCommandLine(text) {
    if (!isCommandLine(text))
        return undefined;
    const raw = text.trim();
    const body = raw.slice(1).trim();
    if (!body)
        return undefined;
    const tokens = body.split(/[\s\u3000]+/).filter(Boolean);
    const name = tokens[0]?.toLowerCase();
    if (!name)
        return undefined;
    return { name, args: tokens.slice(1), raw };
}

/** 命令参数拼回单行字符串（provider/model、preset id 这类需要保留原样的场景）。 */
export function commandArgLine(cmdCtx) {
    const args = Array.isArray(cmdCtx?.args)
        ? cmdCtx.args
        : (parseCommandLine(cmdCtx?.text)?.args ?? []);
    return args.join(' ').trim();
}
