/**
 * 扫码呈现策略（QrPresenter）
 *
 * 绑定协议（iLink 二维码状态轮询）与呈现解耦：BindingService 只依赖本接口，
 * 具体实现由宿主形态决定——终端宿主打印可点击链接与进度提示；Desktop
 * 宿主无可见终端，改由端内绑定页（bind-routes）承载二维码与验证码输入。
 */
import { spawn } from 'node:child_process';

/**
 * 是否运行在 DSH Desktop 宿主中。
 *
 * Desktop 的 Host 以 ELECTRON_RUN_AS_NODE=1 的 Electron 子进程运行
 * （Desktop 宿主的启动约定），stdout 对用户不可见，终端呈现无意义。
 */
export function isDesktopHost() {
    return process.env.ELECTRON_RUN_AS_NODE === '1' && typeof process.versions?.electron === 'string';
}

/** 终端可点击的 OSC 8 超链接（不支持 OSC 8 的终端会忽略控制序列，退化为纯 URL 文本） */
export function clickableLink(url) {
    return `\u001b]8;;${url}\u001b\\${url}\u001b]8;;\u001b\\`;
}

/**
 * 终端呈现（CLI / `dsh web` 运营者通道）
 *
 * 终端不打印 ASCII 二维码（插件不额外依赖 qrcode-terminal）：给出二维码
 * 链接 + 在浏览器里打开的指引，Web/Desktop 端内绑定页才是主通道。
 *
 * 绑定引导是用户直接交互内容，必须用普通 console.log 输出：
 * 不带时间戳/级别前缀，不受日志级别配置影响。
 */
export function createTerminalPresenter() {
    let printed = false;
    return {
        id: 'terminal',
        printQrToConsole: false,
        onQrDisplayed(url) {
            if (!printed) {
                printed = true;
                console.log('请用手机微信扫描设置页里的二维码；也可以复制下面的链接在浏览器中打开:');
            }
            console.log(`  ${clickableLink(url)}\n`);
        },
        onScanned() {
            console.log('已扫码，请在手机上确认登录。\n');
        },
        onVerifyRequired() {
            console.log('手机微信要求输入验证码：请在设置页「个人微信」里填入手机上显示的数字。\n');
        },
        onQrExpired(count, max) {
            console.log(`二维码已过期，正在自动刷新（${count}/${max}）…\n`);
        },
        onConfirmed(credentials) {
            console.log(`\n✔ 扫码登录成功，账号: ${credentials.accountId}\n`);
        },
    };
}

/**
 * 系统浏览器呈现（降级通道）
 *
 * Desktop 端内绑定页不可用时的自救入口：每次绑定会话只自动拉起一次
 * 浏览器（二维码过期刷新不重复弹窗）。默认关闭，通过环境变量
 * WEIXIN_BIND_OPEN_BROWSER=1 显式启用。
 */
export function createBrowserPresenter(logger) {
    let opened = false;
    return {
        id: 'browser',
        printQrToConsole: false,
        onQrDisplayed(url) {
            console.log(`扫码绑定链接: ${url}`);
            if (opened)
                return;
            opened = true;
            openInBrowser(url, logger);
        },
        onScanned() {
            console.log('已扫码，请在手机上确认登录。');
        },
        onVerifyRequired() {
            console.log('手机微信要求输入验证码，请回到 DSH 设置页填写。');
        },
        onQrExpired() {
            console.log('二维码已过期，正在刷新…（如浏览器中页面失效，请点击「刷新二维码」）');
        },
    };
}

/** 跨平台拉起系统浏览器打开 URL（失败静默降级为日志输出） */
function openInBrowser(url, logger) {
    const platform = process.platform;
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try {
        const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', (err) => {
            logger.warn(`拉起浏览器失败: ${err.message}`);
        });
        child.unref();
    }
    catch (err) {
        logger.warn(`拉起浏览器失败: ${err instanceof Error ? err.message : String(err)}`);
    }
}
