# dsh-weixin 实现契约（SPEC）

个人微信（iLink 机器人协议）接入 DeepSeek Harness 的 Host + Web 插件，架构对标
`@tencent-connect/dsh-qqbot`（下称 qqbot），把 QQ SDK 换成 iLink 客户端。

参考实现（只读，按需自查）：
- 本机已安装的 qqbot 插件包里的 `lib/`（编译产物，位于当前 profile 的依赖目录）
- 同一环境里个人微信通道（weixin Source）的 `weixin-*.ts` 与扫码登录脚本
- DSH 自带 `dsh-doc` skill 的 references 文档

## 0. 硬约束

- **纯 JS ESM，无构建步骤**：直接写 `lib/**/*.js`，`node --check` 必须通过。
- 运行时依赖只允许：`node:*`、`@deepseek-ai/schemastery`、`js-yaml`、`yaml`、`qrcode`，
  以及 `@deepseek-ai/dsh-*` 的宿主包（从 profile 解析）。
- **不要**写 profile 的 `package.json` / `cordis.patch.yml`，**不要**跑 pnpm / 安装插件
  （由 lead 统一做）。
- 只改自己任务范围内的文件；跨模块接口按本 SPEC，不要临时加导出。
- 文案默认中文；英文只出现在 `locale/en.json` 与代码注释里（注释可中文）。

## 1. 身份与命名

| 项 | 值 |
| --- | --- |
| 包名 | `dsh-weixin` |
| 插件行 id | `im-weixin` |
| sessionKey | `weixin:<accountId>:<userId>` |
| 数据目录 | `WEIXIN_DATA_DIR` 或 `~/.dsh-weixin`（`PLUGIN_HOME`） |
| 账号会话键 | 每个微信用户一条 DSH session（单聊；无群聊） |
| 用户 id | 形如 `wxid_xxxx@im.wechat`（入站 `from_user_id`） |

已由 lead 完成的基础设施（不要重写）：

- `lib/config.js` — ConfigSchema（schemastery），字段见文件
- `lib/shared/dirs.js` — `PLUGIN_HOME` / `resolveAgentCwd` / `resolveAllowedRoot`
- `lib/shared/rpc-protocol.js` — RPC 端点与方法名常量（`dsh-weixin/bind|config|account`）
- `lib/shared/session-notice.js` — 归档/占用文案
- `lib/protocol/ilink.js` — `ILinkClient`（getUpdates / sendItem / sendText / uploadMedia）
- `lib/protocol/media.js` — `prepareWeixinMedia`（下载+解密+落盘）
- `lib/protocol/outbound-media.js` — `extractWeixinMedia` / `mediaItem` / `readOutboundMedia`
- `lib/protocol/text.js` — `plainWeixinText` / `splitWeixinText`
- `lib/protocol/quotes.js` — 引用缓存
- `lib/protocol/login.js` — `fetchQrCode` / `pollQrStatus` / `credentialsFromStatus`
- `lib/protocol/context-tokens.js` — `WeixinStateStore`（轮询游标 + context_token）
- `lib/sender.js` — `WeixinSender`（`sendMarkdown` / `sendText` / `openStream()===undefined`）与 `WeixinMediaSender`

## 2. 核心运行模型

```
iLink getupdates 长轮询（gateway/bootstrap.js）
  → 每条消息：保存 context_token、去重、建 WeixinInbound
  → handleInbound(...)（transport/inbound.js）
      → 媒体下载（prepareWeixinMedia）
      → SessionManager.getOrCreate(userId) → record { agent, sessionId, handle }
      → agent.followup(message) / steer(message)
  → session/event 出站（transport/outbound.js）→ WeixinSender.sendMarkdown
```

`WeixinInbound`（inbound 自己定义并导出）：

```js
{
  msgId: string,              // message_id（去重键）
  seq?: number,
  fromUserId: string,         // 会话键
  toUserId?: string,
  createTimeMs?: number,
  messageType?: number,       // 2 = 机器人自己，跳过
  text: string,               // 纯文本（不含媒体标记）
  media: MediaRef[],          // {key,kind:'image'|'file'|'video',query?,url?,aeskey?,keyEncoding?,marker,name?}
  quote?: { text?: string, media?: MediaRef[], title?: string },
  contextToken?: string,
  clientId?: string,
}
```

