/**
 * 配对状态落盘（限时配对码跨 HMR 重载保持）
 *
 * 配对码是短期 bearer 凭据，只能存在本机：写入走 atomicWrite（0600），
 * 读取时做完整形状校验，任何异常都 fail-closed（宁可不认，不误认）。
 * 个人微信只有单聊：旧的 group 场景在读取时归一成 c2c，群白名单用途拒绝加载。
 */
import { existsSync, readFileSync } from 'node:fs';
import { atomicWrite } from '../shared/atomic-file.js';

function object(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('配对状态格式无效');
    return value;
}

function text(value) {
    if (typeof value !== 'string' || value.length > 100_000)
        throw new Error('配对身份格式无效');
    return value;
}

function time(value) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
        throw new Error('配对时间格式无效');
    return value;
}

function result(input) {
    const value = object(input);
    // 旧文件可能带 scene='group'（QQ 时代）；微信只有单聊，统一归一到 c2c。
    if (value.scene !== undefined && value.scene !== 'group' && value.scene !== 'c2c')
        throw new Error('配对结果格式无效');
    const state = value.state;
    if (state !== 'added' && state !== 'existing' && state !== 'revoked')
        throw new Error('配对结果格式无效');
    const openid = text(value.openid);
    if (!openid || openid.length > 1024)
        throw new Error('配对身份格式无效');
    return {
        openid,
        nickname: text(value.nickname ?? ''),
        scene: 'c2c',
        sceneName: text(value.sceneName ?? '微信私聊'),
        claimedAt: time(value.claimedAt),
        state,
    };
}

/** 允许的配对用途：个人微信没有群聊，allow-group 一律拒绝 */
const PURPOSES = new Set(['owner', 'allow-c2c']);

/** Short-lived bearer codes remain private and survive a profile-triggered reload. */
export function readPairingState(path) {
    if (!existsSync(path))
        return [];
    const data = object(JSON.parse(readFileSync(path, 'utf8')));
    if (data.version !== 1 || !Array.isArray(data.challenges) || data.challenges.length > 20)
        throw new Error('配对状态版本或数量无效');
    const codes = new Set();
    return data.challenges.map(input => {
        const value = object(input);
        const code = text(value.code);
        const purpose = value.purpose;
        if (!/^[2-9A-HJ-NP-Z]{6}$/.test(code) || codes.has(code) || !PURPOSES.has(purpose) || !Array.isArray(value.claims))
            throw new Error('配对码格式无效');
        codes.add(code);
        const createdAt = time(value.createdAt);
        const expiresAt = time(value.expiresAt);
        if (expiresAt <= createdAt)
            throw new Error('配对期限无效');
        const revoked = value.revokedOpenids === undefined ? [] : value.revokedOpenids;
        if (!Array.isArray(revoked))
            throw new Error('配对撤销记录格式无效');
        const revokedOpenids = revoked.map(id => {
            const openid = text(id);
            if (!openid || openid.length > 1024)
                throw new Error('配对撤销身份格式无效');
            return openid;
        });
        return {
            code,
            purpose,
            createdAt,
            expiresAt,
            claims: value.claims.map(result),
            revokedOpenids: [...new Set(revokedOpenids)],
        };
    });
}

export function writePairingState(path, challenges) {
    atomicWrite(path, [JSON.stringify({ version: 1, challenges })]);
}
