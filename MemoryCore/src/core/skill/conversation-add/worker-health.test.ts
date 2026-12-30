import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StorageAdapter } from "../../storage/adapter.js";
import { LocalStorageBackend } from "../../storage/local-backend.js";
import type { ISkillExtractor } from "../queue/types.js";
import { LocalSkillAgentTaskQueue } from "./agent-task-queue.js";
import { SkillBufferStorage } from "./buffer-storage.js";
import { SkillWorkerPool } from "./worker-pool.js";

vi.mock("../../report/obs-logger.js", () => ({ obsLogger: { info() {}, warn() {} } }));
vi.mock("../../report/trace.js", () => ({ trace: { report() {} } }));

const agent = {
  instance_id: "private-instance", space_id: "private-space", team_id: "private-team",
  user_id: "private-user", agent_id: "private-agent",
};
const session = { ...agent, session_id: "private-session" };

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Let each loop take one turn, then hold its next peek until the test releases it.
function pauseAfterFirstRound(queue: LocalSkillAgentTaskQueue, concurrency = 1) {
  const paused = signal();
  const resume = signal();
  const peek = queue.peekAgent.bind(queue);
  let waiting = 0;
  const gate = vi.spyOn(queue, "peekAgent").mockImplementation(async () => {
    if (++waiting === concurrency) paused.resolve();
    await resume.promise;
    return null;
  });
  for (let i = 0; i < concurrency; i++) gate.mockImplementationOnce(peek);
  return {
    paused: paused.promise,
    resume() {
      gate.mockRestore();
      resume.resolve();
    },
  };
}