`replyTarget` 统一为 `{ userId: string }`（qqbot 的 `{scope,targetId,msgId}` 不再需要）。

## 3. 分工与文件所有权

### A. session-core（子代理 A）

- `lib/session/session-manager.js`：从 qqbot 同名文件改写
  - key：`weixin:<accountId>:<userId>`；删除 group 相关分支
  - `installQQPrompt` → `installWeixinPrompt`（`lib/prompt/install.js`）
  - 失败提示文案改为微信语境；`record.replyTarget = {userId}`
  - 保留：singleflight、disposing、idle 回收、preset 挂载、resume 重试、`/new` 换会话
- `lib/session/session-id.js`、`idle-evictor.js`、`errors.js`、`types.js`、`index.js`：按需微调
- `lib/prompt/*`：把 QQ 语境改成微信（私聊、无群聊、无 @、`/help` 文案），删除群相关 section
- `lib/model/*`：`ModelResolver` / `prefs-store` / `settings-reader` 基本可留；去掉 qqbot 字样
- `lib/runtime/model-options.js`、`lib/runtime/config-routes.js`：基本可留，端点常量用新 rpc-protocol
- `lib/host/adapter.js`：可基本保留（工作区标题改 `Weixin`），去掉 QQ 字样

### B. inbound-media（子代理 B）

- `lib/transport/inbound.js`：**重写**为微信入站
  - 入参：`handleInbound(inbound, manager, config, logger, inputs, tools)`，`inbound` 是上面结构
  - 组装 agentBody：引用块 → 用户文本 → 媒体标记/本地路径 → 图片附件
  - 图片：落盘后同时 `ctx.get('attachments')` 的 `saveImage({data,mediaType})`？→ 若宿主 attachments 不可用则只给路径
    （**先用路径**，附件能力作为可选增强，失败降级，不阻塞）
  - 空消息（无文本无媒体）→ 忽略
  - 会话创建失败 → 发 `sessionFailureReply(err)`
- `lib/transport/attachment.js`：QQ 附件下载器 → 删除，改由 `protocol/media.js` 承担；如被引用则改薄封装
- `lib/features/history-store.js`：群历史，删除；确认无引用
- `lib/media/media-cleaner.js`：媒体 TTL 清理（按目录 mtime），保留思路、改路径
- `lib/media/send-media.js`：路径白名单 + 扩展名分类（可基本保留，改 PLUGIN 字样与 media root）
- `lib/media/send-file-tool.js`：`weixin_send_file` 工具（改名 + 描述微信化）
- `lib/media/vision-tool.js`：`weixin_describe_image`（改名 + 描述微信化）

### C. commands-features（子代理 C）

- `lib/commands/*`：`/help /new /reset /clear /model /preset /status /stop /continue /whoami /unarchive /version`
  - 改名 `qqbot*` → `weixin*`；帮助文案按微信能力写；删除群相关命令
- `lib/shared/command-protocol.js`、`message-sender-name.js`：去 QQ 化
- `lib/features/question-channel.js` + `question-renderer.js`：**文本应答**
  - `ask_user_question` → 微信发文本（选项编号 1/2/3），用户回复数字/文本 → 调 `userQuestions.answer`
  - 超时按 `askTimeoutMs`；会话回收时 `cancelPending`
- `lib/features/approval-channel.js` + `approval-renderer.js`：**文本应答**
  - `approval/request` → 发「回复 y 同意 / n 拒绝」（多选项时给编号）；解析回复后 `approval.request` 的 answerer resolve
  - 监听宿主 `approval/request` 事件的方式参考 qqbot（waterfall answerer / `ctx.on`），保持同样注册/注销语义
- 以上两个通道都要与 `TurnTracker` 协作：投递到用户当前会话（`planFor(sessionId)`），拿不到 plan 就丢弃并记日志

