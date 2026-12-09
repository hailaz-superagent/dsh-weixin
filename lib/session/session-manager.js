import { installWeixinPrompt } from "../prompt/install.js";
/**
 * SessionManager — 管理微信用户 → dsh Agent 的映射和生命周期
 *
 * sessionKey 格式: `weixin:${accountId}:${userId}`
 *   - userId 即入站消息的 from_user_id（形如 `wxid_xxxx@im.wechat`）
 *   - 个人微信只处理单聊，没有群聊维度，一条用户 = 一条 DSH 会话
 *
 * sessionKey → sessionId 的映射存于 prefs（`model-prefs.json`），新会话 id 由
 * `mintSessionId()` 铸造（`session-` + UUID，与宿主一致）。旧版（0.5.x）插件用
 * SHA-256 确定性派生 id，现仅用于探测存量会话并迁移，不再用于新建——确定性 id
 * 跨进程必然相同，两个进程各自新建会把同一 id 写入不同 project 目录。
 *
 * 支持 agent-presets 系统：通过 setup hook 在 create/resume 时
 * 挂载 preset（工具集、prompt sections 等），实现场景化配置。
 *
 * 投递目标统一为 `{ userId }`：出站（transport/outbound.js）、提问/审批通道、
 * 发文件工具都直接从 record.replyTarget 取地址。
 */
import { legacyDerivedSessionId, mintSessionId } from "./session-id.js";
import { SessionId } from '@deepseek-ai/dsh-session';
import { createHostAdapter } from "../host/adapter.js";
import { mkdirSync } from 'node:fs';
import { resolveAgentCwd } from "../shared/dirs.js";
import { SINGLE_CHAT_SCOPE } from "../prompt/scope.js";
import { ModelResolver } from "../model/model-resolver.js";
import { IdleEvictor } from "./idle-evictor.js";
import { SessionArchivedError, SessionBusyError, classifySessionError, isSessionOwnedError } from "./errors.js";
/**
 * resume 撞上活跃写句柄时的重试间隔（ms）。
 *
 * 写句柄的释放发生在 `handle.dispose()` 内部（停循环 → 注销 agent → 释放句柄），
 * 注销与释放之间的窗口里 `agents.get()` 已查不到、resume 却仍会撞
 * "already owned by an active write handle"。空闲回收与插件热重载都会经过它，
 * 通常几十毫秒内释放完，短暂重试即可跨过。
 */
