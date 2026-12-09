import { SINGLE_CHAT_SCOPE } from "./scope.js";

export const PERSONA_SECTION_NAME = 'weixin:persona';
export const PERSONA_ORDER = 440;

/**
 * 场景标记：`## 标题（单聊）` 这类写法只在对应场景注入。
 *
 * 个人微信只有单聊一种场景，因此：
 * - 单聊/私聊/direct/dm/c2c 标记 → 单聊注入；
 * - 群聊/group 标记 → 永不注入（本插件没有群聊，留着的群专用小节不能污染单聊 prompt）。
 */
const MODE_TAGS = [
    { scope: SINGLE_CHAT_SCOPE, re: /[\[〔（(]\s*(?:单聊|私聊|direct|dm|c2c)\s*[\]〕）)]/gi },
];
const DROP_TAGS = [
    { scope: 'never', re: /[\[〔（(]\s*(?:群聊|group)\s*[\]〕）)]/gi },
];

function matchTag(tags, heading) {
    for (const tag of tags) {
        tag.re.lastIndex = 0;
        if (tag.re.test(heading))
            return tag.scope;
    }
    return undefined;
}

function detectMode(heading) {
    return matchTag(MODE_TAGS, heading) ?? matchTag(DROP_TAGS, heading) ?? 'all';
}

function stripModeTags(heading) {
    let out = heading;
    for (const tag of [...MODE_TAGS, ...DROP_TAGS]) {
        tag.re.lastIndex = 0;
        out = out.replace(tag.re, '');
    }
    return out.replace(/[ \t]+$/, '').replace(/[ \t]{2,}/g, ' ').trim();
}

/** 按 markdown 标题把人设卡拆成小节，并识别场景标记。 */
export function parsePersonaSections(card) {
    const sections = [];
    let current = null;
    for (const line of String(card ?? '').split('\n')) {
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (!heading) {
            if (!current) {
                current = { mode: 'all', heading: null, lines: [] };
                sections.push(current);
            }
            current.lines.push(line);
            continue;
        }
        const rawTitle = heading[2] ?? '';
        const title = stripModeTags(rawTitle);
        current = { mode: detectMode(rawTitle), heading: title, lines: [`${heading[1]} ${title}`] };
        sections.push(current);
    }
    return sections;
}

/** 取当前场景真正要注入的人设文本（剥标记、压空行）。 */
export function selectPersonaText(card, scope = SINGLE_CHAT_SCOPE) {
    return parsePersonaSections(card)
        .filter((section) => section.mode === 'all' || section.mode === scope)
        .map((section) => section.lines.join('\n'))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** 供 UI 预览：每个小节是否注入。 */
export function roleSectionReport(card, scope = SINGLE_CHAT_SCOPE) {
    return parsePersonaSections(card).map((section) => ({
        heading: section.heading ?? '(开头部分)',
        mode: section.mode,
        injected: section.mode === 'all' || section.mode === scope,
        chars: section.lines.join('\n').trim().length,
    }));
}
