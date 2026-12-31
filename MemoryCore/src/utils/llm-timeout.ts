/**
 * Shared timeout resolution for memory extraction / dedup / persona LLM calls.
 *
 * Historically L1 extraction, L1 conflict detection, and L3 persona generation
 * hardcoded `timeoutMs: 180_000`, which ignored `TDAI_LLM_TIMEOUT_MS` and
 * caused long extraction sessions (measured p99 ≈ 122s, max ≈ 256s in #2070)
 * to abort at 180s.
 */

import { getEnv } from "./env.js";

/**
 * Default LLM call timeout for L1 extraction, L1 dedup, and L3 persona
 * generation (milliseconds).
 *
 * Kept at 180_000ms (higher than the general 120_000ms `llm.timeoutMs`
 * fallback) to preserve the historical long-extraction budget documented in
 * #2070 when neither `TDAI_LLM_TIMEOUT_MS` nor per-stage config
 * (`extraction.llmTimeoutMs` / `persona.personaTimeoutMs`) is set.
 */
export const DEFAULT_EXTRACTION_LLM_TIMEOUT_MS = 180_000;

const STRICT_POSITIVE_INT_RE = /^[0-9]+$/;

function normalizePositiveMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : undefined;
}

/**
 * Parse a strict positive integer timeout in milliseconds from an environment
 * variable string (e.g. `TDAI_LLM_TIMEOUT_MS`).
 *
 * Only strict base-10 positive integers are accepted (values such as
 * `"120000ms"`, `"0"`, `"-1"`, `"0.5"`, or `"250000.9"` return `undefined`),
 * keeping gateway config parsing and memory pipeline parsing consistent.
 */
export function parsePositiveTimeoutMs(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !STRICT_POSITIVE_INT_RE.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function resolveEnvLlmTimeoutMs(env?: Record<string, string | undefined>): number | undefined {
  const raw = env ? env.TDAI_LLM_TIMEOUT_MS : getEnv("TDAI_LLM_TIMEOUT_MS");
  return parsePositiveTimeoutMs(raw);
}

/**
 * Resolve the effective LLM timeout for direct callers (`extractL1Memories`,
 * `batchDedup`, `PersonaGenerator`).
 *
 * Precedence (highest first):
 *   1. `explicitTimeoutMs` passed by the caller (finite number >= 1ms)
 *   2. `TDAI_LLM_TIMEOUT_MS` env var (strict positive integer >= 1ms)
 *   3. `fallbackMs` (normalized to >= 1ms, else `DEFAULT_EXTRACTION_LLM_TIMEOUT_MS` = 180_000)
 */
export function resolveLlmTimeoutMs(
  explicitTimeoutMs?: number,
  fallbackMs: number = DEFAULT_EXTRACTION_LLM_TIMEOUT_MS,
  env?: Record<string, string | undefined>,
): number {
  const explicit = normalizePositiveMs(explicitTimeoutMs);
  if (explicit !== undefined) return explicit;

  const fromEnv = resolveEnvLlmTimeoutMs(env);
  if (fromEnv !== undefined) return fromEnv;

  return normalizePositiveMs(fallbackMs) ?? DEFAULT_EXTRACTION_LLM_TIMEOUT_MS;
}

/**
 * Resolve the effective LLM timeout for a pipeline stage (`createL1Runner`,
 * `createL3Runner`) following the repo's per-stage config pattern
 * (`extraction.llmTimeoutMs` / `persona.personaTimeoutMs`, mirroring
 * `persona.sceneTimeoutMs` and `embedding.captureTimeoutMs`).
 *
 * Precedence (highest first):
 *   1. `TDAI_LLM_TIMEOUT_MS` env var (explicit ops override, strict positive integer)
 *   2. `stageConfigTimeoutMs` from per-stage config (honored uniformly, whether raised or lowered)
 *   3. `DEFAULT_EXTRACTION_LLM_TIMEOUT_MS` (180_000)
 */
export function resolvePipelineStageTimeoutMs(
  stageConfigTimeoutMs?: number,
  env?: Record<string, string | undefined>,
): number {
  return (
    resolveEnvLlmTimeoutMs(env) ??
    normalizePositiveMs(stageConfigTimeoutMs) ??
    DEFAULT_EXTRACTION_LLM_TIMEOUT_MS
  );
}
