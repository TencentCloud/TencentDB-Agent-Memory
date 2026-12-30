/**
 * Join a base URL with the standard endpoint extracted from the request path.
 *
 * 从 `WHITELIST_ENDPOINTS` 表匹配用户请求路径对应的 upstream endpoint。
 * 匹配时会自动剥离 `/proxy/{spaceId}` 前缀与 query string。
 *
 * 兜底行为：若请求路径不在白名单内，退回历史默认（`/chat/completions`），
 * 并打 `log.warn("joinUrl.fallback")`，便于后续观察是否有需要补入白名单的端点。
 *
 * @exported for unit testing; not part of the module's public API surface.
 */
import { log } from "./report/log.js";
import { matchWhitelistEndpoint } from "./routes/whitelist.js";

function appendEndpoint(base: string, endpoint: string): string {
  const queryIndex = base.indexOf("?");
  if (queryIndex === -1) {
    return `${base}${endpoint}`;
  }
  return `${base.slice(0, queryIndex)}${endpoint}${base.slice(queryIndex)}`;
}

export function joinUrl(base: string, requestPath: string): string {
  const queryIndex = base.indexOf("?");
  const rawPath = queryIndex === -1 ? base : base.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : base.slice(queryIndex);
  const baseWithoutQuery = rawPath.replace(/\/+$/, "");
  const normalizedBase = `${baseWithoutQuery}${query}`;

  // agentUpstreams 或完整 endpoint base 已含路径时勿再拼接。
  if (
    baseWithoutQuery.endsWith("/messages") ||
    baseWithoutQuery.endsWith("/chat/completions")
  ) {
    return normalizedBase;
  }

  // ── /v1 智能兼容(2026-09-28,fix InstanceUpstream v2 用户填 base 不带 /v1)──
  // 仅针对 **anthropic 协议**:官方 base_url 约定不含 /v1(如
  // `https://api.anthropic.com`、`https://open.bigmodel.cn/api/anthropic`),
  // 完整路径 `/v1/messages`;而 TokenHub 全局 upstream 约定含 /v1
  // (`https://tokenhub.tencentmaas.com/v1`),whitelist 的 `upstreamEndpoint`
  // 剥掉了 /v1(如 `/messages`),假设 base 已含 /v1。按官方姿势填 base 的
  // 用户 URL 少 /v1 打 GLM/Anthropic 官方端点 → 404。这里在 anthropic 协议
  // 且 base 无 `/vN` 版本号后缀时自动补 `/v1`。
  //
  // 排除范围:
  //   - openai chat/completions/embeddings/responses 一律不动(codex/workbuddy
  //     `/responses` 客户端约定就是不带 /v1,不能强行补; openai chat 端点由
  //     用户自行保证 base 形态)
  //   - base 已含 `/vN`(v1/v2/v3...)时保持原样,兼容 TokenHub 姿势
  const hasVersionSuffix = /\/v\d+$/.test(baseWithoutQuery);

  const entry = matchWhitelistEndpoint(requestPath);
  if (entry) {
    const shouldPatchV1 = entry.protocol === "anthropic" && !hasVersionSuffix;
    const versionPrefix = shouldPatchV1 ? "/v1" : "";
    return appendEndpoint(normalizedBase, `${versionPrefix}${entry.upstreamEndpoint}`);
  }

  // Fallback: 按请求路径后缀推断 Anthropic / OpenAI endpoint。
  // `/messages` 结尾兜底为 anthropic,同样享受 /v1 智能补齐;
  // `/chat/completions` 兜底为 openai,保持原样不动。
  const isAnthropicFallback = requestPath.endsWith("/messages");
  const endpoint = isAnthropicFallback ? "/messages" : "/chat/completions";
  const versionPrefixFallback = isAnthropicFallback && !hasVersionSuffix ? "/v1" : "";
  log.warn("joinUrl.fallback", { requestPath, endpoint });
  return appendEndpoint(normalizedBase, `${versionPrefixFallback}${endpoint}`);
}