### D. setup-client（子代理 D）

- `lib/setup/*`：扫码绑定
  - `binding-service.js`：持有「当前二维码 + 状态」，`start()` 起轮询 `pollQrStatus`，
    处理 `wait/scaned/scaned_but_redirect/need_verifycode/expired/verify_code_blocked/binded_redirect/confirmed`
  - `bind-routes.js`：`bind.state / bind.qr-start / bind.qr-poll / bind.refresh / bind.manual / bind.unbind`
  - `qr-svg.js`：用 `qrcode` 包把 `qrcode_img_content` 转 SVG 字符串（`QRCode.toString(text,{type:'svg'})`）
  - `persist.js`：从 qqbot 改写——写入 profile `cordis.patch.yml` 的 `im-weixin` 条目：
    `token` / `accountId` / `baseUrl`，并把扫码者 userId 并入 `access.c2cAllow`（mode→allowlist）
  - `presenters.js`：终端提示（CLI profile 用），Web 走 RPC；`isDesktopHost` 保留
  - `index.js`：`ensureCredentials(ctx,{logger,config})` 同步完成编排、异步等扫码（**函数体无 await**，
    与 qqbot 相同的 Host-ready 契约），成功后 `persistCredentialsToProfile`
- `lib/runtime/account-service.js` + `account-routes.js`：白名单/配对码（可保留结构，改文案与 userId 语义）
- `lib/client.js`：**新写**（不 fork qqbot 的 3000 行 bundle）
  - `window.__ModuleLoader__.load({ id: 'dsh-weixin', factory(require){...} })`
  - `inject: ['slots','connection']`，注册 `settings.section`（id `weixin`, label 「个人微信」）
    与 `settings.section.icon`；可选 `sidebarRightTabs` 暂不做
  - 面板内容：连接状态 + 账号 + 二维码（`bind.qr-start`/`bind.qr-poll` 轮询）+ 白名单管理 + 模型/预设下拉
    + 「解绑」按钮；样式走主题变量，单一 `imwx-` 前缀；文案走 `ctx.locale`（若不可用则中文常量）
  - RPC 调用：`ctx.connection.rpc.call(endpoint, {method,payload})`（参考 qqbot client 的 rpc 封装）
- `locale/zh.json`、`locale/en.json`：`meta.title/description/detail`
- `assets/weixin.svg`：原创简单图标（绿色圆角方块 + 两个对话气泡，符合微信气质，但不要直接复制微信 logo）
- `docs/DETAIL.md`：功能、用法、限制（单聊、无群聊、媒体 20MB、需独占 token、不能与 superagent weixin Source 共用同一账号）

### Lead（不外包）

- `lib/gateway/bootstrap.js`：轮询主循环、状态机、重连、context_token 落库、去重、`ackDelay` 提示
- `lib/gateway/connection-status.js`：连接状态（polling/connected/error/stale-token）
- `lib/gateway/middleware-setup.js`：访问控制 + 命令拦截 + 问答/审批回复拦截
- `lib/index.js`：apply（凭据解析、扫码绑定分支、bootstrapGateway）
- `lib/transport/outbound.js` + `msgid-cache.js`（→ ctx token 缓存）/`reply-target.js`/`qq-input-origin.js`
  /`events.js`/`chunker.js`/`outbound-buffer.js`/`streaming-writer.js`/`deliverables.js`/`tool-presenter.js`
  /`turn-tracker.js`/`turn-origin.js`
- `lib/rpc-carrier.js`：端点错误码去 QQ 化
- 统一 `node --check`、安装、启动验证、修复

## 4. 验收

1. 每个 `.js`：`node --check <file>` 通过。
2. `node -e "import('./lib/index.js').then(m=>console.log(typeof m.apply))"` 能加载（无副作用）。
3. lead 安装后：`cordis_inspect_query` 能看到 `im-weixin` 行与 Config；插件页有标题/图标/详情。
4. 扫码绑定后：手机发消息 → DSH 里出现会话并回复；长文分块；图片/文件可收可发。
5. 未绑定时不阻塞 Host ready（apply 立即返回）。
