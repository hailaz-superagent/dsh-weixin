/**
 * 扫码登录（iLink get_bot_qrcode / get_qrcode_status）。
 *
 * 这个模块只做协议：取二维码、轮询状态、返回凭据。呈现（终端/SVG/Web UI）
 * 由 setup/ 层决定；插件在 Web 宿主里以 SVG 呈现二维码。
 */
import { randomBytes } from 'node:crypto';
import { DEFAULT_BASE_URL } from './ilink.js';

export const QR_BOT_TYPE = '3';
const POLL_TIMEOUT_MS = 35_000;

function uin() {
    return Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64');
}

function headers() {
    return {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': '131082',
        'X-WECHAT-UIN': uin(),
    };
}

export function apiBase(value) {
    const text = String(value || DEFAULT_BASE_URL).trim();
    return /^https?:\/\//.test(text) ? text.replace(/\/+$/, '') : `https://${text.replace(/\/+$/, '')}`;
}

async function post(url, body, signal) {
    const response = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal });
    const text = await response.text();
    if (!response.ok)
        throw new Error(`${url} returned HTTP ${response.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
}

async function get(url, signal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('request timeout')), POLL_TIMEOUT_MS);
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted)
        abort();
    else
        signal?.addEventListener('abort', abort, { once: true });
    try {
        const response = await fetch(url, { headers: headers(), signal: controller.signal });
        const text = await response.text();
        if (!response.ok)
            throw new Error(`${url} returned HTTP ${response.status}: ${text.slice(0, 200)}`);
        return JSON.parse(text);
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}

/** 取一张新二维码；`qrcode_img_content` 是可直接编码成二维码的链接 */
export async function fetchQrCode(options = {}) {
    const base = apiBase(options.baseUrl);
    const result = await post(
        `${base}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(options.botType ?? QR_BOT_TYPE)}`,
        { local_token_list: [] },
        options.signal,
    );
    if (!result.qrcode || !result.qrcode_img_content)
        throw new Error('The gateway returned no QR code');
    return result;
}

/**
 * 轮询二维码状态。返回网关原始状态，由调用方解释：
 * wait / scaned / scaned_but_redirect / need_verifycode / expired /
 * verify_code_blocked / binded_redirect / confirmed
 */
export async function pollQrStatus(options) {
    const base = apiBase(options.baseUrl);
    const verify = options.verifyCode ? `&verify_code=${encodeURIComponent(options.verifyCode)}` : '';
    return get(`${base}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(options.qrcode)}${verify}`, options.signal);
}

/** `confirmed` 状态转成插件凭据；缺 token/accountId 时抛错 */
export function credentialsFromStatus(status, pollingBase) {
    if (!status.bot_token || !status.ilink_bot_id)
        throw new Error('登录已确认，但网关没有返回 token 或账号 id');
    return {
        token: status.bot_token,
        baseUrl: apiBase(status.baseurl || pollingBase || DEFAULT_BASE_URL),
        accountId: status.ilink_bot_id,
        ...(status.ilink_user_id ? { userId: status.ilink_user_id } : {}),
        savedAt: new Date().toISOString(),
    };
}
