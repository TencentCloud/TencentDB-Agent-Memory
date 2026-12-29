import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { StoragePaths } from "../core/storage/types.js";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { legacyPipelineTimerMember, parsePipelineTimerMember } from "../core/state/timer-member.js";
import { parseConfig } from "../config.js";
import { CheckpointManager } from "./checkpoint.js";
import { buildProfileL2Key, createL2Runner, createL3Runner, createStatefulPipelineManager } from "./pipeline-factory.js";
import { syncSceneIndex } from "../core/scene/scene-index.js";
import type { MemoryRecord } from "../core/record/l1-writer.js";
import type { LLMRunner } from "../core/types.js";

const quietLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeRecord(
  id: string,
  updatedAt: string,
  content: string,
  overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
  return {
    id,
    content,
    type: "episodic",
    priority: 50,
    scene_name: "",
    source_message_ids: [],
    metadata: {},
    timestamps: [updatedAt],
    createdAt: updatedAt,
    updatedAt,
    version: 1,
    sessionKey: "s1",
    sessionId: "s1",
    teamId: "default",
    userId: "default",
    agentId: "default",
    ...overrides,
  };
}

const SCENE_FILE = "scene-main.md";
const SCENE_RAW = [
  "-----META-START-----",
  "created: 2026-01-01T00:00:00.000Z",
  "updated: 2026-01-01T00:00:00.000Z",
  "summary: 测试",
  "heat: 1",
  "-----META-END-----",
  "",
  "# 场景",
  "- 记录",
].join("\n");

function makeControlledRunner(options?: {
  failOnCall?: number;
  failWhenPromptContains?: string;
}): { runner: LLMRunner; prompts: string[] } {
  const prompts: string[] = [];
  let call = 0;
  const runner: LLMRunner = {
    async run(params) {
      call++;
      prompts.push(params.prompt);
      if (options?.failOnCall === call) throw new Error("controlled LLM failure");
      if (options?.failWhenPromptContains && params.prompt.includes(options.failWhenPromptContains)) {
        throw new Error("controlled group failure");
      }
      const sceneRaw = [
        "-----META-START-----",
        "created: 2026-01-01T00:00:00.000Z",
        "updated: 2026-01-01T00:00:00.000Z",
        "summary: 测试",
        "heat: 1",
        "-----META-END-----",
        "",
        "# 场景",
        `- 记录 ${call}`,
      ].join("\n");
      await params.storage!.writeFile(`${params.storagePrefix}${SCENE_FILE}`, sceneRaw);
      return "";
    },
  };
  return { runner, prompts };
}

