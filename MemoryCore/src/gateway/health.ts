import type { HealthResponse } from "./types.js";

type Services = NonNullable<HealthResponse["services"]>;
type MetricSource<T = unknown> = { getMetrics(): T } | null;

interface HealthSources {
  version: string;
  startTime: number;
  vectorStore: { isFtsAvailable(): boolean } | undefined;
  hasEmbeddingService: boolean;
  timerScanner: MetricSource;
  pipelineWorker: MetricSource;
  l1Model: MetricSource<Services["l1Model"]>;
  skillWorkerPool: MetricSource<Services["skillWorkerPool"]>;
  stateBackendConnected: boolean;
}

/** Public probe: expose metric snapshots, never the underlying services. */
export function buildHealthResponse(sources: HealthSources): HealthResponse {
  const { vectorStore } = sources;
  return {
    status: vectorStore ? "ok" : "degraded",
    version: sources.version,
    uptime: Math.floor((Date.now() - sources.startTime) / 1000),
    stores: {
      vectorStore: !!vectorStore,
      embeddingService: sources.hasEmbeddingService,
      // FTS5 is unavailable on some Node builds. Recall then uses embeddings only.
      ftsAvailable: vectorStore?.isFtsAvailable() ?? false,
    },
    services: {
      timerScanner: sources.timerScanner?.getMetrics() ?? null,
      pipelineWorker: sources.pipelineWorker?.getMetrics() ?? null,
      l1Model: sources.l1Model?.getMetrics() ?? null,
      skillWorkerPool: sources.skillWorkerPool?.getMetrics() ?? null,
      stateBackend: sources.stateBackendConnected ? "connected" : "none",
    },
  };
}
