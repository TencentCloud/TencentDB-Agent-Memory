import { expect, it } from "vitest";
import { L1_EXTRACTION_TASK_ID } from "../core/record/l1-task-ids.js";
import { L1ModelMetrics } from "../core/report/l1-model-metrics.js";
import { buildHealthResponse } from "./health.js";

const sources = {
  version: "test",
  startTime: Date.now(),
  vectorStore: { isFtsAvailable: () => true },
  hasEmbeddingService: false,
  stateBackendConnected: false,
  timerScanner: null,
  pipelineWorker: { getMetrics: () => ({ tasksCompleted: 42 }) },
  skillWorkerPool: null,
  l1Model: null,
};

it("distinguishes model failures, pipeline jobs and Skill progress on public /health", async () => {
  const l1Model = new L1ModelMetrics();
  const runner = l1Model.observe({ run: async () => { throw new Error("private-error"); } });
  await expect(runner.run({ taskId: L1_EXTRACTION_TASK_ID, prompt: "private-prompt" })).rejects.toThrow();

  const initial = buildHealthResponse({ ...sources, l1Model });
  expect(initial.services?.skillWorkerPool).toBeNull();
  const metrics = {
    running: true, workerErrors: 0, lockContentions: 7, tasksCompleted: 0,
    transientRetries: 3, permanentFailures: 0, tasksDeadLettered: 0, deadLetterWriteFailures: 0,
    consecutiveFailures: 3, lastFailureAtMs: 1234, lastSuccessAtMs: null,
  };
  const result = buildHealthResponse({
    ...sources, l1Model, skillWorkerPool: { getMetrics: () => metrics },
  });
  expect(result.status).toBe("ok");
  expect(result.stores).toEqual({ vectorStore: true, embeddingService: false, ftsAvailable: true });
  expect(result.services?.pipelineWorker).toEqual({ tasksCompleted: 42 });
  expect(result.services?.l1Model?.failedCalls).toBe(1);
  expect(JSON.stringify(result)).not.toContain("private-");
  expect(result.services?.skillWorkerPool).toEqual(metrics);
});

it("keeps the degraded status and null metrics when services are unavailable", () => {
  const result = buildHealthResponse({ ...sources, vectorStore: undefined, pipelineWorker: null });
  expect(result.status).toBe("degraded");
  expect(result.stores).toEqual({ vectorStore: false, embeddingService: false, ftsAvailable: false });
  expect(result.services).toEqual({
    timerScanner: null, pipelineWorker: null, l1Model: null, skillWorkerPool: null, stateBackend: "none",
  });
});
