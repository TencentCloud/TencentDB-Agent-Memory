import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type L1DedupScope } from "../../config.js";
import type { CheckpointLockOptions } from "../../utils/checkpoint.js";
import { LocalStateBackend } from "../state/local-backend.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { extractL1Memories } from "./l1-extractor.js";
import { writeMemory } from "./l1-writer.js";

const me = { teamId: "team", userId: "user", agentId: "agent", taskId: "" };
const OLD = "The user deploys the billing service with npm";
const NEW = "The user deploys the billing service with pnpm";
const UNRELATED = "Prefers dark themes";

/** Ids of the stored memories a conflict prompt offers, and of the new ones it asks about. */
function idsIn(prompt: string): { offered: string[]; asked: string[] } {
  const [pool, questions] = prompt.split("## 待判断的新记忆");
  const ids = (text: string) => [...text.matchAll(/"record_id": "([^"]+)"/g)].map((m) => m[1]);
  return { offered: ids(pool), asked: ids(questions) };
}

describe("L1 dedup scope", () => {
  let dir: string;
  let store: VectorStore;
  /** Ids the model names as targets of the n-th new memory; by default everything it was offered. */
  let pickTargets: (offered: string[], n: number) => string[];
  /** Runs while the model judges a batch. */
  let whileJudging: () => Promise<void>;
  const offeredPerCall: string[][] = [];
  const warn = vi.fn();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "l1-dedup-scope-"));
    store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();
    pickTargets = (offered) => offered;
    whileJudging = async () => {};
    offeredPerCall.length = 0;
    warn.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Extraction turns every known fact in the message into a memory; conflict detection replaces its targets. */
  const llmRunner = {
    async run({ taskId, prompt }: { taskId: string; prompt: string }): Promise<string> {
      if (taskId === "l1-extraction") {
        const facts = [OLD, NEW, UNRELATED].filter((text) => prompt.includes(text));
        return JSON.stringify([{
          scene_name: "deploy", message_ids: [],
          memories: facts.map((content) => ({ content, type: "persona", priority: 80, source_message_ids: [], metadata: {} })),
        }]);
      }
      const { offered, asked } = idsIn(prompt);
      offeredPerCall.push(offered);
      await whileJudging();
      return JSON.stringify(asked.map((record_id, n) => ({
        record_id, action: "update", target_ids: pickTargets(offered, n), merged_content: prompt.includes(NEW) ? NEW : OLD,
        merged_type: "persona", merged_priority: 80, merged_timestamps: [],
      })));
    },
  };

  function say(content: string, sessionId: string, opts: {
    scope?: L1DedupScope | "omitted"; lock?: CheckpointLockOptions; identity?: Partial<typeof me>; extract?: typeof extractL1Memories;
  } = {}) {
    return (opts.extract ?? extractL1Memories)({
      ...me, ...opts.identity, sessionKey: sessionId, sessionId, baseDir: dir, config: {},
      messages: [{ id: `${sessionId}-1`, role: "user", content, timestamp: Date.now() }],
      options: { vectorStore: store, llmRunner, dedupScope: opts.scope === "omitted" ? undefined : opts.scope ?? "agent", dedupLock: opts.lock },
      logger: { info() {}, warn, error() {} },
    });
  }

  const stored = () =>
    (store.getRawDb().prepare("SELECT session_id, content FROM l1_records ORDER BY session_id, content").all() as
      Array<{ session_id: string; content: string }>).map((row) => `${row.session_id}: ${row.content}`);

  /** Lines of the append-only record log: one per write, unlike the rows of the store. */
  const writes = () =>
    readdirSync(join(dir, "records")).flatMap((file) => readFileSync(join(dir, "records", file), "utf-8").trim().split("\n"));

  it("keeps both versions of a fact by default when a later session corrects it", async () => {
    await say(OLD, "monday", { scope: "omitted" });
    await say(NEW, "friday", { scope: "omitted" });
    expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${OLD}`]);
  });

  it("replaces a fact that a later session corrects", async () => {
    await say(OLD, "monday");
    await say(NEW, "friday");
    expect(stored()).toEqual([`friday: ${NEW}`]);
    expect(store.searchL1Fts('"npm" OR "pnpm"', 5, me).map((hit) => hit.content)).toEqual([NEW]);
  });

  it.each([
    ["team", { teamId: "other" }],
    ["user", { userId: "other" }],
    ["agent", { agentId: "other" }],
    ["task", { taskId: "other" }],
  ])("neither offers nor replaces memories of another %s", async (_name, other) => {
    await say(OLD, "monday", { identity: other });
    await say(NEW, "friday");
    expect(offeredPerCall).toEqual([]);
    expect(stored()).toHaveLength(2);
  });

  it("does not delete another user's memory even if a decision names it", async () => {
    await say(OLD, "monday", { identity: { userId: "other" } });
    const { record_id } = store.getRawDb().prepare("SELECT record_id FROM l1_records").get() as { record_id: string };
    await writeMemory({
      ...me, sessionKey: "friday", sessionId: "friday", baseDir: dir, vectorStore: store, targetScope: me,
      memory: { content: NEW, type: "persona", priority: 80, source_message_ids: [], metadata: {}, scene_name: "deploy" },
      decision: { record_id: "new", action: "update", target_ids: [record_id], merged_content: NEW },
    });
    expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${OLD}`]);
  });

  it("does not move a task's memory into a session without a task", async () => {
    await say(OLD, "monday", { identity: { taskId: "task" } });
    await say(NEW, "friday", { identity: { taskId: undefined } });
    expect(stored()).toHaveLength(2);
  });

  it.each(["teamId", "userId", "agentId"])("stays on session scope when the %s is unknown", async (field) => {
    await say(OLD, "monday", { identity: { [field]: undefined } });
    await say(NEW, "friday", { identity: { [field]: undefined } });
    expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${OLD}`]);
    await say(NEW, "monday", { identity: { [field]: undefined } });
    expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${NEW}`]);
  });

  it("ignores targets that the model was not offered", async () => {
    await say(UNRELATED, "monday");
    await say(OLD, "tuesday");
    const hidden = (store.getRawDb().prepare("SELECT record_id FROM l1_records WHERE session_id = 'monday'").get() as { record_id: string }).record_id;
    pickTargets = (offered) => [...offered, hidden];
    await say(NEW, "friday");
    expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${UNRELATED}`]);
  });

  it("keeps one memory when several sessions state the same fact at once", async () => {
    await say(OLD, "monday");
    whileJudging = () => new Promise((done) => setTimeout(done, 20));
    await Promise.all(["a", "b", "c", "d"].map((session) => say(NEW, session)));
    expect(stored()).toHaveLength(1);
    expect(offeredPerCall.map((ids) => ids.length)).toEqual([1, 1, 1, 1]);
  });

  it("falls back to session scope after two minutes behind a slow batch", async () => {
    await say(OLD, "monday");
    await say(OLD, "friday", { scope: "session" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    offeredPerCall.length = 0;
    whileJudging = async () => {
      if (offeredPerCall.length === 1) await new Promise((done) => setTimeout(done, 170_000));
    };
    pickTargets = (offered) => offered.slice(0, offeredPerCall.length === 1 ? 0 : undefined);
    const slow = say(UNRELATED + OLD, "tuesday");
    let friday: Awaited<ReturnType<typeof say>> | undefined;
    void say(NEW, "friday").then((result) => { friday = result; });
    await vi.advanceTimersByTimeAsync(121_000);
    await vi.waitFor(() => expect(friday).toMatchObject({ success: true, storedCount: 1 }));
    expect(offeredPerCall.map((ids) => ids.length)).toEqual([2, 1]);
    expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${OLD}`]);
    await vi.advanceTimersByTimeAsync(60_000);
    await slow;
    vi.useRealTimers();
    await new Promise((done) => setTimeout(done, 50));
    expect(offeredPerCall).toHaveLength(2); // its turn comes up now, but it has moved on
  });

  describe("with a lock shared between nodes", () => {
    const lock = (backend: Partial<CheckpointLockOptions["lock"]>): CheckpointLockOptions => ({
      lockKey: "instance",
      lock: { acquireLock: async () => true, renewLock: async () => true, releaseLock: async () => {}, ...backend },
    });

    it("waits for the other node and then sees what it wrote", async () => {
      let busy = true;
      const acquireLock = vi.fn(async () => !busy);
      const friday = say(NEW, "friday", { lock: lock({ acquireLock }) });
      await vi.waitFor(() => expect(acquireLock).toHaveBeenCalled());
      await say(OLD, "monday"); // the other node, which does not use this process's lock key
      busy = false;
      await friday;
      expect(stored()).toEqual([`friday: ${NEW}`]);
    });

    it("keeps one memory when two nodes learn the same fact at once", async () => {
      vi.resetModules(); // a second copy of the module has its own in-process locks, like a second node
      const { extractL1Memories: extract } = await import("./l1-extractor.js");
      const shared = { lockKey: "instance", lock: new LocalStateBackend() };
      await say(OLD, "monday");
      whileJudging = () => new Promise((done) => setTimeout(done, 20));
      await Promise.all([say(NEW, "a", { lock: shared }), say(NEW, "b", { lock: shared, extract })]);
      expect(stored()).toHaveLength(1);
      expect(offeredPerCall.map((ids) => ids.length)).toEqual([1, 1]);
    });

    it("locks per team, user, agent and task, and releases what it took", async () => {
      const acquireLock = vi.fn(async (_key: string, _owner: string) => true);
      const releaseLock = vi.fn(async (_key: string, _owner: string) => {});
      await say(OLD, "monday", { lock: lock({ acquireLock, releaseLock }) });
      for (const other of [{}, { teamId: "other" }, { userId: "other" }, { agentId: "other" }, { taskId: "other" }]) {
        await say(OLD, "friday", { lock: lock({ acquireLock, releaseLock }), identity: other });
      }
      const keys = acquireLock.mock.calls.map(([key]) => key);
      expect(keys[0]).toBe(keys[1]);
      expect(new Set(keys).size).toBe(5);
      expect(releaseLock.mock.calls.map(([key, owner]) => [key, owner])).toEqual(
        acquireLock.mock.calls.map(([key, owner]) => [key, owner]),
      );
    });

    it.each([
      ["fails", { acquireLock: async () => { throw new Error("redis down"); } }],
      ["is never free", { acquireLock: async () => false }],
    ])("falls back to session scope when the lock %s", async (_name, backend) => {
      await say(OLD, "monday");
      await say(OLD, "friday", { scope: "session" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const friday = say(NEW, "friday", { lock: lock(backend) });
      await vi.advanceTimersByTimeAsync(121_000);
      expect(await friday).toMatchObject({ success: true, storedCount: 1 });
      expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${OLD}`]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("using session scope"));
    });

    it("replaces nothing when the lock is lost while the model judges", async () => {
      await say(OLD, "monday");
      const friday = await say(NEW, "friday", { lock: lock({ renewLock: async () => false }) });
      expect(friday).toMatchObject({ success: true, storedCount: 1 });
      expect(stored()).toEqual([`friday: ${NEW}`, `monday: ${OLD}`]);
      expect(writes()).toHaveLength(2); // already written, so no second attempt in session scope
    });

    it("stops replacing when the lock is lost between two writes", async () => {
      await say(OLD, "monday");
      await say(UNRELATED, "tuesday");
      pickTargets = (offered, n) => [offered[n]];
      const renewLock = vi.fn(async () => false).mockResolvedValueOnce(true);
      await say(`${NEW}. ${UNRELATED}`, "friday", { lock: lock({ renewLock }) });
      expect(stored().filter((row) => !row.startsWith("friday"))).toHaveLength(1);
      expect(stored().filter((row) => row.startsWith("friday"))).toHaveLength(2);
    });
  });
});

describe("extraction.dedupScope", () => {
  it.each([
    [undefined, "session"],
    ["session", "session"],
    ["agent", "agent"],
    ["everything", "session"],
  ])("%s is read as %s", (value, expected) => {
    expect(parseConfig({ extraction: { dedupScope: value } }).extraction.dedupScope).toBe(expected);
  });
});
