/**
 * 微信扫码绑定服务 —— 登录状态机（宿主内唯一事实源）
 *
 * - 协议轮询只在宿主执行：token 与扫码者 id 绝不出宿主进程，端内绑定页
 *   （bind-routes）只读投影本服务状态。
 * - 状态序列（iLink `get_qrcode_status`）：
 *   wait / scaned / scaned_but_redirect / need_verifycode / expired /
 *   verify_code_blocked / binded_redirect / confirmed
 * - 生命周期可取消：HMR / 插件卸载时 abort 轮询，不留孤儿任务。
 * - refresh() 废弃当前二维码（含刷新计数），用户点击「刷新二维码」走这里。
 */
import { apiBase, credentialsFromStatus, fetchQrCode, pollQrStatus } from '../protocol/login.js';
import { renderQrSvgDataUrl } from './qr-svg.js';

/** 二维码过期 / 验证码被封时自动重取的次数上限（之后交给用户点刷新） */
export const MAX_QR_REFRESH = 3;
/** 两次状态轮询之间的间隔（登录接口自身会挂起等待状态变化） */
const POLL_INTERVAL_MS = 1_000;
/** 轮询连续失败时的退避上限：网关抖动不应把二维码判死 */
const MAX_POLL_BACKOFF_MS = 8_000;

/** 状态机相位（wireState() 把它投影成线上协议） */
const idlePhase = () => ({ kind: 'idle' });
const loadingPhase = () => ({ kind: 'loading' });

function isAbort(error) {
    return error?.name === 'AbortError'
        || (error instanceof Error && /aborted|abort/i.test(error.message));
}

export class BindingService {
    /** @type {{kind: string}} 当前相位（路由读取） */
    phase = idlePhase();
    /** @type {Set<() => void>} 状态订阅（SSE 等增强预留） */
    listeners = new Set();
    /** @type {Array<object>} 呈现策略（须在 start() 前 attach） */
    presenters = [];
    /** 进程生命周期（dispose 时 abort） */
    lifetime = new AbortController();
    /** 当前登录尝试（refresh 时 abort，run 循环重建） */
    attemptCtl = null;
    /** 当前二维码刷新次数（expired / verify_code_blocked 各计一次） */
    refreshCount = 0;
    /** 用户提交的验证码（need_verifycode 后进入下一次轮询） */
    verifyCode = '';
    verifyWaiter = null;
    runId = 0;
    startPromise = null;
    disposed = false;

    /**
     * @param {object} options
     * @param {string} [options.baseUrl] - iLink 网关地址（默认取 DEFAULT_BASE_URL）
     * @param {string} [options.source] - 日志来源标识
     * @param {object} [options.logger] - logger（缺省 console）
     * @param {Function} [options.fetchQr] - 注入：取二维码（测试用）
     * @param {Function} [options.pollStatus] - 注入：轮询状态（测试用）
     * @param {Function} [options.renderQr] - 注入：二维码 → SVG data URL（测试用）
     * @param {number} [options.pollIntervalMs] - 注入：轮询间隔（测试用）
     */
    constructor(options = {}) {
        this.source = options.source ?? 'dsh-weixin';
        this.logger = options.logger ?? console;
        this.baseUrl = options.baseUrl ?? '';
        this.fetchQr = options.fetchQr ?? fetchQrCode;
        this.pollStatus = options.pollStatus ?? pollQrStatus;
        this.renderQr = options.renderQr ?? renderQrSvgDataUrl;
        this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
        this.maxRefresh = options.maxRefresh ?? MAX_QR_REFRESH;
    }

    /** 当前相位（只读投影） */
    get currentPhase() {
        return this.phase;
    }

