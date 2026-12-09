/**
 * iLink 机器人协议客户端（个人微信）。
 *
 * 与官方 OpenClaw 微信插件同一套线上协议：
 *   - 收消息：`ilink/bot/getupdates` 长轮询，游标 `get_updates_buf` 由调用方保存
 *   - 发消息：`ilink/bot/sendmessage`，带回该会话最新的 `context_token`
 *   - 媒体：CDN 上传/下载 + AES-128-ECB
 *
 * 网关会把 message_id / msg_id / svr_id 写成 JSON 数字，超过 2^53 会被
 * JSON.parse 舍入；这几个字段是本客户端唯一需要无损的标识，所以先把它们
 * 改写成字符串再解析（见 parseWeixinJson）。
 */
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';

/** 官方 OpenClaw 微信插件使用的公网 iLink 网关 */
export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
/** 微信 CDN：加密入站媒体与出站上传 */
export const DEFAULT_CDN_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
/** 每个请求都携带的 iLink 应用身份 */
export const ILINK_APP_ID = 'bot';
/** `0x0002040A`，网关期望的客户端版本形态（2.4.10） */
export const ILINK_CLIENT_VERSION = 131082;
/** token 过期/被替换的网关错误码：需要重新扫码登录 */
export const STALE_TOKEN_ERRCODE = -14;

const DEFAULT_LONG_POLL_MS = 35_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

function uin() {
    return Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64');
}

function headers(token) {
    const common = {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'iLink-App-Id': ILINK_APP_ID,
        'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
        'X-WECHAT-UIN': uin(),
    };
    if (token && token.trim())
        common.Authorization = `Bearer ${token.trim()}`;
    return common;
}

function baseInfo() {
    return { channel_version: '0.1.0', bot_agent: 'dsh-weixin/0.1.0' };
}

/**
 * 把 uint64 标识字段引号化后再 JSON.parse。
 * 只处理 message_id / msg_id / svr_id 三个字段，其余结构原样保留。
 */
export function parseWeixinJson(raw) {
    const fields = new Set(['message_id', 'msg_id', 'svr_id']);
    let output = '';
    let index = 0;
    while (index < raw.length) {
        if (raw[index] !== '"') {
            output += raw[index++];
            continue;
        }
        const start = index++;
        let escaped = false;
        while (index < raw.length) {
            const char = raw[index++];
            if (escaped)
                escaped = false;
            else if (char === '\\')
                escaped = true;
            else if (char === '"')
                break;
        }
        const token = raw.slice(start, index);
        output += token;
        let cursor = index;
        while (/\s/.test(raw[cursor] ?? '')) cursor++;
        if (raw[cursor] !== ':')
            continue;
        let name;
        try {
            name = JSON.parse(token);
        }
        catch {
            continue;
        }
        if (typeof name !== 'string' || !fields.has(name))
            continue;
        output += raw.slice(index, cursor + 1);
        cursor++;
        while (/\s/.test(raw[cursor] ?? '')) output += raw[cursor++];
        const numberStart = cursor;
        if (raw[cursor] === '-')
            cursor++;
        while (/\d/.test(raw[cursor] ?? '')) cursor++;
        if (cursor > numberStart && raw.slice(numberStart, cursor) !== '-') {
            output += `"${raw.slice(numberStart, cursor)}"`;
            index = cursor;
        }
        else {
            index = numberStart;
        }
    }
    return JSON.parse(output);
}

/** 合并调用方信号与请求截止时间 */
function deadline(signal, ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('request timeout')), ms);
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted)
        abort();
    else
        signal?.addEventListener('abort', abort, { once: true });
    return {
        signal: controller.signal,
        done: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        },
    };
}

function absoluteBase(value) {
    const text = String(value || DEFAULT_BASE_URL).trim();
    return /^https?:\/\//.test(text) ? text.replace(/\/+$/, '') : `https://${text.replace(/\/+$/, '')}`;
}

export class ILinkError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'ILinkError';
        this.code = code;
    }
}

/**
 * 一个账号的 iLink 客户端。凭据变化（重绑）时调用方应重建实例。
 */
export class ILinkClient {
    constructor(options) {
        this.baseUrl = absoluteBase(options.baseUrl);
        this.token = String(options.token ?? '').trim();
        this.accountId = options.accountId;
        this.logger = options.logger ?? console;
    }

    get isConfigured() {
        return this.token.length > 0;
    }

    endpoint(name) {
        return new URL(name, `${this.baseUrl}/`);
    }

    async post(name, body, signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
        const wait = deadline(signal, timeoutMs);
        try {
            const response = await fetch(this.endpoint(name), {
                method: 'POST',
                headers: headers(this.token),
                body: JSON.stringify({ ...body, base_info: baseInfo() }),
                signal: wait.signal,
            });
            const text = await response.text();
            if (!response.ok)
                throw new ILinkError(`${name} returned HTTP ${response.status}: ${text.slice(0, 200)}`);
            return text;
        }
        finally {
            wait.done();
        }
    }

