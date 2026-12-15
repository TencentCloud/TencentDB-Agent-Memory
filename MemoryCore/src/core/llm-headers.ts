/**
 * llm-headers.ts — 服务端 LLM 调用的上游请求头。
 *
 * 为什么需要：OpenCode 网关（Go/Zen，以及把请求转发到它的 context proxy）要求
 * 每个「对话」带稳定的 `x-opencode-session`，缺失会直接
 * 400 `MissingSessionID`。memory-core 是服务端调用方，没有客户端会话上下文，
 * 不主动补这个头就会整条记忆链路静默失败（见上游 issue #1618）。
 *
 * 约定：
 *   - 有业务会话 id（`LLMRunParams.sessionId`，即 `ses_...`）就用它 —— 同一会话
 *     复用同一份上游 prompt cache；
 *   - 没有就退到**稳定常量**，不要每次请求随机：随机值会让每一发都是冷缓存
 *     （实测同一长前缀命中时 input=21 tokens，未命中 6037 tokens）。
 *   - 头值只能是 ASCII；会话 id 可能含中文/斜杠，统一 URL 编码，否则 undici
 *     会直接拒绝该请求。
 *   - 不做 hostname 判断：`provider=proxy` 模式下 baseUrl 是本地 context proxy，
 *     按 `opencode.ai` 域名判断会漏掉；其它兼容上游不认识该头会忽略。
 */

export const LLM_SESSION_HEADER = "x-opencode-session";

/** 没有业务会话时的兜底会话 id（稳定值，保证至少能路由 + 复用缓存）。 */
export const DEFAULT_LLM_SESSION_ID = "tdai-memory-core";

/** 会话 id → 合法 HTTP 头值（只保留 ASCII 且不含分隔符）。 */
export function encodeSessionId(value: string): string {
  return encodeURIComponent(value.trim());
}

/**
 * 构造本次请求要带的会话头。
 * 永远返回带 `x-opencode-session` 的对象 —— 调用方不需要关心上游是谁。
 */
export function buildLlmSessionHeaders(sessionId: string | undefined): Record<string, string> {
  const sid = (sessionId ?? "").trim();
  return { [LLM_SESSION_HEADER]: encodeSessionId(sid || DEFAULT_LLM_SESSION_ID) };
}