    /** 状态订阅；返回退订函数 */
    subscribe(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    /** 挂载呈现策略（终端 / 浏览器降级通道） */
    attach(presenter) {
        this.presenters.push(presenter);
    }

    /**
     * 投影成线上协议（bind.state / bind.qr-poll 的返回值）。
     *
     * 字段是客户端渲染契约：
     *   phase        starting | waiting | scanned | need-verify | saving | failed
     *   qrSvg        data:image/svg+xml;base64,…（可直接 <img src>）
     *   qrUrl        二维码原文链接（SVG 渲染失败时的降级通道）
     *   issuedAt     二维码签发时间（毫秒）
     *   scanned      是否已扫码（等待手机确认）
     *   awaitingVerify 是否需要用户输入手机上的数字
     *   refreshCount / maxRefresh  自动刷新次数
     *   hint / reason              状态提示与失败原因
     */
    wireState() {
        const base = { refreshCount: this.refreshCount, maxRefresh: this.maxRefresh };
        switch (this.phase.kind) {
            case 'idle':
            case 'loading':
                return { phase: 'starting', ...base };
            case 'waiting':
                return {
                    phase: 'waiting',
                    qrSvg: this.phase.qrSvg,
                    qrUrl: this.phase.qrUrl,
                    issuedAt: this.phase.issuedAt,
                    scanned: false,
                    ...(this.phase.hint === undefined ? {} : { hint: this.phase.hint }),
                    ...base,
                };
            case 'scanned':
                return {
                    phase: 'scanned',
                    qrSvg: this.phase.qrSvg,
                    qrUrl: this.phase.qrUrl,
                    issuedAt: this.phase.issuedAt,
                    scanned: true,
                    hint: '已扫码，请在手机上确认登录。',
                    ...base,
                };
            case 'need-verify':
                return {
                    phase: 'need-verify',
                    qrSvg: this.phase.qrSvg,
                    qrUrl: this.phase.qrUrl,
                    issuedAt: this.phase.issuedAt,
                    scanned: true,
                    awaitingVerify: true,
                    hint: '请输入手机微信上显示的数字。',
                    ...base,
                };
            case 'saving':
                return { phase: 'saving', hint: '登录成功，正在保存凭据…', ...base };
            case 'failed':
                return {
                    phase: 'failed',
                    reason: this.phase.reason,
                    ...(this.phase.code === undefined ? {} : { code: this.phase.code }),
                    ...(this.phase.terminal === true ? { terminal: true } : {}),
                    ...base,
                };
            default:
                return { phase: 'starting', ...base };
        }
    }

    /** 启动绑定流程（幂等；返回凭据或 null） */
    start() {
        if (this.startPromise === null) {
            this.startPromise = this.run().finally(() => {
                this.attemptCtl = null;
            });
        }
        return this.startPromise;
    }

    /** 用户请求刷新：废弃当前二维码与刷新计数，run 循环重建 */
    refresh() {
        if (this.disposed || this.phase.kind === 'saving')
            return;
        this.refreshCount = 0;
        this.verifyCode = '';
        this.setPhase(loadingPhase());
        this.attemptCtl?.abort();
        this.start();
    }

    /**
     * 提交手机上的验证码（need-verify 相位）。
     *
     * 返回 true 表示已接受（下一次轮询带上它）；false 表示当前不需要验证码。
     */
    submitVerifyCode(code) {
        const text = String(code ?? '').trim();
        if (!/^\d{1,12}$/.test(text))
            return false;
        if (this.phase.kind !== 'need-verify')
            return false;
        this.verifyCode = text;
        this.verifyWaiter?.();
        this.verifyWaiter = null;
        return true;
    }

    /** 终止绑定（插件卸载 / HMR 接管） */
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.attemptCtl?.abort();
        this.lifetime.abort();
        this.verifyWaiter?.();
        this.verifyWaiter = null;
        this.presenters.length = 0;
        this.listeners.clear();
    }

    // ── 内部：主循环 ──────────────────────────────────────────────

    async run() {
        while (!this.disposed) {
            const generation = ++this.runId;
            let credentials;
            try {
                credentials = await this.loginOnce(generation);
            }
            catch (error) {
                if (this.disposed)
                    return null;
                // refresh / dispose 取消本次尝试：交给循环重建，不算失败
                if (this.lifetime.signal.aborted || this.attemptCtl?.signal.aborted === true || isAbort(error))
                    return null;
                const reason = error instanceof Error ? error.message : String(error);
                this.setPhase({ kind: 'failed', reason });
                this.logger.warn?.(`[${this.source}] 扫码绑定失败: ${reason}`);
                await this.waitForRefresh();
                continue;
            }
            if (this.disposed)
                return null;
            if (credentials !== null) {
                this.setPhase({ kind: 'saving' });
                return credentials;
            }
            // null = refresh/dispose 触发的重启；dispose 由循环条件兜住
        }
        return null;
    }

