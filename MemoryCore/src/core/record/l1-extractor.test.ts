import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMRunner, LLMRunParams } from "../types.js";
import { extractL1Memories } from "./l1-extractor.js";

describe("extractL1Memories LLM timeout wiring", () => {
  const originalTimeoutEnv = process.env.TDAI_MEMORY_LLM_TIMEOUT_MS;

  beforeEach(() => {
    delete process.env.TDAI_MEMORY_LLM_TIMEOUT_MS;
  });

  afterEach(() => {
    if (originalTimeoutEnv === undefined) {
      delete process.env.TDAI_MEMORY_LLM_TIMEOUT_MS;
    } else {
      process.env.TDAI_MEMORY_LLM_TIMEOUT_MS = originalTimeoutEnv;
    }
  });

  function createRunner(): { llmRunner: LLMRunner; run: ReturnType<typeof vi.fn> } {
    const run = vi.fn(async (_params: LLMRunParams) => "[]");
    return { llmRunner: { run }, run };
  }

  function params(llmRunner: LLMRunner) {
    return {
      messages: [
        {
          id: "m1",
          role: "user" as const,
          content: "I prefer dark mode in all of my editors and terminals.",
          timestamp: 1,
        },
      ],
      sessionKey: "timeout-wiring-test",
      baseDir: "/tmp/memory-core-timeout-wiring-test",
      config: {},
      options: { llmRunner, enableDedup: false },
    };
  }

  it("passes TDAI_MEMORY_LLM_TIMEOUT_MS to the L1 extraction call", async () => {
    process.env.TDAI_MEMORY_LLM_TIMEOUT_MS = "600000";
    const { llmRunner, run } = createRunner();

    await extractL1Memories(params(llmRunner));

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "l1-extraction", timeoutMs: 600_000 }),
    );
  });

  it("keeps the 180s default when TDAI_MEMORY_LLM_TIMEOUT_MS is unset", async () => {
    const { llmRunner, run } = createRunner();

    await extractL1Memories(params(llmRunner));

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "l1-extraction", timeoutMs: 180_000 }),
    );
  });
});