const RESUME_OWNERSHIP_RETRY_DELAYS_MS = [100, 250, 500];
/** 等待上一代会话释放写句柄的上限；超时照常往下走，交给 resume 重试与提示兜底。 */
const DISPOSAL_WAIT_MAX_MS = 5_000;
/** 同一会话同一种失败提示的最短间隔：连续失败只提示一次，避免刷屏。 */
const FAILURE_NOTICE_REPEAT_MS = 15_000;
/** ManualCompactionError 各 code 的友好提示 */
const COMPACTION_ERROR_HINTS = {
    busy: '压缩服务忙，请稍后重试',
    cancelled: '压缩已取消',
    changed: '历史在压缩过程中发生变化，请重试',
    commit: '压缩提交失败',
    persistence: '压缩完成但保存失败',
};
/** sessionKey 前缀（本插件独占；解析时据此只认自己的 key） */
const SESSION_KEY_PREFIX = 'weixin:';
/** 复刻宿主 latestCompletedPrefixBoundary：最后一个 turn/end 起到下一 turn 开始前的边界 */
export function latestCompletedPrefixBoundary(events) {
    const list = events;
    let lastTurnEndSeq;
    for (let i = list.length - 1; i >= 0; i -= 1) {
        const candidate = list[i];
        if (candidate?.type === 'turn/end') {
            lastTurnEndSeq = candidate.seq;
            break;
        }
    }
    if (lastTurnEndSeq === undefined)
        return undefined;
    let boundary = lastTurnEndSeq;
    for (const next of list.slice(boundary + 1)) {
        if (next.type === 'turn/start'
            || (next.type === 'user/message' && next.surfaceOp === 'append')
            || next.type === 'agent/inbox/spliced')
            break;
        if (next.seq !== undefined)
            boundary = next.seq;
    }
    return boundary;
}
export class SessionManager {
    accountAccess;
    sessions = new Map();
    /**
     * 同 key 正在进行的 getOrCreate（singleflight）。
     *
     * 斜杠命令与待答问题截获位于 concurrencyGuard 之前（见 gateway/middleware-setup），
     * 与普通消息不串行：同 key 并发进入会各自 resume/create，产出两个 agent，
     * 后写入 sessions 的覆盖前者且前者无人 dispose（泄漏）。
     */
    inflight = new Map();
    /**
     * 正在释放的会话句柄：key → 释放完成的 Promise。
     *
     * `handle.dispose()` 先注销 agent、后释放写句柄；中间窗口里到达的消息如果直接
     * resume，会被宿主当成"会话被别人占着"。`getOrCreate` 先等这里的 Promise。
     *
     * 只登记「下一条消息仍会落到同一条会话」的释放（空闲回收、fork 降级）；
     * `/new` 不登记——它已把对话换到新会话，旧句柄释放快慢与新消息无关。
     */
    disposing = new Map();
    /** 每个会话最近一次已提示的失败种类与时间（提示去重用）。 */
    failureNoticeAt = new Map();
    evictor;
    modelResolver;
    ctx;
    host;
    agents;
    config;
    logger;
    /** 由 bootstrap 注入的问答通道（ask_user_question → 微信），会话回收时清理其待答问题 */
    questionChannel;
    /** 由 bootstrap 注入的审批通道（approval/request → 微信），会话回收时清理其待批审批 */
    approvalChannel;
    /**
     * 由 bootstrap 注入的提示通道：`(userId, text) => Promise`。
     *
     * 会话创建失败这类提示发生在拿到 record 之前，没有 replyTarget 可用，
     * 因此走这个窄接口（实现是 sender.sendText）。未注入时保持 undefined，
     * 调用方（transport/inbound）按 `typeof !== 'function'` 判定并只记日志。
     */
    sendNotice;
    constructor(ctx, agents, config, logger) {
        this.ctx = ctx;
        this.agents = agents;
        this.config = config;
        this.logger = logger;
        this.host = createHostAdapter(ctx, logger);
        this.logger.info(`host adapter capabilities: ${this.host.capabilities.join(', ')}`);
        this.modelResolver = new ModelResolver(ctx, config, logger);
        this.evictor = new IdleEvictor(this.sessions, config.sessionIdleTimeout, (key, record) => {
            this.logger.info(`evicting idle session: key=${key}`);
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            // 下一次消息仍会落回这条会话，登记释放过程让 getOrCreate 等它结束
            void this.releaseHandle(key, record.handle);
            // 回收会话时统一清理其待答问题/待批审批，避免 pending 悬挂泄漏。
            // 两个通道的 pending 表都以 record.sessionKey 为键（见 commands/manager-bridge 的
            // sessionKeyOf），这里必须传同一个键，不能传裸 userId。
            this.questionChannel?.cancelPending(key);
            this.approvalChannel?.cancelPending(key);
        });
    }
    /**
     * 登记句柄释放：把释放过程挂到 key 上，下一次 `getOrCreate` 会等它结束。
     *
     * 只用于「下一条消息仍落回同一条会话」的路径（空闲回收、fork 降级）；
     * `/new` 换到新会话，不登记。
     */
    releaseHandle(key, handle) {
        const tracked = handle.dispose().catch(() => { }).finally(() => {
            // 同一 key 可能连续释放两代：只删自己的登记，别误删后一代
            if (this.disposing.get(key) === tracked)
                this.disposing.delete(key);
        });
        this.disposing.set(key, tracked);
        return tracked;
    }
    /**
     * 等一件可能很久的事，但最多 `ms` 毫秒。
     *
     * 无上限等待会把用户消息永久挂起；超时只记一行 warn 就继续，
     * 真正的占用交给 resume 重试与 `session-busy` 提示兜底。
     */
    async waitAtMost(work, ms, label) {
        let timer;
        const deadline = new Promise((resolve) => {
            timer = setTimeout(() => {
                this.logger.warn(`${label} still running after ${ms}ms, proceeding`);
                resolve();
            }, ms);
            timer.unref?.();
        });
        try {
            await Promise.race([work, deadline]);
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
        }
    }
    /** 已装 prompt 的 agent → 句柄。释放时须同步 delete：live 复用的 agent 要能重装，否则 prompt 永久丢失。 */
    promptHandles = new WeakMap();
    /**
     * 在 agent.ctx 上安装微信 prompt（幂等、fail-soft）：失败仅 warn，不打断会话建立。
     * TODO(split-2): personaCard / turnContext 由 inbound 接线，当前恒空。
     */
    attachPrompt(agent) {
        if (this.promptHandles.has(agent))
            return;
        if (!agent.ctx.get?.('systemPrompt'))
            return;
        try {
            this.promptHandles.set(agent, installWeixinPrompt(agent.ctx, {
                scope: SINGLE_CHAT_SCOPE,
                personaCard: () => '',
                extraPrompts: () => ({ direct: this.config.directPrompt }),
            }));
        }
        catch (err) {
            this.logger.warn(`weixin prompt install failed (session keeps working without it): ${errorText(err)}`);
        }
    }
    /** 释放 prompt 注册项；须在 handle.dispose() 之前（agent 销毁后 ctx 可能失效）。 */
    releasePrompt(agent) {
        const handle = this.promptHandles.get(agent);
        if (!handle)
            return;
        this.promptHandles.delete(agent);
        try {
            handle.dispose();
        }
        catch (err) {
            this.logger.warn(`weixin prompt dispose failed: ${errorText(err)}`);
        }
    }
    /**
     * 动态获取 agentPresets 服务（可选，未注入时返回 undefined）
     */
    getPresetsService() {
        try {
            return this.ctx.get('agentPresets');
        }
        catch {
            return undefined;
        }
    }
    /**
     * 从 session 持久化 header 读 session 当初的 preset（started 锁定语义）。
     * 读不到（服务缺失 / session 不存在 / 未记录 agentPreset）返回 undefined。
     */
    async resolvePersistedPreset(sessionId) {
        return (await this.host.sessionHeader(sessionId))?.agentPreset;
    }
    // ── 模型相关（委托给 ModelResolver） ──
    /** 指定用户的生效模型路由（无 per-user 覆盖时回落默认链） */
    getEffectiveModel(userId) {
        return this.modelResolver.getEffectiveRoute(this.sessionKey(userId));
    }
    /**
     * 获取指定用户的生效 preset（per-user 覆盖 > config.preset）
     */
    getEffectivePreset(userId) {
        return this.getEffectivePresetByKey(this.sessionKey(userId));
    }
    /** 按 sessionKey 解析生效 preset */
    getEffectivePresetByKey(key) {
        return this.modelResolver.getPreset(key) ?? this.config.preset;
    }
    /**
     * 列出所有可用 preset（/preset 命令用）
     */
    async listPresets() {
        const presets = this.getPresetsService();
        if (!presets)
            return [];
        try {
            const list = await presets.list();
            return list.map((p) => ({ id: p.id, name: p.name, description: p.description }));
        }
        catch (err) {
            this.logger.warn(`list presets failed: ${err instanceof Error ? err.message : String(err)}`);
            return [];
        }
    }
    /**
     * 切换模型（fork + 重建会话，保留历史）
     */
    async setModelOverride(userId, route) {
        const key = this.sessionKey(userId);
        this.modelResolver.setOverride(key, route);
        const record = this.sessions.get(key);
        if (!record) {
            this.logger.info(`model pref saved (no active session): key=${key} → ${route.provider}/${route.model}`);
            return;
        }
        await this.rebuildSession(record, { route });
        this.logger.info(`model switched via fork: key=${key} → ${route.provider}/${route.model}`);
    }
    /**
     * 切换指定用户的 agent preset（per-user 覆盖）
     *
     * 已开始的会话保持锁定（blank-session contract）：只持久化为新会话默认，
     * 不 fork/rebuild 当前会话，避免历史工具调用与新 preset 工具集冲突。
     */
    async setPresetOverride(userId, presetId) {
        const key = this.sessionKey(userId);
        // 1. 校验 preset 存在 + 可加载（broken 拒绝）
        const presets = this.getPresetsService();
        if (!presets)
            return { ok: false, reason: 'unavailable' };
        let resolved;
        try {
            resolved = await presets.resolve(presetId);
        }
        catch (err) {
            return { ok: false, reason: 'unknown-preset', message: err instanceof Error ? err.message : String(err) };
        }
        if (resolved.broken !== undefined) {
            return { ok: false, reason: 'broken', message: resolved.broken };
        }
        // 2. 持久化 per-user 覆盖（新会话生效）
        this.modelResolver.setPreset(key, presetId);
        const hasActive = this.sessions.has(key);
        this.logger.info(`preset pref saved: key=${key} → ${presetId}${hasActive ? ' (active session locked, next session applies)' : ''}`);
        return { ok: true, presetId };
    }
    /**
     * 清除 per-user preset 覆盖，回到 config.preset / 默认（新会话生效）
     */
    async clearPresetOverride(userId) {
        const key = this.sessionKey(userId);
        this.modelResolver.clearPreset(key);
        this.logger.info(`preset pref cleared: key=${key} (next session applies)`);
        return { ok: true };
    }
    /**
     * fork + 重建会话（保留历史，换 model）
     *
     * options.route 缺省时沿用当前生效值。preset 沿用当前生效 preset（getEffectivePresetByKey）。
     * fork 不可用或失败时降级为 dispose（下次消息重建）。
     */
    async rebuildSession(record, options) {
        const key = record.sessionKey;
        // 对齐宿主官方 fork（commands.fork）：buildForkSeed 产物原样作 seed，
        // create 传 inheritedEventCount + isSeeded + parentSession
        const events = this.host.sessionEvents(record.agent.session);
        const boundary = latestCompletedPrefixBoundary(events);
        if (boundary === undefined) {
            this.logger.warn(`fork unavailable (no completed turn), fallback to dispose: key=${key}`);
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            await this.releaseHandle(key, record.handle);
            return;
        }
        const seed = await this.host.buildForkSeed(events, boundary);
        if (seed === undefined) {
            this.logger.warn(`fork seed unavailable (old host), fallback to dispose: key=${key}`);
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            await this.releaseHandle(key, record.handle);
            return;
        }
        const childId = SessionId(mintSessionId());
        const effectiveRoute = options.route ?? this.modelResolver.getEffectiveRoute(key);
        const composed = await this.composePreset(this.getEffectivePresetByKey(key));
        const created = await this.agents.create({
            sessionId: childId,
            seed,
            inheritedEventCount: boundary + 1,
            meta: {
                cwd: this.workspaceDir(),
                isSeeded: true,
                // 旧版宿主的 delivery 豁免要求 parentSession，新版忽略——都传
                parentSession: record.sessionId,
                ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
            },
            ...(effectiveRoute ? { agentOptions: effectiveRoute } : {}),
            ...(composed.setup ? { setup: composed.setup } : {}),
        });
        this.modelResolver.setSessionId(key, childId);
        const oldHandle = record.handle;
        const oldAgent = record.agent;
        record.sessionId = childId;
        this.attachPrompt(created.agent);
        record.agent = created.agent;
        record.handle = created;
        record.agentPreset = composed.agentPreset;
        record.lastActivity = Date.now();
        this.releasePrompt(oldAgent);
        void oldHandle.dispose().catch(() => { });
        this.logger.info(`session rebuilt via fork: key=${key} preset=${composed.agentPreset ?? 'none'} sessionId=${childId}`);
    }
    clearModelOverride(userId) {
        const key = this.sessionKey(userId);
        this.modelResolver.clearOverride(key);
        this.modelResolver.clearSessionId(key);
    }
    async listAvailableModels() {
        return this.modelResolver.listModels();
    }
    listProviders() {
        return this.modelResolver.listProviders();
    }
    // ── 会话状态 / 统计 ──
    getSessionRecord(userId) {
        return this.sessions.get(this.sessionKey(userId));
    }
    /**
     * 该用户当前绑定的 sessionId：内存记录优先，其次 prefs（重启/闲置回收后仍可查到）。
     * 从没建过会话时返回 undefined。
     */
    sessionIdOf(userId) {
        const key = this.sessionKey(userId);
        return this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
    }
    getStatus(userId) {
        const record = this.getSessionRecord(userId);
        const route = this.getEffectiveModel(userId);
        return {
            active: !!record,
            sessionId: record?.sessionId,
            provider: route?.provider,
            model: route?.model,
            preset: record?.agentPreset,
            lastActivity: record?.lastActivity,
            messageCount: this.countMessages(record),
        };
    }
    getTokenUsage(userId) {
        const record = this.getSessionRecord(userId);
        const stats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        if (!record)
            return stats;
        const events = this.host.sessionEvents(record.agent.session);
        if (!events)
            return stats;
        for (const event of events) {
            if (event.type !== 'assistant/message' || !event.usage)
                continue;
            stats.input += event.usage.input ?? 0;
            stats.output += event.usage.output ?? 0;
            stats.cacheRead += event.usage.cacheRead ?? 0;
            stats.cacheWrite += event.usage.cacheWrite ?? 0;
        }
        return stats;
    }
    exportMarkdown(userId) {
        const record = this.getSessionRecord(userId);
        if (!record)
            return '';
        const events = this.host.sessionEvents(record.agent.session);
        if (!events || events.length === 0)
            return '';
        const lines = [`# 微信会话导出\n`, `> session: ${record.sessionId}\n`];
        for (const event of events) {
            if (event.type === 'user/message') {
                const text = extractMessageText(event.message);
                if (text)
                    lines.push(`## 用户\n\n${text}\n`);
            }
            else if (event.type === 'assistant/message') {
                const text = extractMessageText(event.message);
                if (text)
                    lines.push(`## 助手\n\n${text}\n`);
            }
        }
        return lines.join('\n');
    }
    countMessages(record) {
        if (!record)
            return 0;
        const events = this.host.sessionEvents(record.agent.session);
        if (!events)
            return 0;
        let count = 0;
        for (const event of events) {
            if (event.type === 'user/message' || event.type === 'assistant/message') {
                count += 1;
            }
        }
        return count;
    }
    // ── Session 生命周期管理 ──
    /**
     * 会话键：`weixin:${accountId}:${userId}`。
     *
     * accountId 允许为空（未绑定时按空串拼），此时键形如 `weixin::<userId>`；
     * 解析侧按「accountId 与当前配置一致」校验，空串也一致。
     */
    sessionKey(userId) {
        return `${SESSION_KEY_PREFIX}${this.config.accountId ?? ''}:${userId ?? ''}`;
    }
    /** 把「完整 sessionKey 或裸 userId」统一成 sessionKey（失败提示去重等入口用） */
    keyOf(target) {
        const text = typeof target === 'string' ? target : '';
        return text.startsWith(SESSION_KEY_PREFIX) ? text : this.sessionKey(text);
    }
    /** prefs 命中沿用；miss 返回 0.5.x 派生候选，由 getOrCreate 按 resume 结果迁移或铸造 */
    currentSessionId(sessionKey) {
        return this.modelResolver.getSessionId(sessionKey) ?? legacyDerivedSessionId(sessionKey);
    }
    /** 候选命中后落盘，后续永远走 prefs */
    persistSessionId(sessionKey, sessionId) {
        if (this.modelResolver.getSessionId(sessionKey) !== sessionId) {
            this.modelResolver.setSessionId(sessionKey, sessionId);
        }
    }
    // ── 会话目录（一个微信用户可挂多条 DSH 会话）──
    /**
     * 读会话目录并按需播种。
     *
     * 播种来源是 prefs 里当前的 sessionId：老用户的单条会话在第一次 /list 时
     * 自动变成目录里的第 1 条，不需要迁移脚本。若 prefs 与目录 active 不一致
     *（旧版本写入、或上次切换失败），以 prefs 为准修正。
     */
    sessionCatalog(key) {
        const prefs = this.modelResolver.prefs;
        const stored = prefs?.getSessionList?.(key);
        const current = this.modelResolver.getSessionId(key);
        if (stored !== undefined && stored.items.length > 0) {
            if (current && stored.active !== current) {
                const items = stored.items.some(item => item.id === current)
                    ? stored.items
                    : [...stored.items, { id: current, title: '', createdAt: Date.now(), lastUsedAt: Date.now() }];
                const fixed = { active: current, items };
                prefs.setSessionList(key, fixed);
                return fixed;
            }
            return stored;
        }
        const items = current ? [{ id: current, title: '', createdAt: Date.now(), lastUsedAt: Date.now() }] : [];
        const list = { active: current ?? '', items };
        if (items.length > 0)
            prefs?.setSessionList?.(key, list);
        return list;
    }

