import { describe, expect, it } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { PipelineWorker } from "./pipeline-worker.js";
import type { TaskPayload } from "../core/state/types.js";

const quietLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeWorker(backend: LocalStateBackend): PipelineWorker {
  return new PipelineWorker(backend, {} as any, {
    workerId: "test-worker",
    concurrency: 1,
    pollIntervalMs: 1000,
  }, quietLogger);
}

describe("PipelineWorker L2 cascade with composite cursor", () => {
  it("stores cursor+recordId, enqueues L3 and a hasMore continuation", async () => {
    const backend = new LocalStateBackend();
    const worker = makeWorker(backend);
    const sessionKey = "profile:team:teamA|agent:agentA|session:s1";
    const task = {
      id: "L2-t1",
      type: "L2",
      instanceId: "inst",
      sessionId: sessionKey,
      teamId: "teamA",
      agentId: "agentA",
      priority: 1,
      createdAt: Date.now(),
      data: { instanceId: "inst", teamId: "teamA", agentId: "agentA" },
      _l2LatestCursor: "2026-01-01T00:05:00.000Z",
      _l2LatestRecordId: "m5",
      _l2NextCursor: "2026-01-01T00:05:00.000Z",
      _l2NextRecordId: "m5",
      _l2HasMore: true,
    } as TaskPayload & Record<string, unknown>;
    await (worker as any).cascadeSchedule(task);

    const state = await backend.getSessionState("inst", sessionKey, "teamA", "agentA");
    expect(state?.last_extraction_updated_time).toBe("2026-01-01T00:05:00.000Z");
    expect(state?.last_extraction_record_id).toBe("m5");
    const queued = await backend.listQueuedTasks!();
    expect(queued.some((t) => t.type === "L3" && t.id === "L3-L2-t1")).toBe(true);
    const continuation = queued.find((t) => t.type === "L2");
    expect(continuation).toBeDefined();
    expect(continuation!.id).toContain("2026-01-01T00:05:00.000Z-m5");
  });

  it("does not regress the record id from a stale task on the same timestamp", async () => {
    const backend = new LocalStateBackend();
    const worker = makeWorker(backend);
    const sessionKey = "s1";
    await backend.updateSessionState("inst", sessionKey, {
      last_extraction_updated_time: "2026-01-01T00:05:00.000Z",
      last_extraction_record_id: "m9",
    }, "default", "default");
    const task = {
      id: "L2-t2",
      type: "L2",
      instanceId: "inst",
      sessionId: sessionKey,
      teamId: "default",
      agentId: "default",
      priority: 1,
      createdAt: Date.now(),
      data: { instanceId: "inst", teamId: "default", agentId: "default" },
      _l2LatestCursor: "2026-01-01T00:05:00.000Z",
      _l2LatestRecordId: "m1",
      _l2HasMore: false,
    } as TaskPayload & Record<string, unknown>;
    await (worker as any).cascadeSchedule(task);
    const state = await backend.getSessionState("inst", sessionKey, "default", "default");
    expect(state?.last_extraction_updated_time).toBe("2026-01-01T00:05:00.000Z");
    expect(state?.last_extraction_record_id).toBe("m9");
  });
});
