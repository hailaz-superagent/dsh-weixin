/**
 * 会话类命令：/new（/reset /clear）、/unarchive、/continue。
 *
 * 单聊语义：一个微信用户只有一条会话，因此命令只需要微信用户 id，不再有
 * qqbot 的 scope/peerId 与群分支。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { callSession, recordOf } from './manager-bridge.js';
import { formatRelativeTime } from '../shared/utils.js';

function managerOf(deps, cmdCtx) {
    return cmdCtx?.manager ?? deps?.manager;
}

function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}

/** /new（别名 /reset /clear）— 开始新会话 */
export function newCommand(deps) {
    return {
        name: ['new', 'reset', 'clear'],
        category: 'agent',
        scope: 'all',
        description: '开一条新会话（旧会话保留，可 /use 切回）',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            const start = manager?.startNewSession ?? manager?.remove;
            if (typeof start !== 'function')
                return '会话管理还不可用，暂时不能开新会话。';
            try {
                const outcome = await start.call(manager, cmdCtx.userId);
                const index = outcome?.index;
                return index ? `已开启新会话 ✓（第 ${index} 条，旧会话保留，发送 /list 查看）` : '已开启新会话 ✓';
            }
            catch (err) {
                return `开新会话失败：${errorText(err)}`;
            }
        },
    };
}

/**
 * /unarchive（别名 /restore）— 取消当前会话的归档。
 *
 * 归档会话的消息会被宿主门禁丢弃（不进会话、模型不跑），在微信里除了开新会话
 * 没有别的出路；这条命令把「去 DSH 手动取消归档」这一步搬到聊天里。
 */
export function unarchiveCommand(deps) {
    return {
        name: ['unarchive', 'restore'],
        category: 'agent',
        scope: 'all',
        description: '取消归档当前会话（归档后消息不会被处理）',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            if (typeof manager?.unarchive !== 'function')
                return '会话管理还不可用，暂时不能恢复对话。';
            const outcome = await callSession(manager, 'unarchive', cmdCtx.userId);
            switch (outcome) {
                case 'ok':
                    return '✅ 已恢复这条对话，接着说就行。刚才没处理的那条消息需要重发一次。';
                case 'not-archived':
                    return '这条对话没有被归档，直接发消息就能继续。';
                case 'no-session':
                    return '还没有开始过对话，直接发消息就能聊。';
                default:
                    return '⚠️ 没能恢复这条对话。请在 DSH 的「已归档」里恢复它，然后再试。';
            }
        },
    };
}

/**
 * /continue —— 让助手接着上一轮被中断的内容继续说。
 *
 * DSH 的 agent 没有「续写同一轮」的 API（/stop 后本轮以 turn/end 收尾）；
 * 这里采用与「用户自己发一句继续」等价的做法：往当前会话投递一条内容为
 * 「继续」的用户消息，由宿主起新一轮，上下文（含被中断前的工具结果）都在
 * 会话历史里，模型能接着做。
 *
 * 只做纯文本输入，不伪造助手输出；`source` 用宿主标准 `{kind:'user'}`，
 * 出站据此按主动回合策略推送回微信（proactiveDelivery 默认 c2c）。
 */
export function continueCommand(deps) {
    return {
        name: 'continue',
        category: 'agent',
        scope: 'all',
        description: '让助手接着上次中断的内容继续',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            const agent = cmdCtx.agent ?? recordOf(manager, cmdCtx.userId)?.agent;
            if (!agent)
                return '还没有开始过对话，直接发消息就能聊。';
            if (agent.status === 'running')
                return '助手正在生成中，等这一轮结束，或先发送 /stop 中止。';
            if (typeof agent.followup !== 'function')
                return '当前会话不支持继续，直接发一条消息即可。';
            const message = createUserMessage({
                content: [{ type: 'text', text: '继续' }],
                source: { kind: 'user' },
            });
            try {
                agent.followup(message);
            }
            catch (err) {
                return `继续失败：${errorText(err)}`;
            }
            return '▶️ 已请助手接着上面的内容继续。';
        },
    };
}

/** /list — 列出该微信用户的全部会话，标出当前活动会话 */
export function listCommand(deps) {
    return {
        name: ['list', 'sessions'],
        category: 'agent',
        scope: 'all',
        description: '列出你的会话（/use 切换）',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            if (typeof manager?.listSessions !== 'function')
                return '会话管理还不可用，暂时不能列出会话。';
            const items = manager.listSessions(cmdCtx.userId);
            if (items.length === 0)
                return '还没有会话，直接发消息就能开始。';
            const lines = [`📚 你的会话（共 ${items.length} 条）`];
            for (const item of items) {
                const mark = item.active ? '●' : '○';
                const title = item.title || '未命名会话';
                const when = item.lastUsedAt ? `  ${formatRelativeTime(item.lastUsedAt)}` : '';
                lines.push(`${mark} ${item.index}. ${title}${when}`);
            }
            lines.push('', '发送 /use <序号> 切换，/new 开新会话。');
            return lines.join('\n');
        },
    };
}

/** /use — 切到目录里的第 n 条会话（切走的会话保留，随时可回来） */
export function useCommand(deps) {
    return {
        name: 'use',
        category: 'agent',
        scope: 'all',
        description: '切换会话（用法: /use <序号>）',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            if (typeof manager?.switchSession !== 'function')
                return '会话管理还不可用，暂时不能切换会话。';
            const raw = cmdCtx.args?.[0] ?? cmdCtx.text ?? '';
            const n = Number(String(raw).trim());
            if (!Number.isInteger(n) || n <= 0)
                return '用法：/use <序号>，序号见 /list。';
            let outcome;
            try {
                outcome = await manager.switchSession(cmdCtx.userId, n);
            }
            catch (err) {
                return `切换失败：${errorText(err)}\n如果这条会话已被归档，先去 DSH 里取消归档。`;
            }
            switch (outcome?.ok) {
                case 'switched':
                    return `✅ 已切到第 ${outcome.index} 条${outcome.title ? `：${outcome.title}` : ''}`;
                case 'same':
                    return '已经在这一条了。';
                case 'busy':
                    return '当前这一轮还在生成，等它结束或先发送 /stop，再切换。';
                case 'out-of-range':
                    return `没有第 ${n} 条，你一共有 ${outcome.count ?? 0} 条。发送 /list 查看。`;
                default:
                    return '没能切换会话，请稍后再试。';
            }
        },
    };
}