    /** 目录总量上限：超出时丢掉最久未用的非活动会话（会话本身留在磁盘上） */
    static CATALOG_LIMIT = 20;

    /** 把一条会话纳入目录（不存在则新增），可同时切为活动会话 */
    adoptSession(key, sessionId, options = {}) {
        const prefs = this.modelResolver.prefs;
        if (!prefs?.setSessionList)
            return;
        const list = this.sessionCatalog(key);
        const now = Date.now();
        const existing = list.items.find(item => item.id === sessionId);
        if (existing !== undefined) {
            existing.lastUsedAt = now;
        }
        else {
            list.items.push({ id: sessionId, title: '', createdAt: now, lastUsedAt: now });
        }
        if (options.setActive === true || !list.active)
            list.active = sessionId;
        if (list.items.length > SessionManager.CATALOG_LIMIT) {
            // 保留最久未用之外的最新 N 条 + 当前活动条，顺序保持原样
            const keep = new Set(
                [...list.items]
                    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
                    .slice(0, SessionManager.CATALOG_LIMIT)
                    .map(item => item.id),
            );
            if (list.active)
                keep.add(list.active);
            list.items = list.items.filter(item => keep.has(item.id));
        }
        prefs.setSessionList(key, list);
    }

    /** 活动会话被用户用掉一次：刷新 lastUsedAt */
    touchSession(key, sessionId) {
        const prefs = this.modelResolver.prefs;
        if (!prefs?.setSessionList)
            return;
        const list = this.sessionCatalog(key);
        const item = list.items.find(entry => entry.id === sessionId);
        if (item === undefined)
            return;
        item.lastUsedAt = Date.now();
        list.active = sessionId;
        prefs.setSessionList(key, list);
    }

