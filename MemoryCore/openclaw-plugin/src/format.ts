/**
 * Format recall results into prompt context.
 *
 * Output structure (mirrors original memory-tencentdb plugin):
 * - prependContext: dynamic L1 memories (changes per turn, injected before user message)
 * - appendSystemContext: stable content (Persona + Scene Nav + tools guide, appended to system prompt)
 */

import type { RecallResult } from "./hooks/recall.js";

interface L1Item {
  id: string;
  content: string;
  type: string;
  score?: number;
}

export interface SceneEntry {
  path: string;
  summary?: string;
  created_at?: string;
  updated_at?: string;
}

// ── Memory Tools Guide ──
const MEMORY_TOOLS_GUIDE = `<memory-tools-guide>
## 记忆工具调用指南

当上方注入的记忆片段不足以回答用户问题时，可主动调用以下工具获取更多信息：

- **tdai_memory_search**：搜索结构化记忆（L1），适用于回忆用户偏好、历史事件、规则等。
- **tdai_conversation_search**：搜索原始对话（L0），适用于查找具体消息原文、时间线、上下文细节。
- **tdai_read_file**：读取记忆文件详情（使用下方 Scene Navigation 中的完整相对路径，如 scene_blocks/xxx.md；也可读 persona.md）。

### ⚠️ 调用次数限制
每轮对话中，tdai_memory_search 和 tdai_conversation_search **合计最多调用 3 次**。
- 首次搜索无结果时，可换关键词或换工具重试，但总调用次数不要超过 3 次。
- 若 3 次搜索后仍无结果，说明该信息不在记忆中，请直接根据已有信息回复用户。
</memory-tools-guide>`;

/**
 * Format L1 memories as prependContext.
 */
function formatL1Memories(items: L1Item[]): string | undefined {
  if (items.length === 0) return undefined;

  const lines: string[] = [
    "<relevant-memories>",
    "",
  ];

  for (const item of items) {
    const typeTag = item.type ? `[${item.type}]` : "";
    lines.push(`- ${typeTag} ${item.content}`);
  }

  lines.push("");
  lines.push("</relevant-memories>");

  return lines.join("\n");
}

const PERSONA_MAX_CODE_POINTS = 2000;
const SCENE_SUMMARY_MAX_CODE_POINTS = 200;
const SCENE_BLOCKS_PREFIX = "scene_blocks/";
const ELLIPSIS = "…";
const MIN_BOUNDARY_RATIO = 0.75;
const CJK_SENTENCE_END = new Set(["。", "！", "？", "；"]);
const ASCII_SENTENCE_END = new Set([".", "!", "?", ";"]);
const CJK_CLAUSE_SEP = new Set(["，", "、", "："]);
const BARE_HEADING_LINE_RE = /^\s*#{1,6}\s+\S[^\r\n]*$/;
const SCENE_NAV_BLOCK_RE =
  /(?:^|\r?\n)(?:[ \t]*-{3,}[ \t]*\r?\n)?## 🗺️ Scene Navigation(?:\s*\(Scene Index\))?[ \t]*(?:\r?\n|$)/;

/**
 * Strip the trailing `Scene Navigation` block appended to stored `persona.md`
 * (LF/CRLF, with or without `---` divider or `(Scene Index)` suffix) without
 * matching inline prose mentions inside the persona body.
 */
export function stripSceneNavigation(personaContent: string): string {
  const match = SCENE_NAV_BLOCK_RE.exec(personaContent);
  if (!match) return personaContent;
  return personaContent.slice(0, match.index).trimEnd();
}

export function capProfileText(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || text.length === 0) {
    return maxCodePoints <= 0 ? "" : text;
  }
  const cps = Array.from(text);
  if (cps.length <= maxCodePoints) return text;
  if (maxCodePoints === 1) return ELLIPSIS;

  const budget = maxCodePoints - 1;
  let candidate = cps.slice(0, budget).join("");
  const incompleteEntity = /&(?:#[0-9]{0,8}|#x[0-9a-fA-F]{0,8}|[a-zA-Z]{0,12})$/;
  const entityMatch = incompleteEntity.exec(candidate);
  if (entityMatch) {
    candidate = candidate.slice(0, entityMatch.index);
  }
  const incompleteEscapedTag = /&lt;\/?[a-zA-Z0-9_-]{0,64}$/;
  const tagMatch = incompleteEscapedTag.exec(candidate);
  if (tagMatch) {
    candidate = candidate.slice(0, tagMatch.index);
  }

  const candCps = Array.from(candidate);
  if (candCps.length === 0) return ELLIPSIS;

  const minCut = Math.max(1, Math.floor(budget * MIN_BOUNDARY_RATIO));
  const snapped = snapToNaturalBoundary(candidate, candCps, minCut);
  const trimmed = snapped.replace(/\s+$/u, "");
  return trimmed ? `${trimmed}${ELLIPSIS}` : ELLIPSIS;
}

