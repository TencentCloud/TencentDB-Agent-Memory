/**
 * Concurrency, graceful-shutdown, AbortSignal propagation, and parked-retry
 * handoff regression tests for `PipelineWorker` + `TracedTaskExecutor`.
 *
 * Uses real `LocalStateBackend`, real `PipelineWorker`, and real
 * `TracedTaskExecutor` (no backend/queue mocks) so PEL ownership, lock renewal,
 * parked retry scheduling, and graceful stop interactions match production.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalStateBackend } from "../core/state/local-backend.js";
import type { TaskPayload } from "../core/state/types.js";
import { TracedTaskExecutor } from "../core/report/traced-task-executor.js";
import { PipelineWorker, type TaskExecutor } from "./pipeline-worker.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeTask(overrides: Partial<TaskPayload> & { id: string; type: TaskPayload["type"] }): TaskPayload {
  return {
    instanceId: "inst-1",
    sessionId: "sess-1",
    teamId: "team-1",
    agentId: "agt-1",
    priority: 0,
    data: { teamId: "team-1", agentId: "agt-1" },
    createdAt: Date.now(),
    ...overrides,
  };
}

function silentLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("PipelineWorker + TracedTaskExecutor reliability", () => {
  const activeWorkers: PipelineWorker[] = [];
  const activeBackends: LocalStateBackend[] = [];
  const pendingReleases: Array<() => void> = [];

  function track(backend: LocalStateBackend, worker?: PipelineWorker) {
    activeBackends.push(backend);
    if (worker) activeWorkers.push(worker);
  }

  function trackGate(gate: ReturnType<typeof deferred>) {
    pendingReleases.push(() => gate.resolve());
    return gate;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (pendingReleases.length > 0) {
      pendingReleases.pop()!();
    }
    while (activeWorkers.length > 0) {
      const w = activeWorkers.pop()!;
      try { await w.stop(); } catch { /* ignore */ }
    }
    while (activeBackends.length > 0) {
      const b = activeBackends.pop()!;
      try { await b.destroy(); } catch { /* ignore */ }
    }
  });

  it("completes cascade and ACKs an in-flight locked L1 task during graceful stop()", async () => {
    const backend = new LocalStateBackend();
    const entered = deferred();
    const release = deferred();
    const onL1Complete = vi.fn().mockResolvedValue(undefined);

    const executor: TaskExecutor = {
      executeL1: async () => {
        entered.resolve();
        await release.promise;
      },
      executeL2: vi.fn().mockResolvedValue(undefined),
      executeL3: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      {
        workerId: "w-stop-1",
        concurrency: 2,
        pollIntervalMs: 15,
        lockTtlMs: 2000,
        lockRenewIntervalMs: 500,
        pendingStaleMs: 5000,
        pendingRecoveryIntervalMs: 60_000,
        onL1Complete,
      },
      silentLogger(),
    );
    track(backend, worker);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "l1-stop-1", type: "L1" }));
    await entered.promise;

    const stopping = worker.stop();
    release.resolve();
    await stopping;

    const metrics = worker.getMetrics();
    expect(onL1Complete).toHaveBeenCalledTimes(1);
    expect(onL1Complete).toHaveBeenCalledWith("sess-1", "inst-1", "team-1", "agt-1");
    expect(metrics.tasksCompleted).toBe(1);
    expect(metrics.taskOwnershipLost).toBe(0);
    expect(metrics.claimRefreshFailed).toBe(0);
    // Task must have been ACKed rather than stranded in PEL.
    expect(await backend.claimStaleTasks("w-other", 0, 10)).toEqual([]);
  });

  it("keeps renewing locked task claim across heartbeat ticks during graceful stop() and cascades L2 -> L3", async () => {
    const backend = new LocalStateBackend();
    const entered = deferred();
    const release = deferred();
    let capturedSignal: AbortSignal | undefined;
    const onL2Complete = vi.fn().mockResolvedValue(undefined);

    const executor: TaskExecutor = {
      executeL1: vi.fn().mockResolvedValue(undefined),
      executeL2: async (_task, signal) => {
        capturedSignal = signal;
        entered.resolve();
        await release.promise;
      },
      executeL3: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      {
        workerId: "w-stop-hb",
        concurrency: 2,
        pollIntervalMs: 15,
        lockTtlMs: 300,
        lockRenewIntervalMs: 25,
        pendingStaleMs: 600,
        pendingRecoveryIntervalMs: 60_000,
        onL2Complete,
      },
      silentLogger(),
    );
    track(backend, worker);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "l2-stop-hb", type: "L2", priority: 1 }));
    await entered.promise;

    const stopping = worker.stop();
    // Wait long enough for at least 2 renewTimer ticks to fire while stopping.
    await new Promise((r) => setTimeout(r, 80));
    expect(capturedSignal?.aborted).toBe(false);

    release.resolve();
    await stopping;

    const metrics = worker.getMetrics();
    expect(metrics.tasksCompleted).toBe(1);
    expect(metrics.executionAborted).toBe(0);
    expect(metrics.claimRefreshFailed).toBe(0);
    expect(metrics.taskOwnershipLost).toBe(0);
    expect(onL2Complete).toHaveBeenCalledTimes(1);

    const queued = await backend.listQueuedTasks();
    expect(queued.some((t) => t.type === "L3" && t.id === "L3-l2-stop-hb")).toBe(true);
    expect(await backend.claimStaleTasks("w-other", 0, 10)).toEqual([]);
  });

  it("still rejects cascade and ACK during stop() when another worker genuinely stole PEL ownership", async () => {
    const backend = new LocalStateBackend();
    const entered = deferred();
    const release = deferred();
    const onL1Complete = vi.fn().mockResolvedValue(undefined);

    const executor: TaskExecutor = {
      executeL1: async () => {
        entered.resolve();
        await release.promise;
      },
      executeL2: vi.fn().mockResolvedValue(undefined),
      executeL3: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      {
        workerId: "w-stolen",
        concurrency: 2,
        pollIntervalMs: 15,
        lockTtlMs: 2000,
        lockRenewIntervalMs: 500,
        pendingStaleMs: 5000,
        pendingRecoveryIntervalMs: 60_000,
        onL1Complete,
      },
      silentLogger(),
    );
    track(backend, worker);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "l1-stolen", type: "L1" }));
    await entered.promise;

    // Simulate another worker taking over the PEL claim before stop().
    const stolen = await backend.claimStaleTasks("w-thief", 0, 10);
    expect(stolen).toHaveLength(1);

    const stopping = worker.stop();
    release.resolve();
    await stopping;

    const metrics = worker.getMetrics();
    expect(onL1Complete).not.toHaveBeenCalled();
    expect(metrics.tasksCompleted).toBe(0);
    expect(metrics.taskOwnershipLost).toBeGreaterThanOrEqual(1);
  });

  it("wakes retry backoff sleep immediately on stop() and makes the failed task reclaimable without re-enqueueing", async () => {
    const backend = new LocalStateBackend();
    const failed = deferred();

    const executor: TaskExecutor = {
      executeL1: async () => {
        failed.resolve();
        throw new Error("transient llm 503");
      },
      executeL2: vi.fn().mockResolvedValue(undefined),
      executeL3: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      {
        workerId: "w-retry-stop",
        concurrency: 1,
        pollIntervalMs: 15,
        lockTtlMs: 300,
        lockRenewIntervalMs: 50,
        pendingStaleMs: 500,
        pendingRecoveryIntervalMs: 60_000,
        maxRetries: 2,
        retryBaseDelayMs: 10_000,
      },
      silentLogger(),
    );
    track(backend, worker);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "l1-retry-stop", type: "L1" }));
    await failed.promise;
    await waitFor(() => worker.getMetrics().tasksFailed === 1);

    const t0 = Date.now();
    await worker.stop();
    const elapsedMs = Date.now() - t0;

    // Must NOT block stop() for the 10s retry backoff delay.
    expect(elapsedMs).toBeLessThan(1500);
    expect(worker.getMetrics().tasksRetried).toBe(0);

    // The un-ACKed failed task must be immediately reclaimable by another worker.
    const reclaimed = await backend.claimStaleTasks("w-next", 500, 10);
    expect(reclaimed.map((t) => t.id)).toEqual(["l1-retry-stop"]);
  });

  it("forwards AbortSignal through TracedTaskExecutor for L1/L2/L3/flush and aborts on real lock loss", async () => {
    const signals: Record<string, AbortSignal | undefined> = {};
    const inner: TaskExecutor = {
      executeL1: vi.fn(async (_t, s) => { signals.L1 = s; }),
      executeL2: vi.fn(async (_t, s) => { signals.L2 = s; }),
      executeL3: vi.fn(async (_t, s) => { signals.L3 = s; }),
      executeFlush: vi.fn(async (_t, s) => { signals.flush = s; }),
    };
    const traced = new TracedTaskExecutor(inner);
    const ac = new AbortController();

    await traced.executeL1(makeTask({ id: "t-l1", type: "L1" }), ac.signal);
    await traced.executeL2(makeTask({ id: "t-l2", type: "L2" }), ac.signal);
    await traced.executeL3(makeTask({ id: "t-l3", type: "L3" }), ac.signal);
    await traced.executeFlush!(makeTask({ id: "t-fl", type: "flush" }), ac.signal);

    expect(signals.L1).toBe(ac.signal);
    expect(signals.L2).toBe(ac.signal);
    expect(signals.L3).toBe(ac.signal);
    expect(signals.flush).toBe(ac.signal);

    // Fallback path when inner.executeFlush is undefined must also forward signal to executeL1.
    let fallbackSignal: AbortSignal | undefined;
    const tracedNoFlush = new TracedTaskExecutor({
      executeL1: async (_t, s) => { fallbackSignal = s; },
      executeL2: async () => {},
      executeL3: async () => {},
    });
    await tracedNoFlush.executeFlush!(makeTask({ id: "t-fl2", type: "flush" }), ac.signal);
    expect(fallbackSignal).toBe(ac.signal);

    // End-to-end: PipelineWorker -> TracedTaskExecutor -> inner abort on real lock theft.
    const backend = new LocalStateBackend();
    const entered = deferred();
    const aborted = deferred();
    const onL1Complete = vi.fn().mockResolvedValue(undefined);
    let liveSignal: AbortSignal | undefined;

    const e2eTraced = new TracedTaskExecutor({
      executeL1: async (_t, s) => {
        liveSignal = s;
        entered.resolve();
        await new Promise<void>((resolve) => {
          if (s?.aborted) {
            aborted.resolve();
            resolve();
            return;
          }
          s?.addEventListener("abort", () => {
            aborted.resolve();
            resolve();
          }, { once: true });
          // Safety cap so Red run fails cleanly rather than hanging 120s.
          setTimeout(resolve, 250);
        });
      },
      executeL2: async () => {},
      executeL3: async () => {},
    });

    const worker = new PipelineWorker(
      backend,
      e2eTraced,
      {
        workerId: "w-abort-e2e",
        concurrency: 1,
        pollIntervalMs: 15,
        lockTtlMs: 200,
        lockRenewIntervalMs: 25,
        pendingStaleMs: 500,
        pendingRecoveryIntervalMs: 60_000,
        onL1Complete,
      },
      silentLogger(),
    );
    track(backend, worker);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "l1-abort", type: "L1" }));
    await entered.promise;

    // Steal the distributed lock so renewLock fails on the next tick.
    const lockKey = "pipeline:{inst-1:team-1:agt-1}:s:sess-1";
    await backend.releaseLock(lockKey, "w-abort-e2e");
    expect(await backend.acquireLock(lockKey, "w-stealer", 5000)).toBe(true);

    await waitFor(() => worker.getMetrics().lockRenewFailed >= 1);
    await waitFor(() => liveSignal?.aborted === true, 500);
    expect(liveSignal?.aborted).toBe(true);
    expect(worker.getMetrics().executionAborted).toBe(1);

    await worker.stop();
    expect(onL1Complete).not.toHaveBeenCalled();
    expect(worker.getMetrics().tasksCompleted).toBe(0);
  });

  it("does not let running resumed parked tasks starve other tenants' parked scopes, while keeping same-scope FIFO and stop() drain", async () => {
    const backend = new LocalStateBackend();
    const gates: Record<string, ReturnType<typeof deferred>> = {
      "s1-first": trackGate(deferred()),
      "s1-second": trackGate(deferred()),
      "s2": trackGate(deferred()),
      "s3": trackGate(deferred()),
    };
    const started: string[] = [];
    const finished: string[] = [];

    const executor: TaskExecutor = {
      executeL1: async (task) => {
        started.push(task.id);
        await gates[task.id]!.promise;
        finished.push(task.id);
      },
      executeL2: vi.fn().mockResolvedValue(undefined),
      executeL3: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      {
        workerId: "w-parked-handoff",
        concurrency: 6,
        lockRetryConcurrency: 2,
        lockRetryDelaysMs: [15],
        lockRetryJitterRatio: 0,
        pollIntervalMs: 10,
        lockTtlMs: 2000,
        lockRenewIntervalMs: 500,
        pendingStaleMs: 5000,
        pendingRecoveryIntervalMs: 60_000,
      },
      silentLogger(),
    );
    track(backend, worker);

    // Hold locks for 3 distinct scopes so all 4 tasks park on lock conflict.
    const lock1 = "pipeline:{inst-1:team-1:agt-1}:s:sess-a";
    const lock2 = "pipeline:{inst-1:team-2:agt-2}:s:sess-b";
    const lock3 = "pipeline:{inst-1:team-3:agt-3}:s:sess-c";
    expect(await backend.acquireLock(lock1, "external-holder", 10_000)).toBe(true);
    expect(await backend.acquireLock(lock2, "external-holder", 10_000)).toBe(true);
    expect(await backend.acquireLock(lock3, "external-holder", 10_000)).toBe(true);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "s1-first", type: "L1", teamId: "team-1", agentId: "agt-1", sessionId: "sess-a" }));
    await backend.enqueueTask(makeTask({ id: "s1-second", type: "L1", teamId: "team-1", agentId: "agt-1", sessionId: "sess-a" }));
    await backend.enqueueTask(makeTask({ id: "s2", type: "L1", teamId: "team-2", agentId: "agt-2", sessionId: "sess-b" }));
    await backend.enqueueTask(makeTask({ id: "s3", type: "L1", teamId: "team-3", agentId: "agt-3", sessionId: "sess-c" }));

    await waitFor(() => worker.getMetrics().tasksParked === 4);

    // Release all 3 external locks simultaneously.
    await backend.releaseLock(lock1, "external-holder");
    await backend.releaseLock(lock2, "external-holder");
    await backend.releaseLock(lock3, "external-holder");

    // Even though lockRetryConcurrency is 2 and s1-first & s2 stay blocked inside
    // executeL1, s3 must NOT be starved because concurrency (6) still has free slots.
    await waitFor(
      () => started.includes("s1-first") && started.includes("s2") && started.includes("s3"),
      800,
    );

    // Same-scope FIFO: s1-second must NOT start until s1-first finishes.
    expect(started).not.toContain("s1-second");

    // Release s1-first → s1-second should now start promptly.
    gates["s1-first"]!.resolve();
    await waitFor(() => started.includes("s1-second"), 800);
    expect(finished).toContain("s1-first");

    // Verify graceful stop() awaits all in-flight handed-off parked executions.
    const stopping = worker.stop();
    gates["s2"]!.resolve();
    gates["s3"]!.resolve();
    gates["s1-second"]!.resolve();
    await stopping;

    expect(worker.getMetrics().tasksCompleted).toBe(4);
    expect(worker.getMetrics().taskOwnershipLost).toBe(0);
    expect(await backend.claimStaleTasks("w-other", 0, 10)).toEqual([]);
  });

  it("bounds detached parked executions by worker concurrency when permitPool is not set", async () => {
    const backend = new LocalStateBackend();
    const gates: Record<string, ReturnType<typeof deferred>> = {
      "cap-1": trackGate(deferred()),
      "cap-2": trackGate(deferred()),
      "cap-3": trackGate(deferred()),
    };
    const started: string[] = [];

    const executor: TaskExecutor = {
      executeL1: async (task) => {
        started.push(task.id);
        await gates[task.id]!.promise;
      },
      executeL2: vi.fn().mockResolvedValue(undefined),
      executeL3: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      {
        workerId: "w-parked-cap",
        concurrency: 2,
        lockRetryConcurrency: 2,
        lockRetryDelaysMs: [15],
        lockRetryJitterRatio: 0,
        pollIntervalMs: 10,
        lockTtlMs: 2000,
        lockRenewIntervalMs: 500,
        pendingStaleMs: 5000,
        pendingRecoveryIntervalMs: 60_000,
      },
      silentLogger(),
    );
    track(backend, worker);

    const lock1 = "pipeline:{inst-1:team-1:agt-1}:s:cap-a";
    const lock2 = "pipeline:{inst-1:team-2:agt-2}:s:cap-b";
    const lock3 = "pipeline:{inst-1:team-3:agt-3}:s:cap-c";
    await backend.acquireLock(lock1, "ext", 10_000);
    await backend.acquireLock(lock2, "ext", 10_000);
    await backend.acquireLock(lock3, "ext", 10_000);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "cap-1", type: "L1", teamId: "team-1", agentId: "agt-1", sessionId: "cap-a" }));
    await backend.enqueueTask(makeTask({ id: "cap-2", type: "L1", teamId: "team-2", agentId: "agt-2", sessionId: "cap-b" }));
    await backend.enqueueTask(makeTask({ id: "cap-3", type: "L1", teamId: "team-3", agentId: "agt-3", sessionId: "cap-c" }));
    await waitFor(() => worker.getMetrics().tasksParked === 3);

    await backend.releaseLock(lock1, "ext");
    await backend.releaseLock(lock2, "ext");
    await backend.releaseLock(lock3, "ext");

    await waitFor(() => started.length === 2, 800);
    // Give the scheduler a couple of retry intervals to verify cap-3 is held back while 2 tasks run.
    await new Promise((r) => setTimeout(r, 60));
    expect(started).toHaveLength(2);

    // Complete one running task → the 3rd parked task must start immediately.
    const firstStarted = started[0]!;
    gates[firstStarted]!.resolve();
    await waitFor(() => started.length === 3, 800);

    for (const gate of Object.values(gates)) gate.resolve();
    await worker.stop();
    expect(worker.getMetrics().tasksCompleted).toBe(3);
  });

  it("wakes lock-free retry backoff immediately on stop() and ages PEL claim for recovery", async () => {
    const backend = new LocalStateBackend();
    const failed = deferred();

    const executor: TaskExecutor = {
      executeL1: vi.fn().mockResolvedValue(undefined),
      executeL2: vi.fn().mockResolvedValue(undefined),
      executeL3: vi.fn().mockResolvedValue(undefined),
      executeOffloadL1: async () => {
        failed.resolve();
        throw new Error("transient offload failure");
      },
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      {
        workerId: "w-lockfree-retry-stop",
        concurrency: 1,
        pollIntervalMs: 15,
        lockTtlMs: 300,
        lockRenewIntervalMs: 50,
        pendingStaleMs: 500,
        pendingRecoveryIntervalMs: 60_000,
        maxRetries: 2,
        retryBaseDelayMs: 10_000,
      },
      silentLogger(),
    );
    track(backend, worker);

    await worker.start();
    await backend.enqueueTask(makeTask({ id: "offload-retry-stop", type: "offload-l1" }));
    await failed.promise;
    await waitFor(() => worker.getMetrics().tasksFailed === 1);

    const t0 = Date.now();
    await worker.stop();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(worker.getMetrics().tasksRetried).toBe(0);

    const reclaimed = await backend.claimStaleTasks("w-next", 500, 10);
    expect(reclaimed.map((t) => t.id)).toEqual(["offload-retry-stop"]);
  });
});
