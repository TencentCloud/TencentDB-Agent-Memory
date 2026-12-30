import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { L1_CONFLICT_DETECTION_TASK_ID, L1_EXTRACTION_TASK_ID } from "../record/l1-task-ids.js";
import { L1ModelMetrics } from "./l1-model-metrics.js";

const request = { taskId: L1_EXTRACTION_TASK_ID, prompt: "private-prompt", instanceId: "private-instance" };

describe("L1 model health", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves errors, tracks sub-second failures across runners and ignores dedup", async () => {
    const metrics = new L1ModelMetrics();
    const error = new Error("403 private-error");
    const failing = metrics.observe({ run: async () => {
      vi.advanceTimersByTime(199);
      throw error;
    } });
    const recovered = metrics.observe({ run: async () => "[]" });
    await expect(failing.run(request)).rejects.toBe(error);
    await recovered.run({ ...request, taskId: L1_CONFLICT_DETECTION_TASK_ID });
    await expect(failing.run(request)).rejects.toBe(error);
    const failed = metrics.getMetrics();
    expect(failed).toEqual({
      successfulCalls: 0, failedCalls: 2, fastFailures: 2, consecutiveFastFailures: 2,
      lastDurationMs: 199, lastFailureAtMs: Date.now(), lastSuccessAtMs: null,
    });
    await expect(recovered.run(request)).resolves.toBe("[]");
    expect(metrics.getMetrics()).toMatchObject({
      successfulCalls: 1, failedCalls: 2, fastFailures: 2, consecutiveFastFailures: 0,
      lastSuccessAtMs: Date.now(),
    });
    expect(failed.consecutiveFastFailures).toBe(2);
  });

  it("ends the fast-failure streak at one second and isolates separate cores", async () => {
    const metrics = new L1ModelMetrics();
    for (const ms of [999, 1000]) {
      const runner = metrics.observe({ run: async () => {
        vi.advanceTimersByTime(ms);
        throw new Error("timeout");
      } });
      await expect(runner.run(request)).rejects.toThrow("timeout");
    }
    expect(metrics.getMetrics()).toMatchObject({
      failedCalls: 2, fastFailures: 1, consecutiveFastFailures: 0, lastDurationMs: 1000,
    });
    expect(new L1ModelMetrics().getMetrics()).toMatchObject({ failedCalls: 0, lastDurationMs: null });
  });
});
