/**
 * 内置 weixin_send_file 工具 —— 把服务器上的本地文件发回当前微信对话。
 *
 *   - 发送目标默认自动定位（exec.agent → TurnTracker.targetFor /
 *     SessionManager.findByAgent → replyTarget = { userId }），无需模型传用户 id。
 *   - 按扩展名分发：图片 / 视频 / 语音 / 普通文件（交给 WeixinMediaSender）。
 *   - 路径白名单：默认只允许 media 目录 + agent cwd + extraRoots，可关闭。
 */
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { isPathAllowed, resolveAgentCwd, sendMediaFile } from './send-media.js';

/** 工具名（weixin 前缀避免与其他通道的同名工具冲突） */
export const SEND_FILE_TOOL_NAME = 'weixin_send_file';

const DESCRIPTION = '把当前微信对话里的本地文件发回给用户，支持图片、视频、语音和普通文件。'
    + '传文件在服务器上的绝对路径，必须是已经存在的文件。'
    + '当你生成了用户需要的文件（图表、报告、导出数据、截图等），'
    + '或用户要你把某个现成的图片/文件发给他时，用这个工具。';

/**
 * 当前会话的发送目标。
 *
 * 先用会话表把 agent 换成 SessionRecord，再问回合跟踪器「这一轮该怎么发」
 *（主动推送回合可能带 forceProactive）；拿不到计划就退回会话的 replyTarget。
 * 工具只在微信回合里被调用，两处都没有说明不是本插件的会话。
 */
function currentTarget(agent, manager, targets) {
    const record = manager.findByAgent?.(agent);
    const plan = record?.sessionId !== undefined
        ? targets?.targetFor?.(record.sessionId)
        : undefined;
    return plan ?? record?.replyTarget;
}

/** 注册 weixin_send_file 工具（tools 服务缺失时优雅降级，不阻断插件启动） */
export function registerSendFileTool(ctx, mediaSender, manager, config, logger, targets) {
    const tools = ctx.get('tools');
    if (!tools?.register) {
        logger.warn('im-weixin: tools 服务不可用，weixin_send_file 工具未注册');
        return;
    }
    const cwd = resolveAgentCwd(config.cwd);
    const definition = {
        name: SEND_FILE_TOOL_NAME,
        description: DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                file_path: {
                    type: 'string',
                    description: '要发送的文件在服务器上的绝对路径（图片/视频/语音/普通文件）。',
                },
            },
            required: ['file_path'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    fileName: { type: 'string' },
                    fileSize: { type: 'integer' },
                    userId: { type: 'string' },
                },
                required: ['fileName', 'fileSize', 'userId'],
                additionalProperties: false,
            },
            render: (_args, value) => {
                const v = value;
                return [{ type: 'text', text: `已发送 ${v.fileName} → 微信用户 ${v.userId}` }];
            },
        },
        async execute(args, exec) {
            const { file_path } = args;
            if (typeof file_path !== 'string' || file_path.length === 0) {
                throw new Error('weixin_send_file: `file_path` 必须是非空字符串');
            }
            // 1. 定位发送目标（本插件只有单聊，replyTarget 即 { userId }）
            const replyTarget = exec.agent !== undefined
                ? currentTarget(exec.agent, manager, targets)
                : undefined;
            if (replyTarget?.userId === undefined || replyTarget.userId === '') {
                throw new Error('weixin_send_file: 无法确定发送目标，请确认这条消息来自微信私聊');
            }
            // 2. 校验文件 + 路径白名单
            const absPath = resolve(file_path);
            if (!isPathAllowed(absPath, config.sendFile, cwd)) {
                throw new Error(`weixin_send_file: 文件不在允许的目录内: ${absPath}`);
            }
            if (!existsSync(absPath)) {
                throw new Error(`weixin_send_file: 文件不存在: ${absPath}`);
            }
            // 3. 按扩展名分类发送（与交付物投递共用 send-media 的分发实现）
            const fileName = basename(absPath);
            const result = await sendMediaFile(mediaSender, replyTarget, absPath);
            if (result.outcome === 'missing') {
                throw new Error(`weixin_send_file: 文件不存在或不可读: ${absPath}`);
            }
            if (result.outcome === 'failed') {
                throw new Error(`weixin_send_file: 发送失败: ${result.error}`);
            }
            logger.info(`im-weixin: weixin_send_file 发送 ${fileName} (${result.size} bytes) → ${replyTarget.userId}`);
            return {
                fileName,
                fileSize: result.size,
                userId: replyTarget.userId,
            };
        },
    };
    tools.register(definition);
    logger.info('im-weixin: weixin_send_file 工具已注册');
}
