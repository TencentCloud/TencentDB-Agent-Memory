import { L1_EXTRACTION_TASK_ID } from "../record/l1-task-ids.js";
import type { LLMRunner } from "../types.js";

/** Count L1 model calls separately from pipeline jobs and stored memories. */
export class L1ModelMetrics {
  private readonly counters = {
    successfulCalls: 0,
    failedCalls: 0,
    fastFailures: 0,
    consecutiveFastFailures: 0,
    lastDurationMs: null as number | null,
    lastFailureAtMs: null as number | null,
    lastSuccessAtMs: null as number | null,
  };

  getMetrics() {
    return { ...this.counters };
  }

  // The same runner is used for dedup. Only observe extraction, before the
  // extractor can turn a thrown model error into an empty result.
  observe(runner: LLMRunner): LLMRunner {
    return {
      run: async (params) => {
        if (params.taskId !== L1_EXTRACTION_TASK_ID) return runner.run(params);
        const start = performance.now();
        let succeeded = false;
        try {
          const text = await runner.run(params);
          succeeded = true;
          return text;
        } finally {
          const duration = Math.floor(performance.now() - start);
          const metrics = this.counters;
          metrics.lastDurationMs = duration;
          if (succeeded) {
            metrics.successfulCalls++;
            metrics.lastSuccessAtMs = Date.now();
          } else {
            metrics.failedCalls++;
            metrics.lastFailureAtMs = Date.now();
          }
          if (!succeeded && duration < 1000) {
            metrics.fastFailures++;
            metrics.consecutiveFastFailures++;
          } else {
            metrics.consecutiveFastFailures = 0;
          }
        }
      },
    };
  }
}
