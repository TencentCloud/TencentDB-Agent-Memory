import { describe, expect, it } from "vitest";
import { MemoryPipelineManager } from "./pipeline-manager.js";
import type { PipelineConfig } from "./pipeline-manager.js";

const quietLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const config: PipelineConfig = {
  everyNConversations: 5,
  enableWarmup: false,
  l1: { idleTimeoutSeconds: 600 },
  l2: {
    delayAfterL1Seconds: 1,
    minIntervalSeconds: 1,
    maxIntervalSeconds: 3600,
    sessionActiveWindowHours: 24,
  },
};

async function waitFor(cond: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("MemoryPipelineManager standalone L2 scheduling", () => {
  it("continues a hasMore L2 batch immediately with the advanced composite cursor", async () => {
    const warnings: string[] = [];
    const manager = new MemoryPipelineManager(config, {
      ...quietLogger,
      warn: (m: string) => warnings.push(m),
    });
    const calls: Array<{ cursor?: string; recordId?: string }> = [];
    manager.setL2Runner(async (_sessionKey, cursor, recordId) => {
      calls.push({ cursor, recordId });
      if (calls.length === 1) {
        return {
          latestCursor: "2026-01-01T00:06:00.000Z",
          latestRecordId: "m6",
          hasMore: true,
        };
      }
      return {
        latestCursor: "2026-01-01T00:07:00.000Z",
        latestRecordId: "m7",
        hasMore: false,
      };
    });
    manager.start();
    const state = (manager as any).getOrCreateState("s1");
    state.last_extraction_updated_time = "2026-01-01T00:05:00.000Z";
    state.last_extraction_record_id = "m5";
    (manager as any).enqueueL2("s1", "test");

    await waitFor(() => calls.length >= 2);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      cursor: "2026-01-01T00:05:00.000Z",
      recordId: "m5",
    });
    expect(calls[1]).toEqual({
      cursor: "2026-01-01T00:06:00.000Z",
      recordId: "m6",
    });
    expect(state.last_extraction_updated_time).toBe("2026-01-01T00:07:00.000Z");
    expect(state.last_extraction_record_id).toBe("m7");
    expect(warnings.some((w) => w.includes("enqueue conflict"))).toBe(false);
    await manager.destroy();
  });

  it("never moves the state watermark backwards when a full sweep reports an older cursor", async () => {
    const manager = new MemoryPipelineManager(config, quietLogger);
    const calls: Array<{ cursor?: string; recordId?: string }> = [];
    manager.setL2Runner(async (_sessionKey, cursor, recordId) => {
      calls.push({ cursor, recordId });
      return {
        latestCursor: "2026-01-01T00:01:00.000Z",
        latestRecordId: "m1",
        hasMore: false,
      };
    });
    manager.start();
    const state = (manager as any).getOrCreateState("s2");
    state.last_extraction_updated_time = "2026-01-01T00:05:00.000Z";
    state.last_extraction_record_id = "m5";
    (manager as any).enqueueL2("s2", "test");
    await waitFor(() => calls.length >= 1);
    expect(calls[0]).toEqual({
      cursor: "2026-01-01T00:05:00.000Z",
      recordId: "m5",
    });
    expect(state.last_extraction_updated_time).toBe("2026-01-01T00:05:00.000Z");
    expect(state.last_extraction_record_id).toBe("m5");
    await manager.destroy();
  });
});
