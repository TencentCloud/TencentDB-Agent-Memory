import { EventEmitter, once } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { StorageAdapter } from "../../storage/adapter.js";
import type { ISkillExtractor } from "../queue/types.js";
import { LocalSkillAgentTaskQueue, type AgentTuple } from "./agent-task-queue.js";
import { SkillBufferStorage } from "./buffer-storage.js";
import { SkillConversationExtractWorker } from "./extract-worker.js";
import { SkillWorkerPool } from "./worker-pool.js";

const AGENT: AgentTuple = {
  instance_id: "i", space_id: "s", team_id: "t", agent_id: "a", user_id: "u",
};

function setup(extractLockTtlMs?: number) {
  const files = new Map<string, Buffer>();
  const storage = new StorageAdapter({
    type: "local",
    async putObject(key, content) {
      files.set(key, typeof content === "string" ? Buffer.from(content) : content);
    },
    async getObject(key) {
      const content = files.get(key);
      return content ? { key, content } : null;
    },
    async exists(key) { return files.has(key); },
    appendObject: vi.fn(), listObjects: vi.fn(), deleteObject: vi.fn(), deleteByPrefix: vi.fn(),
  });
  const bufferFor = (instanceId: string) => new SkillBufferStorage({ storage, subPath: instanceId });
  const buffer = bufferFor(AGENT.instance_id);
  const queue = new LocalSkillAgentTaskQueue();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const extract = vi.fn<ISkillExtractor["extract"]>().mockRejectedValue(new Error("503 temporary"));
  const extractor = { extract };
  const sink = { applyCandidates: vi.fn(async () => {}) };
  const common = {
    queue, logger, extractLockTtlMs, transientLogSampleEvery: 3, failureRequeueSleepMs: 0,
    extractLockRenewIntervalMs: 0, lockContentionSleepMs: 0, lockContentionSleepJitterMs: 0,
  };
  const worker = new SkillConversationExtractWorker({
    ...common, workerId: "single", buffer, extractor, sink, brpopBlockMs: 0,
  });
  const pool = new SkillWorkerPool({
    ...common, concurrency: 2, brpopBlockMs: 10,
    resolveBuffer: async (id) => bufferFor(id),
    resolveExtractor: async () => extractor,
    resolveSink: async () => sink,
  });

  async function enqueue(agent = AGENT, taskId = "a1", ms = 1) {
    const buf = bufferFor(agent.instance_id);
    const session = { ...agent, session_id: "s1" };
    await buf.writeArchive(session, ms, { messages: [{ role: "user", content: "hi" }] });
    const task = {
      ...session, task_id: taskId, archive_key: buf.archiveKey(session, ms),
      archived_at_ms: ms, enqueued_at_ms: ms,
    };
    await buf.writeTasks(agent, { ...agent, updated_at_ms: ms, tasks: [task] });
    await queue.enqueueAgent(agent);
    return task;
  }

  // 显式交替两个 loop 的 workerId，避开调度时序，仍走真实的 peek、锁和单次消费。
  let nextWorker = 0;
  async function consume() {
    const agent = await queue.peekAgent(0);
    if (!agent) throw new Error("missing queued agent");
    return pool["consumeAgent"](agent, `w${nextWorker++ % 2}`);
  }

  return { storage, buffer, queue, logger, extract, enqueue, consume, worker, pool };
}

