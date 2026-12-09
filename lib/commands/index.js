/**
 * 微信斜杠命令表。
 *
 * 命令是「用户手打 /命令」的纯文本通道：没有群聊、没有按钮、没有 QQ 的
 * `<qqbot-cmd-input>` 点击标签，因此 handler 一律返回纯文本字符串，由
 * gateway 的分发器按 textChunkLimit 分块发出（返回 `{kind:'noop'}` 表示
 * handler 自己已经发过）。
 *
 * 命令集（SPEC 第 3 节 C 组）：
 *   /help /new(/reset /clear) /unarchive /continue /model /preset
 *   /stop /status /whoami /version
 */
import { newCommand, listCommand, useCommand, unarchiveCommand, continueCommand } from './session.js';
import { modelCommand } from './model.js';
import { presetCommand } from './preset.js';
import { statusCommand } from './status.js';
import { helpCommand } from './help.js';
import { versionCommand, stopCommand, whoamiCommand } from './misc.js';

/** 从 deps / cmdCtx 里取 manager（分发器构造的 cmdCtx 优先）。 */
function managerOf(deps, cmdCtx) {
    return cmdCtx?.manager ?? deps?.manager;
}

/**
 * 命令访问门禁。
 *
 * 正常链路上 gateway 分发器已经拦过一次；这里再拦是因为 handler 也可能被
 * 直接调用（设置页的「试运行」、测试）。服务未注入时不阻断命令（返回
 * undefined），避免把「访问控制组件坏了」变成「所有命令都用不了」。
 */
function accessErrorOf(deps, cmdCtx) {
    const service = managerOf(deps, cmdCtx)?.accountAccess;
    if (!service)
        return undefined;
    const check = service.commandAccessError;
    if (typeof check !== 'function')
        return undefined;
    try {
        return check.call(service, cmdCtx?.userId ?? '') ?? undefined;
    }
    catch {
        return undefined;
    }
}

/**
 * 构建标准命令列表。
 * @param {{manager: object, config: object, logger?: object}} deps
 * @returns {Array<{name: string|string[], category: string, scope: string,
 *   description: string, hidden?: boolean, handler: Function}>}
 */
export function buildCommandList(deps) {
    const commands = [
        // 通用能力（底层 agent）
        newCommand(deps),
        listCommand(deps),
        useCommand(deps),
        unarchiveCommand(deps),
        continueCommand(deps),
        modelCommand(deps),
        presetCommand(deps),
        stopCommand(deps),
        // 微信特有
        versionCommand(deps),
        whoamiCommand(deps),
        statusCommand(deps),
    ];
    // help 需要访问完整列表（含自身），通过闭包惰性引用
    commands.push(helpCommand(deps, () => commands));
    for (const command of commands) {
        const original = command.handler;
        command.handler = (cmdCtx) => {
            const error = accessErrorOf(deps, cmdCtx);
            return error ? Promise.resolve(error) : original(cmdCtx);
        };
    }
    return commands;
}

/**
 * 命令清单（客户端设置页/配置端点用）。
 * scope 依访问模式映射：open=all、disabled=disabled、其余=owner。
 */
export function describeCommands(deps) {
    const access = deps?.manager?.accountAccess?.currentAccess?.();
    const mode = access?.commandMode ?? deps?.config?.access?.commandMode ?? 'open';
    return buildCommandList(deps)
        .map((command) => {
            const names = Array.isArray(command.name) ? command.name : [command.name];
            return {
                name: names[0] ?? '',
                aliases: names.slice(1),
                description: command.description ?? '',
                category: command.category,
                scope: mode === 'open' ? 'all' : mode === 'disabled' ? 'disabled' : 'owner',
                ...(command.hidden === true ? { hidden: true } : {}),
            };
        })
        .filter((descriptor) => descriptor.name !== '');
}
