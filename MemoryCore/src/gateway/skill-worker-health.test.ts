import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { L1ModelMetrics } from "../core/report/l1-model-metrics.js";
import { TdaiGateway } from "./server.js";
import type { HealthResponse } from "./types.js";

vi.mock("../core/report/file-logger.js", () => ({ FileLogger: class { write() {} } }));

it("distinguishes model failures, pipeline jobs and Skill progress on public /health", async () => {
  // Exercise the HTTP router without starting a database, timers or model clients.
  const l1ModelMetrics = new L1ModelMetrics();
  const runner = l1ModelMetrics.observe({ run: async () => { throw new Error("private-error"); } });
  await expect(runner.run({ taskId: "l1-extraction", prompt: "private-prompt" })).rejects.toThrow();
  const gateway = Object.create(TdaiGateway.prototype) as {
    handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
    skillWorkerPool: { getMetrics(): object } | null;
  };
  Object.assign(gateway, {
    config: { server: { apiKey: "required-for-business-routes" }, offload: {} },
    core: {
      l1ModelMetrics,
      getVectorStore: () => ({ isFtsAvailable: () => true, isDegraded: () => false }),
      getEmbeddingService: () => undefined,
    },
    startTime: Date.now(),
    pipelineWorker: { getMetrics: () => ({ tasksCompleted: 42 }) },
    skillWorkerPool: null,
  });

  const server = createServer((req, res) => { void gateway.handleRequest(req, res); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    async function health() {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.status).toBe(200);
      return await response.json() as HealthResponse;
    }

    expect((await health()).services?.skillWorkerPool).toBeNull();
    const metrics = { running: true, tasksCompleted: 0, lockContentions: 7, transientRetries: 3 };
    gateway.skillWorkerPool = { getMetrics: () => metrics };
    const result = await health();
    expect(result.status).toBe("ok");
    expect(result.services?.pipelineWorker).toEqual({ tasksCompleted: 42 });
    expect(result.services?.l1Model?.failedCalls).toBe(1);
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(result.services?.skillWorkerPool).toEqual(metrics);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
