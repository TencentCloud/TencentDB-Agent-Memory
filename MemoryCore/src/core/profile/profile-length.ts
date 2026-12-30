/**
 * Deterministic length caps and surgical META helpers for L3 persona bodies
 * and L2 scene summaries (#2085).
 *
 * Counts and slices by Unicode code point (`Array.from`) rather than UTF-16 code
 * units so truncation never splits surrogate pairs (emoji, rare CJK) into U+FFFD.
 * Outputs within limit are returned byte-for-byte unchanged; truncated outputs
 * include the trailing `…` within `maxCodePoints` so repeated calls are idempotent
 * and safe for system-prompt KV caching.
 */

const ELLIPSIS = "…";
const META_START = "-----META-START-----";
const META_END = "-----META-END-----";

/** Default L3 persona cap when promptMode is unknown (HTTP clients / MemoryProxy). */
export const DEFAULT_PERSONA_MAX_CODE_POINTS = 2000;

/** Hard cap for a single L2 `META.summary` entry (aligned with MemoryProxy). */
export const SCENE_SUMMARY_MAX_CODE_POINTS = 200;

/** Minimum fraction of budget retained when snapping back to a natural boundary. */
const MIN_BOUNDARY_RATIO = 0.75;

const CJK_SENTENCE_END = new Set(["。", "！", "？", "；"]);
const ASCII_SENTENCE_END = new Set([".", "!", "?", ";"]);
const CJK_CLAUSE_SEP = new Set(["，", "、", "："]);
const BARE_HEADING_LINE_RE = /^\s*#{1,6}\s+\S[^\r\n]*$/;
const META_KEY_PREFIX_RE = /^([ \t]*([a-zA-Z_][a-zA-Z0-9_-]*):[ \t]*)/;

/**
 * Anchored matcher for the trailing Scene Navigation section appended to `persona.md`.
 * Supports both LF and CRLF, optional `---` divider line, and optional `(Scene Index)`
 * suffix without matching inline prose mentions inside the persona body.
 */
const SCENE_NAV_BLOCK_RE =
  /(?:^|\r?\n)(?:[ \t]*-{3,}[ \t]*\r?\n)?## 🗺️ Scene Navigation(?:\s*\(Scene Index\))?[ \t]*(?:\r?\n|$)/;

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * Strip the trailing Scene Navigation section from a stored or fetched `persona.md`.
 */
export function stripSceneNavigationText(personaContent: string): string {
  const match = SCENE_NAV_BLOCK_RE.exec(personaContent);
  if (!match) return personaContent;
  return personaContent.slice(0, match.index).trimEnd();
}

/**
 * Cap multi-line profile/persona Markdown to at most `maxCodePoints` Unicode
 * code points (inclusive of `…` when truncated).
 */
export function capProfileText(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || text.length === 0) {
    return maxCodePoints <= 0 ? "" : text;
  }

  const cps = Array.from(text);
  if (cps.length <= maxCodePoints) {
    return text;
  }
  if (maxCodePoints === 1) {
    return ELLIPSIS;
  }

  const budget = maxCodePoints - 1;
  let candidate = cps.slice(0, budget).join("");
  candidate = stripDanglingXmlEntity(candidate);

  const candCps = Array.from(candidate);
  if (candCps.length === 0) {
    return ELLIPSIS;
  }

  const minCut = Math.max(1, Math.floor(budget * MIN_BOUNDARY_RATIO));
  const snapped = snapToNaturalBoundary(candidate, candCps, minCut);
  const trimmed = snapped.replace(/\s+$/u, "");

  if (!trimmed) {
    return ELLIPSIS;
  }
  return `${trimmed}${ELLIPSIS}`;
}

/**
 * Cap a single-line L2 scene summary to at most `maxCodePoints` Unicode code points.
 * Collapses embedded newlines/tabs when normalizing, while leaving already-compliant
 * single-line strings byte-for-byte untouched.
 */
export function capSceneSummary(
  summary: string,
  maxCodePoints: number = SCENE_SUMMARY_MAX_CODE_POINTS,
): string {
  if (!summary || maxCodePoints <= 0) {
    return "";
  }
  if (!/[\r\n\t\u2028\u2029]/.test(summary) && codePointLength(summary) <= maxCodePoints) {
    return summary;
  }
  const singleLine = summary
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  return capProfileText(singleLine, maxCodePoints);
}

