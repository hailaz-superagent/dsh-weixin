/**
 * /status —— 查看当前会话状态。
 *
 * 只展示用户看得懂的信息（会话、模型、preset、消息数、最后活动）；
 * 拿不到字段就用 `—`，不为一个诊断命令抛错。
 */
import { formatRelativeTime } from '../shared/index.js';
import { callSession, recordBySessionId, recordOf } from './manager-bridge.js';

function managerOf(deps, cmdCtx) {
    return cmdCtx?.manager ?? deps?.manager;
}

export function statusCommand(deps) {
    return {
        name: 'status',
        category: 'weixin',
        scope: 'all',
        description: '查看当前会话状态',
        handler: async (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            const userId = cmdCtx.userId;
            const status = callSession(manager, 'getStatus', userId) ?? {};
            const record = recordOf(manager, userId)
                ?? (cmdCtx.sessionId ? recordBySessionId(manager, cmdCtx.sessionId) : undefined);
            const sessionId = cmdCtx.sessionId ?? status.sessionId ?? record?.sessionId;
            if (!sessionId)
                return '还没有开始过对话，直接发消息就能聊。';
            const route = callSession(manager, 'getEffectiveModel', userId);
            const provider = route?.provider ?? status.provider;
            const model = route?.model ?? status.model;
            const modelInfo = provider && model ? `${provider}/${model}` : '宿主默认';
            const preset = status.preset ?? record?.agentPreset;
            const messageCount = status.messageCount ?? '—';
            const lastActivity = status.lastActivity ?? record?.lastActivity;
            return [
                '📊 会话状态',
                `会话：${String(sessionId).slice(0, 8)}`,
                `模型：${modelInfo}`,
                `Preset：${preset ?? '无'}`,
                `消息数：${messageCount}`,
                `最后活动：${lastActivity ? formatRelativeTime(lastActivity) : '—'}`,
            ].join('\n');
        },
    };
}
