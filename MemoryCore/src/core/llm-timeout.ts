import { getEnv } from "../utils/env.js";

/**
 * Timeout for a single memory LLM call.
 *
 * Extraction on long sessions can legitimately exceed the historical 3-minute
 * cap (measured p99 is above 120s, with occasional runs above 240s), so the
 * value is configurable. The default is unchanged to keep existing deployments
 * on their current behavior.
 *
 * This is deliberately separate from `TDAI_LLM_TIMEOUT_MS`, which already
 * configures the gateway LLM runner timeout (default 120s). Reusing that
 * variable would silently shorten L1 extraction, L1 dedup and persona
 * generation from 180s to 120s for deployments that already set it.
 */

export const DEFAULT_LLM_TIMEOUT_MS = 180_000;

/**
 * Largest delay the Node timer API accepts.
 *
 * Timer delays are signed 32-bit integers: fractional milliseconds may be
 * truncated or rejected depending on the host, and values above 2^31-1
 * overflow (Node's `AbortSignal.timeout()` either throws `ERR_OUT_OF_RANGE`
 * or clamps to 1ms with a `TimeoutOverflowWarning`). `timeoutMs` reaches Node
 * through `runEmbeddedPiAgent` (`MemoryCore/src/utils/clean-context-runner.ts`),
 * whose handling of the delay is outside this module's control, so only
 * positive integers within this bound are accepted.
 */
export const MAX_LLM_TIMEOUT_MS = 2_147_483_647;

const TAG = "[memory-tdai][llm-timeout]";

/**
 * Resolve the LLM call timeout from `TDAI_MEMORY_LLM_TIMEOUT_MS`.
 *
 * Invalid values fall back to the default instead of aborting every call:
 * blank or non-numeric input, zero or negative numbers, fractional
 * milliseconds, and values above the signed 32-bit millisecond range. A
 * non-blank invalid value also emits a warning so a misconfiguration does not
 * silently fall back.
 */
export function resolveLlmTimeoutMs(
  raw: string | undefined = getEnv("TDAI_MEMORY_LLM_TIMEOUT_MS"),
  warn: (message: string) => void = console.warn,
): number {
  if (raw === undefined) {
    return DEFAULT_LLM_TIMEOUT_MS;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return DEFAULT_LLM_TIMEOUT_MS;
  }
  const parsed = Number(trimmed);
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= MAX_LLM_TIMEOUT_MS) {
    return parsed;
  }
  warn(
    `${TAG} Ignoring invalid TDAI_MEMORY_LLM_TIMEOUT_MS=${JSON.stringify(raw)}; using default ${DEFAULT_LLM_TIMEOUT_MS}ms`,
  );
  return DEFAULT_LLM_TIMEOUT_MS;
}
