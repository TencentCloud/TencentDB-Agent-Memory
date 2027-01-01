/**
 * Hermes Session Init — `clarify` JSON result unwrapper.
 *
 * Hermes `clarify` echoes `question` and `choices_offered` back inside its JSON
 * tool result; unwrapping isolates `user_response` so echoed choices or skip
 * hints never cause false matches in the CodeBuddy extractor.
 */

import { ASSET_CONFIRM_NO, SKIP_LABEL } from "../codebuddy/form.js";

const TIMEOUT_PREFIX = "The user did not provide a response within the time limit";
const ONESHOT_MARKER = "[oneshot mode:";

/** Recognized by both `extractAssetConfirm` (ASSET_CONFIRM_NO) and select stages (SKIP_LABEL). */
export const HERMES_BYPASS_TEXT = `${ASSET_CONFIRM_NO} / ${SKIP_LABEL}`;

function extractResponseText(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    return raw.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).join(" | ");
  }
  return "";
}

function isBypassResponse(text: string): boolean {
  return text.includes(TIMEOUT_PREFIX) || text.startsWith(ONESHOT_MARKER);
}

/**
 * Extract plain answer text from a Hermes `clarify` JSON result.
 * Returns `null` for non-Hermes content, `HERMES_BYPASS_TEXT` for error/timeout/oneshot,
 * `""` for empty `user_response`, or the unwrapped answer string.
 */
export function extractHermesAnswers(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  if (typeof obj.error === "string" && obj.error.length > 0) return HERMES_BYPASS_TEXT;

  if (Array.isArray(obj.responses)) {
    if (obj.timed_out === true) return HERMES_BYPASS_TEXT;
    let sawUserResponse = false;
    const answers: string[] = [];
    for (const item of obj.responses) {
      if (!item || typeof item !== "object" || !("user_response" in item)) continue;
      sawUserResponse = true;
      const text = extractResponseText((item as Record<string, unknown>).user_response);
      if (!text) continue;
      if (isBypassResponse(text)) return HERMES_BYPASS_TEXT;
      answers.push(text);
    }
    return sawUserResponse ? answers.join(" | ") : null;
  }

  if ("user_response" in obj) {
    const text = extractResponseText(obj.user_response);
    if (!text) return "";
    return isBypassResponse(text) ? HERMES_BYPASS_TEXT : text;
  }

  return null;
}

export function unwrapClarifyJson(content: string): string {
  return extractHermesAnswers(content) ?? content;
}
