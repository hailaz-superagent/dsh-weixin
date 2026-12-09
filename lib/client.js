/**
 * dsh-weixin 的浏览器半边（Client 插件）
 *
 * 单一职责：在设置页渲染「个人微信」栏目 —— 扫码绑定、账号信息、白名单、
 * 模型/预设、解绑。宿主侧能力全部经 Connection 通道的插件 RPC 暴露
 * （shared/rpc-protocol.js 的端点与方法名），本文件不 import 任何宿主模块，
 * 只在 `require('react')` 里取框架种子。
 *
 * 构造约定来自 DSH 的 Client 模块格式：
 *   window.__ModuleLoader__.load({ id: '<包名>', factory(require) { … } })
 * factory 必须无副作用；槽位注册、样式安装、定时器都在 apply 的 ctx.effect
 * 里完成，卸载/HMR 时由返回的清理函数释放。
 */
window.__ModuleLoader__.load({
    id: 'dsh-weixin',
    factory: (require) => {
        var module = { exports: {} };
        var exports = module.exports;
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

        const React = require('react');
        const h = React.createElement;

        // ── RPC 契约（与 lib/shared/rpc-protocol.js 保持一致；客户端不 import 宿主模块） ──
        const RPC_CHANNEL = '/api';
        const BIND_RPC_ENDPOINT = 'dsh-weixin/bind';
        const CONFIG_RPC_ENDPOINT = 'dsh-weixin/config';
        const ACCOUNT_RPC_ENDPOINT = 'dsh-weixin/account';
        const BIND_METHODS = {
            state: 'bind.state',
            qrStart: 'bind.qr-start',
            qrPoll: 'bind.qr-poll',
            refresh: 'bind.refresh',
            manual: 'bind.manual',
            unbind: 'bind.unbind',
        };
        const CONFIG_METHODS = {
            configGet: 'config.get',
            configSet: 'config.set',
            modelOptions: 'model.options',
            modelCatalog: 'model.catalog',
        };
        const ACCOUNT_METHODS = {
            pairStatus: 'pair.status',
            pairIssue: 'pair.issue',
            pairEnd: 'pair.end',
            pairManual: 'pair.manual',
            pairRevoke: 'pair.revoke',
        };

        // ── 文案 ──────────────────────────────────────────────────────
        /**
         * 中英文案表。宿主 locale 服务在场时按 active 语言取；缺席时退回中文
         * （与插件其余文案一致），并保留英文表给显式 English 用户。
         */
        const MESSAGES = {
            zh: {
                title: '个人微信',
                subtitle: '把你的个人微信接到 DSH：用手机微信私聊里的机器人直接和 Agent 对话。',
                statusBound: '已绑定',
                statusUnbound: '未绑定',
                statusOnline: '在线',
                statusConnecting: '连接中',
                statusPolling: '轮询中',
                statusDisconnected: '离线',
                statusStaleToken: '凭据失效',
                statusSaving: '保存中',
                statusFailed: '绑定失败',
                statusScanned: '已扫码',
                statusWaiting: '等待扫码',
                connLatency: '延迟 {ping}',
                connRetry: '重连 {n} 次',
                scanTitle: '扫码绑定',
                scanHint: '用手机微信扫描下方二维码，按提示确认登录。二维码过期会自动刷新。',
                scanLoading: '正在获取二维码…',
                scanScanned: '已扫码，请在手机上确认登录。',
                scanNeedVerify: '手机微信要求输入验证码：请填入手机上显示的数字。',
                scanSaving: '登录成功，正在保存凭据…',
                scanFailed: '绑定失败',
                scanRefresh: '刷新二维码',
                scanRetry: '重新获取',
                scanRedirect: '登录接入点已切换，正在等待手机确认…',
                scanExpiredCount: '已自动刷新 {n}/{max} 次',
                scanLinkHint: '二维码显示异常？复制下方链接在浏览器打开，或用微信扫描：',
                qrAlt: '微信登录二维码',
                verifyPlaceholder: '手机上显示的数字',
                verifySubmit: '提交验证码',
                manualTitle: '手动配置凭据',
                manualHint: '扫码不可用时可粘贴 iLink 登录脚本输出的 token 与账号 id；保存后插件会自动重载。',
                tokenLabel: 'token',
                tokenPlaceholder: 'iLink bot token',
                accountIdLabel: '账号 id',
                accountIdPlaceholder: '形如 wxid_xxxx@im.wechat',
                baseUrlLabel: '网关地址',
                baseUrlPlaceholder: 'https://ilinkai.weixin.qq.com',
                manualSubmit: '保存凭据',
                manualSaved: '凭据已保存，插件将自动重载',
                accountTitle: '账号信息',
                accountId: '微信账号',
                accountBaseUrl: '网关地址',
                accountWhitelist: '私聊白名单',
                accountWhitelistCount: '{n} 人',
                accountMode: '私聊接入',
                modeOpen: '所有人',
                modeAllowlist: '仅白名单',
                modeDisabled: '已关闭',
                unbind: '解绑',
                unbindConfirm: '确认解绑？解绑后需要重新扫码，未保存的会话会中断。',
                unbindYes: '确认解绑',
                unbindNo: '取消',
                unbindDone: '已解绑，插件将重载并重新进入扫码绑定流程',
                modelsTitle: '模型与预设',
                modelsHint: '留空表示跟随宿主默认模型路由；聊天里也可以用 /model 临时切换。',
                provider: '模型提供方',
                model: '模型',
                preset: 'Agent 预设',
                followDefault: '（跟随宿主默认）',
                saveModels: '保存',
                modelsSaved: '配置已保存，插件将自动重载（进行中的会话会重置）',
                modelEmpty: '未获取到模型候选',
                whitelistTitle: '白名单',
                whitelistHint: '只有白名单里的微信用户能和机器人对话。可以直接粘贴用户 id（形如 wxid_xxxx@im.wechat），每行一个，可写「id:昵称」。',
                ownersTitle: '斜杠命令白名单',
                ownersHint: '能在消息里使用 /model /new 等命令的用户；为空时按「斜杠命令」配置决定。',
                c2cTitle: '私聊白名单',
                addPlaceholder: '粘贴微信用户 id（每行一个，可写 id:昵称）',
                add: '添加',
                remove: '移除',
                unnamed: '未命名',
                emptyList: '暂无成员',
                loading: '正在加载…',
                pairTitle: '配对码',
                pairHint: '让用户自己在微信里发配对码认领白名单，免去手动找 id。',
                pairIssue: '生成配对码',
                pairEnd: '结束',
                pairExpires: '{n} 分钟后过期',
                pairClaims: '已认领 {n} 人',
                loadFailed: '加载失败',
                notInstalled: '插件未启用或当前版本不支持设置页（请确认 dsh-weixin 已安装并启用）',
                noConnection: '宿主连接服务不可用，请刷新页面。',
                network: '请求失败，请检查页面连接',
                timeout: '请求超时，请重试',
                retry: '重试',
                copy: '复制链接',
                copied: '已复制',
            },
            en: {
                title: 'Personal WeChat',
                subtitle: 'Connect your personal WeChat to DSH: chat with the agent from a WeChat direct message.',
                statusBound: 'Connected',
                statusUnbound: 'Not connected',
                statusOnline: 'Online',
                statusConnecting: 'Connecting',
                statusPolling: 'Polling',
                statusDisconnected: 'Offline',
                statusStaleToken: 'Token expired',
                statusSaving: 'Saving',
                statusFailed: 'Bind failed',
                statusScanned: 'Scanned',
                statusWaiting: 'Waiting for scan',
                connLatency: 'latency {ping}',
                connRetry: 'retry {n}',
                scanTitle: 'Scan to connect',
                scanHint: 'Scan the QR code with WeChat on your phone and confirm. An expired code refreshes automatically.',
                scanLoading: 'Fetching a QR code…',
                scanScanned: 'Scanned. Confirm the login on your phone.',
                scanNeedVerify: 'WeChat asked for a verification code: enter the number shown on your phone.',
                scanSaving: 'Signed in. Saving credentials…',
                scanFailed: 'Bind failed',
                scanRefresh: 'Refresh QR code',
                scanRetry: 'Try again',
                scanRedirect: 'Login endpoint changed, waiting for confirmation…',
                scanExpiredCount: 'auto-refreshed {n}/{max}',
                qrAlt: 'WeChat login QR code',
                scanLinkHint: 'QR code not rendering? Copy the link below and open it in a browser:',
                verifyPlaceholder: 'Number shown on the phone',
                verifySubmit: 'Submit code',
                manualTitle: 'Manual credentials',
                manualHint: 'If scanning is unavailable, paste the token and account id from the iLink login script. The plugin reloads after saving.',
                tokenLabel: 'token',
                tokenPlaceholder: 'iLink bot token',
                accountIdLabel: 'Account id',
                accountIdPlaceholder: 'e.g. wxid_xxxx@im.wechat',
                baseUrlLabel: 'Gateway URL',
                baseUrlPlaceholder: 'https://ilinkai.weixin.qq.com',
                manualSubmit: 'Save credentials',
                manualSaved: 'Credentials saved. The plugin will reload.',
                accountTitle: 'Account',
                accountId: 'WeChat account',
                accountBaseUrl: 'Gateway URL',
                accountWhitelist: 'Direct-message allowlist',
                accountWhitelistCount: '{n} members',
                accountMode: 'Direct messages',
                modeOpen: 'Everyone',
                modeAllowlist: 'Allowlist only',
                modeDisabled: 'Disabled',
                unbind: 'Disconnect',
                unbindConfirm: 'Disconnect this account? You will need to scan again and running sessions are interrupted.',
                unbindYes: 'Disconnect',
                unbindNo: 'Cancel',
                unbindDone: 'Disconnected. The plugin will reload into the scan flow.',
                modelsTitle: 'Model and preset',
                modelsHint: 'Empty means follow the host default model route; /model in chat switches for one session.',
                provider: 'Provider',
                model: 'Model',
                preset: 'Agent preset',
                followDefault: '(follow host default)',
                saveModels: 'Save',
                modelsSaved: 'Configuration saved. The plugin will reload.',
                modelEmpty: 'No model candidates available',
                whitelistTitle: 'Allowlist',
                whitelistHint: 'Only allowlisted WeChat users can talk to the bot. Paste user ids (e.g. wxid_xxxx@im.wechat), one per line, optionally as "id:nickname".',
                ownersTitle: 'Command allowlist',
                ownersHint: 'Users allowed to send /model, /new and other commands.',
                c2cTitle: 'Direct-message allowlist',
                addPlaceholder: 'Paste WeChat user ids, one per line (id:nickname)',
                add: 'Add',
                remove: 'Remove',
                unnamed: 'Unnamed',
                emptyList: 'No members yet',
                loading: 'Loading…',
                pairTitle: 'Pairing code',
                pairHint: 'Let a user claim the allowlist themselves by sending a code in WeChat.',
                pairIssue: 'Generate code',
                pairEnd: 'End',
                pairExpires: 'expires in {n} min',
                pairClaims: '{n} claimed',
                loadFailed: 'Failed to load',
                notInstalled: 'Plugin is not enabled or this version has no settings page',
                noConnection: 'Host connection service is unavailable. Refresh the page.',
                network: 'Request failed. Check the page connection.',
                timeout: 'Request timed out. Try again.',
                retry: 'Retry',
                copy: 'Copy link',
                copied: 'Copied',
            },
        };

        /** 设置页导航标签（宿主 label 是注册期快照；中文环境固定「个人微信」） */
        function sectionLabel() {
            return currentLang() === 'en' ? 'Personal WeChat' : '个人微信';
        }

/** 当前语言（从宿主 locale 服务投影；缺席时退回 zh） */
        let localeService = null;
        /** locale 服务换代计数：服务晚到或 HMR 换 handle 时让订阅者重挂 */
        let localeGeneration = 0;
        const localeListeners = new Set();

        function setLocaleService(service) {
            localeService = service;
            localeGeneration += 1;
            for (const notify of localeListeners) notify();
        }

        function currentLang() {
            try {
                const active = localeService?.getLocale?.()?.active;
                if (typeof active !== 'string' || active === '') return 'zh';
                return active.toLowerCase().startsWith('zh') ? 'zh' : 'en';
            }
            catch {
                return 'zh';
            }
        }

        function t(key, vars) {
            const lang = currentLang();
            const dict = MESSAGES[lang] ?? MESSAGES.zh;
            let text = dict[key] ?? MESSAGES.zh[key] ?? key;
            if (vars !== undefined && text.includes('{')) {
                for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(String(value));
            }
            return text;
        }

        // ── RPC 层 ────────────────────────────────────────────────────
        /** RPC 错误：code 区分语义，gone 表示端点未注册（插件未启用/已卸载） */
        class RpcError extends Error {
            constructor(code, message, gone = false) {
                super(message);
                this.name = 'RpcError';
                this.code = code;
                this.gone = gone;
            }
        }

        /** 宿主连接服务（apply 时注入；HMR 会以新 handle 重设） */
        let connection;
        function setClientConnection(handle) {
            connection = handle;
        }

        /**
         * 调用一个插件 RPC 方法。
         *
         * @param {string} endpoint - 端点 id（RPC 契约常量）
         * @param {string} method - 方法名
         * @param {object} payload - 调用参数
         * @param {number} timeoutMs - 超时（默认 10s）
         * @param {AbortSignal} signal - 调用方取消信号
         */
        async function rpcCall(endpoint, method, payload = {}, timeoutMs = 10000, signal) {
            const client = connection;
            if (client === undefined || client === null) {
                throw new RpcError('client/no-connection', t('noConnection'));
            }
            const controller = new AbortController();
            let timedOut = false;
            const onCancel = () => { controller.abort(signal?.reason); };
            if (signal?.aborted) onCancel();
            else signal?.addEventListener('abort', onCancel, { once: true });
            const timer = setTimeout(() => {
                if (controller.signal.aborted) return;
                timedOut = true;
                controller.abort();
            }, timeoutMs);
            try {
                if (controller.signal.aborted) throw new DOMException('请求已取消', 'AbortError');
                const result = await client.rpc.call(RPC_CHANNEL, endpoint, { method, payload }, controller.signal);
                if (!result?.ok) throw new RpcError(result?.error?.code ?? 'weixin/internal', result?.error?.message ?? t('network'));
                return result.value;
            }
            catch (cause) {
                if (cause instanceof RpcError) throw cause;
                if (controller.signal.aborted) {
                    if (timedOut) throw new RpcError('transport/timeout', t('timeout'));
                    throw new DOMException('请求已取消', 'AbortError');
                }
                const message = cause instanceof Error ? cause.message : String(cause);
                if (message.includes('HTTP 404')) throw new RpcError('transport/404', t('notInstalled'), true);
                throw new RpcError('transport/network', message || t('network'));
            }
            finally {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onCancel);
            }
        }

        function errorText(error) {
            if (error instanceof RpcError) {
                if (error.gone) return t('notInstalled');
                return error.message;
            }
            if (error instanceof DOMException && error.name === 'AbortError') return '';
            return error instanceof Error ? error.message : String(error);
        }

        // ── 绑定状态轮询器（模块级单例：设置页只有一个展示位） ─────────
        /**
         * 全插件唯一的绑定轮询器：首个订阅者启动、最后一个退订停止。
         *
         * 轮询节拍随相位变化：扫码等待期快轮询拿到扫码/确认状态，已绑定态
         * 降频到 8 秒（只为刷新连接状态点），失败态最慢（状态只由用户动作
         * 改变，靠 recheck 立即拉取）。
         */
        function createBindStore() {
            let snapshot = { loading: true, data: null, error: '' };
            const listeners = new Set();
            let timer = null;
            let inFlight = false;

            const emit = (next) => {
                snapshot = next;
                for (const notify of listeners) {
                    try {
                        notify();
                    }
                    catch { /* 订阅者异常不影响轮询 */ }
                }
            };

            const delay = () => {
                if (snapshot.error !== '') return 5000;
                const data = snapshot.data;
                if (data === null) return 900;
                switch (data.phase) {
                    case 'saving': return 700;
                    case 'starting': return 900;
                    case 'waiting': return 1200;
                    case 'scanned': return 1200;
                    case 'need-verify': return 2000;
                    case 'failed': return 15000;
                    case 'bound': {
                        const state = data.connection?.state;
                        return state === undefined || state === 'connected' ? 8000 : 2500;
                    }
                    default: return 2000;
                }
            };

            const schedule = (ms) => {
                clearTimeout(timer);
                if (listeners.size === 0) return;
                timer = setTimeout(() => { void poll(); }, ms);
            };

            const poll = async () => {
                if (listeners.size === 0 || inFlight) return;
                inFlight = true;
                try {
                    const data = await rpcCall(BIND_RPC_ENDPOINT, BIND_METHODS.state, {}, 10000);
                    emit({ loading: false, data, error: '' });
                }
                catch (error) {
                    const text = errorText(error);
                    // gone：端点不存在，继续轮询没有意义，降到很慢的探测
                    emit({ loading: false, data: snapshot.data, error: text });
                }
                finally {
                    inFlight = false;
                }
                schedule(delay());
            };

            return {
                subscribe(listener) {
                    listeners.add(listener);
                    if (listeners.size === 1) {
                        schedule(0);
                    }
                    return () => {
                        listeners.delete(listener);
                        if (listeners.size === 0) clearTimeout(timer);
                    };
                },
                getSnapshot() {
                    return snapshot;
                },
                /** 动作后立即重读（不等节拍） */
                recheck() {
                    if (listeners.size === 0) return;
                    clearTimeout(timer);
                    void poll();
                },
            };
        }

        const bindStore = createBindStore();

        function useBindState() {
            return React.useSyncExternalStore(bindStore.subscribe, bindStore.getSnapshot);
        }

        /**
         * 语言变化时的重渲染。
         *
         * locale 是可选依赖：服务可能晚于本组件就绪（子 fiber 刚挂上），所以
         * 两个订阅层都要有——服务未到时靠 localeListeners 通知，服务到场后
         * 改订 localeService.subscribe，并在服务换 handle 时重挂。
         */
        function useLang() {
            const [lang, setLang] = React.useState(currentLang);
            const offRef = React.useRef(null);
            const generationRef = React.useRef(-1);
            React.useEffect(() => {
                const ensureSubscription = () => {
                    if (generationRef.current === localeGeneration && offRef.current !== null) return;
                    offRef.current?.();
                    offRef.current = null;
                    if (localeService !== null && typeof localeService.subscribe === 'function') {
                        offRef.current = localeService.subscribe(() => setLang(currentLang()));
                    }
                    generationRef.current = localeGeneration;
                };
                const update = () => {
                    ensureSubscription();
                    setLang(currentLang());
                };
                localeListeners.add(update);
                update();
                return () => {
                    localeListeners.delete(update);
                    offRef.current?.();
                    offRef.current = null;
                };
            }, []);
            return lang;
        }

        // ── 样式（单一 imwx- 前缀 + 主题变量；交互态必须走类，不能 inline） ──
        const PANEL_CSS = `
.imwx-panel { display: flex; flex-direction: column; gap: 16px; font-family: var(--dsw-font-family); color: var(--dsw-alias-label-primary); }
.imwx-head { display: flex; flex-direction: column; gap: 4px; }
.imwx-titleRow { display: flex; align-items: center; gap: 8px; }
.imwx-title { margin: 0; font-size: 15px; font-weight: 600; }
.imwx-sub { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.5; }
.imwx-badge { display: inline-flex; align-items: center; gap: 6px; padding: 1px 8px; border-radius: 999px; font-size: 12px; line-height: 18px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.imwx-badge.is-ok { color: var(--dsw-alias-state-success-primary); }
.imwx-badge.is-warn { color: var(--dsw-alias-state-warn-primary); }
.imwx-badge.is-error { color: var(--dsw-alias-state-error-primary); }
.imwx-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
.imwx-card { display: flex; flex-direction: column; gap: 12px; padding: 16px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
.imwx-cardHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.imwx-cardTitle { margin: 0; font-size: 13px; font-weight: 600; }
.imwx-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }
.imwx-note { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.imwx-note.is-error { color: var(--dsw-alias-state-error-primary); }
.imwx-note.is-ok { color: var(--dsw-alias-state-success-primary); }
.imwx-qrWrap { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 12px; border-radius: var(--dsw-radius-md); background: #fff; align-self: flex-start; }
.imwx-qr { display: block; width: 200px; height: 200px; image-rendering: pixelated; }
.imwx-qrLink { font-family: var(--dsw-font-mono); font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.imwx-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.imwx-row.is-between { justify-content: space-between; }
.imwx-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 28px; padding: 0 12px; border-radius: var(--dsw-radius-sm); border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12px; font-family: inherit; cursor: pointer; }
.imwx-btn:hover { background: var(--dsw-alias-bg-layer-3); }
.imwx-btn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.imwx-btn:disabled { opacity: 0.5; cursor: default; }
.imwx-btn.is-primary { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-1); border-color: transparent; }
.imwx-btn.is-primary:hover { opacity: 0.9; background: var(--dsw-alias-label-primary); }
.imwx-btn.is-danger { color: var(--dsw-alias-state-error-primary); }
.imwx-btn.is-ghost { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary); padding: 0 6px; }
.imwx-btn.is-ghost:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.imwx-field { display: flex; flex-direction: column; gap: 4px; }
.imwx-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.imwx-input, .imwx-select, .imwx-textarea { box-sizing: border-box; width: 100%; min-height: 28px; padding: 5px 8px; border-radius: var(--dsw-radius-sm); border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12px; font-family: inherit; }
.imwx-input:focus-visible, .imwx-select:focus-visible, .imwx-textarea:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.imwx-textarea { resize: vertical; min-height: 56px; font-family: var(--dsw-font-mono); }
.imwx-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
.imwx-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; font-size: 12px; }
.imwx-kvKey { color: var(--dsw-alias-label-secondary); }
.imwx-kvValue { font-family: var(--dsw-font-mono); word-break: break-all; }
.imwx-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; max-height: 220px; overflow-y: auto; }
.imwx-member { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 0; }
.imwx-member + .imwx-member { border-top: 1px solid var(--dsw-alias-border-l2); }
.imwx-memberMain { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.imwx-memberName { font-size: 12px; }
.imwx-memberId { font-family: var(--dsw-font-mono); font-size: 11px; color: var(--dsw-alias-label-tertiary); word-break: break-all; }
.imwx-empty { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.imwx-manual { border-top: 1px dashed var(--dsw-alias-border-l2); padding-top: 12px; }
.imwx-manual > summary { cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.imwx-manualBody { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; }
.imwx-pairCode { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; padding: 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.imwx-pairValue { font-size: 22px; letter-spacing: 4px; font-weight: 600; font-family: var(--dsw-font-mono); }
.imwx-pairMeta { font-size: 12px; color: var(--dsw-alias-label-secondary); }
@container (max-width: 420px) {
  .imwx-kv { grid-template-columns: minmax(0, 1fr); gap: 2px 0; }
  .imwx-kvKey { margin-top: 6px; }
}
`;

        /** 安装（或复用）一个引用计数的 <style> 节点；非浏览器环境为 no-op */
        function installStyles() {
            if (typeof document === 'undefined') return () => {};
            const id = 'im-weixin-panel-styles';
            const existing = document.getElementById(id);
            if (existing !== null) {
                existing.dataset.refs = String(Number(existing.dataset.refs ?? '0') + 1);
                return () => {
                    const refs = Number(existing.dataset.refs ?? '1') - 1;
                    if (refs <= 0) existing.remove();
                    else existing.dataset.refs = String(refs);
                };
            }
            const style = document.createElement('style');
            style.id = id;
            style.dataset.refs = '1';
            style.textContent = PANEL_CSS;
            document.head.appendChild(style);
            return () => {
                const refs = Number(style.dataset.refs ?? '1') - 1;
                if (refs <= 0) style.remove();
                else style.dataset.refs = String(refs);
            };
        }

        function useStyles() {
            React.useEffect(() => installStyles(), []);
        }

        // ── 小组件 ────────────────────────────────────────────────────

        /** 状态点 + 状态词（tone: ok / warn / error / neutral） */
        function StatusBadge({ tone = 'neutral', children }) {
            return h('span', { className: `imwx-badge is-${tone}` },
                h('span', { className: 'imwx-dot' }),
                children);
        }

        function Card({ title, extra, children }) {
            return h('section', { className: 'imwx-card' },
                h('div', { className: 'imwx-cardHead' },
                    h('h4', { className: 'imwx-cardTitle' }, title),
                    extra ?? null),
                children);
        }

        function Note({ tone, children }) {
            if (children === null || children === undefined || children === '') return null;
            return h('p', { className: `imwx-note is-${tone ?? 'plain'}` }, children);
        }

        /** 微信用户 id 展示：保留后 4 位，其余打码（完整 id 放 title） */
        function shortUserId(userId) {
            const text = String(userId ?? '');
            if (text.length <= 8) return text;
            return `…${text.slice(-6)}`;
        }

        /** 连接状态投影（宿主 gateway/connection-status 的 state/reason/ping） */
        function connectionDisplay(conn) {
            if (conn === null || conn === undefined || typeof conn !== 'object') return null;
            const state = String(conn.state ?? '');
            const ping = Number.isFinite(conn.ping) && conn.ping >= 0 ? `${conn.ping}ms` : '';
            const attempts = Number.isInteger(conn.attempts) && conn.attempts > 0 ? conn.attempts : 0;
            switch (state) {
                case 'connected':
                    return { tone: 'ok', word: t('statusOnline'), detail: ping };
                case 'polling':
                case 'connecting':
                case 'resuming':
                    return { tone: 'warn', word: state === 'polling' ? t('statusPolling') : t('statusConnecting'), detail: attempts > 0 ? t('connRetry', { n: attempts }) : (typeof conn.reason === 'string' ? conn.reason : '') };
                case 'stale':
                case 'stale-token':
                    return { tone: 'error', word: t('statusStaleToken'), detail: typeof conn.reason === 'string' ? conn.reason : '' };
                case 'error':
                case 'disconnected':
                    return { tone: 'error', word: t('statusDisconnected'), detail: typeof conn.reason === 'string' ? conn.reason : '' };
                default:
                    return state === '' ? null : { tone: 'neutral', word: state, detail: '' };
            }
        }

        // ── 已绑定数据：账号白名单 + 模型候选 ──────────────────────────

        /** 读取 pair.status；绑定态才拉取 */
        function useAccountData(enabled) {
            const [state, setState] = React.useState({ loading: false, data: null, error: '' });
            const alive = React.useRef(true);
            const load = React.useCallback(async () => {
                if (!enabled) return;
                setState((prev) => ({ ...prev, loading: true }));
                try {
                    const data = await rpcCall(ACCOUNT_RPC_ENDPOINT, ACCOUNT_METHODS.pairStatus, {});
                    if (!alive.current) return;
                    setState({ loading: false, data, error: '' });
                }
                catch (error) {
                    if (!alive.current) return;
                    setState({ loading: false, data: null, error: errorText(error) });
                }
            }, [enabled]);
            React.useEffect(() => {
                alive.current = true;
                void load();
                return () => { alive.current = false; };
            }, [load]);
            return { ...state, reload: load };
        }

        /** 读取 config.get + 模型/预设候选；绑定态才拉取 */
        function useModelData(enabled) {
            const [state, setState] = React.useState({ loading: false, config: null, expectedAccountId: '', providers: [], presets: [], error: '' });
            const alive = React.useRef(true);
            const load = React.useCallback(async () => {
                if (!enabled) return;
                setState((prev) => ({ ...prev, loading: true }));
                try {
                    const [configResult, options, catalog] = await Promise.all([
                        rpcCall(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.configGet, {}),
                        rpcCall(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.modelOptions, {}).catch(() => ({ providers: [], presets: [] })),
                        rpcCall(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.modelCatalog, {}, 30000).catch(() => ({ providers: [] })),
                    ]);
                    if (!alive.current) return;
                    const config = configResult?.config ?? {};
                    setState({
                        loading: false,
                        config,
                        expectedAccountId: String(config.accountId ?? ''),
                        providers: Array.isArray(catalog?.providers) ? catalog.providers : [],
                        presets: Array.isArray(options?.presets) ? options.presets : [],
                        error: '',
                    });
                }
                catch (error) {
                    if (!alive.current) return;
                    setState((prev) => ({ ...prev, loading: false, error: errorText(error) }));
                }
            }, [enabled]);
            React.useEffect(() => {
                alive.current = true;
                void load();
                return () => { alive.current = false; };
            }, [load]);
            return { ...state, reload: load };
        }

        // ── 未绑定：扫码流程 ──────────────────────────────────────────

        function QrView({ data }) {
            const [copied, setCopied] = React.useState(false);
            const qrSvg = typeof data.qrSvg === 'string' ? data.qrSvg : '';
            const qrUrl = typeof data.qrUrl === 'string' ? data.qrUrl : '';
            const copy = async () => {
                try {
                    await navigator.clipboard.writeText(qrUrl);
                    setCopied(true);
                }
                catch {
                    setCopied(false);
                }
            };
            return h('div', { className: 'imwx-row', style: { alignItems: 'flex-start', gap: '16px' } },
                qrSvg !== ''
                    ? h('div', { className: 'imwx-qrWrap' },
                        h('img', { className: 'imwx-qr', src: qrSvg, width: 200, height: 200, alt: t('qrAlt') }))
                    : null,
                h('div', { className: 'imwx-field', style: { flex: '1 1 200px', minWidth: 0 } },
                    h('p', { className: 'imwx-hint' }, t('scanHint')),
                    qrUrl === '' ? null : h(React.Fragment, null,
                        h('span', { className: 'imwx-label' }, t('scanLinkHint')),
                        h('code', { className: 'imwx-qrLink' }, qrUrl),
                        h('div', { className: 'imwx-row', style: { marginTop: '8px' } },
                            h('button', { type: 'button', className: 'imwx-btn', onClick: copy }, copied ? t('copied') : t('copy'))))));
        }

        function VerifyForm({ onSubmit, busy }) {
            const [code, setCode] = React.useState('');
            const submit = (event) => {
                event.preventDefault();
                const value = code.trim();
                if (value === '') return;
                void onSubmit(value);
                setCode('');
            };
            return h('form', { className: 'imwx-row', onSubmit: submit },
                h('input', {
                    className: 'imwx-input',
                    style: { width: '160px' },
                    inputMode: 'numeric',
                    autoComplete: 'one-time-code',
                    placeholder: t('verifyPlaceholder'),
                    value: code,
                    onChange: (event) => setCode(event.target.value),
                }),
                h('button', { type: 'submit', className: 'imwx-btn is-primary', disabled: busy || code.trim() === '' }, t('verifySubmit')));
        }

        function BindFlow({ data, busy, onRefresh, onSubmitVerify }) {
            const phase = String(data.phase ?? 'starting');
            const hint = typeof data.hint === 'string' ? data.hint : '';
            const reason = typeof data.reason === 'string' ? data.reason : '';
            const refreshCount = Number.isFinite(data.refreshCount) ? data.refreshCount : 0;
            const maxRefresh = Number.isFinite(data.maxRefresh) ? data.maxRefresh : 3;
            const status = (() => {
                switch (phase) {
                    case 'waiting': return { tone: 'neutral', word: t('statusWaiting') };
                    case 'scanned': return { tone: 'warn', word: t('statusScanned') };
                    case 'need-verify': return { tone: 'warn', word: t('statusScanned') };
                    case 'saving': return { tone: 'warn', word: t('statusSaving') };
                    case 'failed': return { tone: 'error', word: t('statusFailed') };
                    default: return { tone: 'neutral', word: t('statusConnecting') };
                }
            })();
            return h(Card, {
                title: t('scanTitle'),
                extra: h('div', { className: 'imwx-row' },
                    h(StatusBadge, { tone: status.tone }, status.word),
                    h('button', { type: 'button', className: 'imwx-btn', onClick: onRefresh, disabled: busy },
                        phase === 'failed' ? t('scanRetry') : t('scanRefresh'))),
            },
            phase === 'starting' ? h('p', { className: 'imwx-hint' }, t('scanLoading')) : null,
            phase === 'saving' ? h('p', { className: 'imwx-hint' }, t('scanSaving')) : null,
            phase === 'failed'
                ? h(React.Fragment, null,
                    h(Note, { tone: 'error' }, reason === '' ? t('loadFailed') : reason),
                    data.terminal === true ? h('p', { className: 'imwx-hint' }, t('scanHint')) : null)
                : null,
            (phase === 'waiting' || phase === 'scanned' || phase === 'need-verify') ? h(QrView, { data }) : null,
            (phase === 'scanned' || phase === 'need-verify') ? h('p', { className: 'imwx-hint' }, hint === '' ? t('scanScanned') : hint) : null,
            phase === 'need-verify'
                ? h(React.Fragment, null,
                    h('p', { className: 'imwx-hint' }, t('scanNeedVerify')),
                    h(VerifyForm, { onSubmit: onSubmitVerify, busy }))
                : null,
            hint !== '' && phase === 'waiting' ? h('p', { className: 'imwx-hint' }, hint) : null,
            phase === 'waiting' && refreshCount > 0
                ? h('p', { className: 'imwx-hint' }, t('scanExpiredCount', { n: refreshCount, max: maxRefresh }))
                : null);
        }

        function ManualForm({ busy, onSubmit }) {
            const [token, setToken] = React.useState('');
            const [accountId, setAccountId] = React.useState('');
            const [baseUrl, setBaseUrl] = React.useState('');
            const submit = (event) => {
                event.preventDefault();
                void onSubmit({ token: token.trim(), accountId: accountId.trim(), baseUrl: baseUrl.trim() });
            };
            return h('details', { className: 'imwx-manual' },
                h('summary', null, t('manualTitle')),
                h('form', { className: 'imwx-manualBody', onSubmit: submit },
                    h('p', { className: 'imwx-hint' }, t('manualHint')),
                    h('label', { className: 'imwx-field' },
                        h('span', { className: 'imwx-label' }, t('tokenLabel')),
                        h('input', { className: 'imwx-input', type: 'password', autoComplete: 'off', value: token, placeholder: t('tokenPlaceholder'), onChange: (event) => setToken(event.target.value) })),
                    h('div', { className: 'imwx-grid' },
                        h('label', { className: 'imwx-field' },
                            h('span', { className: 'imwx-label' }, t('accountIdLabel')),
                            h('input', { className: 'imwx-input', value: accountId, placeholder: t('accountIdPlaceholder'), onChange: (event) => setAccountId(event.target.value) })),
                        h('label', { className: 'imwx-field' },
                            h('span', { className: 'imwx-label' }, t('baseUrlLabel')),
                            h('input', { className: 'imwx-input', value: baseUrl, placeholder: t('baseUrlPlaceholder'), onChange: (event) => setBaseUrl(event.target.value) }))),
                    h('div', { className: 'imwx-row' },
                        h('button', { type: 'submit', className: 'imwx-btn is-primary', disabled: busy || token.trim() === '' || accountId.trim() === '' }, t('manualSubmit')))));
        }

        // ── 已绑定：账号 / 模型 / 白名单 / 解绑 ───────────────────────

        function AccountCard({ data, busy, onUnbind }) {
            const [confirming, setConfirming] = React.useState(false);
            const account = data.account ?? {};
            const conn = connectionDisplay(data.connection);
            const modeKey = account.c2cMode === 'allowlist' ? 'modeAllowlist' : account.c2cMode === 'disabled' ? 'modeDisabled' : 'modeOpen';
            React.useEffect(() => { setConfirming(false); }, [account.accountId]);
            return h(Card, {
                title: t('accountTitle'),
                extra: conn === null ? null : h(StatusBadge, { tone: conn.tone }, conn.detail === '' ? conn.word : `${conn.word}（${conn.detail}）`),
            },
            h('div', { className: 'imwx-kv' },
                h('span', { className: 'imwx-kvKey' }, t('accountId')),
                h('span', { className: 'imwx-kvValue' }, account.accountId === '' || account.accountId === undefined ? '—' : account.accountId),
                h('span', { className: 'imwx-kvKey' }, t('accountBaseUrl')),
                h('span', { className: 'imwx-kvValue' }, account.baseUrl === '' || account.baseUrl === undefined ? '—' : account.baseUrl),
                h('span', { className: 'imwx-kvKey' }, t('accountMode')),
                h('span', { className: 'imwx-kvValue' }, t(modeKey)),
                h('span', { className: 'imwx-kvKey' }, t('accountWhitelist')),
                h('span', { className: 'imwx-kvValue' }, t('accountWhitelistCount', { n: Number(account.allowCount ?? 0) }))),
            confirming
                ? h(React.Fragment, null,
                    h(Note, { tone: 'error' }, t('unbindConfirm')),
                    h('div', { className: 'imwx-row' },
                        h('button', { type: 'button', className: 'imwx-btn is-danger', onClick: () => { setConfirming(false); void onUnbind(); }, disabled: busy }, t('unbindYes')),
                        h('button', { type: 'button', className: 'imwx-btn', onClick: () => setConfirming(false) }, t('unbindNo'))))
                : h('div', { className: 'imwx-row' },
                    h('button', { type: 'button', className: 'imwx-btn is-danger', onClick: () => setConfirming(true), disabled: busy }, t('unbind'))));
        }

        function ModelForm({ data, busy, onSave }) {
            const config = data.config ?? {};
            const [provider, setProvider] = React.useState(typeof config.provider === 'string' ? config.provider : '');
            const [model, setModel] = React.useState(typeof config.model === 'string' ? config.model : '');
            const [preset, setPreset] = React.useState(typeof config.preset === 'string' ? config.preset : '');
            const providers = Array.isArray(data.providers) ? data.providers : [];
            const presets = Array.isArray(data.presets) ? data.presets : [];
            const models = providers.find((entry) => entry.id === provider)?.models ?? [];
            const submit = (event) => {
                event.preventDefault();
                void onSave({ provider, model, preset });
            };
            return h('form', { className: 'imwx-field', onSubmit: submit },
                h('p', { className: 'imwx-hint' }, t('modelsHint')),
                data.error === '' ? null : h(Note, { tone: 'error' }, data.error),
                h('div', { className: 'imwx-grid' },
                    h('label', { className: 'imwx-field' },
                        h('span', { className: 'imwx-label' }, t('provider')),
                        h('select', {
                            className: 'imwx-select',
                            value: provider,
                            onChange: (event) => { setProvider(event.target.value); setModel(''); },
                        },
                        h('option', { value: '' }, t('followDefault')),
                        ...providers.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.name ?? entry.id)))),
                    h('label', { className: 'imwx-field' },
                        h('span', { className: 'imwx-label' }, t('model')),
                        h('select', {
                            className: 'imwx-select',
                            value: model,
                            disabled: provider === '',
                            onChange: (event) => setModel(event.target.value),
                        },
                        h('option', { value: '' }, t('followDefault')),
                        ...models.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.name ?? entry.id)))),
                    h('label', { className: 'imwx-field' },
                        h('span', { className: 'imwx-label' }, t('preset')),
                        h('select', {
                            className: 'imwx-select',
                            value: preset,
                            onChange: (event) => setPreset(event.target.value),
                        },
                        h('option', { value: '' }, t('followDefault')),
                        ...presets.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.name ?? entry.id))))),
                providers.length === 0 ? h('p', { className: 'imwx-hint' }, t('modelEmpty')) : null,
                h('div', { className: 'imwx-row' },
                    h('button', {
                        type: 'submit',
                        className: 'imwx-btn is-primary',
                        disabled: busy || data.expectedAccountId === '',
                    }, t('saveModels'))));
        }

        function MemberList({ members, busy, onRemove }) {
            if (!Array.isArray(members) || members.length === 0) {
                return h('p', { className: 'imwx-empty' }, t('emptyList'));
            }
            return h('ul', { className: 'imwx-list' },
                ...members.map((member) => h('li', { className: 'imwx-member', key: member.userId },
                    h('div', { className: 'imwx-memberMain' },
                        h('span', { className: 'imwx-memberName' }, member.nickname === '' || member.nickname === undefined ? t('unnamed') : member.nickname),
                        h('code', { className: 'imwx-memberId', title: member.userId }, shortUserId(member.userId))),
                    h('button', {
                        type: 'button',
                        className: 'imwx-btn is-ghost',
                        disabled: busy,
                        onClick: () => void onRemove(member),
                    }, t('remove')))));
        }

        function AddMemberForm({ busy, onAdd }) {
            const [text, setText] = React.useState('');
            const submit = (event) => {
                event.preventDefault();
                if (text.trim() === '') return;
                void onAdd(text);
                setText('');
            };
            return h('form', { className: 'imwx-field', onSubmit: submit },
                h('textarea', {
                    className: 'imwx-textarea',
                    rows: 2,
                    value: text,
                    placeholder: t('addPlaceholder'),
                    onChange: (event) => setText(event.target.value),
                }),
                h('div', { className: 'imwx-row' },
                    h('button', { type: 'submit', className: 'imwx-btn', disabled: busy || text.trim() === '' }, t('add'))));
        }

        function PairCodeCard({ status, busy, onIssue, onEnd }) {
            const active = Array.isArray(status?.challenges)
                ? status.challenges.find((challenge) => challenge.purpose === 'allow-c2c')
                : undefined;
            const minutes = active === undefined ? 0 : Math.max(0, Math.ceil((active.expiresAt - Date.now()) / 60000));
            const claims = active?.claims?.length ?? 0;
            return h('div', { className: 'imwx-field' },
                h('p', { className: 'imwx-hint' }, t('pairHint')),
                active === undefined
                    ? h('div', { className: 'imwx-row' },
                        h('button', { type: 'button', className: 'imwx-btn', disabled: busy, onClick: () => void onIssue() }, t('pairIssue')))
                    : h('div', { className: 'imwx-pairCode' },
                        h('div', { className: 'imwx-field' },
                            h('span', { className: 'imwx-pairValue' }, active.code),
                            h('span', { className: 'imwx-pairMeta' }, `${t('pairExpires', { n: minutes })} · ${t('pairClaims', { n: claims })}`)),
                        h('div', { className: 'imwx-row' },
                            h('button', { type: 'button', className: 'imwx-btn', disabled: busy, onClick: () => void onEnd(active.code) }, t('pairEnd')))));
        }

        function WhitelistPanel({ status, data, busy, onAdd, onRemove, onPairIssue, onPairEnd }) {
            if (status === null) {
                if (data?.loading === true) return h('p', { className: 'imwx-hint' }, t('loading'));
                return h('p', { className: 'imwx-hint' }, data?.error === '' ? t('loadFailed') : data?.error ?? t('loadFailed'));
            }
            return h(React.Fragment, null,
                h('div', { className: 'imwx-field' },
                    h('h5', { className: 'imwx-cardTitle' }, t('c2cTitle')),
                    h('p', { className: 'imwx-hint' }, t('whitelistHint')),
                    h(MemberList, { members: status.allowC2c, busy, onRemove: (member) => onRemove(member, 'allow-c2c') }),
                    h(AddMemberForm, { busy, onAdd: (text) => onAdd(text, 'allow-c2c') })),
                h(PairCodeCard, { status, busy, onIssue: onPairIssue, onEnd: onPairEnd }),
                h('div', { className: 'imwx-field' },
                    h('h5', { className: 'imwx-cardTitle' }, t('ownersTitle')),
                    h('p', { className: 'imwx-hint' }, t('ownersHint')),
                    h(MemberList, { members: status.owners, busy, onRemove: (member) => onRemove(member, 'owner') }),
                    h(AddMemberForm, { busy, onAdd: (text) => onAdd(text, 'owner') })));
        }

        // ── 主面板 ────────────────────────────────────────────────────

        function WeixinSection() {
            useStyles();
            useLang();
            const store = useBindState();
            const data = store.data;
            const phase = String(data?.phase ?? (store.loading ? 'starting' : 'failed'));
            const bound = phase === 'bound';
            const account = useAccountData(bound);
            const models = useModelData(bound);
            const [busy, setBusy] = React.useState(false);
            const [notice, setNotice] = React.useState(null);

            /** 动作封装：统一 busy、错误提示与状态重读 */
            const run = React.useCallback(async (action, successMessage) => {
                setBusy(true);
                setNotice(null);
                try {
                    const result = await action();
                    if (successMessage !== undefined) setNotice({ tone: 'ok', text: successMessage });
                    return result;
                }
                catch (error) {
                    const text = errorText(error);
                    if (text !== '') setNotice({ tone: 'error', text });
                    return null;
                }
                finally {
                    setBusy(false);
                    bindStore.recheck();
                }
            }, []);

            const onRefresh = () => run(() => rpcCall(BIND_RPC_ENDPOINT, BIND_METHODS.refresh, {}));
            const onSubmitVerify = (verifyCode) => run(() => rpcCall(BIND_RPC_ENDPOINT, BIND_METHODS.qrPoll, { verifyCode }));
            const onManual = (credentials) => run(() => rpcCall(BIND_RPC_ENDPOINT, BIND_METHODS.manual, credentials), t('manualSaved'));
            const onUnbind = () => run(() => rpcCall(BIND_RPC_ENDPOINT, BIND_METHODS.unbind, {}), t('unbindDone'));

            const onAddMember = (text, purpose) => run(async () => {
                const result = await rpcCall(ACCOUNT_RPC_ENDPOINT, ACCOUNT_METHODS.pairManual, { purpose, userId: text });
                await account.reload();
                return result;
            });
            const onRemoveMember = (member, purpose) => run(async () => {
                const result = await rpcCall(ACCOUNT_RPC_ENDPOINT, ACCOUNT_METHODS.pairRevoke, { purpose, userId: member.userId });
                await account.reload();
                return result;
            });
            const onPairIssue = () => run(async () => {
                const current = account.data?.challenges?.find((challenge) => challenge.purpose === 'allow-c2c');
                const result = await rpcCall(ACCOUNT_RPC_ENDPOINT, ACCOUNT_METHODS.pairIssue, { purpose: 'allow-c2c', previousCode: current?.code });
                await account.reload();
                return result;
            });
            const onPairEnd = (code) => run(async () => {
                const result = await rpcCall(ACCOUNT_RPC_ENDPOINT, ACCOUNT_METHODS.pairEnd, { purpose: 'allow-c2c', code });
                await account.reload();
                return result;
            });
            const onSaveModels = (values) => run(async () => {
                // 契约：config.set 的入参是扁平可编辑键 + expectedAccountId
                // （凭据字段 token/accountId/baseUrl 只能走绑定/解绑流程）
                const payload = {
                    provider: values.provider,
                    model: values.model,
                    preset: values.preset,
                    expectedAccountId: models.expectedAccountId,
                };
                const result = await rpcCall(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.configSet, payload);
                await models.reload();
                return result;
            }, t('modelsSaved'));

            const headerStatus = bound
                ? { tone: 'ok', word: t('statusBound') }
                : phase === 'failed'
                    ? { tone: 'error', word: t('statusFailed') }
                    : { tone: 'neutral', word: t('statusUnbound') };

            return h('div', { className: 'imwx-panel' },
                h('header', { className: 'imwx-head' },
                    h('div', { className: 'imwx-titleRow' },
                        h('h3', { className: 'imwx-title' }, t('title')),
                        h(StatusBadge, { tone: headerStatus.tone }, headerStatus.word)),
                    h('p', { className: 'imwx-sub' }, t('subtitle')),
                    store.error === '' ? null : h(Note, { tone: 'error' }, store.error),
                    notice === null ? null : h(Note, { tone: notice.tone }, notice.text)),
                bound
                    ? h(React.Fragment, null,
                        h(AccountCard, { data, busy, onUnbind }),
                        h(Card, { title: t('modelsTitle') },
                            h(ModelForm, {
                                key: `${models.expectedAccountId}|${models.config?.provider ?? ''}|${models.config?.model ?? ''}|${models.config?.preset ?? ''}`,
                                data: models,
                                busy,
                                onSave: onSaveModels,
                            })),
                        h(Card, { title: t('whitelistTitle') },
                            h(WhitelistPanel, {
                                status: account.data,
                                data: account,
                                busy,
                                onAdd: onAddMember,
                                onRemove: onRemoveMember,
                                onPairIssue,
                                onPairEnd,
                            })),
                        h(ManualForm, { busy, onSubmit: onManual }))
                    : h(React.Fragment, null,
                        h(BindFlow, {
                            data: data ?? (store.error !== '' ? { phase: 'failed', reason: store.error } : { phase: 'starting' }),
                            busy,
                            onRefresh,
                            onSubmitVerify,
                        }),
                        h(ManualForm, { busy, onSubmit: onManual })));
        }

        // ── 图标（原创：绿色圆角方块 + 两个对话气泡；侧栏图标用 currentColor） ──

        /** 设置页栏目图标（宿主详情/设置列表用；自带品牌绿，明暗主题均可读） */
        function WeixinBrandIcon({ size = 16 }) {
            return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
                h('rect', { x: 1.5, y: 1.5, width: 21, height: 21, rx: 6, fill: '#07C160' }),
                h('path', {
                    d: 'M7.2 8.1h6.6a2.3 2.3 0 0 1 2.3 2.3v2.2a2.3 2.3 0 0 1-2.3 2.3H10l-2.4 1.7v-1.8a2.3 2.3 0 0 1-1.6-2.2v-2.2a2.3 2.3 0 0 1 1.2-2.3Z',
                    fill: '#FFFFFF',
                }),
                h('path', {
                    d: 'M12.6 10.6h4.2a2 2 0 0 1 2 2v1.6a2 2 0 0 1-1.6 1.96v1.34l-1.9-1.34h-1.3',
                    stroke: '#FFFFFF',
                    strokeWidth: 1.4,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                    opacity: 0.85,
                }));
        }

        /** 侧栏/列表图标（currentColor 跟随宿主配色与选中态） */
        function WeixinSectionIcon({ size = 16 }) {
            return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
                h('path', {
                    d: 'M8.1 4.5h7.8A3.6 3.6 0 0 1 19.5 8.1v4.4a3.6 3.6 0 0 1-3.6 3.6h-3.6l-3.6 2.6v-2.9a3.6 3.6 0 0 1-2.6-3.5V8.1a3.6 3.6 0 0 1 3.6-3.6Z',
                    stroke: 'currentColor',
                    strokeWidth: 1.6,
                    strokeLinejoin: 'round',
                }),
                h('circle', { cx: 9.2, cy: 10.3, r: 1, fill: 'currentColor' }),
                h('circle', { cx: 13.4, cy: 10.3, r: 1, fill: 'currentColor' }));
        }

        // ── 席位装配 ─────────────────────────────────────────────────

        /**
         * 注册设置页栏目。幂等性由调用方保证（apply 每次调用恰好一次）。
         *
         * @param ctx - 插件上下文（slots 已由 inject 声明在场）
         * @returns 退订函数
         */
        function wireSeats(ctx) {
            const { slots } = ctx;
            const disposers = [];
            disposers.push(slots.inject('settings.section', () => slots.register({
                name: 'settings.section',
                id: 'weixin',
                order: 8,
                label: sectionLabel(),
            }, WeixinSection)));
            // 旧宿主可能没有 settings.section.icon 席位：只损失图标，不影响栏目
            try {
                disposers.push(slots.inject('settings.section.icon', () => slots.register({
                    name: 'settings.section.icon',
                    id: 'weixin',
                }, WeixinSectionIcon)));
            }
            catch { /* 席位不存在 */ }
            return () => {
                for (const dispose of disposers.reverse()) {
                    try {
                        dispose?.();
                    }
                    catch { /* 已卸载 */ }
                }
            };
        }

        // ── 插件入口 ─────────────────────────────────────────────────

        const name = 'im-weixin-client';
        const inject = ['slots', 'connection'];

        function apply(ctx) {
            setClientConnection(ctx.connection);
            ctx.effect(() => {
                const retainStyles = installStyles();
                const stopSeats = wireSeats(ctx);
                // locale 是可选依赖：子 fiber 在场时按其语言取文案，缺席时退回中文常量。
                // 子 fiber 挂在当前 fiber 下，随插件卸载自动 dispose（无需手动持有）。
                ctx.inject(['locale'], (scoped) => {
                    setLocaleService(scoped.locale);
                    scoped.effect(() => () => setLocaleService(null), 'im-weixin-client.locale');
                });
                return () => {
                    stopSeats();
                    retainStyles();
                };
            }, 'im-weixin-client.seats');
        }

        exports.name = name;
        exports.inject = inject;
        exports.apply = apply;
        return module.exports;
    },
});
