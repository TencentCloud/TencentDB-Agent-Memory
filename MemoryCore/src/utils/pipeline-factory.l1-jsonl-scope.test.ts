import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../config.js";
import { readMemoryRecords } from "../core/record/l1-reader.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import type { IsolationContext } from "../core/store/isolation.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { handleConversationAdd } from "../gateway/v2-router.js";
import type { ConversationAddData } from "../gateway/v2-schemas.js";
import { buildProfileL2Key, createL1Runner } from "./pipeline-factory.js";

describe("L1 attribution when replaying standalone JSONL", () => {
  const sessionId = "release";
  const scope = { sessionId, teamId: "payments", userId: "lee", agentId: "ops", taskId: "billing" };
  const logger = { info() {}, warn() {}, error() {} };
  let dir: string;
  let store: VectorStore;
  let storage: StorageAdapter;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "l1-scope-"));
    store = new VectorStore(":memory:", 0);
    store.init();
    storage = new StorageAdapter(new LocalStorageBackend({ rootDir: dir }));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function capture(ctx: IsolationContext, step: number) {
    const recorded_at = new Date(Date.UTC(2026, 10, 1, 12, 0, step)).toISOString();
    const content = "Verify the release checklist before deploying step " + step + ".";
    const result = await handleConversationAdd(
      { session_id: sessionId, messages: [{ role: "user", content, recorded_at }] },
      { serviceId: "local", apiKey: "test" }, "req", {
        logger, deployMode: "standalone", requestIsolation: ctx,
        getStore: () => store, getEmbedding: () => undefined, getStorage: () => storage,
      },
    );
    expect(result.code).toBe(0);
    return (result.data as ConversationAddData).accepted_ids[0];
  }

  // Produce one memory per extraction call so the saved sources expose any mixed group.
  function replay() {
    return createL1Runner({
      pluginDataDir: dir, logger, storage, openclawConfig: undefined,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      vectorStore: undefined, embeddingService: undefined,
      llmRunner: {
        async run({ prompt }) {
          const ids = Array.from(prompt.matchAll(/\[([^\]]+)\] \[user\]/g), (m) => m[1]);
          return JSON.stringify([{
            scene_name: "Release", message_ids: ids,
            memories: [{
              content: "Verify the release checklist before deployment.",
              type: "instruction", priority: 80, source_message_ids: ids,
            }],
          }]);
        },
      },
    })({ sessionKey: sessionId });
  }

  it("keeps the mirrored task on L1 and schedules the original team's profile", async () => {
    const id = await capture(scope, 1);
    const result = await replay();
    const saved = await readMemoryRecords(sessionId, dir);
    expect(saved).toMatchObject([{ ...scope, source_message_ids: [id] }]);
    expect(result.profileScopes).toEqual([buildProfileL2Key(scope)]);
    expect(await replay()).toMatchObject({ processedCount: 0, storedCount: 0 });
  });

  it("reunites interleaved turns only within the same task and owner", async () => {
    const billing = [await capture(scope, 1)];
    const groups = [{ ctx: scope, ids: billing }];
    const variants = [
      { ...scope, taskId: "storefront" },
      { ...scope, teamId: "orders" },
      { ...scope, userId: "alex" },
      { ...scope, agentId: "qa" },
    ];
    for (const [i, ctx] of variants.entries()) {
      groups.push({ ctx, ids: [await capture(ctx, i + 2)] });
    }
    billing.push(await capture(scope, variants.length + 2));

    await replay();
    const saved = await readMemoryRecords(sessionId, dir);
    expect(saved).toHaveLength(groups.length);

    // Index the actual JSONL output and check which source turns each scope can retrieve.
    for (const record of saved) expect(store.upsertL1(record, undefined)).toBe(true);
    for (const { ctx, ids } of groups) {
      const rows = store.queryL1Records(ctx);
      expect(rows).toHaveLength(1);
      const record = saved.find((m) => m.id === rows[0].record_id);
      expect(record).toMatchObject({ ...ctx, source_message_ids: ids });
    }
    expect(store.queryL1Records({ ...scope, taskId: "unrelated" })).toEqual([]);
  });

  it.each([
    { fields: {}, userId: "default", agentId: "default" },
    { fields: { userId: "lee", agentId: "ops" }, userId: "lee", agentId: "ops" },
  ])("reads historical lines with $fields", async ({ fields, userId, agentId }) => {
    const recordedAt = "2026-11-01T12:00:00.000Z";
    const row = {
      ...fields, id: "legacy", sessionId, sessionKey: sessionId, recordedAt, timestamp: Date.parse(recordedAt),
      role: "user", content: "Keep the signed release manifest for every deployment.",
    };
    mkdirSync(join(dir, "conversations"), { recursive: true });
    // Auto-capture writes explicit defaults, even when the previous turn had no IDs.
    const next = { ...row, id: "next", userId, agentId, timestamp: row.timestamp + 1 };
    const lines = [row, next].map((item) => JSON.stringify(item)).join("\n");
    writeFileSync(join(dir, "conversations", "2026-11-01.jsonl"), lines + "\n");
    await replay();
    const [saved] = await readMemoryRecords(sessionId, dir);
    expect(saved).toMatchObject({ sessionId, userId, agentId, source_message_ids: ["legacy", "next"] });
    expect(saved.taskId).toBeUndefined();
    expect(saved.teamId).toBeUndefined();
  });
});
