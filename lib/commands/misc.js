/**
 * 微信侧的小命令：/stop、/whoami、/version。
 *
 * qqbot 的 /bot-ping 依赖 QQ 网关时间戳，微信没有等价语义，已删除。
 */
import { PLUGIN_VERSION } from '../shared/index.js';
import { callSession, recordOf } from './manager-bridge.js';

function managerOf(deps, cmdCtx) {
    return cmdCtx?.manager ?? deps?.manager;
}

/** /stop — 中止当前生成 */
export function stopCommand(deps) {
    return {
        name: 'stop',
        category: 'agent',
        scope: 'all',
        description: '中止当前生成',
        handler: (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            const agent = cmdCtx.agent ?? recordOf(manager, cmdCtx.userId)?.agent;
            if (!agent)
                return '还没有开始过对话，直接发消息就能聊。';
            // 会话存在不等于正在生成：只有 agent 处于 running 才算有进行中的回复
            if (agent.status !== 'running')
                return '当前没有进行中的生成。';
            // cancel 会让当前轮以 turn/end (kind=interrupted) 收尾，
            // 出站侧据此 flush 已生成的文本并关闭流式会话。
            agent.cancel({ kind: 'user' });
            return '已中止 ⛔';
        },
    };
}

/**
 * /whoami — 查看自己的微信用户 id。
 *
 * 微信 iLink 只给 `from_user_id`（形如 `wxid_xxxx@im.wechat`），白名单/配对码
 * 认领用的就是这个值。命令名从 qqbot 的 /bot-me 改成 /whoami（不再是 OpenID 语义）。
 */
export function whoamiCommand(_deps) {
    return {
        name: 'whoami',
        category: 'weixin',
        scope: 'all',
        description: '查看你的微信用户 ID',
        handler: (cmdCtx) => {
            const userId = String(cmdCtx.userId ?? '').trim();
            if (!userId)
                return '拿不到你的微信用户 ID，可能这条消息缺少发送者信息。';
            return `🆔 你的微信用户 ID：${userId}\n（这个 id 用于白名单与配对码认领。）`;
        },
    };
}

/** /version — 查看插件版本与当前模型 */
export function versionCommand(deps) {
    return {
        name: 'version',
        category: 'weixin',
        scope: 'all',
        description: '查看版本信息',
        handler: (cmdCtx) => {
            const manager = managerOf(deps, cmdCtx);
            const current = callSession(manager, 'getEffectiveModel', cmdCtx.userId);
            const modelInfo = current ? `${current.provider}/${current.model}` : '宿主默认';
            return `dsh-weixin v${PLUGIN_VERSION} | 模型：${modelInfo}`;
        },
    };
}