    /**
     * 一次长轮询。客户端超时或停止都返回空页（与网关行为一致），不抛错。
     */
    async getUpdates(buffer, signal, timeoutMs = DEFAULT_LONG_POLL_MS) {
        try {
            const text = await this.post('ilink/bot/getupdates', { get_updates_buf: buffer ?? '' }, signal, timeoutMs + 15_000);
            const page = parseWeixinJson(text);
            const code = page.ret ?? page.errcode;
            if (code !== undefined && code !== 0 && code !== -1)
                page.errorCode = code;
            return {
                ret: page.ret,
                errcode: page.errcode,
                errmsg: page.errmsg,
                errorCode: page.errorCode,
                msgs: Array.isArray(page.msgs) ? page.msgs : [],
                buffer: typeof page.get_updates_buf === 'string' ? page.get_updates_buf : typeof page.sync_buf === 'string' ? page.sync_buf : buffer,
                longPollingTimeoutMs: typeof page.longpolling_timeout_ms === 'number' ? page.longpolling_timeout_ms : undefined,
            };
        }
        catch (error) {
            if (signal?.aborted)
                throw error;
            const message = error instanceof Error ? error.message : String(error);
            if (error?.name === 'AbortError' || message === 'request timeout') {
                return { ret: 0, msgs: [], buffer };
            }
            throw error;
        }
    }

    /**
     * 发送一个 item。`to` 是微信用户 id；`contextToken` 取该会话最新一条消息携带的值。
     */
    async sendItem(input) {
        const text = await this.post('ilink/bot/sendmessage', {
            msg: {
                from_user_id: '',
                to_user_id: input.to,
                client_id: input.clientId ?? `dsh-weixin:${Date.now()}-${randomUUID().slice(0, 8)}`,
                message_type: 2,
                message_state: 2,
                item_list: [input.item],
                ...(input.contextToken ? { context_token: input.contextToken } : {}),
            },
        }, input.signal);
        const response = parseWeixinJson(text);
        if (response.ret !== undefined && response.ret !== 0) {
            throw new ILinkError(`sendmessage ret=${response.ret} ${response.errmsg ?? ''}`.trim(), response.ret);
        }
        return typeof response.message_id === 'string' ? response.message_id : undefined;
    }

    /** 发送一条纯文本 */
    async sendText(input) {
        return this.sendItem({
            to: input.to,
            item: { type: 1, text_item: { text: input.text } },
            contextToken: input.contextToken,
            clientId: input.clientId,
            signal: input.signal,
        });
    }

    /** 上传一个文件到微信 CDN（AES-128-ECB），返回发送 item 所需的引用信息 */
    async uploadMedia(input) {
        const rawSize = input.data.length;
        if (rawSize === 0 || rawSize > MAX_MEDIA_BYTES)
            throw new ILinkError('outbound media is empty or exceeds 20 MB');
        const filekey = randomBytes(16).toString('hex');
        const aeskey = randomBytes(16);
        const cipherSize = Math.ceil((rawSize + 1) / 16) * 16;
        const infoText = await this.post('ilink/bot/getuploadurl', {
            filekey,
            media_type: input.mediaType,
            to_user_id: input.to,
            rawsize: rawSize,
            rawfilemd5: createHash('md5').update(input.data).digest('hex'),
            filesize: cipherSize,
            no_need_thumb: true,
            aeskey: aeskey.toString('hex'),
        }, input.signal);
        const info = parseWeixinJson(infoText);
        const uploadUrl = info.upload_full_url?.trim()
            || (info.upload_param
                ? `${DEFAULT_CDN_URL}/upload?encrypted_query_param=${encodeURIComponent(info.upload_param)}&filekey=${encodeURIComponent(filekey)}`
                : '');
        if (!uploadUrl)
            throw new ILinkError('getuploadurl returned no upload URL');
        const cipher = createCipheriv('aes-128-ecb', aeskey, null);
        const body = Buffer.concat([cipher.update(input.data), cipher.final()]);
        let last;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                const response = await fetch(uploadUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: new Uint8Array(body),
                    signal: input.signal,
                });
                if (response.status !== 200)
                    throw new ILinkError(`CDN upload returned HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
                const downloadParam = response.headers.get('x-encrypted-param');
                if (!downloadParam)
                    throw new ILinkError('CDN upload response has no x-encrypted-param header');
                return { downloadParam, aeskey: aeskey.toString('hex'), rawSize, cipherSize };
            }
            catch (error) {
                last = error;
                if (input.signal?.aborted)
                    throw error;
            }
        }
        throw last instanceof Error ? last : new ILinkError('CDN upload failed');
    }
}
