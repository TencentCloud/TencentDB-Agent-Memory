import { describe, expect, it, vi } from "vitest";
import { handleForceArchive } from "../../../gateway/skill-handlers.js";
import type { StorageAdapter } from "../../storage/adapter.js";
import { LocalSkillAgentTaskQueue, RedisSkillAgentTaskQueue, type RedisLike } from "./agent-task-queue.js";
import { wireConversationAddHandler, type WiredConversationAddHandler } from "./wire.js";

const session = {
  instance_id: "instance", space_id: "space", team_id: "team",
  user_id: "user", agent_id: "agent", session_id: "chat",
};
const logger = { info() {}, warn() {}, error() {}, debug() {} };

function storage() {
  const files = new Map<string, string>();
  return {
    readFile: async (key: string) => files.get(key) ?? null,
    writeFile: async (key: string, content: string) => { files.set(key, content); },
    exists: async (key: string) => files.has(key),
  } as unknown as StorageAdapter;
}

function wire(store = storage(), redis?: RedisLike, toolCallThreshold = 10) {
  return wireConversationAddHandler({
    storage: store, logger, extractor: { extract: async () => ({ candidates: [] }) },
    queue: redis ? new RedisSkillAgentTaskQueue({ client: redis }) : new LocalSkillAgentTaskQueue(),
    thresholds: { toolCallThreshold },
  });
}

function append(wired: WiredConversationAddHandler, content: string, sessionId = session.session_id) {
  return wired.handler.handle({
    ...session, session_id: sessionId, task_id: content,
    messages: [{ role: "tool_call", tool_call_id: content, content }],
  });
}

function flush(wired: WiredConversationAddHandler) {
  return handleForceArchive(session, { serviceId: session.instance_id, apiKey: "test" }, "req", {
    logger, getSkillCore: () => undefined, resolveConversationAdd: async () => wired,
  });
}

// Model atomic SET NX and token-checked Lua renewal/release across independent replicas.
function redisLocks() {
  const locks = new Map<string, string>();
  const client = {
    sadd: async () => 1,
    lpush: async () => 1,
    async set(key: string, token: string, nx: string, px: string, ttl: number) {
      expect([nx, px, ttl]).toEqual(["NX", "PX", key.includes(":session-mutex:") ? 60_000 : 10_000]);
      if (locks.has(key)) return null;
      locks.set(key, token);
      return "OK";
    },
    async eval(script: string, _n: number, key: string, token: string) {
      if (locks.get(key) !== token) return 0;
      if (script.includes("DEL")) locks.delete(key);
      return 1;
    },
  } as unknown as RedisLike;
  return { client, locks };
}

function writers(mode: string) {
  const store = storage();
  const redis = mode === "replicas" ? redisLocks().client : undefined;
  const first = wire(store, redis);
  return [first, redis ? wire(store, redis) : first] as const;
}

describe("Skill conversation session mutex", () => {
  it("replays a keyed write across replicas and a forced archive without appending it again", async () => {
    const [a, b] = writers("replicas");
    const input = { ...session, eventKey: "event", messages: [{ role: "user" as const, content: "text" }] };
    const result = await a.handler.handle(input);
    expect(await b.handler.handle(input)).toEqual(result);
    expect((await b.buffer.readCurrent(session)).messages).toHaveLength(1);
    await flush(b);
    expect(await a.handler.handle(input)).toEqual(result);
    expect((await a.buffer.readCurrent(session)).messages).toHaveLength(0);
  });

  it.each(["standalone", "replicas"])("preserves both concurrent appends and counters (%s)", async mode => {
    const [first, second] = writers(mode);
    await Promise.all([append(first, "one"), append(second, "two")]);
    const { messages } = await first.buffer.readCurrent(session);
    expect(messages.map(m => m.content).sort()).toEqual(["one", "two"]);
    expect(await first.buffer.readMeta(session)).toMatchObject({
      tool_call_count: 2,
      byte_count: messages.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0),
    });
  });

  it.each(["standalone", "replicas"])("serializes flush and append while leaving other sessions free (%s)", async mode => {
    const [wired, other] = writers(mode);
    await append(wired, "before");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const archive = wired.trigger.archive.bind(wired.trigger);
    vi.spyOn(wired.trigger, "archive").mockImplementationOnce(async input => {
      started.resolve();
      await release.promise;
      return archive(input);
    });
    const flushing = flush(wired);
    await started.promise;
    const after = append(other, "after");
    await append(other, "independent", "other");
    release.resolve();
    const [response] = await Promise.all([flushing, after]);
    expect(response.code).toBe(0);
    const { tasks } = await wired.buffer.readTasks(session);
    expect(tasks).toHaveLength(1);
    expect(await wired.buffer.readArchive(tasks[0]!.archive_key)).toMatchObject({ messages: [{ content: "before" }] });
    expect(await wired.buffer.readCurrent(session)).toMatchObject({ messages: [{ content: "after" }] });
    expect((await wired.buffer.readMeta(session)).tool_call_count).toBe(1);
  });

  it("uses distinct archive keys for successive threshold crossings in the same millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const wired = wire(storage(), undefined, 1);
    const [one, two] = await Promise.all([append(wired, "one"), append(wired, "two")]);
    expect(one.archived!.archive_key).not.toBe(two.archived!.archive_key);
    expect(await wired.buffer.readArchive(two.archived!.archive_key)).toMatchObject({ messages: [{ content: "two" }] });
  });

  it("refuses a stale write and cannot unlock another replica's lease", async () => {
    const { client, locks } = redisLocks();
    const wired = wire(storage(), client);
    vi.spyOn(wired.buffer, "readCurrent").mockImplementationOnce(async () => {
      for (const key of locks.keys()) locks.set(key, "successor");
      return { messages: [] };
    });
    await expect(append(wired, "late")).rejects.toThrow("session lock lost");
    expect([...locks.values()]).toEqual(["successor"]);
    expect((await wired.buffer.readCurrent(session)).messages).toEqual([]);
  });

  it("renews slow operations and refuses success if the lease changes during a write", async () => {
    const { client, locks } = redisLocks();
    const wired = wire(storage(), client);
    const calls = vi.spyOn(client, "eval");
    vi.useFakeTimers();
    try {
      vi.spyOn(wired.buffer, "writeMeta").mockImplementationOnce(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        for (const key of locks.keys()) locks.set(key, "successor");
      });
      await expect(append(wired, "late")).rejects.toThrow("session lock lost");
      expect(calls.mock.calls.filter(([script]) => script.includes("PEXPIRE"))).toHaveLength(2);
      expect([...locks.values()]).toEqual(["successor"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains a pending write after its sibling fails before handing the lock to the next writer", async () => {
    const wired = wire();
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const write = wired.buffer.writeCurrent.bind(wired.buffer);
    vi.spyOn(wired.buffer, "writeCurrent").mockImplementationOnce(async (key, messages) => {
      writing.resolve();
      await release.promise;
      await write(key, messages);
    });
    vi.spyOn(wired.buffer, "writeMeta").mockRejectedValueOnce(new Error("meta failed"));
    const failed = expect(append(wired, "one")).rejects.toThrow("meta failed");
    await writing.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    const next = append(wired, "two");
    await new Promise<void>(resolve => setImmediate(resolve));
    release.resolve();
    await Promise.all([failed, next]);
    expect((await wired.buffer.readCurrent(session)).messages.map(m => m.content)).toEqual(["one", "two"]);
  });
});
