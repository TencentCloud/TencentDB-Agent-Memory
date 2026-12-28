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
/**
 * 只认「整条短指令以 title/summary/compaction 生成器句式开头」的 system 文本。
 * 行首锚定 + 短句约束：避免正常 system prompt 里出现 `conversation summary`
 * 之类子串就把 2 条消息的主请求误判成 auxiliary。
 */
export const AUX_SYSTEM_MARKER = /^(?:you are (?:a|an) |you're (?:a|an) )?(?:conversation |context )?(?:title generator|summar(?:y|ization) (?:generator|assistant)|compact(?:ion)? (?:assistant|generator))\b[\s\S]{0,120}$/i;

/** 网关/客户端显式声明的请求类别（header 名大小写不敏感）。 */
export function auxFromHeaders(headers: Record<string, string> | undefined, names: readonly string[]): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    if (names.includes(k) && AUX_KIND.test((value ?? "").trim())) return true;
  }
  return false;
}

/** 短请求里的标题/压缩/总结生成标记；多轮主请求与长 system prompt 不参与判定。 */
export function auxFromSystem(messages: unknown[]): boolean {
  if (messages.length > 2) return false;
  const first = messages[0] as Record<string, unknown> | undefined;
  const text = typeof first?.content === "string" ? first.content.trim() : "";
  return first?.role === "system" && text.length <= 200 && AUX_SYSTEM_MARKER.test(text);
}
