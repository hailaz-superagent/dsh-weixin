# dsh-weixin

把**个人微信**接到 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）：
在手机微信的私聊里直接和 DSH 的 Agent 对话，收到的是真正的 Agent 回复（工具、文件、会话都在 DSH 里）。

协议与官方 OpenClaw 微信插件相同（腾讯 iLink 机器人协议），**不依赖 OpenClaw 进程**。

## 能力

| 能力 | 说明 |
| --- | --- |
| 扫码绑定 | 设置页「个人微信」里点「扫码绑定」，用手机微信扫码确认即可；凭据写入 profile 的 `cordis.patch.yml` |
| 单聊对话 | 每个微信用户一条 DSH 会话，侧栏可见；排队 / 插话两种消息处理方式 |
| 多会话 | 一个微信可以挂多条 DSH 会话：`/new` 开、`/list` 看、`/use 2` 切回，切走的会话保留在磁盘上 |
| 富媒体 | 收图片/文件/视频（下载解密落盘，图片带本地路径；20MB 上限）；回复里的本地图片/文件会作为微信图片/文件发回 |
| 长代码块转文件 | 超过 1200 字的代码块自动存成 `.go/.py/...` 文件发过来，正文只留一行说明，不会被切成碎片 |
| 命令 | `/help` `/new` `/list` `/use` `/model` `/preset` `/status` `/stop` `/unarchive` 等 |
| 问答与审批 | Agent 提问、权限审批都能在微信里用文本回答（编号 / y、n） |
| 主动推送 | 定时任务等「服务回合」会主动发到微信；桌面续聊可按配置转发 |
| 访问控制 | 白名单 + 配对码；扫码者自动进白名单 |

## 安装

在 DSH Web 的 **插件** 页「安装本地目录」，或：

```sh
dsh plugin --profile <profile> add <插件包目录>
```

安装后在 **设置 → 个人微信** 扫码绑定。也可在 `cordis.patch.yml` 的 `im-weixin` 条目里直接填 `token` / `accountId` / `baseUrl`。

## 限制

- **仅单聊**：个人微信 Source 不支持群聊；群消息不会进入 Agent。
- **一个 token 一个消费者**：同一微信号的 `getupdates` 同时只能有一个进程在轮询。
  如果环境里已有别的微信通道在用这个账号，必须先停用其中一侧。
- **媒体 20MB**：微信单条媒体上限。
- **语音只收转写**：使用微信客户端提供的转写文本，不下载/转码 SILK 音频。
- 微信没有「编辑已发消息」接口，因此不做流式改写：回复在回合结束时分条发送。

## 结构

```
lib/
  index.js            插件入口（凭据解析 / 扫码绑定 / 网关启动）
  config.js           ConfigSchema
  gateway/            长轮询、消息管线、连接状态
  protocol/           iLink 客户端、扫码登录、媒体加解密、文本切分
  session/            微信用户 → DSH 会话
  transport/          入站解析、出站路由、回合归属、交付物
  commands/           /help /new /model …
  features/           问答与审批的文本应答
  media/              发文件、视觉理解、媒体清理
  setup/              扫码绑定、凭据持久化、RPC
  runtime/            配置/访问控制端点
  client.js           Web 设置页
```

## 许可

MIT。架构与部分适配逻辑参考 Tencent 的 `@tencent-connect/dsh-qqbot`（MIT）；
iLink 协议细节以官方 OpenClaw 微信插件为准。
