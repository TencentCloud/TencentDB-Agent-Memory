/**
 * Shared timeout resolution for memory extraction / dedup / persona LLM calls.
 *
 * Historically L1 extraction, L1 conflict detection, and L3 persona generation
 * hardcoded `timeoutMs: 180_000`, which ignored `TDAI_LLM_TIMEOUT_MS` and
 * caused long extraction sessions to abort at 180s.
 */

export const DEFAULT_EXTRACTION_LLM_TIMEOUT_MS = 180_000;

/**
 * Resolve the effective LLM timeout in milliseconds.
 *
 * Precedence (highest first):
 *   1. `explicitTimeoutMs` passed by the caller (when a positive finite number)
 *   2. `env.TDAI_LLM_TIMEOUT_MS` (when a positive finite number)
 *   3. `fallbackMs` (defaults to `DEFAULT_EXTRACTION_LLM_TIMEOUT_MS` = 180_000)
 *
 * Non-positive or non-finite values are ignored so `AbortSignal.timeout()` is
 * never given an out-of-range duration.
 */
export function resolveLlmTimeoutMs(
  explicitTimeoutMs?: number,
  fallbackMs: number = DEFAULT_EXTRACTION_LLM_TIMEOUT_MS,
  env: Record<string, string | undefined> = process.env,
): number {
  if (typeof explicitTimeoutMs === "number" && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return Math.floor(explicitTimeoutMs);
  }
  const rawEnv = env.TDAI_LLM_TIMEOUT_MS?.trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return fallbackMs;
}