describe("Skill worker pool health", () => {
  let dir: string;
  let pool: SkillWorkerPool;

  async function setup(count = 1, concurrency = 1) {
    dir = mkdtempSync(join(tmpdir(), "tdai-worker-health-"));
    const buffer = new SkillBufferStorage({ storage: new StorageAdapter(new LocalStorageBackend(dir)) });
    const queue = new LocalSkillAgentTaskQueue();
    const resolveBuffer = vi.fn(async () => buffer);
    const extract = vi.fn<ISkillExtractor["extract"]>().mockResolvedValue({ candidates: [] });
    const tasks = Array.from({ length: count }, (_, i) => ({
      ...session, task_id: `private-task-${i}`, archive_key: buffer.archiveKey(session, i),
      archived_at_ms: i, enqueued_at_ms: i,
    }));
    for (const task of tasks) {
      await buffer.writeArchive(session, task.archived_at_ms, { messages: [{ role: "user", content: "private-text" }] });
    }
    await buffer.writeTasks(agent, { ...agent, tasks, updated_at_ms: 0 });
    await queue.enqueueAgent(agent);
    pool = new SkillWorkerPool({
      queue, concurrency, tasksPerRound: count, permanentMaxRetries: 2,
      brpopBlockMs: 5, lockContentionSleepMs: 0, lockContentionSleepJitterMs: 0,
      failureRequeueSleepMs: 0, suppressAgentTtlMs: 0,
      logger: { info() {}, warn() {}, error() {} },
      resolveBuffer,
      resolveExtractor: async () => ({ extract }),
      resolveSink: async () => ({ async applyCandidates() {} }),
    });
    return { buffer, queue, extract, tasks, resolveBuffer };
  }

  afterEach(async () => {
    await pool?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("distinguishes waiting for an extract lock from failed task attempts", async () => {
    const concurrency = 2;
    const { queue, extract, buffer } = await setup(1, concurrency);
    const held = await queue.acquireExtractLock(agent, 60_000);
    expect(held).not.toBeNull();
    const gate = pauseAfterFirstRound(queue, concurrency);
    pool.start();
    let waiting: ReturnType<SkillWorkerPool["getMetrics"]>;
    try {
      await gate.paused;
      waiting = pool.getMetrics();
      expect(waiting).toMatchObject({
        running: true, lockContentions: concurrency, tasksCompleted: 0, transientRetries: 0,
        permanentFailures: 0, consecutiveFailures: 0, tasksDeadLettered: 0,
        lastSuccessAtMs: null, lastFailureAtMs: null,
      });
      expect(extract).not.toHaveBeenCalled();
      expect((await buffer.readTasks(agent)).tasks[0].retry_count).toBeUndefined();
      await queue.releaseExtractLock(held!);
    } finally {
      gate.resume();
    }
    await vi.waitFor(() => expect(pool.getMetrics().tasksCompleted).toBe(1));
    expect(extract).toHaveBeenCalledTimes(1);
    expect(waiting.tasksCompleted).toBe(0);
    expect(JSON.stringify(pool.getMetrics())).not.toContain("private-");
  });

  it("counts an agent resolver error before any task attempt", async () => {
    const { queue, extract, resolveBuffer } = await setup();
    resolveBuffer.mockRejectedValueOnce(new Error("buffer unavailable"));
    const gate = pauseAfterFirstRound(queue);
    pool.start();
    try {
      await gate.paused;
      expect(pool.getMetrics()).toMatchObject({
        workerErrors: 1, transientRetries: 0, permanentFailures: 0, tasksCompleted: 0,
      });
      expect(extract).not.toHaveBeenCalled();
    } finally {
      gate.resume();
    }
    await vi.waitFor(() => expect(pool.getMetrics().tasksCompleted).toBe(1));
  });

  it("tracks transient failures across one-shot workers and clears the streak on recovery", async () => {
    const { buffer, extract } = await setup();
    const retry = signal();
    const resume = signal();
    for (let i = 0; i < 3; i++) extract.mockRejectedValueOnce(new Error("403 private-error"));
    extract.mockImplementationOnce(async () => {
      retry.resolve();
      await resume.promise;
      return { candidates: [] };
    });
    pool.start();
    try {
      await retry.promise;
      expect(extract).toHaveBeenCalledTimes(4);
      expect(pool.getMetrics()).toMatchObject({
        transientRetries: 3, consecutiveFailures: 3, tasksCompleted: 0, tasksDeadLettered: 0,
        lastSuccessAtMs: null, lastFailureAtMs: expect.any(Number),
      });
      expect(JSON.stringify(pool.getMetrics())).not.toContain("private-");
      expect((await buffer.readTasks(agent)).tasks[0].retry_count).toBeUndefined();
    } finally {
      resume.resolve();
    }
    await vi.waitFor(() => expect(pool.getMetrics().tasksCompleted).toBe(1));
    expect(pool.getMetrics()).toMatchObject({
      workerErrors: 0, transientRetries: 3, consecutiveFailures: 0, lastSuccessAtMs: expect.any(Number),
    });
    expect((await buffer.readTasks(agent)).tasks).toHaveLength(0);
  });

  it("counts completed tasks within a round, excluding missing archives and empty peeks", async () => {
    const { buffer, tasks, extract, queue } = await setup(3);
    tasks[1].archive_key = buffer.archiveKey(session, 99);
    await buffer.writeTasks(agent, { ...agent, tasks, updated_at_ms: 1 });
    pool.start();
    await vi.waitFor(() => expect(queue._snapshot().list).toHaveLength(0));
    expect(extract).toHaveBeenCalledTimes(2);
    expect(pool.getMetrics()).toMatchObject({ tasksCompleted: 2, consecutiveFailures: 0 });
  });

  it("does not report completion until removal of the task has been persisted", async () => {
    const { buffer, queue } = await setup();
    vi.spyOn(buffer, "writeTasks").mockRejectedValueOnce(new Error("disk full"));
    const gate = pauseAfterFirstRound(queue);
    pool.start();
    try {
      await gate.paused;
      expect(pool.getMetrics()).toMatchObject({
        workerErrors: 1, tasksCompleted: 0, lastSuccessAtMs: null, transientRetries: 0, permanentFailures: 0,
      });
      expect((await buffer.readTasks(agent)).tasks).toHaveLength(1);
    } finally {
      gate.resume();
    }
    await vi.waitFor(() => expect(pool.getMetrics().tasksCompleted).toBe(1));
    await pool.stop();
    expect(pool.getMetrics().running).toBe(false);
  });

  it.each([false, true])("reports the actual dead-letter write outcome (failure=%s)", async (fail) => {
    const { buffer, extract, queue } = await setup();
    extract.mockRejectedValue(new Error("HTTP 422"));
    if (fail) vi.spyOn(buffer, "appendDlq").mockRejectedValue(new Error("disk full"));
    pool.start();
    await vi.waitFor(() => expect(queue._snapshot().list).toHaveLength(0));
    expect((await buffer.readDlq(agent)).tasks).toHaveLength(fail ? 0 : 1);
    expect(pool.getMetrics()).toMatchObject({
      permanentFailures: 2, consecutiveFailures: 2, transientRetries: 0, tasksCompleted: 0,
      tasksDeadLettered: fail ? 0 : 1, deadLetterWriteFailures: fail ? 1 : 0,
    });
  });
});
