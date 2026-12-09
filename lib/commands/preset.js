/**
 * /preset —— 查看或切换 agent preset。
 * 与 /model 一样只给纯文本清单，用户手打 `/preset <id>` 切换。
 */
import { callSession } from './manager-bridge.js';
import { commandArgLine } from '../shared/command-protocol.js';

function managerOf(deps, cmdCtx) {
    return cmdCtx?.manager ?? deps?.manager;
}

function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}

export function presetCommand(deps) {
    return {
        name: 'preset',
        category: 'agent',
        scope: 'all',
        description: '查看或切换 agent preset（用法: /preset [id]）',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            const userId = cmdCtx.userId;
            const args = commandArgLine(cmdCtx);

            // 无参数：列出可用 preset + 当前
            if (!args) {
                let presets = [];
                try {
                    presets = (await manager?.listPresets?.()) ?? [];
                }
                catch (err) {
                    return `读取 preset 列表失败：${errorText(err)}`;
                }
                if (presets.length === 0)
                    return '当前部署没有可用的 agent preset。';
                const currentId = callSession(manager, 'getEffectivePreset', userId);
                const lines = ['🧩 Agent Preset', '', `当前：${currentId ?? '默认'}`];
                lines.push('', '可用 preset：');
                presets.forEach((p, index) => {
                    const display = p.name ? `${p.name}（${p.id}）` : p.id;
                    lines.push(`${index + 1}. ${display}`);
                });
                lines.push('', '切换写法：/preset <id>');
                lines.push('重置默认：/preset reset');
                return lines.join('\n');
            }

            // reset / default：清除 per-user 覆盖，回到默认
            if (args === 'reset' || args === 'default') {
                const outcome = await callSession(manager, 'clearPresetOverride', userId);
                if (outcome === undefined)
                    return '当前部署不支持在聊天里切换 preset。';
                return outcome.ok ? '✅ 已重置为默认 preset（新会话生效）' : '重置失败';
            }

            // 切换到指定 preset
            const outcome = await callSession(manager, 'setPresetOverride', userId, args);
            if (outcome === undefined)
                return '当前部署不支持在聊天里切换 preset。';
            if (!outcome.ok) {
                switch (outcome.reason) {
                    case 'unavailable':
                        return '当前部署不支持 agent preset（agentPresets 服务未注入）';
                    case 'unknown-preset':
                        return `未知 preset：${args}`;
                    case 'broken':
                        return `preset ${args} 加载失败：${outcome.message ?? '未知错误'}`;
                    default:
                        return `切换失败：${outcome.message ?? '未知错误'}`;
                }
            }
            return `✅ preset 已切换：${args}\n新会话生效（当前会话保持原 preset，发送 /new 后生效）。`;
        },
    };
}
