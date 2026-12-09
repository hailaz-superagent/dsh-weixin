/**
 * 超长代码块 → 文件。
 *
 * 微信里一屏放不下上千行代码，而切分成多条消息会把代码切成碎片、无法复制。
 * 这里在发送前把「超过阈值的围栏代码块」抽出来，改成发一个文件，正文只留一行
 * 说明。纯函数，便于单测。
 */

/** 语言 → 扩展名（未知语言回落 .txt） */
const EXTENSIONS = {
    javascript: 'js', js: 'js', mjs: 'mjs', cjs: 'cjs',
    typescript: 'ts', ts: 'ts', tsx: 'tsx', jsx: 'jsx',
    python: 'py', py: 'py', go: 'go', golang: 'go', rust: 'rs', rs: 'rs',
    java: 'java', kotlin: 'kt', kt: 'kt', swift: 'swift', ruby: 'rb', rb: 'rb',
    php: 'php', lua: 'lua', c: 'c', h: 'h', cpp: 'cpp', 'c++': 'cpp', hpp: 'hpp',
    cs: 'cs', csharp: 'cs', shell: 'sh', sh: 'sh', bash: 'sh', zsh: 'sh',
    sql: 'sql', json: 'json', yaml: 'yml', yml: 'yml', toml: 'toml', ini: 'ini',
    xml: 'xml', html: 'html', css: 'css', scss: 'scss', less: 'less',
    markdown: 'md', md: 'md', diff: 'diff', patch: 'patch', dockerfile: 'dockerfile',
    text: 'txt', txt: 'txt',
};

const FENCE = /^([ \t]*)```([^\n`]*)\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;

function extensionOf(language) {
    const key = String(language ?? '').trim().toLowerCase();
    return EXTENSIONS[key] ?? 'txt';
}

function stamp(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${String(date.getFullYear()).slice(2)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
        + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * 抽出超长代码块。
 *
 * @param {string} text 回复正文（Markdown）
 * @param {{minChars?: number, maxBlocks?: number, now?: Date}} [options]
 *        minChars：代码字符数达到该值就转文件（默认 1200）
 *        maxBlocks：一次最多转几个块，其余保留为文本（默认 4）
 * @returns {{text: string, files: Array<{name: string, content: string, language: string, chars: number}>}}
 */
export function extractCodeBlocks(text, options = {}) {
    const source = String(text ?? '');
    const minChars = options.minChars ?? 1200;
    const maxBlocks = options.maxBlocks ?? 4;
    const now = options.now ?? new Date();
    if (!source.includes('```'))
        return { text: source, files: [] };

    const files = [];
    const suffix = stamp(now);
    let counter = 0;
    const replaced = source.replace(FENCE, (whole, indent, info, body) => {
        const language = String(info ?? '').trim().split(/\s+/)[0] ?? '';
        const content = body.replace(/\s+$/, '');
        if (content.length < minChars || files.length >= maxBlocks)
            return whole;
        counter += 1;
        const name = `code-${suffix}-${counter}.${extensionOf(language)}`;
        files.push({ name, content: `${content}\n`, language, chars: content.length });
        return `${indent}[代码块已作为文件发送：${name}]`;
    });
    return { text: replaced, files };
}
