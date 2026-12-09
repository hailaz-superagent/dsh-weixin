/**
 * dsh-weixin 插件配置 Schema
 *
 * 微信这一侧没有群聊（个人微信 Source 只处理单聊），因此配置里没有群相关项；
 * 群聊语义由 qqbot 的 requireMention/groupPrompt 等字段承担，这里整体移除。
 */
import Schema from '@deepseek-ai/schemastery';
import { MESSAGE_HANDLING_MODES } from './shared/message-handling-mode.js';

/** 访问控制子 Schema（独立导出：config 路由的服务端校验复用） */
export const AccessControlSchema = Schema.object({
    c2cMode: Schema.union(['open', 'allowlist', 'disabled']).default('open')
        .description('私聊访问模式：open=任何人可聊，allowlist=仅白名单，disabled=不响应'),
    commandMode: Schema.union(['open', 'allowlist', 'disabled']).default('open')
        .description('斜杠命令模式（所有人／白名单／关闭）'),
    c2cAllow: Schema.array(Schema.string()).default([])
        .description('私聊白名单（微信用户 id，形如 xxx@im.wechat）'),
});

export const ConfigSchema = Schema.object({
    token: Schema.string().default('')
        .description('iLink 机器人 token（扫码绑定后自动写入；也可直接粘贴）'),
    accountFile: Schema.string().default('')
        .description('登录脚本写出的凭据 JSON 路径；相对路径以插件数据目录为基准。优先级低于 token'),
    accountId: Schema.string().default('')
        .description('账号 id（区分轮询游标）；登录文件里有账号 id 时留空即可'),
    baseUrl: Schema.string().default('https://ilinkai.weixin.qq.com')
        .description('iLink 网关地址；扫码发生 IDC 重定向时登录结果会覆盖'),
    pollTimeoutSeconds: Schema.number().default(35)
        .description('长轮询超时（秒），网关可建议其他值'),
    ackDelaySeconds: Schema.number().default(4)
        .description('超过这个秒数还没发出回复时，先发一条“收到，正在处理…”；0 关闭'),

    provider: Schema.string().description('LLM provider name'),
    model: Schema.string().description('Model name'),
    preset: Schema.string().description('Agent preset id'),
    cwd: Schema.string().description('Agent working directory (default ~/.dsh-weixin/workspace)'),
    directPrompt: Schema.string().description('私聊额外 system prompt'),

    textChunkLimit: Schema.number().default(2000)
        .description('单条消息最大字符数（微信网关实测 2700 可用，2000 留余量）'),
    sessionIdleTimeout: Schema.number().default(30 * 60 * 1000)
        .description('会话闲置超时(ms)，<=0 不回收'),
    maxQueue: Schema.number().default(20).description('并发队列最大长度'),
    messageHandlingMode: Schema.union(MESSAGE_HANDLING_MODES).default('queue')
        .description('消息处理方式：排队=当前任务结束后处理新消息，插话=新消息补充到当前任务'),
    processingTimeoutMs: Schema.number().default(30 * 60 * 1000)
        .description('处理超时(ms)，超时中断当前 turn；<=0 不超时'),
    askTimeoutMs: Schema.number().default(5 * 60 * 1000)
        .description('待答问题超时(ms)，超时自动拒绝并提示'),

    access: AccessControlSchema.default({
        c2cMode: 'open',
        commandMode: 'open',
        c2cAllow: [],
    }).description('访问控制'),

    showToolResults: Schema.boolean().default(false)
        .description('是否展示工具调用成功结果（错误始终展示）'),
    debug: Schema.boolean().default(false),

    media: Schema.object({
        enabled: Schema.boolean().default(true).description('是否启用富媒体（图片/文件/视频下载 + OCR/视觉分析）'),
        maxMB: Schema.number().default(20).description('富媒体大小上限(MB)，微信单条上限 20MB'),
        ttlHours: Schema.number().default(24).description('富媒体存活时长(小时)，0=永不过期'),
    }).default({ enabled: true, maxMB: 20, ttlHours: 24 }).description('富媒体配置'),

    vision: Schema.object({
        enabled: Schema.boolean().default(false).description('是否启用视觉理解（weixin_describe_image 工具）'),
        provider: Schema.string().default('').description('视觉模型 provider（dsh 注册的 llm adapter）'),
        model: Schema.string().default('').description('视觉模型 id'),
        defaultPrompt: Schema.string().default('Describe this image in detail.').description('默认描述 prompt'),
        maxBytes: Schema.number().default(10 * 1024 * 1024).description('图片字节上限'),
        maxTokens: Schema.number().default(1024).description('输出 token 上限'),
        timeoutMs: Schema.number().default(120000).description('视觉调用超时(ms)'),
    }).default({
        enabled: false, provider: '', model: '',
        defaultPrompt: 'Describe this image in detail.',
        maxBytes: 10 * 1024 * 1024, maxTokens: 1024, timeoutMs: 120000,
    }).description('视觉理解配置'),

    sendFile: Schema.object({
        restrictPaths: Schema.boolean().default(true).description('是否启用路径白名单（默认 true，仅允许 media + cwd + extraRoots）'),
        extraRoots: Schema.array(Schema.string()).default([]).description('额外允许访问的根目录'),
        sendPresentedFiles: Schema.boolean().default(true).description('是否将 present 声明的交付文件发送到当前会话'),
        maxFiles: Schema.number().default(4).description('单轮最多投递的交付文件数'),
    }).default({
        restrictPaths: true, extraRoots: [], sendPresentedFiles: true, maxFiles: 4,
    }).description('附件发送配置'),

    proactiveDelivery: Schema.object({
        externalTurns: Schema.union(['off', 'c2c']).default('c2c')
            .description('非微信输入（如桌面续聊）的回合是否推送到微信：off=不推送，c2c=仅私聊'),
    }).default({ externalTurns: 'c2c' }).description('主动推送策略（定时任务等服务回合始终推送）'),
});
