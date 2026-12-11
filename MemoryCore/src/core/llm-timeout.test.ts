import { describe, expect, it } from "vitest";
import { DEFAULT_LLM_TIMEOUT_MS, MAX_LLM_TIMEOUT_MS, resolveLlmTimeoutMs } from "./llm-timeout.js";

describe("resolveLlmTimeoutMs", () => {
  it("keeps the historical 180s default when the env var is unset", () => {
    expect(DEFAULT_LLM_TIMEOUT_MS).toBe(180_000);
    expect(resolveLlmTimeoutMs({})).toBe(180_000);
  });

  it("reads TDAI_LLM_TIMEOUT_MS", () => {
    expect(resolveLlmTimeoutMs({ TDAI_LLM_TIMEOUT_MS: "600000" })).toBe(600_000);
    expect(resolveLlmTimeoutMs({ TDAI_LLM_TIMEOUT_MS: " 240000 " })).toBe(240_000);
  });

  it("falls back to the default for blank, non-numeric, zero or negative values", () => {
    for (const value of ["", "   ", "abc", "0", "-1", "Infinity"]) {
      expect(resolveLlmTimeoutMs({ TDAI_LLM_TIMEOUT_MS: value })).toBe(DEFAULT_LLM_TIMEOUT_MS);
    }
  });

  it("falls back to the default for fractional milliseconds", () => {
    for (const value of ["1000.5", "0.5", "180000.0001"]) {
      expect(resolveLlmTimeoutMs({ TDAI_LLM_TIMEOUT_MS: value })).toBe(DEFAULT_LLM_TIMEOUT_MS);
    }
  });

  it("rejects values Node cannot schedule, but accepts the largest supported delay", () => {
    expect(resolveLlmTimeoutMs({ TDAI_LLM_TIMEOUT_MS: String(MAX_LLM_TIMEOUT_MS) })).toBe(MAX_LLM_TIMEOUT_MS);
    for (const value of [String(MAX_LLM_TIMEOUT_MS + 1), "1e12"]) {
      expect(resolveLlmTimeoutMs({ TDAI_LLM_TIMEOUT_MS: value })).toBe(DEFAULT_LLM_TIMEOUT_MS);
    }
  });
});