    /**
     * 一次完整登录：取二维码 → 渲染 → 轮询到 confirmed。
     *
     * @returns 凭据对象；null 表示本次尝试被 refresh 取消（外层重建）
     */
    async loginOnce(generation) {
        const attemptCtl = new AbortController();
        this.attemptCtl = attemptCtl;
        const signal = AbortSignal.any([this.lifetime.signal, attemptCtl.signal]);
        let pollingBase = apiBase(this.baseUrl);
        let qr = await this.fetchQrOnce(pollingBase, signal, generation);
        // 拉二维码期间被刷新/卸载：交给外层
        if (qr === null)
            return null;
        this.verifyCode = '';
        let verifyCode = '';
        let pollFailures = 0;
        while (!this.disposed) {
            // 先轮询再等：confirmed 的响应不会久等，没必要先睡一秒
            let status;
            try {
                status = await this.pollStatus({
                    baseUrl: pollingBase,
                    qrcode: qr.qrcode,
                    verifyCode,
                    signal,
                });
                pollFailures = 0;
            }
            catch (error) {
                if (this.disposed)
                    return null;
                if (attemptCtl.signal.aborted)
                    return null;
                if (this.lifetime.signal.aborted)
                    return null;
                // 网关抖动：退避后继续轮询同一张二维码，二维码本身仍然有效
                pollFailures += 1;
                const backoff = Math.min(this.pollIntervalMs * 2 ** pollFailures, MAX_POLL_BACKOFF_MS);
                this.logger.warn?.(`[${this.source}] 二维码状态轮询失败（第 ${pollFailures} 次，${backoff}ms 后重试）: ${error instanceof Error ? error.message : String(error)}`);
                await this.sleep(backoff, signal);
                continue;
            }
            if (generation !== this.runId)
                return null;
            const next = String(status?.status ?? '');
            switch (next) {
                case 'wait':
                case '':
                    break;
                case 'scaned':
                    verifyCode = '';
                    this.verifyCode = '';
                    this.setScanned(generation);
                    break;
                case 'scaned_but_redirect': {
                    const host = typeof status?.redirect_host === 'string' ? status.redirect_host.trim() : '';
                    if (host !== '') {
                        const nextBase = apiBase(host);
                        if (nextBase !== pollingBase) {
                            pollingBase = nextBase;
                            this.setScanned(generation, '已扫码，登录接入点已切换，正在等待手机确认…');
                        }
                    }
                    break;
                }
                case 'need_verifycode': {
                    this.setNeedVerify(generation);
                    // 等用户提交验证码（refresh/dispose 会同时唤醒来跳出）
                    await this.waitForVerifyCode(signal);
                    if (this.disposed || attemptCtl.signal.aborted)
                        return null;
                    verifyCode = this.verifyCode;
                    if (verifyCode === '')
                        continue;
                    this.setScanned(generation, '已提交验证码，正在等待手机确认…');
                    break;
                }
                case 'expired': {
                    this.refreshCount += 1;
                    this.presenters.forEach((p) => p.onQrExpired?.(this.refreshCount, this.maxRefresh));
                    if (this.refreshCount > this.maxRefresh) {
                        this.setPhase({
                            kind: 'failed',
                            reason: `二维码已连续 ${this.maxRefresh} 次过期，请点击「刷新二维码」重新获取。`,
                            code: 'bind/qr-expired',
                        });
                        await this.waitForRefresh();
                        return null;
                    }
                    this.logger.info?.(`[${this.source}] 二维码已过期，正在自动刷新（${this.refreshCount}/${this.maxRefresh}）…`);
                    qr = await this.fetchQrOnce(pollingBase, signal, generation, '二维码已过期，已自动刷新。');
                    if (qr === null)
                        return null;
                    verifyCode = '';
                    this.verifyCode = '';
                    break;
                }
                case 'verify_code_blocked': {
                    this.refreshCount += 1;
                    if (this.refreshCount > this.maxRefresh) {
                        this.setPhase({
                            kind: 'failed',
                            reason: '验证码错误次数过多，请稍后再试：点击「刷新二维码」重新获取。',
                            code: 'bind/verify-blocked',
                        });
                        await this.waitForRefresh();
                        return null;
                    }
                    this.logger.warn?.(`[${this.source}] 验证码被拒绝，正在刷新二维码（${this.refreshCount}/${this.maxRefresh}）…`);
                    qr = await this.fetchQrOnce(pollingBase, signal, generation, '验证码错误次数过多，二维码已刷新。');
                    if (qr === null)
                        return null;
                    verifyCode = '';
                    this.verifyCode = '';
                    break;
                }
                case 'binded_redirect': {
                    this.setPhase({
                        kind: 'failed',
                        reason: '这个微信号已在别处完成绑定，本次没有签发新 token。同一个 token 只能有一个消费者：请先在原实例解绑，再回来重新扫码。',
                        code: 'bind/binded-elsewhere',
                        terminal: true,
                    });
                    await this.waitForRefresh();
                    return null;
                }
                case 'confirmed': {
                    const credentials = credentialsFromStatus(status, pollingBase);
                    this.presenters.forEach((p) => p.onConfirmed?.(credentials));
                    return credentials;
                }
                default:
                    this.logger.warn?.(`[${this.source}] 未识别的二维码状态: ${next}`);
            }
            await this.sleep(this.pollIntervalMs, signal);
        }
        return null;
    }