interface LineSpan {
  start: number;
  contentEnd: number;
  nextStart: number;
  text: string;
}

function splitLineSpans(segment: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let pos = 0;
  while (pos <= segment.length) {
    const nlIdx = segment.indexOf("\n", pos);
    if (nlIdx === -1) {
      const contentEnd = segment.endsWith("\r") ? segment.length - 1 : segment.length;
      spans.push({
        start: pos,
        contentEnd,
        nextStart: segment.length,
        text: segment.slice(pos, contentEnd),
      });
      break;
    }
    const contentEnd = nlIdx > pos && segment[nlIdx - 1] === "\r" ? nlIdx - 1 : nlIdx;
    spans.push({
      start: pos,
      contentEnd,
      nextStart: nlIdx + 1,
      text: segment.slice(pos, contentEnd),
    });
    if (nlIdx + 1 === segment.length) {
      break;
    }
    pos = nlIdx + 1;
  }
  return spans;
}

/**
 * Normalize an oversized or multi-line `summary:` field inside a scene block's
 * `META-START` / `META-END` header without altering adjacent/empty/no-space META
 * keys (`heat:7`, `custom:`), `last_event_time`, CRLF/LF line endings, or body.
 */
export function normalizeSceneSummaryMeta(
  raw: string,
  maxCodePoints: number = SCENE_SUMMARY_MAX_CODE_POINTS,
): string {
  const startIdx = raw.indexOf(META_START);
  if (startIdx === -1) return raw;
  const metaBodyStart = startIdx + META_START.length;
  const endIdx = raw.indexOf(META_END, metaBodyStart);
  if (endIdx === -1) return raw;

  const metaBody = raw.slice(metaBodyStart, endIdx);
  const lines = splitLineSpans(metaBody);

  let summaryIdx = -1;
  let summaryPrefix = "";
  let firstLineVal = "";
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!.text;
    const m = META_KEY_PREFIX_RE.exec(lineText);
    if (m && m[2] === "summary") {
      summaryIdx = i;
      summaryPrefix = m[1]!;
      firstLineVal = lineText.slice(m[0].length);
      break;
    }
  }
  if (summaryIdx === -1) return raw;

  // Scan continuation lines up to the next `key:` header (allowing `heat:7`, `custom:`,
  // and values containing U+2028 / U+2029).
  let lastContinuationIdx = summaryIdx;
  for (let j = summaryIdx + 1; j < lines.length; j++) {
    if (META_KEY_PREFIX_RE.test(lines[j]!.text)) {
      break;
    }
    if (lines[j]!.text.trim().length > 0) {
      lastContinuationIdx = j;
    }
  }

  if (lastContinuationIdx === summaryIdx) {
    const trimmedValue = firstLineVal.trim();
    const capped = capSceneSummary(trimmedValue, maxCodePoints);
    if (capped === trimmedValue && !/[\t\u2028\u2029]/.test(firstLineVal)) {
      return raw;
    }
    const prefixOut = /[ \t]$/.test(summaryPrefix) ? summaryPrefix : `${summaryPrefix} `;
    const line = lines[summaryIdx]!;
    const updatedMetaBody =
      metaBody.slice(0, line.start) +
      `${prefixOut}${capped}` +
      metaBody.slice(line.contentEnd);
    return raw.slice(0, metaBodyStart) + updatedMetaBody + raw.slice(endIdx);
  }

  // Multi-line summary spilled onto non-key continuation lines: collapse & cap.
  const parts = [firstLineVal];
  for (let k = summaryIdx + 1; k <= lastContinuationIdx; k++) {
    parts.push(lines[k]!.text);
  }
  const capped = capSceneSummary(parts.join(" "), maxCodePoints);
  const prefixOut = /[ \t]$/.test(summaryPrefix) ? summaryPrefix : `${summaryPrefix} `;
  const firstLine = lines[summaryIdx]!;
  const lastLine = lines[lastContinuationIdx]!;
  const updatedMetaBody =
    metaBody.slice(0, firstLine.start) +
    `${prefixOut}${capped}` +
    metaBody.slice(lastLine.contentEnd);
  return raw.slice(0, metaBodyStart) + updatedMetaBody + raw.slice(endIdx);
}

