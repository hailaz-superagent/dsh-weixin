/**
 * /model —— 查看或切换模型。
 *
 * 微信没有可点击的选项（qqbot 用 `<qqbot-cmd-input>` 生成点击项），列表只给
 * 纯文本，用户照抄「/model provider/model」即可切换。
 */
import { callSession } from './manager-bridge.js';
import { commandArgLine } from '../shared/command-protocol.js';

function managerOf(deps, cmdCtx) {
    return cmdCtx?.manager ?? deps?.manager;
}

function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}

export function modelCommand(deps) {
    return {
        name: 'model',
        category: 'agent',
        scope: 'all',
        description: '查看或切换模型（用法: /model [provider/model]）',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            const userId = cmdCtx.userId;
            const args = commandArgLine(cmdCtx);

            // 无参数：显示当前模型 + 可用模型列表
            if (!args) {
                const current = callSession(manager, 'getEffectiveModel', userId);
                let models = [];
                try {
                    models = (await manager?.listAvailableModels?.()) ?? [];
                }
                catch (err) {
                    return `读取模型列表失败：${errorText(err)}`;
                }
                let currentDisplay = '宿主默认配置';
                if (current) {
                    const matched = models.find((m) => m.provider === current.provider && m.id === current.model);
                    currentDisplay = matched?.name ?? `${current.provider}/${current.model}`;
                }
                const lines = ['🤖 模型配置', '', `当前模型：${currentDisplay}`];
                if (models.length > 0) {
                    lines.push('', '可用模型：');
                    models.forEach((m, index) => {
                        const modelPath = `${m.provider}/${m.id}`;
                        const name = m.name && m.name !== modelPath ? ` — ${m.name}` : '';
                        lines.push(`${index + 1}. ${modelPath}${name}`);
                    });
                    lines.push('', '切换写法：/model provider/model');
                }
                else {
                    lines.push('', '宿主没有返回可选模型，仍可用 /model provider/model 手动指定。');
                }
                return lines.join('\n');
            }

            // 解析 provider/model 格式
            let provider;
            let model;
            if (args.includes('/')) {
                const parts = args.split('/');
                provider = (parts[0] ?? '').trim();
                model = parts.slice(1).join('/').trim();
            }
            else {
                // 仅指定 model 名，provider 从当前路由继承
                const current = callSession(manager, 'getEffectiveModel', userId);
                provider = current?.provider ?? '';
                model = args;
            }
            if (!provider || !model) {
                return '用法：/model provider/model\n示例：/model deepseek-official/deepseek-v4-flash\n（只写模型名时，provider 沿用当前模型）';
            }
            if (typeof manager?.setModelOverride !== 'function')
                return '当前部署不支持在聊天里切换模型。';
            try {
                await callSession(manager, 'setModelOverride', userId, { provider, model });
            }
            catch (err) {
                return `切换失败：${errorText(err)}`;
            }
            return `✅ 模型已切换：${provider}/${model}\n立即生效，对话上下文保留。`;
        },
    };
}
