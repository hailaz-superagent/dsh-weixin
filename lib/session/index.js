/**
 * 会话管理层
 *
 * 管理微信用户 → dsh Agent 的映射和生命周期（单聊，一条用户一条会话）。
 */
export { SessionManager } from "./session-manager.js";
export { IdleEvictor } from "./idle-evictor.js";
export { SessionArchivedError, classifySessionError } from "./errors.js";
