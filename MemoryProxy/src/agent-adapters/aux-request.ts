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
 * 只认两类短指令：
 *  1) 以 title/summary/compaction 生成器句式开头，后接「生成输出」类短后缀；
 *  2) `compact the conversation ...` 这类独立的压缩生成句式。
 * 行首锚定 + 后缀白名单（≤80 字符、不含分号）：避免正常 system prompt 里出现
 * `conversation summary` 之类子串就把 2 条消息的主请求误判成 auxiliary。
 * 条件式主提示（`only when ... otherwise ...`、`unless`、`if asked` / `when needed`）
 * 由 AUX_CONDITIONAL_MARKER 在匹配前排除，不靠后缀白名单兜底（逗号分隔的写法也能挡住）。
 * 实际长度上界由正则后缀给出（约 130 字符），auxFromSystem 里的 200 只是宽松兜底。
 */
export const AUX_SYSTEM_MARKER = /^(?:(?:you are (?:a|an) |you're (?:a|an) )?(?:conversation |context )?(?:title generator|summar(?:y|ization) (?:generator|assistant)|compact(?:ion)? (?:assistant|generator))\b(?:[.!?]\s*(?:you\s+)?(?:output|return|respond|reply|produce|write|give|keep|use|only|be|in|no|as|with|of|the|a|an|short|concise|single|thread|title|summary|sentence|words|characters|max|nothing|else)[^;]{0,80})?[.!?]?|compact(?:ion)? (?:the )?(?:conversation|context|chat|history)\b[^;]{0,100})$/i;

/** 条件式主提示的标志词：出现即视为条件分支而非生成器指令，匹配前直接落 main。
 * 只认明确的从句形态与具体的被动条件短语（`only when` / `when asked` / `if asked` / `when needed`、
 * `if/when/whenever the user asks` 等），不靠 asked/needed/requested 与条件词在任意间隔内的子串共现：
 * 共现会把生成器提示里的 `when requested`、`if needed` 误判成条件分支而漏掉 auxiliary。 */
export const AUX_CONDITIONAL_MARKER = /\b(?:otherwise|unless|only\s+when|when\s+asked|if\s+asked|when\s+needed|(?:if|when|whenever)\s+(?:the\s+)?(?:user|caller|client|you)\s+(?:asks?|asked|needs?|needed|requests?|requested))\b/i;

/** 网关/客户端显式声明的请求类别（header 名大小写不敏感）。 */
export function auxFromHeaders(headers: Record<string, string> | undefined, names: readonly string[]): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    if (names.includes(k) && AUX_KIND.test((value ?? "").trim())) return true;
  }
  return false;
}

/** 短请求里的标题/压缩/总结生成标记；多轮主请求与长 system prompt 不参与判定（200 为宽松兜底，真正上界见 AUX_SYSTEM_MARKER）。 */
export function auxFromSystem(messages: unknown[]): boolean {
  if (messages.length > 2) return false;
  const first = messages[0] as Record<string, unknown> | undefined;
  const text = typeof first?.content === "string" ? first.content.trim() : "";
  return first?.role === "system" && text.length <= 200
    && !AUX_CONDITIONAL_MARKER.test(text) && AUX_SYSTEM_MARKER.test(text);
}
