import { expect, it, onTestFinished, vi } from "vitest";
import { LocalSkillAgentTaskQueue } from "./agent-task-queue.js";
import type { SkillBufferStorage } from "./buffer-storage.js";
import { SkillWorkerPool } from "./worker-pool.js";

const agent = { instance_id: "one", space_id: "space", user_id: "user", team_id: "team", agent_id: "agent" };
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function fixture(concurrency: number) {
  vi.useFakeTimers();
  const queue = new LocalSkillAgentTaskQueue();
  const readTasks = vi.fn(async () => ({ tasks: [] }));
  const buffer = { readTasks } as unknown as SkillBufferStorage;
  const resolveBuffer = vi.fn(async (_id: string) => buffer);
  const error = vi.fn();
  const pool = new SkillWorkerPool({
    queue, concurrency, brpopBlockMs: 10, lockContentionSleepJitterMs: 0,
    logger: { info() {}, warn() {}, error },
    resolveBuffer,
    resolveSink: async () => ({ applyCandidates: async () => {} }),
    resolveExtractor: async () => ({ extract: async () => ({ candidates: [] }) }),
  });
  onTestFinished(async () => {
    const stopped = pool.stop();
    try {
      await vi.runAllTimersAsync();
      await stopped;
    } finally {
      vi.useRealTimers();
    }
  });
  await queue.enqueueAgent(agent);
  return { pool, queue, resolveBuffer, readTasks, buffer, error };
}

it("shares failures across 60 workers, isolates instances and clears a successful attempt", async () => {
  const { pool, queue, resolveBuffer, error } = await fixture(60);
  // Older queues without a strategy getter use atomic peek semantics.
  Object.defineProperty(queue, "getPeekStrategy", { value: undefined });
  await queue.enqueueAgent({ ...agent, instance_id: "two" });
  resolveBuffer.mockRejectedValueOnce(new Error("offline"));
  pool.start();
  await advance(199);
  expect(resolveBuffer.mock.calls).toEqual([["one"], ["two"]]);
  expect(error).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(await queue.scanAgentSet()).toEqual([]);
  await queue.enqueueAgent(agent);
  await advance(20);
  expect(resolveBuffer.mock.calls).toEqual([["one"], ["two"], ["one"], ["one"]]);
});

it("backs off on the shared entry after the default 2s contention sleep outlives the 200ms guard", async () => {
  const { pool, queue, resolveBuffer, readTasks } = await fixture(2);
  const lock = await queue.acquireExtractLock(agent, 10_000);
  pool.start();
  // Both workers have contended, at 0 and 200ms. The second replaced the first guard.
  await advance(1999);
  expect(resolveBuffer).toHaveBeenCalledTimes(2);
  await queue.releaseExtractLock(lock!);
  await advance(200);
  expect(resolveBuffer).toHaveBeenCalledTimes(2);
  expect(readTasks).not.toHaveBeenCalled();
  await advance(201);
  expect(readTasks).toHaveBeenCalledTimes(1);
});

it("extends a newer guard when a slow resolver fails after its own guard expired", async () => {
  const { pool, resolveBuffer, buffer, error } = await fixture(2);
  resolveBuffer.mockImplementationOnce(async () => { await delay(350); throw new Error("offline"); })
    .mockImplementationOnce(async () => { await delay(400); return buffer; });
  pool.start();
  await advance(549);
  expect(error).toHaveBeenCalledTimes(1);
  expect(resolveBuffer).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(resolveBuffer).toHaveBeenCalledTimes(3);
});

it("keeps a newer waiter's guard when an older owner succeeds", async () => {
  const { pool, queue, readTasks } = await fixture(2);
  readTasks.mockImplementationOnce(async () => { await delay(250); return { tasks: [] }; });
  pool.start();
  await advance(250);
  expect(await queue.enqueueAgent(agent)).toBe(true);
  await advance(149);
  expect(readTasks).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(readTasks).toHaveBeenCalledTimes(2);
});

it("does not suppress an agent removed by a downgrade discovered during first peek", async () => {
  const { pool, queue, readTasks } = await fixture(2);
  const lock = await queue.acquireExtractLock(agent, 10_000);
  let probed = false;
  vi.spyOn(queue, "getPeekStrategy").mockImplementation(() => probed ? "rpop_lpush_downgrade" : "lmove");
  vi.spyOn(queue, "peekAgent").mockImplementation(ms => {
    probed = true;
    return queue.dequeueAgent(ms);
  });
  pool.start();
  await advance(1);
  await queue.releaseExtractLock(lock!);
  await advance(2000);
  expect(readTasks).toHaveBeenCalledTimes(1);
});
