/**
 * Shared fixtures and LLM stubs for the L1 dedupFailFast regressions (#1640).
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseConfig } from "../../../config.js";
import { createL1Runner } from "../../../utils/pipeline-factory.js";
import { CheckpointManager } from "../../../utils/checkpoint.js";
import type { LLMRunner, Logger } from "../../types.js";
import type { EmbeddingService } from "../../store/embedding.js";
import { VectorStore } from "../../store/sqlite/memory-store.js";
import { LocalStorageBackend } from "../../storage/local-backend.js";
import { StorageAdapter } from "../../storage/adapter.js";

export const SESSION_KEY = "session-key-1";
export const SESSION_ID = "session-1";
export const SESSION_ID_B = "session-2";
export const TEAM_ID = "team-1";
export const USER_ID = "user-1";
export const AGENT_ID = "agent-1";
export const TASK_ID = "task-1";

export const MSG_1 = "msg-1";
export const MSG_2 = "msg-2";
export const MSG_3 = "msg-3";
export const MSG_4 = "msg-4";
export const MEMORY_CONTENT = "The user prefers dark mode in the editor.";
export const BASE_TS = Date.UTC(2026, 0, 1);

export type JudgmentMode =
  | "skip"
  | "timeout"
  | "malformed"
  | "invalid-action"
  | "missing-decision"
  | "null-entry"
  | "missing-action"
  | "bad-record-id"
  | "bad-target-ids"
  | "bad-merged-type"
  | "bad-optional-types"
  | "unknown-record-id"
  | "update-empty-targets"
  | "merge-empty-targets"
  | "update-missing-target"
  | "update-extra-target"
  | "merge-extra-target"
  | "update-candidates"
  | "store-all"
  | "skip-all";
export type ExtractionMode =
  | "ok"
  | "throw"
  | "no_json"
  | "parse_fail"
  | "null_entry"
  | "missing_memories"
  | "missing_content"
  | "bad_type"
  | "empty_array"
  | "empty_memories_scene"
  | "two_memories";

export interface StubState {
  messageId: string;
  extractionMode: ExtractionMode;
  judgmentMode: JudgmentMode;
  extractionMessageIds?: string[];
  judgmentModes?: JudgmentMode[];
  judgmentCalls: number;
  extraTargetId?: string;
}

export const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export function createStubRunner(state: StubState): LLMRunner {
  return {
    async run(params: { taskId: string; prompt: string }) {
      if (params.taskId === "l1-extraction") {
        if (state.extractionMode === "throw") throw new Error("LLM extraction request timed out");
        if (state.extractionMode === "no_json") return "no json array in this extraction reply";
        if (state.extractionMode === "parse_fail") return "[this is not valid json]";
        if (state.extractionMode === "empty_array") return "[]";
        if (state.extractionMode === "null_entry") return "[null]";
        if (state.extractionMode === "missing_memories") return JSON.stringify([{ garbage: 1 }]);
        const messageId = state.extractionMessageIds?.shift() ?? state.messageId;
        if (state.extractionMode === "empty_memories_scene") {
          return JSON.stringify([
            { scene_name: "Empty scene", message_ids: [messageId], memories: [] },
          ]);
        }
        if (state.extractionMode === "missing_content") {
          return JSON.stringify([
            { scene_name: "User editor preferences", message_ids: [messageId], memories: [{ type: "persona" }] },
          ]);
        }
        if (state.extractionMode === "bad_type") {
          return JSON.stringify([
            {
              scene_name: "User editor preferences",
              message_ids: [messageId],
              memories: [
                { content: MEMORY_CONTENT, type: "bogus_type", priority: 80, source_message_ids: [messageId], metadata: {} },
              ],
            },
          ]);
        }
        if (state.extractionMode === "two_memories") {
          return JSON.stringify([
            {
              scene_name: "User editor preferences",
              message_ids: [messageId],
              memories: [
                { content: MEMORY_CONTENT, type: "persona", priority: 80, source_message_ids: [messageId], metadata: {} },
                {
                  content: "The user also likes tea in the morning.",
                  type: "persona",
                  priority: 60,
                  source_message_ids: [messageId],
                  metadata: {},
                },
              ],
            },
          ]);
        }
        return JSON.stringify([
          {
            scene_name: "User editor preferences",
            message_ids: [messageId],
            memories: [
              {
                content: MEMORY_CONTENT,
                type: "persona",
                priority: 80,
                source_message_ids: [messageId],
                metadata: {},
              },
            ],
          },
        ]);
      }

      if (params.taskId === "l1-conflict-detection") {
        state.judgmentCalls += 1;
        const mode = state.judgmentModes?.length ? state.judgmentModes.shift()! : state.judgmentMode;
        if (mode === "timeout") throw new Error("LLM request timed out after 180000ms");
        if (mode === "malformed") return "sorry, I cannot produce a JSON decision";
        const recordMatch = params.prompt.match(/### 第 1 条新记忆 \(record_id: ([^)]+)\)/);
        const recordId = recordMatch?.[1] ?? "";
        const allRecordIds = Array.from(
          params.prompt.matchAll(/### 第 \d+ 条新记忆 \(record_id: ([^)]+)\)/g),
        ).map((m) => m[1]);
        const decision = (extra: Record<string, unknown> = {}) =>
          JSON.stringify([{ record_id: recordId, action: "skip", target_ids: [], ...extra }]);
        const promptEntries = params.prompt
          .split(/### 第 \d+ 条新记忆 \(record_id: /)
          .slice(1)
          .map((section) => {
            const closeIdx = section.indexOf(")");
            const id = section.slice(0, closeIdx);
            const candMatch = section.match(/【关联候选 ID】\s*(\[[^\]]*\])/);
            let candidateIds: string[] = [];
            if (candMatch) {
              try {
                const parsed = JSON.parse(candMatch[1]);
                if (Array.isArray(parsed)) candidateIds = parsed.map(String);
              } catch { candidateIds = []; }
            }
            return { id, candidateIds };
          });

        if (mode === "update-extra-target" || mode === "merge-extra-target") {
          return JSON.stringify([
            {
              record_id: recordId,
              action: mode === "merge-extra-target" ? "merge" : "update",
              target_ids: [state.extraTargetId ?? "m_missing_target"],
              merged_content: `Merged: ${MEMORY_CONTENT}`,
              merged_type: "persona",
              merged_priority: 85,
            },
          ]);
        }
        if (mode === "update-missing-target") {
          return JSON.stringify([
            { record_id: recordId, action: "update", target_ids: ["m_missing_target"], merged_content: "Merged content" },
          ]);
        }
        if (mode === "update-candidates") {
          return JSON.stringify(
            promptEntries.map((entry) =>
              entry.candidateIds.length > 0
                ? {
                    record_id: entry.id,
                    action: "update",
                    target_ids: entry.candidateIds,
                    merged_content: `Merged: ${MEMORY_CONTENT}`,
                    merged_type: "persona",
                    merged_priority: 85,
                    merged_timestamps: ["2026-01-01T00:00:00.000Z"],
                  }
                : { record_id: entry.id, action: "store", target_ids: [] },
            ),
          );
        }
        if (mode === "store-all") {
          return JSON.stringify(allRecordIds.map((id) => ({ record_id: id, action: "store", target_ids: [] })));
        }
        if (mode === "skip-all") {
          return JSON.stringify(allRecordIds.map((id) => ({ record_id: id, action: "skip", target_ids: [] })));
        }
        if (mode === "update-empty-targets") return decision({ action: "update", target_ids: [] });
        if (mode === "merge-empty-targets") return decision({ action: "merge", target_ids: [] });
        if (mode === "invalid-action") {
          return JSON.stringify([{ record_id: recordId, action: "nonsense", target_ids: [] }]);
        }
        if (mode === "missing-decision") return "[]";
        if (mode === "null-entry") {
          return JSON.stringify([null, { record_id: recordId, action: "skip", target_ids: [] }]);
        }
        if (mode === "missing-action") return JSON.stringify([{ record_id: recordId, target_ids: [] }]);
        if (mode === "bad-record-id") return JSON.stringify([{ record_id: 123, action: "skip", target_ids: [] }]);
        if (mode === "bad-target-ids") return decision({ target_ids: [123] });
        if (mode === "bad-merged-type") return decision({ merged_type: "bogus_type" });
        if (mode === "bad-optional-types") return decision({ merged_content: 42 });
        if (mode === "unknown-record-id") {
          return JSON.stringify([{ record_id: "m_unknown", action: "skip", target_ids: [] }]);
        }
        return decision();
      }

      throw new Error(`unexpected taskId: ${params.taskId}`);
    },
  };
}

export function makeEmbeddingService(overrides: Partial<EmbeddingService> = {}): EmbeddingService {
  return {
    async embed() { return new Float32Array([1, 0, 0]); },
    async embedBatch(texts: string[]) { return texts.map(() => new Float32Array([1, 0, 0])); },
    getDimensions() { return 3; },
    getProviderInfo() { return { provider: "openai", model: "test-embed" }; },
    isReady() { return true; },
    startWarmup() {},
    ...overrides,
  };
}

/** Return all non-empty JSONL lines written under `<dir>/records/`. */
export function readRecordLines(dir: string): string[] {
  const recordsDir = join(dir, "records");
  if (!existsSync(recordsDir)) return [];
  const lines: string[] = [];
  for (const name of readdirSync(recordsDir)) {
    if (!name.endsWith(".jsonl")) continue;
    lines.push(
      ...readFileSync(join(recordsDir, name), "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0),
    );
  }
  return lines;
}


export type L1Runner = ReturnType<typeof createL1Runner>;

export interface RunnerOptions {
  dedupFailFast: boolean;
  state: StubState;
  logger?: Logger;
  embeddingService?: EmbeddingService;
  instanceId?: string;
}

export interface L1Harness {
  dir: string;
  store: VectorStore;
  storage: StorageAdapter;
  checkpoint: CheckpointManager;
  addL0Message(seq: number, id: string, sessionId?: string): number;
  buildRunner(opts: RunnerOptions): L1Runner;
  cursorOf(): Promise<number>;
  newState(): StubState;
  seedFirstMessage(
    dedupFailFast: boolean,
    logger?: Logger,
  ): Promise<{ state: StubState; runner: L1Runner; cursor1: number }>;
  close(): void;
}

/** Real SQLite FTS store + checkpoint + runner factory for failFast tests. */
export function createL1Harness(prefix = "l1-dedup-fail-fast-"): L1Harness {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = new VectorStore(join(dir, "vectors.db"), 0, noopLogger);
  const init = store.init();
  if (init.needsReindex || store.isDegraded() || !store.isFtsAvailable()) {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    throw new Error("unexpected SQLite store init state in L1 fail-fast harness");
  }
  const storage = new StorageAdapter(new LocalStorageBackend({ rootDir: dir }));
  const checkpoint = new CheckpointManager(dir, noopLogger, storage);

  const addL0Message = (seq: number, id: string, sessionId = SESSION_ID): number => {
    const recordedAtMs = BASE_TS + seq * 60_000;
    const ok = store.upsertL0(
      {
        id,
        sessionKey: SESSION_KEY,
        sessionId,
        teamId: TEAM_ID,
        userId: USER_ID,
        agentId: AGENT_ID,
        taskId: TASK_ID,
        role: "user",
        messageText: `Message ${seq}: remember the user prefers dark mode in the editor.`,
        recordedAt: new Date(recordedAtMs).toISOString(),
        timestamp: recordedAtMs,
      },
      undefined,
    );
    if (!ok) throw new Error(`upsertL0 failed for ${id}`);
    return recordedAtMs;
  };

  const buildRunner = (opts: RunnerOptions): L1Runner => {
    const cfg = parseConfig({
      extraction: {
        dedupFailFast: opts.dedupFailFast,
        maxMemoriesPerSession: 10,
      },
    });
    return createL1Runner({
      pluginDataDir: dir,
      cfg,
      openclawConfig: {},
      vectorStore: store,
      embeddingService: opts.embeddingService,
      logger: opts.logger ?? noopLogger,
      llmRunner: createStubRunner(opts.state),
      storage,
      getInstanceId: opts.instanceId ? () => opts.instanceId : undefined,
    });
  };

  const cursorOf = async (): Promise<number> => {
    const cp = await checkpoint.read();
    return checkpoint.getRunnerState(cp, SESSION_KEY).last_l1_cursor;
  };

  const newState = (): StubState => ({
    messageId: MSG_1,
    extractionMode: "ok",
    judgmentMode: "skip",
    judgmentCalls: 0,
  });

  const seedFirstMessage = async (dedupFailFast: boolean, logger?: Logger) => {
    const state = newState();
    const runner = buildRunner({ dedupFailFast, state, logger });
    const cursor1 = addL0Message(1, MSG_1);
    const res = await runner({ sessionKey: SESSION_KEY });
    const countL1 = store.countL1();
    const cursor = await cursorOf();
    if (res.processedCount !== 1 || res.storedCount !== 1 || countL1 !== 1 || cursor !== cursor1) {
      throw new Error(
        `seedFirstMessage invariant failed: processed=${res.processedCount} stored=${res.storedCount} ` +
        `countL1=${countL1} cursor=${cursor} cursor1=${cursor1}`,
      );
    }
    return { state, runner, cursor1 };
  };

  const close = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    store,
    storage,
    checkpoint,
    addL0Message,
    buildRunner,
    cursorOf,
    newState,
    seedFirstMessage,
    close,
  };
}
