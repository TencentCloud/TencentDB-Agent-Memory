/**
 * Issue #1217 regression suite — same-batch L1 target collision resolution
 * and fail-closed safety guarantees.
 *
 * Orthogonal coverage:
 * 1. Real SQLite FTS5 (`VectorStore(dbPath, 0)`) + `extractL1Memories()` happy
 *    path: collapses same-batch colliding updates into ONE row, preserves
 *    Turn 16's `event_time` via latest keeper, strips `<think>` wrappers,
 *    isolates target records despite SQLite ignoring `recordIds`, and
 *    propagates `IsolationFilter`.
 * 2. Real SQLite FTS5 + `extractL1Memories()` fail-closed path (merge LLM
 *    throws): preserves `old_plan_1`, skips `deleteL1Batch`, commits ZERO
 *    conflicting replacements (no `applyDecisions` default-store or outer
 *    `storeAllDirectly` leak), and still commits unrelated memories.
 * 3. `resolveTargetCollisions()` unit edge cases: all 3 malformed LLM response
 *    branches (non-JSON / syntax error / empty `merged_content`), transitive
 *    Union-Find bridge collisions + `event_time` fallback + immutability, and
 *    ignoring hallucinated `record_id`s absent from `memories`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractL1Memories } from "../l1-extractor.js";
import { resolveTargetCollisions } from "../l1-dedup.js";
import type { DedupDecision, ExtractedMemory } from "../l1-writer.js";
import type { ConversationMessage } from "../../conversation/l0-recorder.js";
import type { LLMRunParams, LLMRunner } from "../../types.js";
import { StorageAdapter } from "../../storage/adapter.js";
import { LocalStorageBackend } from "../../storage/local-backend.js";
import { VectorStore } from "../../store/sqlite/memory-store.js";
import { taskIdToLevel, taskIdToMetricName, taskIdToTokenMetricPrefix } from "../../report/metric-tracking-runner.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l1-collision-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeConversation(): ConversationMessage[] {
  return [
    {
      id: "msg-15",
      role: "user",
      content: "我们决定调整灰度策略，方案 C 的首日灰度比例从 10% 改为 15%，第二天达标后再升到 50%。",
      timestamp: Date.parse("2026-09-15T10:00:00.000Z"),
    },
    {
      id: "msg-16",
      role: "user",
      content: "另外正式上线日期从 9 月 18 日顺延到 2026 年 9 月 22 日，顺便记一下我平时喝美式不加糖。",
      timestamp: Date.parse("2026-09-16T12:30:00.000Z"),
    },
  ];
}

function buildScenarioLlmRunner(onCollisionMerge: (p: LLMRunParams) => Promise<string>): LLMRunner {
  return {
    run: async (runParams: LLMRunParams): Promise<string> => {
      if (runParams.taskId === "l1-extraction") {
        return JSON.stringify([
          {
            scene_name: "讨论上线发布计划与个人偏好",
            message_ids: ["msg-15", "msg-16"],
            memories: [
              {
                content: "用户所在项目的方案 C 首日灰度比例调整为 15%，次日达标升至 50%",
                type: "episodic",
                priority: 85,
                source_message_ids: ["msg-15"],
                metadata: {},
              },
              {
                content: "用户所在项目正式上线计划调整为 2026 年 9 月 22 日",
                type: "episodic",
                priority: 85,
                source_message_ids: ["msg-16"],
                metadata: {},
              },
              {
                content: "用户平时喜欢喝不加糖的美式咖啡",
                type: "persona",
                priority: 65,
                source_message_ids: ["msg-16"],
                metadata: {},
              },
            ],
          },
        ]);
      }

      if (runParams.traceName === "memory.l1-collision-merge") {
        expect(taskIdToMetricName(runParams.taskId)).toBe("l1_dedup_credit_rate");
        expect(taskIdToTokenMetricPrefix(runParams.taskId)).toBe("l1_dedup");
        expect(taskIdToLevel(runParams.taskId)).toBe("L1");
        return onCollisionMerge(runParams);
      }

      if (runParams.taskId === "l1-conflict-detection") {
        const ids = [...runParams.prompt.matchAll(/record_id:\s*(m_[A-Za-z0-9_]+)/g)].map((m) => m[1]!);
        expect(ids).toHaveLength(3);
        return JSON.stringify([
          {
            record_id: ids[0],
            action: "update",
            target_ids: ["old_plan_1"],
            merged_content: "用户所在项目采用方案 C：首日灰度 15%，计划 2026 年 9 月 18 日上线",
            merged_type: "episodic",
            merged_priority: 88,
            merged_timestamps: ["2026-09-10T10:00:00.000Z", "2026-09-15T10:00:00.000Z"],
          },
          {
            record_id: ids[1],
            action: "update",
            target_ids: ["old_plan_1"],
            merged_content: "用户所在项目计划于 2026 年 9 月 22 日上线，首日灰度 10%",
            merged_type: "episodic",
            merged_priority: 88,
            merged_timestamps: ["2026-09-10T10:00:00.000Z", "2026-09-16T12:30:00.000Z"],
          },
          { record_id: ids[2], action: "store", target_ids: [] },
        ]);
      }

      throw new Error(`Unexpected taskId=${runParams.taskId} traceName=${runParams.traceName}`);
    },
  };
}

function seedRealSqliteStore(baseDir: string): VectorStore {
  const store = new VectorStore(path.join(baseDir, "vectors.db"), 0);
  store.init();
  const baseRecord = {
    type: "episodic" as const,
    priority: 80,
    scene_name: "发布计划讨论",
    source_message_ids: ["msg-10"],
    metadata: {},
    timestamps: ["2026-09-10T10:00:00.000Z"],
    createdAt: "2026-09-10T10:00:00.000Z",
    updatedAt: "2026-09-10T10:00:00.000Z",
    version: 1,
    sessionKey: "sess-1217",
    sessionId: "sess-1217",
    teamId: "team-1",
    userId: "user-1",
    agentId: "agent-1",
  };
  store.upsertL1(
    { ...baseRecord, id: "old_plan_1", content: "用户所在项目计划于 2026 年 9 月 18 日正式上线，方案 C 首日灰度从 10% 开始" },
    undefined,
  );
  store.upsertL1({ ...baseRecord, id: "unrelated_same_session", content: "团队代码仓库默认分支是 main" }, undefined);
  store.upsertL1(
    {
      ...baseRecord,
      id: "other_tenant_secret",
      sessionKey: "sess-other",
      sessionId: "sess-other",
      teamId: "team-other",
      userId: "user-other",
      agentId: "agent-other",
      content: "其他租户机密计划",
    },
    undefined,
  );
  return store;
}

describe("extractL1Memories + real SQLite FTS5 VectorStore end-to-end (issue #1217)", () => {
  it("merges same-batch colliding updates into ONE row, preserves latest event_time, isolates SQLite targets, and propagates IsolationFilter", async () => {
    const baseDir = createTempDir();
    const store = seedRealSqliteStore(baseDir);

    try {
      const querySpy = vi.spyOn(store, "queryL1Records");
      let mergePrompt = "";
      const runner = buildScenarioLlmRunner(async (runParams) => {
        mergePrompt = runParams.prompt;
        return `<think>comparing {"draft": true}</think>
\`\`\`json
{
  "merged_content": "用户所在项目采用方案 C：首日灰度比例为 15%（次日达标升至 50%），正式上线计划调整为 2026 年 9 月 22 日",
  "merged_type": "episodic",
  "merged_priority": 90,
  "merged_timestamps": ["2026-09-10T10:00:00.000Z", "2026-09-15T10:00:00.000Z", "2026-09-16T12:30:00.000Z"]
}
\`\`\``;
      });

      const result = await extractL1Memories({
        messages: makeConversation(),
        sessionKey: "sess-1217",
        sessionId: "sess-1217",
        teamId: "team-1",
        userId: "user-1",
        agentId: "agent-1",
        baseDir,
        config: {},
        storage: new StorageAdapter(new LocalStorageBackend(baseDir)),
        options: { enableDedup: true, vectorStore: store, llmRunner: runner },
      });

      expect(result.success).toBe(true);
      expect(result.extractedCount).toBe(3);
      expect(result.storedCount).toBe(2);

      const sessionRows = store.queryL1Records({ teamId: "team-1", userId: "user-1", agentId: "agent-1", sessionId: "sess-1217" });
      expect(sessionRows.some((r) => r.record_id === "old_plan_1")).toBe(false);
      const planRows = sessionRows.filter((r) => r.content.includes("上线") || r.content.includes("灰度"));
      expect(planRows).toHaveLength(1);
      expect(planRows[0]!.content).toContain("15%");
      expect(planRows[0]!.content).toContain("9 月 22 日");
      expect(sessionRows.some((r) => r.content.includes("美式咖啡"))).toBe(true);

      // Latest memory (Turn 16) was chosen as keeper so v2.0.4 l1-writer preserves its event_time.
      const mergedStored = result.records.find((r) => r.content.includes("15%"));
      expect(mergedStored?.timestamps).toEqual(
        expect.arrayContaining(["2026-09-10T10:00:00.000Z", "2026-09-16T12:30:00.000Z"]),
      );

      // SQLite ignores recordIds: verify targetItems isolation + chronological ordering.
      expect(mergePrompt).toContain("old_plan_1");
      expect(mergePrompt).not.toContain("unrelated_same_session");
      expect(mergePrompt).not.toContain("other_tenant_secret");
      expect(mergePrompt.indexOf("15%")).toBeLessThan(mergePrompt.indexOf("9 月 22 日"));

      expect(querySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: "team-1",
          userId: "user-1",
          agentId: "agent-1",
          sessionId: "sess-1217",
          recordIds: ["old_plan_1"],
        }),
      );
    } finally {
      store.close();
    }
  });

  it("FAILS CLOSED when collision-merge LLM throws: preserves old_plan_1 in SQLite, commits ZERO conflicting replacements, keeps unrelated memory", async () => {
    const baseDir = createTempDir();
    const store = seedRealSqliteStore(baseDir);

    try {
      const deleteSpy = vi.spyOn(store, "deleteL1Batch");
      const warn = vi.fn();
      const runner = buildScenarioLlmRunner(async () => {
        throw new Error("provider 503 timeout");
      });

      const result = await extractL1Memories({
        messages: makeConversation(),
        sessionKey: "sess-1217",
        sessionId: "sess-1217",
        teamId: "team-1",
        userId: "user-1",
        agentId: "agent-1",
        baseDir,
        config: {},
        storage: new StorageAdapter(new LocalStorageBackend(baseDir)),
        logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
        options: { enableDedup: true, vectorStore: store, llmRunner: runner },
      });

      expect(result.success).toBe(true);
      expect(result.storedCount).toBe(1);
      expect(result.records.map((r) => r.content)).toEqual(["用户平时喜欢喝不加糖的美式咖啡"]);

      expect(deleteSpy).not.toHaveBeenCalled();
      const sessionRows = store.queryL1Records({ teamId: "team-1", userId: "user-1", agentId: "agent-1", sessionId: "sess-1217" });
      expect(sessionRows).toHaveLength(3); // old_plan_1 + unrelated_same_session + coffee
      const planRows = sessionRows.filter((r) => r.content.includes("上线") || r.content.includes("灰度"));
      expect(planRows).toHaveLength(1);
      expect(planRows[0]!.record_id).toBe("old_plan_1");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("fail closed"));
    } finally {
      store.close();
    }
  });
});

describe("resolveTargetCollisions orthogonal unit edge cases", () => {
  const makeMem = (id: string, content: string, eventTime: string): ExtractedMemory & { record_id: string } => ({
    record_id: id,
    content,
    type: "episodic",
    priority: 80,
    source_message_ids: [],
    metadata: {},
    scene_name: "scene",
    event_time: eventTime,
  });

  it.each([
    ["non-JSON prose", "Sorry, I cannot merge these memories."],
    ["truncated/invalid JSON", '{"merged_content": "broken'],
    ["empty/whitespace merged_content", '{"merged_content": "   ", "merged_type": "episodic"}'],
  ])("fails closed on malformed merge output (%s) without affecting unrelated decisions", async (_label, badOutput) => {
    const memories = [
      makeMem("m1", "rollout 15%", "2026-09-15T01:00:00.000Z"),
      makeMem("m2", "launch 9/22", "2026-09-16T01:00:00.000Z"),
      makeMem("m3", "coffee preference", "2026-09-16T02:00:00.000Z"),
    ];
    const decisions: DedupDecision[] = [
      { record_id: "m1", action: "update", target_ids: ["old_1"], merged_content: "A" },
      { record_id: "m2", action: "update", target_ids: ["old_1"], merged_content: "B" },
      { record_id: "m3", action: "store", target_ids: [] },
    ];

    const resolved = await resolveTargetCollisions({
      decisions,
      memories,
      llmRunner: { run: async () => badOutput },
    });

    expect(resolved).toEqual([
      { record_id: "m1", action: "skip", target_ids: [], merged_content: undefined, merged_type: undefined, merged_priority: undefined, merged_timestamps: undefined },
      { record_id: "m2", action: "skip", target_ids: [], merged_content: undefined, merged_type: undefined, merged_priority: undefined, merged_timestamps: undefined },
      { record_id: "m3", action: "store", target_ids: [] },
    ]);
  });

  it("handles transitive bridge collisions (A->[t1], B->[t1,t2], C->[t2]): merges on success, skips ALL 3 on failure, never mutates input", async () => {
    const memories = [
      makeMem("m1", "version A", "2026-09-15T01:00:00.000Z"),
      makeMem("m2", "version B", "2026-09-16T01:00:00.000Z"),
      makeMem("m3", "version C", "2026-09-17T01:00:00.000Z"),
      makeMem("m4", "unrelated fact", "2026-09-17T02:00:00.000Z"),
    ];
    const inputDecisions: DedupDecision[] = [
      { record_id: "m1", action: "update", target_ids: ["t1"], merged_content: "A" },
      { record_id: "m2", action: "merge", target_ids: ["t1", "t2"], merged_content: "B" },
      { record_id: "m3", action: "update", target_ids: ["t2"], merged_content: "C" },
      { record_id: "m4", action: "store", target_ids: [] },
    ];
    const snapshot = structuredClone(inputDecisions);

    let orderSeen = "";
    const ok = await resolveTargetCollisions({
      decisions: inputDecisions,
      memories,
      llmRunner: {
        run: async (p) => {
          orderSeen = p.prompt;
          return JSON.stringify({ merged_content: "merged A+B+C", merged_type: "episodic", merged_priority: 92 });
        },
      },
    });

    expect(inputDecisions).toEqual(snapshot);
    expect(orderSeen.indexOf("version A")).toBeLessThan(orderSeen.indexOf("version B"));
    expect(orderSeen.indexOf("version B")).toBeLessThan(orderSeen.indexOf("version C"));
    expect(ok).toEqual([
      { record_id: "m1", action: "skip", target_ids: [], merged_content: undefined, merged_type: undefined, merged_priority: undefined, merged_timestamps: undefined },
      { record_id: "m2", action: "skip", target_ids: [], merged_content: undefined, merged_type: undefined, merged_priority: undefined, merged_timestamps: undefined },
      { record_id: "m3", action: "merge", target_ids: ["t1", "t2"], merged_content: "merged A+B+C", merged_type: "episodic", merged_priority: 92 },
      { record_id: "m4", action: "store", target_ids: [] },
    ]);

    const failed = await resolveTargetCollisions({
      decisions: inputDecisions,
      memories,
      llmRunner: { run: async () => { throw new Error("merge llm down"); } },
    });
    expect(failed.map((d) => [d.record_id, d.action, d.target_ids])).toEqual([
      ["m1", "skip", []],
      ["m2", "skip", []],
      ["m3", "skip", []],
      ["m4", "store", []],
    ]);
  });

  it("ignores hallucinated record_ids absent from `memories` so a valid single update is not falsely fail-closed skipped", async () => {
    const memories = [makeMem("m_real", "real update", "2026-09-16T00:00:00.000Z")];
    const decisions: DedupDecision[] = [
      { record_id: "m_real", action: "update", target_ids: ["old_1"], merged_content: "updated real" },
      { record_id: "m_hallucinated", action: "update", target_ids: ["old_1"], merged_content: "ghost" },
    ];
    const runSpy = vi.fn(async () => { throw new Error("should not be called"); });

    const resolved = await resolveTargetCollisions({ decisions, memories, llmRunner: { run: runSpy } });
    expect(runSpy).not.toHaveBeenCalled();
    expect(resolved.find((d) => d.record_id === "m_real")).toMatchObject({
      action: "update",
      target_ids: ["old_1"],
      merged_content: "updated real",
    });
  });
});