/**
 * Surgically update or insert `last_event_time:` inside a scene block's META
 * header while preserving unknown META keys, multi-line summaries, CRLF/LF, and body.
 * If the scene lacks a META block entirely, synthesizes one around the body.
 */
export function upsertSceneEventTimeMeta(raw: string, lastEventTime: string): string {
  const startIdx = raw.indexOf(META_START);
  const metaBodyStart = startIdx === -1 ? -1 : startIdx + META_START.length;
  const endIdx = metaBodyStart === -1 ? -1 : raw.indexOf(META_END, metaBodyStart);
  if (startIdx === -1 || endIdx === -1) {
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const header = [
      META_START,
      "created: ",
      "updated: ",
      "summary: ",
      "heat: 0",
      `last_event_time: ${lastEventTime}`,
      META_END,
    ].join(eol);
    return raw.length > 0 ? `${header}${eol}${eol}${raw}` : `${header}${eol}`;
  }

  const metaBody = raw.slice(metaBodyStart, endIdx);
  const eol = metaBody.includes("\r\n") ? "\r\n" : "\n";
  const lines = splitLineSpans(metaBody);

  for (const line of lines) {
    const m = META_KEY_PREFIX_RE.exec(line.text);
    if (m && m[2] === "last_event_time") {
      if (line.text.slice(m[0].length).trim() === lastEventTime) return raw;
      const prefixOut = /[ \t]$/.test(m[1]!) ? m[1]! : `${m[1]!} `;
      const updatedMetaBody =
        metaBody.slice(0, line.start) +
        `${prefixOut}${lastEventTime}` +
        metaBody.slice(line.contentEnd);
      return raw.slice(0, metaBodyStart) + updatedMetaBody + raw.slice(endIdx);
    }
  }

  const needsLeadingEol = metaBody.length > 0 && !metaBody.endsWith("\n");
  const insertion = `${needsLeadingEol ? eol : ""}last_event_time: ${lastEventTime}${eol}`;
  return raw.slice(0, endIdx) + insertion + raw.slice(endIdx);
}

/**
 * Prevent slicing in the middle of an escaped XML tag (`&lt;/user-persona&gt;`)
 * or character reference (`&amp;`, `&#x...;`), including at position 0 or on a
 * partial closing `&gt;` (`&lt;/user-persona&`, `&lt;/user-persona&g`).
 */
function stripDanglingXmlEntity(candidate: string): string {
  let out = candidate;
  const incompleteEntity = /&(?:#[0-9]{0,8}|#x[0-9a-fA-F]{0,8}|[a-zA-Z]{0,12})$/;
  const entityMatch = incompleteEntity.exec(out);
  if (entityMatch) {
    out = out.slice(0, entityMatch.index);
  }

  const incompleteEscapedTag = /&lt;\/?[a-zA-Z0-9_-]{0,64}$/;
  const tagMatch = incompleteEscapedTag.exec(out);
  if (tagMatch) {
    out = out.slice(0, tagMatch.index);
  }

  return out;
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
  if (candCps.length <= minCutCp) {
    return candidate;
  }

  // 1. Prefer paragraph break (`\n\n` or `\r\n\r\n`) within lookback window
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

  // 2. Prefer line break (`\n`), avoiding leaving an orphan trailing Markdown heading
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

  // 3. Prefer sentence boundary
  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    const ch = candCps[i]!;
    if (CJK_SENTENCE_END.has(ch)) {
      return candCps.slice(0, i + 1).join("");
    }
    if (ASCII_SENTENCE_END.has(ch) && i + 1 < candCps.length && /\s/.test(candCps[i + 1]!)) {
      return candCps.slice(0, i + 1).join("");
    }
  }

  // 4. Prefer clause or word boundary
  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    const ch = candCps[i]!;
    if (CJK_CLAUSE_SEP.has(ch) || ch === " " || ch === "\t") {
      return candCps.slice(0, i).join("");
    }
    if (ch === "," && i + 1 < candCps.length && candCps[i + 1] === " ") {
      return candCps.slice(0, i).join("");
    }
  }

  // 5. Fallback: exact code-point budget
  return candidate;
}