    /** 取二维码并渲染 SVG；成功进入 waiting 相位 */
    async fetchQrOnce(pollingBase, signal, generation, hint) {
        const qr = await this.fetchQr({ baseUrl: pollingBase, signal });
        let qrSvg;
        try {
            qrSvg = await this.renderQr(qr.qrcode_img_content);
        }
        catch (error) {
            this.logger.warn?.(`[${this.source}] 二维码 SVG 渲染失败（面板将降级为链接）: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (this.disposed || generation !== this.runId)
            return null;
        const issuedAt = Date.now();
        this.setPhase({
            kind: 'waiting',
            qrUrl: String(qr.qrcode_img_content),
            ...(typeof qrSvg === 'string' ? { qrSvg } : {}),
            issuedAt,
            ...(hint === undefined ? {} : { hint }),
        });
        this.presenters.forEach((p) => p.onQrDisplayed?.(String(qr.qrcode_img_content)));
        return qr;
    }

    setScanned(generation, hint) {
        if (generation !== this.runId || this.disposed)
            return;
        if (this.phase.kind === 'waiting' || this.phase.kind === 'scanned' || this.phase.kind === 'need-verify') {
            this.setPhase({
                kind: 'scanned',
                qrUrl: this.phase.qrUrl,
                ...(this.phase.qrSvg === undefined ? {} : { qrSvg: this.phase.qrSvg }),
                issuedAt: this.phase.issuedAt,
                ...(hint === undefined ? {} : { hint }),
            });
            this.presenters.forEach((p) => p.onScanned?.());
        }
    }

    setNeedVerify(generation) {
        if (generation !== this.runId || this.disposed)
            return;
        if (this.phase.kind === 'waiting' || this.phase.kind === 'scanned' || this.phase.kind === 'need-verify') {
            this.setPhase({
                kind: 'need-verify',
                qrUrl: this.phase.qrUrl,
                ...(this.phase.qrSvg === undefined ? {} : { qrSvg: this.phase.qrSvg }),
                issuedAt: this.phase.issuedAt,
            });
            this.presenters.forEach((p) => p.onVerifyRequired?.());
        }
    }

    setPhase(phase) {
        this.phase = phase;
        for (const listener of this.listeners) {
            try {
                listener();
            }
            catch { /* 订阅者异常不影响状态机 */ }
        }
    }

    /** 等待用户刷新 / 卸载 */
    waitForRefresh() {
        if (this.lifetime.signal.aborted)
            return Promise.resolve();
        return new Promise((resolve) => {
            const finish = () => {
                this.lifetime.signal.removeEventListener('abort', finish);
                this.attemptCtl?.signal.removeEventListener('abort', finish);
                resolve();
            };
            this.lifetime.signal.addEventListener('abort', finish, { once: true });
            this.attemptCtl?.signal.addEventListener('abort', finish, { once: true });
        });
    }

    /** 等待用户提交验证码（refresh / dispose 也会唤醒） */
    waitForVerifyCode(signal) {
        if (signal.aborted || this.disposed)
            return Promise.resolve();
        return new Promise((resolve) => {
            const finish = () => {
                signal.removeEventListener('abort', finish);
                this.verifyWaiter = null;
                resolve();
            };
            this.verifyWaiter = finish;
            signal.addEventListener('abort', finish, { once: true });
        });
    }

    sleep(ms, signal) {
        if (signal.aborted)
            return Promise.reject(signal.reason ?? new Error('aborted'));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            const onAbort = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                reject(signal.reason ?? new Error('aborted'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }
}

export { isAbort };
