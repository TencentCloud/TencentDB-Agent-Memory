/**
 * Timeout for a single memory LLM call.
 *
 * Extraction on long sessions can legitimately exceed the historical 3-minute
 * cap (measured p99 is above 120s, with occasional runs above 240s), so the
 * value is configurable. The default is unchanged to keep existing deployments
 * on their current behavior.
 */

export const DEFAULT_LLM_TIMEOUT_MS = 180_000;

/**
 * Resolve the LLM call timeout from `TDAI_LLM_TIMEOUT_MS`.
 *
 * Invalid values (blank, non-numeric, zero or negative) fall back to the
 * default instead of aborting every call immediately.
 */
export function resolveLlmTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TDAI_LLM_TIMEOUT_MS?.trim();
  if (!raw) {
    return DEFAULT_LLM_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LLM_TIMEOUT_MS;
}