describe("L2 watermark incremental extraction (real SQLite + LocalStorage)", () => {
  let tmpDir: string;
  let store: VectorStore;
  let storage: StorageAdapter;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "tdai-l2-watermark-"));
    storage = new StorageAdapter(new LocalStorageBackend(tmpDir));
    store = new VectorStore(path.join(tmpDir, "vectors.db"), 0, quietLogger);
    store.init();
    expect(store.isDegraded()).toBe(false);
  });

  afterEach(async () => {
    store.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeRunner(
    llmRunner: LLMRunner,
    cfg = parseConfig({}),
    logger = quietLogger,
  ) {
    return createL2Runner({
      pluginDataDir: tmpDir,
      cfg,
      openclawConfig: undefined,
      vectorStore: store,
      logger,
      instanceId: "inst",
      llmRunner,
      storage,
    });
  }

  it("sends only new L1 records after the watermark and recovers it from checkpoint after restart", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    store.upsertL1(makeRecord("m1", "2026-01-01T00:00:00.000Z", "MEM_ONE"), undefined);
    const first = makeControlledRunner();
    const runner = makeRunner(first.runner);

    const r1 = await runner(sessionKey, undefined);
    expect(first.prompts).toHaveLength(1);
    expect(first.prompts[0]).toContain("MEM_ONE");
    expect(r1?.latestCursor).toBe("2026-01-01T00:00:00.000Z");

    const cp1 = await new CheckpointManager(tmpDir, quietLogger, storage).read();
    expect(cp1.pipeline_states[sessionKey]?.last_extraction_updated_time).toBe("2026-01-01T00:00:00.000Z");

    store.upsertL1(makeRecord("m2", "2026-01-01T00:05:00.000Z", "MEM_TWO"), undefined);
    const r2 = await runner(sessionKey, r1?.latestCursor);
    expect(first.prompts).toHaveLength(2);
    expect(first.prompts[1]).toContain("MEM_TWO");
    expect(first.prompts[1]).not.toContain("MEM_ONE");
    expect(r2?.latestCursor).toBe("2026-01-01T00:05:00.000Z");

    // Simulate process restart: fresh runner + no state cursor passed. The
    // checkpoint copy must recover the watermark so old records are not re-fed.
    store.upsertL1(makeRecord("m3", "2026-01-01T00:10:00.000Z", "MEM_THREE"), undefined);
    const restarted = makeControlledRunner();
    const r3 = await makeRunner(restarted.runner)(sessionKey, undefined);
    expect(restarted.prompts).toHaveLength(1);
    expect(restarted.prompts[0]).toContain("MEM_THREE");
    expect(restarted.prompts[0]).not.toContain("MEM_ONE");
    expect(restarted.prompts[0]).not.toContain("MEM_TWO");
    expect(r3?.latestCursor).toBe("2026-01-01T00:10:00.000Z");
  });

  it("default-scope timer member carries normalized tenant and rounds-trip the state cursor", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    const backend = new LocalStateBackend();
    const manager = createStatefulPipelineManager(parseConfig({}), backend, "inst", quietLogger);

    await manager.advanceL2TimerAfterL1(sessionKey, "inst");
    const expired = await backend.getExpiredTimers("inst", Date.now() + 60_000);
    expect(expired).toHaveLength(1);
    const parsed = parsePipelineTimerMember(expired[0]!.member);
    expect(parsed.sessionId).toBe(sessionKey);
    expect(parsed.teamId).toBe("default");
    expect(parsed.agentId).toBe("default");
    expect(expired[0]!.member.startsWith("scope:")).toBe(true);

    // Worker writes the cursor under the timer task's tenant; executeL2 reads
    // with the same normalized tenant and must hit it.
    await backend.updateSessionState(
      "inst",
      sessionKey,
      { last_extraction_updated_time: "2026-01-01T00:05:00.000Z" },
      parsed.teamId,
      parsed.agentId,
    );
    const state = await backend.getSessionState("inst", sessionKey, "default", "default");
    expect(state?.last_extraction_updated_time).toBe("2026-01-01T00:05:00.000Z");

    // armL2MaxInterval must remove any legacy unscoped timer and arm the same
    // scoped member, leaving no orphan duplicate.
    await backend.setTimer("inst", legacyPipelineTimerMember(sessionKey, "L2_schedule"), Date.now() + 5_000);
    await manager.armL2MaxInterval(sessionKey, "inst");
    expect(await backend.getExpiredTimers("inst", Date.now() + 10_000)).toHaveLength(0);
    const later = await backend.getExpiredTimers("inst", Date.now() + 4_000_000);
    expect(later).toHaveLength(1);
    expect(later[0]!.member).toBe(expired[0]!.member);
    await backend.destroy();
  });

  it("caps L1 reads and splits same-updated_time groups strictly by budget without loss", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    const records = [
      makeRecord("m1", "2026-01-01T00:00:00.000Z", "MEM_1"),
      makeRecord("m2", "2026-01-01T00:01:00.000Z", "MEM_2"),
      makeRecord("m3", "2026-01-01T00:01:00.000Z", "MEM_3"),
      makeRecord("m4", "2026-01-01T00:02:00.000Z", "MEM_4"),
      makeRecord("m5", "2026-01-01T00:02:00.000Z", "MEM_5"),
      makeRecord("m6", "2026-01-01T00:03:00.000Z", "MEM_6"),
    ];
    for (const r of records) store.upsertL1(r, undefined);

    const limited = store.queryL1Records({
      teamId: "default",
      agentId: "default",
      sessionId: "s1",
      limit: 2,
    });
    expect(limited.map((r) => r.record_id)).toEqual(["m1", "m2"]);

    const cfg = parseConfig({});
    cfg.persona.l2MaxRecordsPerRun = 2;
    cfg.persona.l2MaxCharsPerRun = 100_000;
    const controlled = makeControlledRunner();
    const runner = makeRunner(controlled.runner, cfg);

    const seen: string[] = [];
    let cursor: string | undefined;
    let cursorId: string | undefined;
    for (let i = 0; i < 10; i++) {
      const result = await runner(sessionKey, cursor, cursorId);
      const prompt = controlled.prompts[controlled.prompts.length - 1] ?? "";
      for (const r of records) {
        if (prompt.includes(r.content)) seen.push(r.id);
      }
      if (!result?.hasMore) break;
      cursor = result.latestCursor;
      cursorId = result.latestRecordId;
    }
    expect(seen.sort()).toEqual(records.map((r) => r.id).sort());
    expect(new Set(seen).size).toBe(records.length);
    // maxRecords=2 is enforced strictly; m2/m3 share updated_time and are
    // split across batches via the composite (updated_time, record_id) cursor.
    const firstPrompt = controlled.prompts[0]!;
    expect(firstPrompt).toContain("MEM_1");
    expect(firstPrompt).toContain("MEM_2");
    expect(firstPrompt).not.toContain("MEM_3");
    expect(firstPrompt).not.toContain("MEM_4");
  });

  it("does not advance the cursor when extraction fails and retries on the next run", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    store.upsertL1(makeRecord("m1", "2026-01-01T00:00:00.000Z", "MEM_ONE"), undefined);
    store.upsertL1(makeRecord("m2", "2026-01-01T00:01:00.000Z", "MEM_TWO"), undefined);

    const failing = makeControlledRunner({ failOnCall: 1 });
    const runner = makeRunner(failing.runner);
    const failed = await runner(sessionKey, undefined);
    if (failed && "latestCursor" in failed) {
      expect(failed.latestCursor).toBeUndefined();
    }
    const cpAfterFail = await new CheckpointManager(tmpDir, quietLogger, storage).read();
    expect(cpAfterFail.pipeline_states[sessionKey]?.last_extraction_updated_time ?? "").toBe("");

    const ok = makeControlledRunner();
    const recovered = await makeRunner(ok.runner)(sessionKey, undefined);
    expect(ok.prompts[0]).toContain("MEM_ONE");
    expect(ok.prompts[0]).toContain("MEM_TWO");
    expect(recovered?.latestCursor).toBe("2026-01-01T00:01:00.000Z");
  });

  it("enforces full recalibration only after a complete chunked sweep and keeps default 0 unchanged", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    const records = Array.from({ length: 5 }, (_, i) => makeRecord(
      `m${i + 1}`,
      `2026-01-01T00:0${i}:00.000Z`,
      `CAL_${i + 1}`,
    ));
    for (const r of records) store.upsertL1(r, undefined);

    // Default 0: normal incremental first run consumes all 5 in one batch.
    const cfgDefault = parseConfig({});
    cfgDefault.persona.l2FullRecalibrationHours = 0;
    const defaultRun = makeControlledRunner();
    await makeRunner(defaultRun.runner, cfgDefault)(sessionKey, undefined);
    expect(defaultRun.prompts).toHaveLength(1);
    const cpDefault = await new CheckpointManager(tmpDir, quietLogger, storage).read();
    const savedCursor = cpDefault.pipeline_states[sessionKey]?.last_extraction_updated_time;
    expect(savedCursor).toBe(records[4]!.updatedAt);
    expect(cpDefault.pipeline_states[sessionKey]?.l2_full_recalibration_at ?? "").toBe("");

    // Mark calibration as stale (2h ago) with a 1h interval → force full sweep.
    const cpManager = new CheckpointManager(tmpDir, quietLogger, storage);
    const cpMut = await cpManager.read();
    cpMut.pipeline_states[sessionKey]!.l2_full_recalibration_at = new Date(Date.now() - 2 * 3_600_000).toISOString();
    cpMut.pipeline_states[sessionKey]!.l2_full_recalibration_cursor = "";
    await cpManager.write(cpMut);

    const cfgFull = parseConfig({});
    cfgFull.persona.l2FullRecalibrationHours = 1;
    cfgFull.persona.l2MaxRecordsPerRun = 2;
    cfgFull.persona.l2MaxCharsPerRun = 100_000;
    const controlled = makeControlledRunner();
    const runner = makeRunner(controlled.runner, cfgFull);

    const seen: string[] = [];
    let cursor: string | undefined = savedCursor;
    let runs = 0;
    let completed = false;
    for (let i = 0; i < 10; i++) {
      runs++;
      const result = await runner(sessionKey, cursor);
      const prompt = controlled.prompts[controlled.prompts.length - 1] ?? "";
      for (const r of records) {
        if (prompt.includes(r.content)) seen.push(r.id);
      }
      const cp = await cpManager.read();
      const state = cp.pipeline_states[sessionKey]!;
      if (!result?.hasMore) {
        // Completed sweep must record calibration time and clear progress.
        expect(state.l2_full_recalibration_cursor).toBe("");
        expect(state.l2_full_recalibration_at).not.toBe(cpMut.pipeline_states[sessionKey]!.l2_full_recalibration_at);
        completed = true;
        break;
      }
      // Partial sweep must NOT write calibration timestamp, only progress.
      expect(state.l2_full_recalibration_at).toBe(cpMut.pipeline_states[sessionKey]!.l2_full_recalibration_at);
      expect(state.l2_full_recalibration_cursor).toBe(result.latestCursor);
      cursor = result.latestCursor;
    }
    expect(completed).toBe(true);
    expect(runs).toBeGreaterThan(1);
    expect(seen.sort()).toEqual(records.map((r) => r.id).sort());
    expect(new Set(seen).size).toBe(records.length);

    // After completion the same config is not due; no further LLM call.
    const callsBefore = controlled.prompts.length;
    const cpAfter = await cpManager.read();
    const calibrationAt = cpAfter.pipeline_states[sessionKey]!.l2_full_recalibration_at;
    const post = await runner(sessionKey, cpAfter.pipeline_states[sessionKey]!.last_extraction_updated_time);
    expect(post).toEqual({ skipped: true });
    expect(controlled.prompts).toHaveLength(callsBefore);
    expect((await cpManager.read()).pipeline_states[sessionKey]!.l2_full_recalibration_at).toBe(calibrationAt);
  });

  it("L3 full recalibration bypasses the trigger and records timestamp after a successful generation", async () => {
    await storage.writeFile(StoragePaths.sceneBlock("s"), SCENE_RAW);
    await syncSceneIndex(tmpDir, storage);
    // Existing persona body so the normal trigger has nothing to do.
    await storage.writeFile(StoragePaths.persona, "# Persona\n- old fact\n");

    const cpManager = new CheckpointManager(tmpDir, quietLogger, storage);
    const cpBefore = await cpManager.read();
    const oldCalibration = new Date(Date.now() - 2 * 3_600_000).toISOString();
    cpBefore.last_l3_full_recalibration_at = oldCalibration;
    await cpManager.write(cpBefore);

    let calls = 0;
    const prompts: string[] = [];
    const llmRunner: LLMRunner = {
      async run(params) {
        calls++;
        prompts.push(params.prompt);
        await params.storage!.writeFile("persona.md", "# Persona\n- refreshed fact\n");
        return "";
      },
    };
    const cfg = parseConfig({});
    cfg.persona.l3FullRecalibrationHours = 1;
    const runner = createL3Runner({
      pluginDataDir: tmpDir,
      cfg,
      openclawConfig: undefined,
      vectorStore: store,
      logger: quietLogger,
      instanceId: "inst",
      llmRunner,
      storage,
    });

    await runner();
    expect(calls).toBe(1);
    expect(prompts[0]).toContain("场景");
    const cpAfter = await cpManager.read();
    expect(cpAfter.last_l3_full_recalibration_at).toBeDefined();
    expect(cpAfter.last_l3_full_recalibration_at).not.toBe(oldCalibration);
    expect(await storage.readFile(StoragePaths.persona)).toContain("refreshed fact");

    // Not due anymore: normal trigger does not fire and calibration time stays.
    await runner();
    expect(calls).toBe(1);
    expect((await cpManager.read()).last_l3_full_recalibration_at).toBe(cpAfter.last_l3_full_recalibration_at);
  });

  it("advances only to the safely consumed prefix when one group fails", async () => {
    // Legacy session key (non-profile) groups records by their own isolation
    // tuple, so one L2 batch can contain two groups.
    const sessionKey = "legacy-session-groups";
    store.upsertL1(makeRecord("a1", "2026-01-01T00:00:00.000Z", "OK_A", {
      sessionKey,
      teamId: "team-a",
      agentId: "agent-a",
    }), undefined);
    store.upsertL1(makeRecord("b1", "2026-01-01T00:01:00.000Z", "FAIL_B", {
      sessionKey,
      teamId: "team-b",
      agentId: "agent-b",
    }), undefined);

    const controlled = makeControlledRunner({ failWhenPromptContains: "FAIL_B" });
    const result = await makeRunner(controlled.runner)(sessionKey, undefined);
    expect(result?.latestCursor).toBe("2026-01-01T00:00:00.000Z");
    expect(result?.hasMore).toBe(false);
    const cp = await new CheckpointManager(tmpDir, quietLogger, storage).read();
    expect(cp.pipeline_states[sessionKey]?.last_extraction_updated_time).toBe("2026-01-01T00:00:00.000Z");
  });

  it("paginates a same-updated_time group larger than the read cap via composite cursor without loss", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    const sameTs = "2026-01-01T00:00:00.000Z";
    const records = Array.from({ length: 5 }, (_, i) => makeRecord(
      `same-${i + 1}`,
      sameTs,
      `SAME_${i + 1}`,
    ));
    for (const r of records) store.upsertL1(r, undefined);

    // Composite store semantics: timestamp-only strict > skips the rest of the
    // group; (updated_time, record_id) returns the remaining sibling.
    expect(store.queryL1Records({
      teamId: "default",
      agentId: "default",
      sessionId: "s1",
      updatedAfter: sameTs,
      limit: 10,
    })).toEqual([]);
    expect(store.queryL1Records({
      teamId: "default",
      agentId: "default",
      sessionId: "s1",
      updatedAfter: sameTs,
      afterRecordId: "same-4",
      limit: 10,
    }).map((r) => r.record_id)).toEqual(["same-5"]);

    const cfg = parseConfig({});
    cfg.persona.l2MaxRecordsPerRun = 2;
    cfg.persona.l2MaxCharsPerRun = 100_000;
    const controlled = makeControlledRunner();
    const runner = makeRunner(controlled.runner, cfg);

    const seen: string[] = [];
    let cursor: string | undefined;
    let cursorId: string | undefined;
    for (let i = 0; i < 10; i++) {
      const result = await runner(sessionKey, cursor, cursorId);
      const prompt = controlled.prompts[controlled.prompts.length - 1] ?? "";
      for (const r of records) {
        if (prompt.includes(r.content)) seen.push(r.id);
      }
      if (!result?.hasMore) break;
      cursor = result.latestCursor;
      cursorId = result.latestRecordId;
    }
    expect(seen.sort()).toEqual(records.map((r) => r.id).sort());
    expect(new Set(seen).size).toBe(records.length);
  });

  it("does not record calibration when the L1 query fails", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    store.upsertL1(makeRecord("m1", "2026-01-01T00:00:00.000Z", "MEM_ONE"), undefined);
    const cpManager = new CheckpointManager(tmpDir, quietLogger, storage);
    const cp = await cpManager.read();
    const oldCalibration = new Date(Date.now() - 2 * 3_600_000).toISOString();
    cp.pipeline_states[sessionKey] = {
      ...(cp.pipeline_states[sessionKey] ?? {
        conversation_count: 0,
        last_extraction_time: "",
        last_extraction_updated_time: "",
        last_active_time: 0,
        l2_pending_l1_count: 0,
        warmup_threshold: 0,
        l2_last_extraction_time: "",
      }),
      l2_full_recalibration_at: oldCalibration,
      l2_full_recalibration_cursor: "",
    };
    await cpManager.write(cp);

    const cfg = parseConfig({});
    cfg.persona.l2FullRecalibrationHours = 1;
    const controlled = makeControlledRunner();
    const runner = makeRunner(controlled.runner, cfg);
    const original = store.queryL1Records.bind(store);
    store.queryL1Records = () => { throw new Error("injected query failure"); };
    try {
      await expect(runner(sessionKey, undefined)).rejects.toThrow("injected query failure");
    } finally {
      store.queryL1Records = original;
    }
    const cpAfter = await cpManager.read();
    expect(cpAfter.pipeline_states[sessionKey]?.l2_full_recalibration_at).toBe(oldCalibration);
    expect(cpAfter.pipeline_states[sessionKey]?.l2_full_recalibration_cursor ?? "").toBe("");
    expect(controlled.prompts).toHaveLength(0);
  });

  it("restores non-default tenant states under their own scope and timer tenant", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "teamA",
      userId: "userA",
      agentId: "agentA",
      sessionId: "s1",
    });
    const backend = new LocalStateBackend();
    const manager = createStatefulPipelineManager(parseConfig({}), backend, "inst", quietLogger);
    await manager.start({
      [sessionKey]: {
        conversation_count: 0,
        last_extraction_time: "",
        last_extraction_updated_time: "2026-01-01T00:05:00.000Z",
        last_extraction_record_id: "m5",
        last_active_time: Date.now(),
        l2_pending_l1_count: 0,
        warmup_threshold: 0,
        l2_last_extraction_time: "",
      },
    });
    const scoped = await backend.getSessionState("inst", sessionKey, "teamA", "agentA");
    expect(scoped?.last_extraction_updated_time).toBe("2026-01-01T00:05:00.000Z");
    expect(scoped?.last_extraction_record_id).toBe("m5");
    expect(await backend.getSessionState("inst", sessionKey, "default", "default")).toBeNull();

    await manager.advanceL2TimerAfterL1(sessionKey, "inst");
    const expired = await backend.getExpiredTimers("inst", Date.now() + 60_000);
    expect(expired).toHaveLength(1);
    const parsed = parsePipelineTimerMember(expired[0]!.member);
    expect(parsed.teamId).toBe("teamA");
    expect(parsed.agentId).toBe("agentA");
    await backend.destroy();
  });

  it("fails calibration without writing timestamp when the store is degraded", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    const cpManager = new CheckpointManager(tmpDir, quietLogger, storage);
    const cp = await cpManager.read();
    const oldCalibration = new Date(Date.now() - 2 * 3_600_000).toISOString();
    cp.pipeline_states[sessionKey] = {
      ...(cp.pipeline_states[sessionKey] ?? {
        conversation_count: 0,
        last_extraction_time: "",
        last_extraction_updated_time: "",
        last_active_time: 0,
        l2_pending_l1_count: 0,
        warmup_threshold: 0,
        l2_last_extraction_time: "",
      }),
      l2_full_recalibration_at: oldCalibration,
    };
    await cpManager.write(cp);

    const cfg = parseConfig({});
    cfg.persona.l2FullRecalibrationHours = 1;
    const original = store.isDegraded.bind(store);
    store.isDegraded = () => true;
    try {
      await expect(makeRunner(makeControlledRunner().runner, cfg)(sessionKey, undefined))
        .rejects.toThrow("VectorStore unavailable");
    } finally {
      store.isDegraded = original;
    }
    expect((await cpManager.read()).pipeline_states[sessionKey]?.l2_full_recalibration_at)
      .toBe(oldCalibration);
  });

  it("enforces maxChars for same-timestamp records instead of expanding the group", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    const sameTs = "2026-01-01T00:00:00.000Z";
    const records = Array.from({ length: 4 }, (_, i) => makeRecord(
      `same-${i + 1}`,
      sameTs,
      `BUDGET_${i + 1}_` + "x".repeat(90),
    ));
    for (const r of records) store.upsertL1(r, undefined);

    const cfg = parseConfig({});
    cfg.persona.l2MaxRecordsPerRun = 2;
    cfg.persona.l2MaxCharsPerRun = 150;
    const controlled = makeControlledRunner();
    const runner = makeRunner(controlled.runner, cfg);

    const seen: string[] = [];
    let cursor: string | undefined;
    let cursorId: string | undefined;
    for (let i = 0; i < 10; i++) {
      const result = await runner(sessionKey, cursor, cursorId);
      const prompt = controlled.prompts[controlled.prompts.length - 1] ?? "";
      const inBatch = records.filter((r) => prompt.includes(`BUDGET_${r.id.split("-")[1]}_`));
      expect(inBatch.length).toBeLessThanOrEqual(1);
      for (const r of inBatch) seen.push(r.id);
      if (!result?.hasMore) break;
      cursor = result.latestCursor;
      cursorId = result.latestRecordId;
    }
    expect(seen.sort()).toEqual(records.map((r) => r.id).sort());
  });

  it("uses fetchLimit+1 to avoid an empty follow-up run when backlog equals the cap", async () => {
    const sessionKey = buildProfileL2Key({
      teamId: "default",
      userId: "default",
      agentId: "default",
      sessionId: "s1",
    });
    const records = Array.from({ length: 2 }, (_, i) => makeRecord(
      `m${i + 1}`,
      `2026-01-01T00:0${i}:00.000Z`,
      `EDGE_${i + 1}`,
    ));
    for (const r of records) store.upsertL1(r, undefined);
    const cfg = parseConfig({});
    cfg.persona.l2MaxRecordsPerRun = 2;
    cfg.persona.l2MaxCharsPerRun = 100_000;
    const controlled = makeControlledRunner();
    const runner = makeRunner(controlled.runner, cfg);
    const result = await runner(sessionKey, undefined);
    expect(result?.hasMore).toBeFalsy();
    expect(result?.latestCursor).toBe("2026-01-01T00:01:00.000Z");
    expect(controlled.prompts).toHaveLength(1);
  });

});
