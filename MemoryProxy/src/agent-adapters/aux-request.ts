/**
 * 辅助请求（title / summary / compaction）判定的公共件。
 *
 * header-only 客户端（antigravity / cursor）共用：两者都没有可响应的交互
 * form UI，身份由 header 预选；分类只决定 injection / mem / L0 / skill
 * 是否绕过（见 agent-adapters/types.ts 的 RequestKind 注释）。
 *
 * 抓包 fixtures 落库前判据保持保守：只认客户端/网关显式声明的类别，或
 * 短请求里带明确 title/summarization 语义的 system 消息。
 */
export const AUX_KIND = /^(?:auxiliary|sidequery|title|summary|summarization|compact|compaction|context_summary)$/i;
export const AUX_SYSTEM_MARKER = /\b(?:title generator|conversation summar(?:y|ization)|context summar(?:y|ization)|compact(?:ion)? (?:the )?conversation)\b/i;

/** 网关/客户端显式声明的请求类别（header 名大小写不敏感）。 */
export function auxFromHeaders(headers: Record<string, string> | undefined, names: readonly string[]): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    if (names.includes(k) && AUX_KIND.test((value ?? "").trim())) return true;
  }
  return false;
}

/** 短请求里的标题/压缩/总结生成标记；多轮主请求不参与判定。 */
export function auxFromSystem(messages: unknown[]): boolean {
  if (messages.length > 2) return false;
  const first = messages[0] as Record<string, unknown> | undefined;
  const text = typeof first?.content === "string" ? first.content : "";
  return first?.role === "system" && AUX_SYSTEM_MARKER.test(text);
}
