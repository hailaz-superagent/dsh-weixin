import { PLUGIN_VERSION } from '../shared/index.js';

/**
 * /help —— 查看所有指令。
 *
 * 微信侧只有纯文本：不用 Markdown 加粗（发送前会被 `plainWeixinText` 去掉），
 * 也不用 QQ 的可点击指令标签。清单从命令表生成，新增/改名自动同步。
 */
export function helpCommand(_deps, allCommands) {
    return {
        name: 'help',
        category: 'weixin',
        scope: 'all',
        description: '查看所有指令',
        handler: async () => {
            const agentCmds = [];
            const weixinCmds = [];
            for (const cmd of allCommands()) {
                if (cmd.hidden)
                    continue;
                (cmd.category === 'agent' ? agentCmds : weixinCmds).push(cmd);
            }
            const render = (cmds) => cmds.map((cmd) => {
                const names = Array.isArray(cmd.name) ? cmd.name : [cmd.name];
                const main = names[0] ?? '';
                const aliases = names.slice(1);
                const aliasText = aliases.length > 0
                    ? `（别名 ${aliases.map((alias) => `/${alias}`).join(' ')}）`
                    : '';
                return `/${main} — ${cmd.description ?? ''}${aliasText}`;
            });
            const lines = ['🤖 微信助手指令', ''];
            if (agentCmds.length > 0) {
                lines.push('【通用能力】', ...render(agentCmds), '');
            }
            if (weixinCmds.length > 0) {
                lines.push('【插件内置】', ...render(weixinCmds), '');
            }
            lines.push('常用写法：');
            lines.push('  /model               查看当前模型与可选模型');
            lines.push('  /model provider/model 指定模型（如 /model deepseek-official/deepseek-v4）');
            lines.push('  /preset              查看可选 preset');
            lines.push('  /preset <id>         切换 preset（新会话生效）');
            lines.push('');
            lines.push(`dsh-weixin v${PLUGIN_VERSION}`);
            return lines.join('\n');
        },
    };
}
