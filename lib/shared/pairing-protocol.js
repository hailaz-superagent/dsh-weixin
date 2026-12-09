/**
 * 配对码认领协议 —— Web 设置页与微信两端共享的契约。
 *
 * 背景：个人微信 iLink 只给 `from_user_id`（形如 `wxid_xxxx@im.wechat`），用户
 * 看不到也拿不到。Web 生成限时配对码，允许用户连续认领同一用途的白名单：
 *   Web 生成码 → 用户在微信里直接发送该码 → 机器人把这条消息的 userId 记为目标身份。
 *
 * 传输走宿主 Connection 通道（shared/rpc-protocol.js 的 ACCOUNT_RPC_ENDPOINT
 * 与方法名）。本模块只含类型 + 常量 + 纯函数（码生成/校验格式），零 node 依赖，
 * 客户端 bundle 会内联。运行期状态（谁生成了哪个码、TTL、是否已用）由配对服务持有。
 *
 * 命名兼容：`openid*` 系列函数名沿用 qqbot 的导出名，避免 account-service 与
 * client bundle 的 import 一起改；语义已是微信用户 id（见参数名 userId）。
 */

/** 配对用途 —— 微信只有单聊，没有群白名单。 */
export const PAIR_PURPOSE_LABEL = {
    owner: '斜杠命令白名单',
    'allow-c2c': '私聊白名单',
};

/** 生成配对码：6 位大写字母数字，去掉易混字符（0/O/1/I）。 */
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function generatePairCode(random = Math.random) {
    let out = '';
    for (let i = 0; i < 6; i += 1)
        out += CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)] ?? '2';
    return out;
}

/** 归一化用户输入的码（大小写、空格、连字符不影响）。 */
export function normalizePairCode(raw) {
    return raw.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}

/** 微信用户 id 尾号展示（保留后 4 位，其余打码）。 */
export function openidTail(userId) {
    const tail = userId.slice(-4);
    return `…${tail}`;
}

export function formatWhitelistEntry(userId, nickname) {
    const name = nickname.trim();
    if (!name)
        return userId;
    return userId + ':' + (/[,，;；"\r\n]/.test(name) ? JSON.stringify(name) : name);
}

export function parseWhitelistEntries(text) {
    const entry = (input, userId, nickname) => {
        const id = userId.trim();
        return !id || id.length > 1024 || /\s|\0/.test(id)
            ? { input, message: '微信用户 id 无效' }
            // 字段名保留 `openid`：account-service 与 client bundle 已按它解构，
            // 语义已是微信用户 id（迁移期不改契约）。
            : { input, openid: id, nickname: nickname.trim() };
    };
    return text.split(/\r?\n/).flatMap((line) => {
        const input = line.trim();
        if (!input)
            return [];
        // A quoted nickname occupies one line so its punctuation cannot become another userId.
        if (/[:：]\s*"/.test(input)) {
            const quoted = /^([^:：,，;；]+)[:：]\s*("(?:[^"\\]|\\.)*")$/.exec(input);
            if (quoted?.[1] && quoted[2]) {
                try {
                    return [entry(input, quoted[1], JSON.parse(quoted[2]))];
                }
                catch { /* malformed quoted nickname; never fall back to splitting it */ }
            }
            return [{ input, message: '带引号的昵称格式无效，请每行填写一个微信用户 id。' }];
        }
        return input.split(/[,，;；]+/).map(part => part.trim()).filter(Boolean).map(part => {
            const colon = part.search(/[:：]/);
            return colon < 0 ? entry(part, part, '') : entry(part, part.slice(0, colon), part.slice(colon + 1));
        });
    });
}
