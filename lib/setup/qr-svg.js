/**
 * 二维码内容 → SVG（宿主侧渲染）
 *
 * 二维码图像在宿主生成而不是浏览器：客户端 bundle 保持零第三方依赖，
 * 页面也不获得编码入口。渲染输入是 iLink 网关返回的
 * `qrcode_img_content`（一个可直接用微信扫的链接）。
 *
 * qrcode 是 CJS 包，用 createRequire 直接取 module.exports，绕开宿主
 * 加载链下不稳定的 ESM interop。加载放在首次渲染时：任何异常只让本次
 * 渲染抛错（绑定面板降级为展示二维码链接），不影响插件启动。
 */
import { createRequire } from 'node:module';

let cachedApi;

function loadQrApi() {
    cachedApi ??= createRequire(import.meta.url)('qrcode');
    return cachedApi;
}

/** 二维码渲染参数（输出 SVG，含 1 单位留白，240px 宽度适合设置页展示） */
const QR_OPTIONS = { type: 'svg', margin: 1, width: 240 };

/**
 * 把二维码内容渲染成 SVG 字符串（`<svg …>…</svg>`）。
 *
 * @param text - 二维码内容（iLink 的 `qrcode_img_content`）
 * @returns SVG 源码
 * @throws qrcode 加载失败，或渲染结果不是 SVG
 */
export async function renderQrSvg(text) {
    const svg = await loadQrApi().toString(text, QR_OPTIONS);
    if (typeof svg !== 'string' || !svg.trimStart().startsWith('<svg')) {
        throw new Error(`unexpected QRCode.toString result (${typeof svg})`);
    }
    return svg;
}

/**
 * 把二维码内容渲染成 `data:image/svg+xml;base64,…`，供面板 `<img src>` 直接使用。
 *
 * 用 data URL 而不是内联 HTML：面板只把字符串塞进 img 属性，没有 HTML
 * 注入面（宿主侧生成的 SVG 同样是不可信输入，多一层转义更好）。
 *
 * @param text - 二维码内容（iLink 的 `qrcode_img_content`）
 * @returns data URL
 */
export async function renderQrSvgDataUrl(text) {
    const svg = await renderQrSvg(text);
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