describe("Skill 抽取临时失败日志采样", () => {
  it.each(["pool", "single"])("%s 连续 6 次 503，只在第 1、3、6 次记录日志", async (mode) => {
    const { buffer, queue, logger, extract, enqueue, consume, worker } = setup();
    const task = await enqueue();
    const counts = [];
    for (let i = 0; i < 6; i++) {
      if (mode === "pool") await consume();
      else await worker.runOnce();
      counts.push([logger.error.mock.calls.length, logger.warn.mock.calls.length]);
    }
    expect(extract).toHaveBeenCalledTimes(6);
    expect(queue._snapshot().list).toHaveLength(1);
    expect((await buffer.readTasks(AGENT)).tasks).toEqual([task]);
    expect((await buffer.readDlq(AGENT)).tasks).toEqual([]);
    expect(counts).toEqual([[1, 0], [1, 0], [1, 1], [1, 1], [1, 1], [1, 2]]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("transient extract failure task=a1: 503"));
    expect(logger.warn).toHaveBeenNthCalledWith(1, expect.stringContaining("(x3) task=a1: 503"));
    expect(logger.warn).toHaveBeenNthCalledWith(2, expect.stringContaining("(x6) task=a1: 503"));
  });

  it("按实例、agent 和任务独立计数", async () => {
    const { enqueue, consume, logger } = setup();
    await enqueue();
    await enqueue({ ...AGENT, instance_id: "other" });
    await enqueue({ ...AGENT, agent_id: "other" });
    for (let i = 0; i < 6; i++) await consume();
    expect(logger.error).toHaveBeenCalledTimes(3);
    expect(logger.warn).not.toHaveBeenCalled();
    await enqueue(AGENT, "a2");
    await consume();
    expect(logger.error).toHaveBeenNthCalledWith(4, expect.stringContaining("task=a2: 503"));
    await consume();
    await consume();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("争锁不计入失败次数，也不打断原任务的采样", async () => {
    const { queue, enqueue, consume, extract, logger } = setup();
    await enqueue();
    await consume();
    const lock = await queue.acquireExtractLock(AGENT, 60_000);
    if (!lock) throw new Error("extract lock was not released");
    expect(await consume()).toMatchObject({ lockContended: true });
    expect(extract).toHaveBeenCalledTimes(1);
    await queue.releaseExtractLock(lock);
    await consume();
    expect(logger.warn).not.toHaveBeenCalled();
    await consume();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("(x3) task=a1: 503"));
  });

  it("两个 loop 并发消费同一 agent，只有持锁者的 503 计入采样", async () => {
    const { pool, queue, enqueue, extract, logger } = setup();
    const events = new EventEmitter();
    const resume = once(events, "resume");
    extract.mockImplementation(async () => {
      const attempt = extract.mock.calls.length;
      if (attempt === 1) await resume;
      if (attempt <= 3) throw new Error(`503 attempt ${attempt}`);
      return { candidates: [] };
    });
    await enqueue();
    pool.start();
    try {
      // 持锁者停在第一次抽取，等另一条 loop 确实争锁失败后再放行。
      await vi.waitFor(() => {
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("extract-lock contended"));
        expect(extract).toHaveBeenCalledTimes(1);
      }, { interval: 5 });
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      events.emit("resume");
      await vi.waitFor(async () => expect(await queue.scanAgentSet()).toEqual([]), { interval: 5 });
    } finally {
      events.emit("resume");
      await pool.stop();
    }
    expect(extract).toHaveBeenCalledTimes(4);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("task=a1: 503 attempt 1"));
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("(x3) task=a1: 503 attempt 3"));
  });

  it.each(["success", "ghost"])("单 worker 在 %s 移除任务后复用 ID 重新计数", async (outcome) => {
    const { buffer, enqueue, worker, extract, logger } = setup();
    await enqueue();
    await worker.runOnce();
    if (outcome === "ghost") vi.spyOn(buffer, "readArchive").mockResolvedValueOnce(null);
    else extract.mockResolvedValueOnce({ candidates: [] });
    const result = await worker.runOnce();
    expect(outcome === "ghost" ? result.dropped : result.processedTaskIds).toEqual(["a1"]);
    expect((await buffer.readTasks(AGENT)).tasks).toEqual([]);
    await enqueue();
    await worker.runOnce();
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it("池内移除任务写回失败时保留计数，写回成功后清理", async () => {
    const { storage, enqueue, consume, extract, logger } = setup();
    await enqueue();
    await consume();
    extract.mockResolvedValueOnce({ candidates: [] });
    vi.spyOn(storage, "writeFile").mockRejectedValueOnce(new Error("write failed"));
    await expect(consume()).rejects.toThrow("write failed");
    await consume();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    await consume();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("(x3) task=a1: 503"));
    extract.mockResolvedValueOnce({ candidates: [] });
    await consume();
    await enqueue();
    await consume();
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it.each(["空队列", "同 ID 新任务"])("移除已落盘但丢失存储回执，下轮读到%s", async (next) => {
    const { storage, buffer, pool, enqueue, consume, extract, logger } = setup();
    await enqueue();
    await consume();
    extract.mockResolvedValueOnce({ candidates: [] });
    const write = storage.writeFile.bind(storage);
    vi.spyOn(storage, "writeFile").mockImplementationOnce(async (...args) => {
      await write(...args);
      throw new Error("lost write reply");
    });
    await expect(consume()).rejects.toThrow("lost write reply");
    expect((await buffer.readTasks(AGENT)).tasks).toEqual([]);
    if (next === "空队列") {
      await consume();
      expect(pool["transientFailStreak"].size).toBe(0);
    }
    await enqueue(AGENT, "a1", 2);
    await consume();
    expect(logger.error).toHaveBeenNthCalledWith(2, expect.stringContaining("task=a1: 503"));
    expect(pool["transientFailStreak"].size).toBe(1);
  });

  it.each(["成功清理后", "同 ID 新任务失败后"])("租约过期的旧抽取在%s才报 503", async (when) => {
    const { pool, buffer, enqueue, consume, extract, logger } = setup(10);
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const events = new EventEmitter();
    extract.mockImplementationOnce(async () => {
      events.emit("started");
      await once(events, "release");
      throw new Error("503 late");
    }).mockResolvedValueOnce({ candidates: [] }).mockRejectedValue(new Error("503 new"));
    await enqueue();
    const started = once(events, "started");
    const old = consume();
    await started;
    now.mockReturnValue(1032);
    await consume();
    expect((await buffer.readTasks(AGENT)).tasks).toEqual([]);
    expect(pool["transientFailStreak"].size).toBe(0);

    if (when === "同 ID 新任务失败后") {
      await enqueue(AGENT, "a1", 2);
      await consume();
    }
    events.emit("release");
    await old;
    if (when === "成功清理后") {
      expect(pool["transientFailStreak"].size).toBe(0);
      await consume();
      await enqueue(AGENT, "a1", 2);
      await consume();
    }
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("task=a1: 503 new"));
    await consume();
    expect(logger.warn).not.toHaveBeenCalled();
    await consume();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("(x3) task=a1: 503 new"));
  });

  it("降级队列在任务移除后丢失出队回执，复用 ID 仍从首次失败开始", async () => {
    const { queue, buffer, enqueue, consume, extract, logger } = setup();
    vi.spyOn(queue, "getPeekStrategy").mockReturnValue("rpop_lpush_downgrade");
    vi.spyOn(queue, "peekAgent").mockImplementation((ms) => queue.dequeueAgent(ms));
    const remove = queue.removeAgent.bind(queue);
    vi.spyOn(queue, "removeAgent").mockImplementationOnce(async (agent) => {
      await remove(agent);
      throw new Error("lost queue reply");
    });
    await enqueue();
    await consume();
    expect(queue._snapshot().list).toHaveLength(1);
    extract.mockResolvedValueOnce({ candidates: [] });
    await expect(consume()).rejects.toThrow("lost queue reply");
    expect((await buffer.readTasks(AGENT)).tasks).toEqual([]);
    await enqueue();
    await consume();
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it("池内永久失败重置采样，仍按原阈值写入死信", async () => {
    const { enqueue, consume, buffer, extract, logger } = setup();
    await enqueue();
    await consume();
    const permanent = new Error("400 invalid");
    extract.mockRejectedValueOnce(permanent);
    await consume();
    expect((await buffer.readTasks(AGENT)).tasks[0]?.retry_count).toBe(1);
    await consume();
    expect(logger.error).toHaveBeenCalledTimes(2);
    extract.mockRejectedValueOnce(permanent).mockRejectedValueOnce(permanent);
    await consume();
    await consume();
    expect((await buffer.readTasks(AGENT)).tasks).toEqual([]);
    expect((await buffer.readDlq(AGENT)).tasks).toMatchObject([{ task_id: "a1", retry_count: 3 }]);
    await enqueue();
    await consume();
    expect(logger.error).toHaveBeenNthCalledWith(4, expect.stringContaining("task=a1: 503"));
  });
});
