/**
 * Multi-tenant L0→L1 batch grouping & `StatefulPipelineManager` timer/warmup
 * isolation regression tests.
 *
 * Uses real `VectorStore` (`node:sqlite`), real `createL1Runner` +
 * `extractL1Memories` + `L1Writer`, and real `LocalStateBackend` +
 * `StatefulPipelineManager` (no store/backend mocks).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../config.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { LocalStateBackend } from "../core/state/local-backend.js";
import {
  buildPipelineTimerMember,
  parsePipelineTimerMember,
} from "../core/state/timer-member.js";
import type { LLMRunParams, LLMRunner } from "../core/types.js";
import { createL1Runner } from "./pipeline-factory.js";
import { StatefulPipelineManager } from "./stateful-pipeline-manager.js";

function silentLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("createL1Runner — multi-tenant (teamId, taskId) L0 batch isolation", () => {
  const dirs: string[] = [];
  const stores: VectorStore[] = [];

  function makeEnv() {
    const dir = mkdtempSync(join(tmpdir(), "l1-batch-iso-"));
    dirs.push(dir);
    const store = new VectorStore(join(dir, "vectors.db"), 0, silentLogger());
    store.init();
    stores.push(store);
    return { dir, store };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (stores.length > 0) {
      try { stores.pop()!.close(); } catch { /* ignore */ }
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDeterministicLlm(markers: Array<{ token: string; id: string }>) {
    const calls: LLMRunParams[] = [];
    const llmRunner: LLMRunner = {
      run: async (params) => {
        calls.push(params);
        const memories = markers
          .filter((m) => params.prompt.includes(m.token))
          .map((m) => ({
            content: `Recorded ${m.token}`,
            type: "episodic",
            priority: 80,
            source_message_ids: [m.id],
          }));
        return JSON.stringify([
          {
            scene_name: "isolation-check",
            message_ids: memories.flatMap((m) => m.source_message_ids),
            memories,
          },
        ]);
      },
    };
    return { llmRunner, calls };
  }

  it("keeps L0 messages from different teams in separate L1 extraction groups and stores", async () => {
    const { dir, store } = makeEnv();
    const t0 = Date.now() - 10_000;

    expect(
      store.upsertL0(
        {
          id: "msg-alpha",
          sessionKey: "shared-key",
          sessionId: "sess-1",
          teamId: "team-alpha",
          taskId: "task-1",
          userId: "user-1",
          agentId: "agt-1",
          role: "user",
          messageText: "MARKER_ALPHA belongs exclusively to team alpha",
          recordedAt: new Date(t0).toISOString(),
          timestamp: t0,
        },
        undefined,
      ),
    ).toBe(true);

    expect(
      store.upsertL0(
        {
          id: "msg-beta",
          sessionKey: "shared-key",
          sessionId: "sess-1",
          teamId: "team-beta",
          taskId: "task-1",
          userId: "user-1",
          agentId: "agt-1",
          role: "user",
          messageText: "MARKER_BETA belongs exclusively to team beta",
          recordedAt: new Date(t0 + 1000).toISOString(),
          timestamp: t0 + 1000,
        },
        undefined,
      ),
    ).toBe(true);

    const { llmRunner, calls } = makeDeterministicLlm([
      { token: "MARKER_ALPHA", id: "msg-alpha" },
      { token: "MARKER_BETA", id: "msg-beta" },
    ]);

    const cfg = parseConfig({ extraction: { enableDedup: false } });
    const l1Runner = createL1Runner({
      pluginDataDir: dir,
      cfg,
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger: silentLogger(),
      llmRunner,
    });

    const res = await l1Runner({ sessionKey: "shared-key" });
    expect(res.processedCount).toBe(2);
    expect(res.storedCount).toBe(2);

    // Must extract per-team rather than collapsing both teams into one LLM call.
    expect(calls).toHaveLength(2);

    const alphaRows = store.queryL1Records({ teamId: "team-alpha" });
    const betaRows = store.queryL1Records({ teamId: "team-beta" });
    expect(alphaRows.map((r) => r.content)).toEqual(["Recorded MARKER_ALPHA"]);
    expect(betaRows.map((r) => r.content)).toEqual(["Recorded MARKER_BETA"]);
    expect(res.profileScopes).toEqual(
      expect.arrayContaining([
        expect.stringContaining("team:team-alpha"),
        expect.stringContaining("team:team-beta"),
      ]),
    );
  });

  it("keeps L0 messages from different tasks in separate L1 extraction groups and stores", async () => {
    const { dir, store } = makeEnv();
    const t0 = Date.now() - 10_000;

    expect(
      store.upsertL0(
        {
          id: "msg-task-1",
          sessionKey: "shared-key",
          sessionId: "sess-1",
          teamId: "team-1",
          taskId: "task-1",
          userId: "user-1",
          agentId: "agt-1",
          role: "user",
          messageText: "MARKER_TASK_1 belongs to task one",
          recordedAt: new Date(t0).toISOString(),
          timestamp: t0,
        },
        undefined,
      ),
    ).toBe(true);

    expect(
      store.upsertL0(
        {
          id: "msg-task-2",
          sessionKey: "shared-key",
          sessionId: "sess-1",
          teamId: "team-1",
          taskId: "task-2",
          userId: "user-1",
          agentId: "agt-1",
          role: "user",
          messageText: "MARKER_TASK_2 belongs to task two",
          recordedAt: new Date(t0 + 1000).toISOString(),
          timestamp: t0 + 1000,
        },
        undefined,
      ),
    ).toBe(true);

    const { llmRunner, calls } = makeDeterministicLlm([
      { token: "MARKER_TASK_1", id: "msg-task-1" },
      { token: "MARKER_TASK_2", id: "msg-task-2" },
    ]);

    const cfg = parseConfig({ extraction: { enableDedup: false } });
    const l1Runner = createL1Runner({
      pluginDataDir: dir,
      cfg,
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger: silentLogger(),
      llmRunner,
    });

    const res = await l1Runner({ sessionKey: "shared-key" });
    expect(res.processedCount).toBe(2);
    expect(res.storedCount).toBe(2);
    expect(calls).toHaveLength(2);

    const task1Rows = store.queryL1Records({ teamId: "team-1", taskId: "task-1" });
    const task2Rows = store.queryL1Records({ teamId: "team-1", taskId: "task-2" });
    expect(task1Rows.map((r) => r.content)).toEqual(["Recorded MARKER_TASK_1"]);
    expect(task2Rows.map((r) => r.content)).toEqual(["Recorded MARKER_TASK_2"]);
  });
});

