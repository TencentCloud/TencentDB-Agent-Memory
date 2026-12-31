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
 * 实际长度上界由正则后缀给出（约 130 字符），auxFromSystem 里的 200 只是宽松兜底。
 *
 * 条件式主请求由下面的结构性判据在 marker 之前排除，不再靠短语枚举：
 *  AUX_CONDITIONAL_MARKER 认「明确从句」（强分支词或带主语的 if/when/whenever 从句）；
 *  AUX_COMPACT_CONDITIONAL_TAIL 只在压缩祈使句后缀上统一认条件连词（含裸被动短语）。
 * 生成器句式后缀的裸被动短语（when asked / if needed / when requested / when needed）
 * 不参与短路：这类短生成器句式本身判 auxiliary。
 */
export const AUX_SYSTEM_MARKER = /^(?:(?:you are (?:a|an) |you're (?:a|an) )?(?:conversation |context )?(?:title generator|summar(?:y|ization) (?:generator|assistant)|compact(?:ion)? (?:assistant|generator))\b(?:[.!?]\s*(?:you\s+)?(?:output|return|respond|reply|produce|write|give|keep|use|only|be|in|no|as|with|of|the|a|an|short|concise|single|thread|title|summary|sentence|words|characters|max|nothing|else)[^;]{0,80})?[.!?]?|compact(?:ion)? (?:the )?(?:conversation|context|chat|history)\b[^;]{0,100})$/i;

/** 短生成器句式头：`You are a <title generator | summary assistant | ...>` 或裸生成器名词短语。 */
export const AUX_GENERATOR_HEAD = /^(?:you are (?:a|an) |you're (?:a|an) )?(?:conversation |context )?(?:title generator|summar(?:y|ization) (?:generator|assistant)|compact(?:ion)? (?:assistant|generator))\b/i;

/** 压缩祈使句头：`Compact the conversation ...`（后缀是条件从句还是生成输出由判据区分）。 */
export const AUX_COMPACT_HEAD = /^compact(?:ion)? (?:the )?(?:conversation|context|chat|history)\b/i;

/**
 * 条件式主请求的结构性标志：强条件分支词，或带明确主语的 if/when/whenever 从句。
 * 不接受裸被动短语（when asked / if needed / when requested）：它们与生成器输出要求
 * 里的 `when needed` / `if needed` 语义无差别，作为条件分支会造成同一矩阵内判定不一致。
 * `[^.;,]{0,40}` 只在同一从句内匹配，不跨句；与 200 字符上界共同保证 O(L) 且无灾难性回溯。
 */
export const AUX_CONDITIONAL_MARKER = /\b(?:otherwise|unless|only\s+when|(?:if|when|whenever)\b[^.;,]{0,40}\b(?:the\s+)?(?:user|caller|client|you|they|someone|we)\b[^.;,]{0,40}\b(?:asks?|asked|needs?|needed|wants?|wanted|requests?|requested|requires?|says?|tells?))\b/i;

/** 压缩祈使句后缀的条件连词：if/when/whenever × asked/needed/requested 一律视为条件式主请求。 */
export const AUX_COMPACT_CONDITIONAL_TAIL = /\b(?:if|when|whenever|unless|only\s+when|otherwise)\b/i;

/** 网关/客户端显式声明的请求类别（header 名大小写不敏感）。 */
export function auxFromHeaders(headers: Record<string, string> | undefined, names: readonly string[]): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    if (names.includes(k) && AUX_KIND.test((value ?? "").trim())) return true;
  }
  return false;
}

/** 短请求里的标题/压缩/总结生成标记；多轮主请求与长 system prompt 不参与判定（200 为宽松兜底，真正上界见 AUX_SYSTEM_MARKER）。
 * 时间 O(L)（L ≤ 200，4 个线性正则），空间 O(1)，无跨请求状态。 */
export function auxFromSystem(messages: unknown[]): boolean {
  if (messages.length > 2) return false;
  const first = messages[0] as Record<string, unknown> | undefined;
  const text = typeof first?.content === "string" ? first.content.trim() : "";
  if (first?.role !== "system" || text.length > 200) return false;
  const conditional = AUX_CONDITIONAL_MARKER.test(text)
    || (AUX_COMPACT_HEAD.test(text) && AUX_COMPACT_CONDITIONAL_TAIL.test(text));
  return !conditional && AUX_SYSTEM_MARKER.test(text);
}
