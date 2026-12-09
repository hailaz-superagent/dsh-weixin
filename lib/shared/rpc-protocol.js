/**
 * 端内 RPC 协议 —— 宿主 Connection 通道上的共享契约。
 *
 * 浏览器可写面不注册裸 webServer 路由，而是挂宿主 `/api` 共享通道
 * （ctx.connection.fetch）：来源围栏（Host/Origin trust）与浏览器认证由
 * 宿主在 handler 之前施加，插件只做授权后的业务校验。
 *
 * 本模块必须保持纯常量（零 node 依赖）：客户端 bundle 会内联。
 */
/** 共享 Fetch 通道（宿主 connection 固定值） */
export const RPC_CHANNEL = '/api';
/** 凭证生命周期端点（fetch 路由 path = `/api/dsh-weixin/bind`） */
export const BIND_RPC_ENDPOINT = 'dsh-weixin/bind';
/** 配置页数据端点（fetch 路由 path = `/api/dsh-weixin/config`） */
export const CONFIG_RPC_ENDPOINT = 'dsh-weixin/config';
/** 访问控制端点（fetch 路由 path = `/api/dsh-weixin/account`） */
export const ACCOUNT_RPC_ENDPOINT = 'dsh-weixin/account';
/** 绑定端点的方法名（仅凭证生命周期） */
export const BIND_METHODS = {
    state: 'bind.state',
    qrStart: 'bind.qr-start',
    qrPoll: 'bind.qr-poll',
    refresh: 'bind.refresh',
    manual: 'bind.manual',
    unbind: 'bind.unbind',
};
/** 配置端点的方法名（配置读写 + 配置页候选数据） */
export const CONFIG_METHODS = {
    configGet: 'config.get',
    configSet: 'config.set',
    commands: 'commands.list',
    modelOptions: 'model.options',
    modelCatalog: 'model.catalog',
};
/** 账号端点的方法名（仅访问控制：配对码与名单） */
export const ACCOUNT_METHODS = {
    pairStatus: 'pair.status',
    pairIssue: 'pair.issue',
    pairEnd: 'pair.end',
    pairManual: 'pair.manual',
    pairRename: 'pair.rename',
    pairRevoke: 'pair.revoke',
};
/** 错误码（客户端按 code 区分冲突/重载/传输失败等语义） */
export const RPC_ERROR_CODES = {
    configConflict: 'config/conflict',
    accountChanged: 'config/account-changed',
    pluginReloading: 'plugin/reloading',
    routeMissing: 'transport/404',
    unknownMethod: 'weixin/unknown-method',
};