export function capSceneSummary(
  summary: string,
  maxCodePoints: number = SCENE_SUMMARY_MAX_CODE_POINTS,
): string {
  if (!summary || maxCodePoints <= 0) return "";
  if (!/[\r\n\t\u2028\u2029]/.test(summary) && Array.from(summary).length <= maxCodePoints) {
    return summary;
  }
  const singleLine = summary
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  return capProfileText(singleLine, maxCodePoints);
}

function hasTrailingBareHeading(text: string): boolean {
  const trimmedRight = text.replace(/\s+$/u, "");
  if (!trimmedRight) return false;
  const lastNl = trimmedRight.lastIndexOf("\n");
  return BARE_HEADING_LINE_RE.test(trimmedRight.slice(lastNl + 1));
}

function snapToNaturalBoundary(
  candidate: string,
  candCps: string[],
  minCutCp: number,
): string {
  if (candCps.length <= minCutCp) return candidate;

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    if (candCps[i] === "\n") {
      const prevIdx = candCps[i - 1] === "\r" ? i - 2 : i - 1;
      if (prevIdx >= minCutCp && candCps[prevIdx] === "\n") {
        const cutAt = prevIdx > 0 && candCps[prevIdx - 1] === "\r" ? prevIdx - 1 : prevIdx;
        if (cutAt >= minCutCp) {
          const beforeCut = candCps.slice(0, cutAt).join("");
          if (hasTrailingBareHeading(beforeCut)) continue;
          return beforeCut;
        }
      }
    }
  }

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    if (candCps[i] === "\n") {
      const cutAt = i > 0 && candCps[i - 1] === "\r" ? i - 1 : i;
      if (cutAt >= minCutCp) {
        const beforeCut = candCps.slice(0, cutAt).join("");
        if (hasTrailingBareHeading(beforeCut)) continue;
        return beforeCut;
      }
    }
  }

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    const ch = candCps[i]!;
    if (CJK_SENTENCE_END.has(ch)) return candCps.slice(0, i + 1).join("");
    if (ASCII_SENTENCE_END.has(ch) && i + 1 < candCps.length && /\s/.test(candCps[i + 1]!)) {
      return candCps.slice(0, i + 1).join("");
    }
  }

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    const ch = candCps[i]!;
    if (CJK_CLAUSE_SEP.has(ch) || ch === " " || ch === "\t") {
      return candCps.slice(0, i).join("");
    }
    if (ch === "," && i + 1 < candCps.length && candCps[i + 1] === " ") {
      return candCps.slice(0, i).join("");
    }
  }

  return candidate;
}

/**
 * Ensure `/scenario/ls` relative paths (e.g. `foo.md`) carry the `scene_blocks/`
 * key prefix expected by `tdai_read_file` (`MemoryFileReader.read`).
 */
export function toReadableScenarioPath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/^\/+/, "");
  if (!trimmed || trimmed.endsWith("/")) return null;
  return trimmed.startsWith(SCENE_BLOCKS_PREFIX)
    ? trimmed
    : `${SCENE_BLOCKS_PREFIX}${trimmed}`;
}

/**
 * Format stable system context: Persona + Scene Navigation + Tools Guide.
 */
function formatSystemContext(
  persona: string | null,
  scenes: SceneEntry[],
): string | undefined {
  const parts: string[] = [];

  // Persona (L3): strip any embedded Scene Navigation tail before capping so
  // `includeSceneNav=false` cannot leak stale/uncapped navigation via `/core/read`.
  const personaBody = persona
    ? capProfileText(stripSceneNavigation(persona).trim(), PERSONA_MAX_CODE_POINTS)
    : "";
  if (personaBody) {
    parts.push("<user-persona>");
    parts.push(personaBody);
    parts.push("</user-persona>");
  }

  // Scene Navigation (L2 index) — rendered from `/scenario/ls` with `tdai_read_file`-ready paths
  const navLines: string[] = [];
  for (const scene of scenes) {
    const readablePath = toReadableScenarioPath(scene.path);
    if (!readablePath) continue;
    const summary = scene.summary ? capSceneSummary(scene.summary, SCENE_SUMMARY_MAX_CODE_POINTS) : "";
    navLines.push(summary ? `- \`${readablePath}\` — ${summary}` : `- \`${readablePath}\``);
  }
  if (navLines.length > 0) {
    parts.push("");
    parts.push("## 🗺️ Scene Navigation");
    parts.push("*以下是当前场景记忆索引，可使用 tdai_read_file 读取详细内容。*");
    parts.push("");
    parts.push(...navLines);
  }

  // Tools guide (always append)
  parts.push("");
  parts.push(MEMORY_TOOLS_GUIDE);

  const result = parts.join("\n").trim();
  return result || undefined;
}

/**
 * Main format function: produce RecallResult for prompt injection.
 */
export function formatRecallResult(
  l1Items: L1Item[],
  persona: string | null,
  scenes: SceneEntry[],
): RecallResult {
  return {
    prependContext: formatL1Memories(l1Items),
    appendSystemContext: formatSystemContext(persona, scenes),
  };
}
