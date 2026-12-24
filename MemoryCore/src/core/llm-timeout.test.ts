import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LLM_TIMEOUT_MS, MAX_LLM_TIMEOUT_MS, resolveLlmTimeoutMs } from "./llm-timeout.js";

describe("resolveLlmTimeoutMs", () => {
  const originalTimeoutEnv = process.env.TDAI_MEMORY_LLM_TIMEOUT_MS;
  const originalGatewayTimeoutEnv = process.env.TDAI_LLM_TIMEOUT_MS;

  beforeEach(() => {
    delete process.env.TDAI_MEMORY_LLM_TIMEOUT_MS;
    delete process.env.TDAI_LLM_TIMEOUT_MS;
  });

  afterEach(() => {
    if (originalTimeoutEnv === undefined) {
      delete process.env.TDAI_MEMORY_LLM_TIMEOUT_MS;
    } else {
      process.env.TDAI_MEMORY_LLM_TIMEOUT_MS = originalTimeoutEnv;
    }
    if (originalGatewayTimeoutEnv === undefined) {
      delete process.env.TDAI_LLM_TIMEOUT_MS;
    } else {
      process.env.TDAI_LLM_TIMEOUT_MS = originalGatewayTimeoutEnv;
    }
  });

  it("keeps the historical 180s default when the env var is unset", () => {
    expect(DEFAULT_LLM_TIMEOUT_MS).toBe(180_000);
    expect(resolveLlmTimeoutMs()).toBe(180_000);
    expect(resolveLlmTimeoutMs("")).toBe(180_000);
    expect(resolveLlmTimeoutMs("   ")).toBe(180_000);
  });

  it("reads TDAI_MEMORY_LLM_TIMEOUT_MS", () => {
    process.env.TDAI_MEMORY_LLM_TIMEOUT_MS = "600000";
    expect(resolveLlmTimeoutMs()).toBe(600_000);
    expect(resolveLlmTimeoutMs(" 240000 ")).toBe(240_000);
  });

  it("does not reuse the gateway TDAI_LLM_TIMEOUT_MS variable", () => {
    process.env.TDAI_LLM_TIMEOUT_MS = "120000";
    expect(resolveLlmTimeoutMs()).toBe(DEFAULT_LLM_TIMEOUT_MS);
  });

  it("falls back to the default and warns for non-numeric, zero or negative values", () => {
    const warn = vi.fn();
    for (const value of ["abc", "0", "-1", "Infinity"]) {
      expect(resolveLlmTimeoutMs(value, warn)).toBe(DEFAULT_LLM_TIMEOUT_MS);
    }
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it("falls back to the default and warns for fractional milliseconds", () => {
    const warn = vi.fn();
    for (const value of ["1000.5", "0.5", "180000.0001"]) {
      expect(resolveLlmTimeoutMs(value, warn)).toBe(DEFAULT_LLM_TIMEOUT_MS);
    }
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("rejects values Node cannot schedule, but accepts the largest supported delay", () => {
    const warn = vi.fn();
    expect(resolveLlmTimeoutMs(String(MAX_LLM_TIMEOUT_MS), warn)).toBe(MAX_LLM_TIMEOUT_MS);
    for (const value of [String(MAX_LLM_TIMEOUT_MS + 1), "1e12"]) {
      expect(resolveLlmTimeoutMs(value, warn)).toBe(DEFAULT_LLM_TIMEOUT_MS);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("does not warn when the value is unset or blank", () => {
    const warn = vi.fn();
    resolveLlmTimeoutMs(undefined, warn);
    resolveLlmTimeoutMs("", warn);
    resolveLlmTimeoutMs("   ", warn);
    expect(warn).not.toHaveBeenCalled();
  });
});