describe("StatefulPipelineManager — multi-instance warmup and scoped L2 maxInterval timers", () => {
  const backends: LocalStateBackend[] = [];

  function makeManager(everyNConversations = 5) {
    const backend = new LocalStateBackend();
    backends.push(backend);
    const manager = new StatefulPipelineManager(
      {
        everyNConversations,
        enableWarmup: true,
        l1: { idleTimeoutSeconds: 60 },
        l2: {
          delayAfterL1Seconds: 30,
          minIntervalSeconds: 10,
          maxIntervalSeconds: 300,
          sessionActiveWindowHours: 24,
        },
      },
      backend,
      "__unset__",
      silentLogger(),
    );
    return { backend, manager };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (backends.length > 0) {
      try { await backends.pop()!.destroy(); } catch { /* ignore */ }
    }
  });

  it("advances warmup_threshold under effectiveInstanceId instead of polluting __unset__", async () => {
    const { backend, manager } = makeManager(5);

    // Round 1: initial warmup threshold = 1 → triggers L1 and advances threshold to 2.
    await manager.notifyConversation("sess-1", [], "inst-A", 1, "team-1", "agt-1");

    expect(await backend.getSessionState("__unset__", "sess-1", "team-1", "agt-1")).toBeNull();
    expect(await backend.listActiveSessions("__unset__")).toEqual([]);

    const afterR1 = await backend.getSessionState("inst-A", "sess-1", "team-1", "agt-1");
    expect(afterR1?.warmup_threshold).toBe(2);
    expect((await backend.listQueuedTasks()).length).toBe(1);

    // Round 2: count=1 < threshold=2 → does not trigger yet.
    await manager.notifyConversation("sess-1", [], "inst-A", 1, "team-1", "agt-1");
    expect((await backend.listQueuedTasks()).length).toBe(1);

    // Round 3: count=2 >= threshold=2 → triggers 2nd L1 and advances threshold to 4.
    await manager.notifyConversation("sess-1", [], "inst-A", 1, "team-1", "agt-1");
    expect((await backend.listQueuedTasks()).length).toBe(2);
    const afterR3 = await backend.getSessionState("inst-A", "sess-1", "team-1", "agt-1");
    expect(afterR3?.warmup_threshold).toBe(4);
    expect(await backend.listActiveSessions("__unset__")).toEqual([]);
  });

  it("re-reads persisted warmup_threshold after captureAtomic so stale pre-capture reads do not overwrite fresher advancements or un-graduate 0", async () => {
    const { backend, manager } = makeManager(10);

    await backend.updateSessionState("inst-A", "sess-race", {
      warmup_threshold: 2,
      conversation_count: 1,
    }, "team-1", "agt-1");

    // Simulate a concurrent call advancing warmup_threshold (2 -> 4) while this
    // call is between its pre-capture getSessionState and captureAtomic return.
    const origCapture = backend.captureAtomic.bind(backend);
    vi.spyOn(backend, "captureAtomic").mockImplementationOnce(async (params) => {
      const res = await origCapture(params);
      await backend.updateSessionState("inst-A", "sess-race", { warmup_threshold: 4 }, "team-1", "agt-1");
      return res;
    });

    await manager.notifyConversation("sess-race", [], "inst-A", 2, "team-1", "agt-1");
    expect((await backend.getSessionState("inst-A", "sess-race", "team-1", "agt-1"))?.warmup_threshold).toBe(8);

    // Also verify graduation (0) persisted mid-flight is never reverted to a non-zero threshold.
    vi.spyOn(backend, "captureAtomic").mockImplementationOnce(async (params) => {
      const res = await origCapture(params);
      await backend.updateSessionState("inst-A", "sess-race", { warmup_threshold: 0 }, "team-1", "agt-1");
      return res;
    });

    await manager.notifyConversation("sess-race", [], "inst-A", 8, "team-1", "agt-1");
    expect((await backend.getSessionState("inst-A", "sess-race", "team-1", "agt-1"))?.warmup_threshold).toBe(0);
  });

  it("preserves a sooner L1-scheduled L2 timer when armL2MaxInterval runs, arms fallback when empty, and cleans up cleanly", async () => {
    const { backend, manager } = makeManager(5);
    const t0 = Date.now();

    // L1 finishes and schedules L2 in delayAfterL1Seconds (30s).
    await manager.advanceL2TimerAfterL1("sess-1", "inst-A", "team-1", "agt-1");
    // A concurrent L2 finishes and arms the maxInterval fallback (300s).
    await manager.armL2MaxInterval("sess-1", "inst-A", "team-1", "agt-1");

    const expectedMember = buildPipelineTimerMember("sess-1", "L2_schedule", {
      teamId: "team-1",
      agentId: "agt-1",
    });

    const timers = await backend.getExpiredTimers("inst-A", t0 + 1_000_000);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.member).toBe(expectedMember);
    // Must keep the sooner ~30s timer rather than postponing it to ~300s.
    expect(timers[0]!.fireAtMs).toBeGreaterThanOrEqual(t0 + 25_000);
    expect(timers[0]!.fireAtMs).toBeLessThan(t0 + 100_000);

    const parsed = parsePipelineTimerMember(timers[0]!.member);
    expect(parsed).toMatchObject({
      sessionId: "sess-1",
      timerType: "L2_schedule",
      taskType: "L2",
      teamId: "team-1",
      agentId: "agt-1",
    });

    // When no L2_schedule timer is currently armed, armL2MaxInterval sets the ~300s fallback.
    const t1 = Date.now();
    await manager.armL2MaxInterval("sess-1", "inst-A", "team-1", "agt-1");
    // Dead-letter cleanup removes the scoped member; verify fallback first via peek/re-arm.
    const fallbackTimers = await backend.getExpiredTimers("inst-A", t1 + 1_000_000);
    expect(fallbackTimers).toHaveLength(1);
    expect(fallbackTimers[0]!.member).toBe(expectedMember);
    expect(fallbackTimers[0]!.fireAtMs).toBeGreaterThanOrEqual(t1 + 290_000);

    await manager.armL2MaxInterval("sess-1", "inst-A", "team-1", "agt-1");
    await backend.removeTimer("inst-A", expectedMember);
    expect(await backend.getExpiredTimers("inst-A", t1 + 1_000_000)).toEqual([]);
  });

  it("scopes partial-tenant timer members (teamId without agentId) and round-trips via parsePipelineTimerMember", async () => {
    const { backend, manager } = makeManager(5);

    await manager.armL2MaxInterval("sess-team-only", "inst-A", "team-only", undefined);
    const timers = await backend.getExpiredTimers("inst-A", Date.now() + 1_000_000);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.member).toBe("scope:team:team-only|session:sess-team-only:L2_schedule");
    expect(parsePipelineTimerMember(timers[0]!.member)).toEqual({
      sessionId: "sess-team-only",
      timerType: "L2_schedule",
      taskType: "L2",
      priority: 1,
      teamId: "team-only",
    });
  });

  it("keeps legacy unscoped timer member in armL2MaxInterval when teamId/agentId are omitted", async () => {
    const { backend, manager } = makeManager(5);

    await manager.armL2MaxInterval("sess-plain", "inst-A");
    const timers = await backend.getExpiredTimers("inst-A", Date.now() + 1_000_000);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.member).toBe("sess-plain:L2_schedule");
  });
});
