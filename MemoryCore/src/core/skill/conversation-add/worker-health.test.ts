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

describe("Skill worker pool health", () => {
  let dir: string;
  let pool: SkillWorkerPool;

  async function setup(count = 1, concurrency = 1) {
    dir = mkdtempSync(join(tmpdir(), "tdai-worker-health-"));
    const buffer = new SkillBufferStorage({ storage: new StorageAdapter(new LocalStorageBackend(dir)) });
    const queue = new LocalSkillAgentTaskQueue();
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
      brpopBlockMs: 5, lockContentionSleepMs: 5, lockContentionSleepJitterMs: 0,
      failureRequeueSleepMs: 5, suppressAgentTtlMs: 5,
      logger: { info() {}, warn() {}, error() {} },
      resolveBuffer: async () => buffer,
      resolveExtractor: async () => ({ extract }),
      resolveSink: async () => ({ async applyCandidates() {} }),
    });
    return { buffer, queue, extract, tasks };
  }

  afterEach(async () => {
    await pool?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("distinguishes waiting for an extract lock from failed task attempts", async () => {
    const { queue, extract, buffer } = await setup(1, 2);
    const held = await queue.acquireExtractLock(agent, 60_000);
    pool.start();
    await vi.waitFor(() => expect(pool.getMetrics().lockContentions).toBeGreaterThanOrEqual(2));
    const waiting = pool.getMetrics();
    expect(waiting).toMatchObject({
      running: true, tasksCompleted: 0, transientRetries: 0, permanentFailures: 0,
      consecutiveFailures: 0, tasksDeadLettered: 0, lastSuccessAtMs: null, lastFailureAtMs: null,
    });
    expect(extract).not.toHaveBeenCalled();
    expect((await buffer.readTasks(agent)).tasks[0].retry_count).toBeUndefined();

    await queue.releaseExtractLock(held!);
    await vi.waitFor(() => expect(pool.getMetrics().tasksCompleted).toBe(1));
    expect(extract).toHaveBeenCalledTimes(1);
    expect(waiting.tasksCompleted).toBe(0);
    expect(JSON.stringify(pool.getMetrics())).not.toContain("private-");
  });

  it("tracks transient failures across one-shot workers and clears the streak on recovery", async () => {
    const { buffer, extract } = await setup();
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    for (let i = 0; i < 3; i++) extract.mockRejectedValueOnce(new Error("403 private-error"));
    extract.mockImplementationOnce(async () => {
      await blocked;
      return { candidates: [] };
    });
    pool.start();
    try {
      await vi.waitFor(() => expect(extract).toHaveBeenCalledTimes(4));
      expect(pool.getMetrics()).toMatchObject({
        transientRetries: 3, consecutiveFailures: 3, tasksCompleted: 0, tasksDeadLettered: 0,
        lastSuccessAtMs: null, lastFailureAtMs: expect.any(Number),
      });
      expect(JSON.stringify(pool.getMetrics())).not.toContain("private-");
      expect((await buffer.readTasks(agent)).tasks[0].retry_count).toBeUndefined();
    } finally {
      resume();
    }
    await vi.waitFor(() => expect(pool.getMetrics().tasksCompleted).toBe(1));
    expect(pool.getMetrics()).toMatchObject({
      transientRetries: 3, consecutiveFailures: 0, lastSuccessAtMs: expect.any(Number),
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
    const { buffer } = await setup();
    const writes = vi.spyOn(buffer, "writeTasks").mockRejectedValue(new Error("disk full"));
    pool.start();
    await vi.waitFor(() => expect(pool.getMetrics().workerErrors).toBeGreaterThan(0));
    expect(pool.getMetrics()).toMatchObject({
      tasksCompleted: 0, lastSuccessAtMs: null, transientRetries: 0, permanentFailures: 0,
    });
    expect((await buffer.readTasks(agent)).tasks).toHaveLength(1);
    writes.mockRestore();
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