    /**
     * 用一条入站消息给活动会话命名（只在还没有标题时写一次）。
     * 宿主侧标题是异步生成的，这里给的是「用户第一句话」，稳定且不花 token。
     */
    noteSessionTitle(userId, text) {
        const key = this.sessionKey(userId);
        const active = this.modelResolver.getSessionId(key);
        if (active === undefined)
            return;
        const list = this.sessionCatalog(key);
        const item = list.items.find(entry => entry.id === active);
        if (item === undefined || item.title)
            return;
        const title = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (!title)
            return;
        item.title = title;
        this.modelResolver.prefs?.setSessionList?.(key, list);
    }

    /** 列出该用户的会话（1 起的序号，供 /list 与 /use 使用） */
    listSessions(userId) {
        const key = this.sessionKey(userId);
        const list = this.sessionCatalog(key);
        return list.items.map((item, index) => ({
            index: index + 1,
            id: item.id,
            title: item.title,
            active: item.id === list.active,
            lastUsedAt: item.lastUsedAt,
        }));
    }

    /**
     * 切到第 n 条会话（1 起）。切走的会话只释放句柄，不删除、不取消内容。
     * @returns {{ok:'switched'|'same'|'out-of-range'|'busy', index?:number, sessionId?:string, title?:string, count?:number}}
     */
    async switchSession(userId, ordinal, replyTarget = { userId }) {
        const key = this.sessionKey(userId);
        const list = this.sessionCatalog(key);
        const n = Number(ordinal);
        const target = Number.isInteger(n) ? list.items[n - 1] : undefined;
        if (target === undefined)
            return { ok: 'out-of-range', count: list.items.length };
        const currentId = this.modelResolver.getSessionId(key);
        if (target.id === currentId) {
            this.touchSession(key, target.id);
            return { ok: 'same', index: n, sessionId: target.id, title: target.title };
        }
        const record = this.sessions.get(key);
        if (record !== undefined && record.agent?.status === 'running')
            return { ok: 'busy' };
        const previousId = currentId;
        this.modelResolver.setSessionId(key, target.id);
        this.touchSession(key, target.id);
        if (record !== undefined) {
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            await record.handle.dispose().catch(() => { });
        }
        try {
            const next = await this.getOrCreate(userId, replyTarget);
            return { ok: 'switched', index: n, sessionId: next.sessionId, title: target.title };
        }
        catch (error) {
            // 切不过去（归档/占用/读句柄失败）：还原活动指针，别把用户卡在坏会话上
            if (previousId !== undefined) {
                this.modelResolver.setSessionId(key, previousId);
                this.touchSession(key, previousId);
            }
            throw error;
        }
    }

