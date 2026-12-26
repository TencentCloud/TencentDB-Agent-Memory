/**
 * Shared timeout resolution for memory extraction / dedup / persona LLM calls.
 *
 * Historically L1 extraction, L1 conflict detection, and L3 persona generation
 * hardcoded `timeoutMs: 180_000`, which ignored `TDAI_LLM_TIMEOUT_MS` and
 * caused long extraction sessions to abort at 180s.
 */

export const DEFAULT_EXTRACTION_LLM_TIMEOUT_MS = 180_000;

function normalizePositiveMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : undefined;
}

/**
 * Resolve the effective LLM timeout in milliseconds.
 *
 * Precedence (highest first):
 *   1. `explicitTimeoutMs` passed by the caller (when a finite number >= 1ms)
 *   2. `env.TDAI_LLM_TIMEOUT_MS` (when a finite number >= 1ms)
 *   3. `fallbackMs` (normalized to >= 1ms, else `DEFAULT_EXTRACTION_LLM_TIMEOUT_MS` = 180_000)
 *
 * Values < 1ms (including 0, negatives, sub-millisecond floats, NaN, Infinity)
 * are ignored so `AbortSignal.timeout()` is never given a zero or out-of-range duration.
 */
export function resolveLlmTimeoutMs(
  explicitTimeoutMs?: number,
  fallbackMs: number = DEFAULT_EXTRACTION_LLM_TIMEOUT_MS,
  env: Record<string, string | undefined> = process.env,
): number {
  const explicit = normalizePositiveMs(explicitTimeoutMs);
  if (explicit !== undefined) return explicit;

  const rawEnv = env.TDAI_LLM_TIMEOUT_MS?.trim();
  if (rawEnv) {
    const parsed = normalizePositiveMs(Number(rawEnv));
    if (parsed !== undefined) return parsed;
  }

  return normalizePositiveMs(fallbackMs) ?? DEFAULT_EXTRACTION_LLM_TIMEOUT_MS;
}
