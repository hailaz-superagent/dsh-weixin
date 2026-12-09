import { RULES_SECTION_NAME, RULES_ORDER, RULES_TEXT } from "./rules.js";
import { PERSONA_SECTION_NAME, PERSONA_ORDER, selectPersonaText } from "./persona.js";
import { EXTRA_SECTION_NAME, EXTRA_ORDER, selectExtraPrompt } from "./extra.js";
import { TURN_META_CONTEXT_NAME, TURN_META_ORDER } from "./turn-meta.js";

/**
 * 在 agent.ctx 上安装微信 prompt sections/contexts；返回可更新的句柄。
 *
 * @param agentCtx 宿主的 agent 级 ctx（须能取到 systemPrompt 服务）
 * @param entry `{ scope?, personaCard(), extraPrompts(), turnContext?() }`
 */
export function installWeixinPrompt(agentCtx, entry) {
    const service = agentCtx.get('systemPrompt');
    if (service === undefined)
        throw new Error('当前宿主缺少 systemPrompt 服务，无法注入微信 prompt');
    const disposers = [];
    disposers.push(service.section({ name: RULES_SECTION_NAME, order: RULES_ORDER, text: RULES_TEXT }));
    disposers.push(service.section({ name: PERSONA_SECTION_NAME, order: PERSONA_ORDER, text: () => selectPersonaText(entry.personaCard(), entry.scope) }));
    disposers.push(service.section({ name: EXTRA_SECTION_NAME, order: EXTRA_ORDER, text: () => selectExtraPrompt(entry.extraPrompts()) }));
    // The Host claims its inbox before assembly, but appends user/message only after
    // assembly. Resolve the durable claim instead of observing the previous input.
    // interpolate: false 防止用户文本中的 {{...}} 被插值；旧版类型无此字段，push 处断言桥接。
    // 个人微信没有群聊背景（原 group background context 已删除），只剩本轮元信息。
    disposers.push(service.context({
        name: TURN_META_CONTEXT_NAME,
        order: TURN_META_ORDER,
        interpolate: false,
        text: () => entry.turnContext?.()?.turnMetaText ?? '',
    }));
    return {
        dispose() { for (const dispose of disposers.reverse())
            dispose(); },
    };
}
