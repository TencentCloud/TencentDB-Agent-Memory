import { afterEach, describe, expect, it, vi } from "vitest";
import { L1ModelMetrics } from "./l1-model-metrics.js";

const request = { taskId: "l1-extraction", prompt: "private-prompt", instanceId: "private-instance" };

describe("L1 model health", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves errors, tracks sub-second failures across runners and ignores dedup", async () => {
    vi.useFakeTimers();
    const metrics = new L1ModelMetrics();
    const error = new Error("403 private-error");
    const failing = metrics.observe({ run: async () => {
      vi.advanceTimersByTime(199);
      throw error;
    } });
    const recovered = metrics.observe({ run: async () => "[]" });
    await expect(failing.run(request)).rejects.toBe(error);
    await recovered.run({ ...request, taskId: "l1-conflict-detection" });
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
    vi.useFakeTimers();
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
