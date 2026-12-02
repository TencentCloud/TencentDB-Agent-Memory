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
 * Largest delay Node accepts for `AbortSignal.timeout()`.
 *
 * Any higher value either throws `ERR_OUT_OF_RANGE` or, between 2^31 and this
 * limit, is silently clamped to 1ms with a `TimeoutOverflowWarning`, so the
 * configured timeout has to stay within a signed 32-bit millisecond range.
 */
export const MAX_LLM_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve the LLM call timeout from `TDAI_LLM_TIMEOUT_MS`.
 *
 * Invalid values fall back to the default instead of aborting every call:
 * blank or non-numeric input, zero or negative numbers, fractional
 * milliseconds (Node rejects them), and values above the signed 32-bit
 * millisecond range Node supports.
 */
export function resolveLlmTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TDAI_LLM_TIMEOUT_MS?.trim();
  if (!raw) {
    return DEFAULT_LLM_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  const valid = Number.isInteger(parsed) && parsed > 0 && parsed <= MAX_LLM_TIMEOUT_MS;
  return valid ? parsed : DEFAULT_LLM_TIMEOUT_MS;
}