    /**
     * 开一条新会话并切过去；旧会话保留在目录里（可用 /use 回来），只释放句柄。
     */
    async startNewSession(userId) {
        const key = this.sessionKey(userId);
        const record = this.sessions.get(key);
        const sessionId = mintSessionId();
        this.modelResolver.setSessionId(key, sessionId);
        this.adoptSession(key, sessionId, { setActive: true });
        if (record !== undefined) {
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            await record.handle.dispose().catch(() => { });
        }
        const list = this.sessionCatalog(key);
        const index = list.items.findIndex(item => item.id === sessionId) + 1;
        this.logger.info(`new session started: key=${key} sessionId=${sessionId} index=${index}`);
        return { sessionId, index, count: list.items.length };
    }

    async composePreset(presetId) {
        const presets = this.getPresetsService();
        if (!presets)
            return {};
        try {
            const resolved = await presets.resolve(presetId);
            const resolvedId = resolved.id;
            return {
                agentPreset: resolvedId,
                setup: async (agentCtx) => {
                    await presets.mount(agentCtx, resolvedId);
                },
            };
        }
        catch (err) {
            this.logger.warn(`dsh-weixin: preset ${presetId ?? '(default)'} unavailable: ${err instanceof Error ? err.message : String(err)} — using host composition`);
            return {};
        }
    }
    /**
     * 获取或恢复或创建会话（get → resume → create）；同 key 并发合并为一次。
     *
     * @param userId 微信用户 id（入站 from_user_id）
     * @param replyTarget 投递目标，约定为 `{ userId }`；缺省按 userId 现造
     */
    async getOrCreate(userId, replyTarget = { userId }) {
        const key = this.sessionKey(userId);
        // 上一代会话还在释放写句柄时先等它结束：`dispose()` 先注销 agent、后释放
        // 句柄，这中间的窗口里 resume 会撞 "already owned by an active write handle"。
        const disposing = this.disposing.get(key);
        if (disposing !== undefined) {
            await this.waitAtMost(disposing, DISPOSAL_WAIT_MAX_MS, `session release (key=${key})`);
        }
        const existing = this.sessions.get(key);
        // 归档会话不会跑任何 model step：宿主的 archived-session-gate 在
        // `agent/pre-step` 直接拒绝，turn 以 `blocked` 收场，且本轮消息被丢弃。
        // 结果就是用户侧"发了没回应"（本轮没有 assistant/message，也没有 user/message
        // 可归属）。投递前先判一次，让入站层能给出可操作提示。
        this.assertSessionNotArchived(existing?.sessionId ?? this.currentSessionId(key));
        if (existing) {
            existing.replyTarget = replyTarget;
            existing.lastActivity = Date.now();
            return existing;
        }
        // singleflight：同 key 并发复用同一次 resume/create，后到者只更新回复目标
        const pending = this.inflight.get(key);
        if (pending) {
            const shared = await pending;
            shared.replyTarget = replyTarget;
            shared.lastActivity = Date.now();
            return shared;
        }
        const task = this.openSession(key, userId, replyTarget);
        this.inflight.set(key, task);
        try {
            return await task;
        }
        finally {
            this.inflight.delete(key);
        }
    }
    /** getOrCreate 的实际打开流程（已通过 singleflight 保证同 key 串行） */
    async openSession(key, userId, replyTarget) {
        const route = this.modelResolver.getEffectiveRoute(key);
        // prefs 命中 = 已知存量会话；miss 时取 0.5.x 派生 id 仅作存量探测候选，不用于新建
        const candidateIsLegacy = this.modelResolver.getSessionId(key) === undefined;
        let sessionId = SessionId(this.currentSessionId(key));
        this.logger.info(`getOrCreate: key=${key} route=${route ? `${route.provider}/${route.model}` : 'host-default'} sessionId=${sessionId}`);
        let agent;
        let handle;
        let agentPreset;
        const live = this.agents.get(sessionId);
        if (live) {
            agent = live;
            this.persistSessionId(key, sessionId);
            this.logger.info(`reusing live agent: key=${key}`);
        }
        else {
            // preset 只解析一次：resume/create 共用同一组合，避免重复 resolve/mount 目录。
            // 优先 session 当初的 preset（started 锁定语义），无则用当前 effective preset。
            const presetId = (await this.resolvePersistedPreset(sessionId)) ?? this.getEffectivePresetByKey(key);
            const composed = await this.composePreset(presetId);
            agentPreset = composed.agentPreset;
            try {
                const resumeRoute = this.modelResolver.getResumeRoute(key);
                const resumed = await this.resumeWithOwnershipRetry({
                    resumeSessionId: sessionId,
                    ...(resumeRoute ? { agentOptions: resumeRoute } : {}),
                    ...(composed.setup ? { setup: composed.setup } : {}),
                });
                agent = resumed.agent;
                handle = resumed;
                // 0.5.x 迁移：候选命中老会话，沿用并落盘
                this.persistSessionId(key, sessionId);
                this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumeRoute ? `${resumeRoute.provider}/${resumeRoute.model}` : 'session-own'}`);
            }
            catch (err) {
                // 写句柄被占用 = 会话正在被使用，任何情况下都不能拿同一个 id 重建
                if (classifySessionError(err) === 'session-busy')
                    throw err;
                if (!(await this.mayCreateAfterResumeFailure(key, sessionId, err)))
                    throw err;
                sessionId = this.resolveCreateId(key, sessionId, candidateIsLegacy);
                const created = await this.agents.create({
                    sessionId,
                    meta: {
                        cwd: this.workspaceDir(),
                        ...(agentPreset ? { agentPreset } : {}),
                    },
                    ...(route ? { agentOptions: route } : {}),
                    ...(composed.setup ? { setup: composed.setup } : {}),
                });
                agent = created.agent;
                handle = created;
                this.persistSessionId(key, sessionId);
                this.logger.info(`created new session: key=${key} sessionId=${sessionId} preset=${agentPreset ?? 'none'}`);
            }
        }
        const record = {
            sessionKey: key,
            sessionId,
            agent,
            handle: handle ?? { agent, dispose: async () => { } },
            replyTarget,
            userId,
            lastActivity: Date.now(),
            agentPreset,
        };
        this.attachPrompt(agent);
        this.sessions.set(key, record);
        // 纳入会话目录：/list 能看到它，/new 不会把它挤掉
        try {
            this.adoptSession(key, sessionId);
        }
        catch (err) {
            this.logger.warn(`session catalog adopt failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        // 挂载到对应工作区（侧边栏可见性）；fail-soft、异步执行，不阻塞消息处理。
        // 宿主只在客户端 session.create RPC 时挂载会话，插件会话不走那条路径，
        // 闲置回收后会从侧边栏消失（详见 host/adapter.ts 的 attachSessionToWorkspace）。
        // cwd 必须与 meta.cwd 同源（workspaceDir()），否则 attachSession 的
        // header.cwd 校验（realpath 后须等于工作区 path）会失败。
        void this.host.attachSessionToWorkspace(sessionId, this.workspaceDir());
        return record;
    }
    /**
     * 恢复会话；写句柄被瞬时占用时短暂重试。
     *
     * 占用窗口来自释放链（先注销 agent、后释放句柄）与插件热重载的双 fiber 窗口，
     * 通常几十毫秒内自解。重试只跨过这段瞬时占用；确实被其他界面长期持有时，
     * 转成 {@link SessionBusyError} 让用户收到可操作提示，而不是笼统的"处理异常"。
     *
     * 不能在这里"拿到 live agent 就直接复用"：那份 agent 不属于本 manager，
     * 返回空 dispose 句柄会让回收无法释放写句柄。
     */
    async resumeWithOwnershipRetry(options) {
        for (let attempt = 0;; attempt += 1) {
            try {
                return await this.agents.resume(options);
            }
            catch (err) {
                if (!isSessionOwnedError(err))
                    throw err;
                const delay = RESUME_OWNERSHIP_RETRY_DELAYS_MS[attempt];
                if (delay === undefined) {
                    this.logger.warn(`resume still blocked by an active write handle after retries: sessionId=${String(options.resumeSessionId)}`);
                    throw new SessionBusyError(String(options.resumeSessionId), { cause: err });
                }
                this.logger.warn(`resume blocked by an active write handle, retrying in ${delay}ms `
                    + `(attempt ${attempt + 1}/${RESUME_OWNERSHIP_RETRY_DELAYS_MS.length}): ${errorText(err)}`);
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }
    }
    /**
     * resume 失败后是否允许首次创建。
     *
     * 只有「会话确实不在盘上」才可创建：损坏/占用/后端故障沿用同一 id 重建，会把
     * 同一 sessionId 写进多个 project 目录，宿主 `list()` 随后报 duplicate，会话
     * 列表整体打不开（对齐宿主 `restoreOrCreateConfigured` 的 fail-loud 语义）。
     *
     * @returns 允许创建返回 true；拒绝时已记录 warn，调用方应抛出原 resume 错误。
     */
    async mayCreateAfterResumeFailure(key, sessionId, resumeError) {
        const context = `key=${key} sessionId=${sessionId} resumeErr=${errorText(resumeError)}`;
        let exists;
        try {
            exists = await this.host.sessionExists(sessionId);
        }
        catch (probeError) {
            // 求证本身失败（持久化后端故障）：无法断言不在盘上，按存在处理
            this.logger.warn(`refusing to recreate session, existence unknown: ${context} probeErr=${errorText(probeError)}`);
            return false;
        }
        if (exists === true) {
            this.logger.warn(`refusing to recreate existing session: ${context}`);
            return false;
        }
        if (exists === undefined) {
            // 宿主无 sessionPersistence.stat：没有求证手段，只能按 resume 结果创建（= 修复前行为）
            this.logger.warn(`creating session without existence check (host lacks sessionPersistence.stat): ${context}`);
        }
        return true;
    }
    /**
     * 确认候选会话缺失后决定用哪个 id 新建。
     *
     * - resume 等待期间 prefs 被并发改写（`/new` 换新会话）：采用 prefs 的最新 id，
     *   否则内存与 prefs 指向不同会话，重启后用户被切走；
     * - 候选来自 0.5.x 确定性派生：一律铸造新 id，确定性 id 不进入新建路径；
     * - 候选来自 prefs 且确认缺失：沿用该 id 新建，prefs 无需改写。
     */
    resolveCreateId(key, candidate, candidateIsLegacy) {
        const latest = this.modelResolver.getSessionId(key);
        if (latest !== undefined && latest !== candidate) {
            this.logger.info(`adopting concurrently written session id: key=${key} sessionId=${latest}`);
            return SessionId(latest);
        }
        if (candidateIsLegacy) {
            const minted = SessionId(mintSessionId());
            this.logger.info(`migrated to minted session id: key=${key} sessionId=${minted}`);
            return minted;
        }
        return candidate;
    }
    findBySessionId(sessionId) {
        for (const record of this.sessions.values()) {
            if (record.sessionId === sessionId)
                return record;
        }
        return undefined;
    }
    /**
     * 会话是否处于宿主的归档集合。
     *
     * 同步只读：直接问 workspaceRegistry 的 archivedSessionIds，没有 registry
     *（headless profile）时按未归档处理 —— 那种部署也没有归档 UI。
     */
    isSessionArchived(sessionId) {
        return this.host.isSessionArchived(sessionId);
    }
    /**
     * 本次失败是否应回复用户。
     *
     * 归档/占用这类状态在同一会话上往往连续触发（用户连发几条、或一次发多段），
     * 每条都回一遍只会刷屏。同一会话 + 同一原因在窗口内只提示一次；换了原因、
     * 或过了窗口仍然失败，会再次提示。
     *
     * @param target 完整 sessionKey（`weixin:...`）或裸 userId，两种都接受
     * @returns false 表示本次跳过提示（日志仍会记录）
     */
    shouldNotifyFailure(target, kind) {
        const key = this.keyOf(target);
        const now = Date.now();
        const last = this.failureNoticeAt.get(key);
        if (last !== undefined && last.kind === kind && now - last.at < FAILURE_NOTICE_REPEAT_MS)
            return false;
        this.failureNoticeAt.set(key, { kind, at: now });
        return true;
    }
    /**
     * 取消当前会话的归档（微信里唯一的自助入口，对应 `/unarchive`）。
     *
     * 只把 id 从宿主的归档集合里摘掉，不动会话内容，也不换 sessionId ——
     * 恢复成功后原绑定照旧，用户重发一条消息即可继续。
     */
    async unarchive(userId) {
        const key = this.sessionKey(userId);
        const sessionId = this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
        if (sessionId === undefined)
            return 'no-session';
        if (!this.host.isSessionArchived(sessionId))
            return 'not-archived';
        if (!await this.host.unarchiveSession(sessionId)) {
            this.logger.warn(`unarchive failed (host capability missing or call failed): sessionId=${sessionId}`);
            return 'failed';
        }
        this.logger.info(`session unarchived from Weixin: sessionId=${sessionId}`);
        return 'ok';
    }
    /**
     * 归档会话的 followup 会被宿主的 archived-session-gate 在 `agent/pre-step` 拒绝：
     * turn 以 `blocked` 结束、本轮消息被丢弃，模型一次都没跑。与其让用户等到超时
     * 或者完全没回应，这里直接抛 {@link SessionArchivedError}，由入站层转成可操作提示。
     *
     * 不自动反归档：归档是用户/宿主的显式状态，插件不替它反转；恢复入口交给
     * 用户（`/unarchive`、DSH 里取消归档，或 `/new` 换新会话）。
     */
    assertSessionNotArchived(sessionId) {
        if (!this.host.isSessionArchived(sessionId))
            return;
        this.logger.warn(`session is archived, refusing to deliver: sessionId=${sessionId}`);
        throw new SessionArchivedError(sessionId);
    }
    /**
     * 这条 session 对应的微信地址 `{ userId }`。只读：不把宿主里的 agent 收进会话表，
     * 也不拥有它的生命周期。内存里有记录时沿用它的 replyTarget；否则按 prefs 的
     * sessionId 反查对端。
     */
    deliveryAddress(sessionId) {
        const existing = this.findBySessionId(sessionId);
        if (existing)
            return existing.replyTarget;
        const key = this.modelResolver.findSessionKey(sessionId);
        if (key === undefined || this.sessions.has(key))
            return undefined;
        const parsed = this.parseSessionKey(key);
        if (parsed === undefined)
            return undefined;
        return { userId: parsed.userId };
    }
    /**
     * `weixin:${accountId}:${userId}` → userId。只认本机器人账号的 key。
     *
     * accountId 允许为空（未绑定/未配置时键形如 `weixin::<userId>`），
     * 因此第一段用 `[^:]*`；userId 里不含冒号（形如 `...@im.wechat`），
     * 第二段用 `.+` 保留完整 id。
     */
    parseSessionKey(key) {
        const match = /^weixin:([^:]*):(.+)$/.exec(key);
        if (match === null || match[1] !== (this.config.accountId ?? ''))
            return undefined;
        const userId = match[2];
        if (userId === undefined || userId === '')
            return undefined;
        return { userId };
    }
    findByAgent(agent) {
        for (const record of this.sessions.values()) {
            if (record.agent === agent)
                return record;
        }
        return undefined;
    }
    async remove(userId) {
        // 语义已升级为「开新会话」：旧会话留在目录里，可 /use 切回
        return this.startNewSession(userId);
    }
    /** Agent 工作目录：显式配置优先，缺省独立目录 ~/.dsh-weixin/workspace（不随宿主进程 cwd） */
    workspaceCache;
    workspaceDir() {
        if (this.workspaceCache)
            return this.workspaceCache;
        const dir = resolveAgentCwd(this.config.cwd);
        mkdirSync(dir, { recursive: true });
        this.workspaceCache = dir;
        return dir;
    }
    /**
     * 原地压缩当前会话历史（保留 sessionId，用摘要替换旧历史）。
     *
     * compaction 是 preset 作用域服务，经 host adapter 从会话 preset 解析，
     * 全局注册的部署再兜底。这是「压缩上下文」的语义，区别于 remove() 的「换新会话」。
     */
    async compact(userId, revive) {
        const key = this.sessionKey(userId);
        let record = this.sessions.get(key);
        if (!record) {
            // 无活跃会话（重启/闲置回收）时从磁盘拉起，历史在磁盘上仍可压缩
            if (!revive)
                return { ok: false, reason: 'no-session' };
            try {
                record = await this.getOrCreate(userId, revive.replyTarget ?? { userId });
            }
            catch (err) {
                // 归档/被占用都不能继续跑（压缩同样要过宿主门禁与写句柄），
                // 单独成结果而不是抛给命令层，否则 /compact 会没有任何回应。
                const kind = classifySessionError(err);
                if (kind === 'session-archived')
                    return { ok: false, reason: 'archived' };
                if (kind === 'session-busy')
                    return { ok: false, reason: 'in-use' };
                throw err;
            }
        }
        if (record.agent.status !== 'idle')
            return { ok: false, reason: 'busy' };
        const compaction = (await this.host.serviceFor(record.agent, 'compaction')
            ?? this.host.globalService('compaction'));
        if (!compaction)
            return { ok: false, reason: 'unavailable' };
        const route = this.modelResolver.getEffectiveRoute(key);
        const agentCtx = {
            session: record.agent.session,
            options: { provider: route?.provider, model: route?.model },
            runMaintenance: record.agent.runMaintenance.bind(record.agent),
        };
        try {
            const result = await compaction.compactNow(agentCtx, new AbortController().signal);
            if (result === null)
                return { ok: true, shadowed: 0, tokens: 0 };
            return { ok: true, shadowed: result.shadowedSeqs.length, tokens: result.shadowedTokenCount };
        }
        catch (err) {
            const code = err?.code;
            // summary = 摘要没有更小 = 历史不足以压缩，属正常结果而非失败
            if (code === 'summary') {
                return { ok: true, shadowed: 0, tokens: 0 };
            }
            // 其他 ManualCompactionError 预期失败，给友好文案（debug 记录，不 warn 刷屏）
            if (code !== undefined && code in COMPACTION_ERROR_HINTS) {
                this.logger.debug(`compact declined: key=${key} code=${code}`);
                return { ok: false, reason: 'failed', message: COMPACTION_ERROR_HINTS[code] };
            }
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn(`compact failed: key=${key} err=${message}`);
            return { ok: false, reason: 'failed', message };
        }
    }
    async disposeAll() {
        this.evictor.dispose();
        const records = [...this.sessions.values()];
        this.sessions.clear();
        for (const record of records) {
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
        }
        await Promise.allSettled(records.map((r) => r.handle.dispose()));
        this.disposing.clear();
        this.failureNoticeAt.clear();
        this.logger.info(`all sessions disposed (count=${records.length})`);
    }
    get size() {
        return this.sessions.size;
    }
}
/** 错误文案（日志用） */
function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}
/** 从消息对象中提取纯文本（用于导出/统计） */
function extractMessageText(message) {
    const blocks = message?.content;
    if (!blocks || !Array.isArray(blocks))
        return '';
    const parts = [];
    for (const block of blocks) {
        if (block.type === 'text' && block.text) {
            parts.push(block.text);
        }
    }
    return parts.join('\n').trim();
}
