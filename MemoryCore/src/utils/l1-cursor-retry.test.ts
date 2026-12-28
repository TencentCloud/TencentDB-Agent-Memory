import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../config.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { LLMRunParams } from "../core/types.js";
import { CheckpointManager } from "./checkpoint.js";
import { createL1Runner } from "./pipeline-factory.js";

const sessionKey = "conversation";
const started = Date.parse("2026-01-01T00:00:00.000Z");
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let dir: string;
let store: VectorStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tdai-l1-retry-"));
  store = new VectorStore(join(dir, "memory.db"), 0, logger);
  store.init();
  expect(store.isDegraded()).toBe(false);
});

afterEach(() => {
  store?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function captureL0(group: string, offset: number): string {
  const id = `${group}-message-${offset}`;
  const timestamp = started + offset;
  expect(store.upsertL0({
    id, sessionKey, sessionId: group, teamId: "team", agentId: "agent",
    userId: "user", role: "user", messageText: "Useful context for a recurring project.",
    recordedAt: new Date(timestamp).toISOString(), timestamp,
  }, undefined)).toBe(true);
  return id;
}

function extraction(scene: string, sourceMessageId: string): string {
  return JSON.stringify([{
    scene_name: scene, message_ids: [sourceMessageId],
    memories: [{
      content: `Keep the ${scene} project documentation up to date.`,
      type: "instruction", priority: 80, source_message_ids: [sourceMessageId], metadata: {},
    }],
  }]);
}

function createRunner(run: (params: LLMRunParams) => Promise<string>) {
  return createL1Runner({
    pluginDataDir: dir, cfg: parseConfig({ extraction: { enableDedup: false } }),
    openclawConfig: undefined, vectorStore: store, embeddingService: undefined,
    logger, llmRunner: { run },
  });
}

async function cursor(): Promise<number> {
  const checkpoint = new CheckpointManager(dir, logger);
  return checkpoint.getRunnerState(await checkpoint.read(), sessionKey).last_l1_cursor;
}

it("retains the cursor without storing a successful earlier group if a later interleaved group fails", async () => {
  const alpha = captureL0("alpha", 1);
  const beta = captureL0("beta", 2);
  captureL0("alpha", 3);
  const run = vi.fn<(params: LLMRunParams) => Promise<string>>()
    .mockResolvedValueOnce(extraction("alpha planning", alpha))
    .mockRejectedValueOnce(new Error("temporary model timeout"))
    .mockResolvedValueOnce(extraction("alpha planning", alpha))
    .mockResolvedValueOnce(extraction("beta planning", beta));
  const runner = createRunner(run);

  await expect(runner({ sessionKey })).rejects.toThrow("L1 extraction failed");
  expect(await cursor()).toBe(0);
  expect(store.countL1()).toBe(0);
  const recordsDir = join(dir, "records");
  expect(existsSync(recordsDir)).toBe(false);
  expect(run.mock.calls[1][0].prompt).toContain("alpha planning");

  await expect(runner({ sessionKey })).resolves.toMatchObject({ storedCount: 2, processedCount: 3 });
  expect(await cursor()).toBe(started + 3);
  expect(store.countL1()).toBe(2);
  const records = readdirSync(recordsDir).flatMap((name) =>
    readFileSync(join(recordsDir, name), "utf-8").trim().split("\n").map((line) => JSON.parse(line)),
  );
  expect(records.map((row) => row.sessionId).sort()).toEqual(["alpha", "beta"]);
});

it.each([
  ["plain", "[]"],
  ["prose-prefixed", "Result: []"],
  ["quoted prose", 'The "result {schema}" is: []'],
  ["fenced", '```json\n[]\n```'],
  ["prose and fence", 'Result:\n```json\n[]\n```'],
  ["reasoning wrapper", '<think>{"example":[1]}</think>\nResult: []'],
])("still advances past a valid empty extraction (%s)", async (_label, response) => {
  captureL0("alpha", 1);
  const run = vi.fn<(params: LLMRunParams) => Promise<string>>().mockResolvedValue(response);
  await expect(createRunner(run)({ sessionKey })).resolves.toMatchObject({ storedCount: 0, processedCount: 1 });
  expect(await cursor()).toBe(started + 1);
  expect(store.countL1()).toBe(0);
});

it.each([
  ["no JSON", "No extraction result", "no_json"],
  ["truncated JSON", '[{"scene_name":"beta","memories":[]', "parse_fail"],
  ["non-array JSON containing an empty list", '{"scenes":[]}', "not_array"],
  ["prefixed object", 'Result: {"scenes":[]}', "not_array"],
  ["prefixed fenced object", 'Result:\n```json\n{"scenes":[]}\n```', "not_array"],
  ["prefixed truncated object", 'Result: {"scenes":[]', "not_array"],
  ["prefixed truncated array", 'Result: [{"scene_name":"beta","memories":[]', "parse_fail"],
  ["quoted array", 'Result: "[]"', "no_json"],
  ["two arrays", "Result: [] []", "parse_fail"],
])("keeps the cursor and all groups unpersisted on %s", async (_label, badResponse, reason) => {
  const alpha = captureL0("alpha", 1);
  captureL0("beta", 2);
  captureL0("alpha", 3);
  const run = vi.fn<(params: LLMRunParams) => Promise<string>>()
    .mockResolvedValueOnce(extraction("alpha planning", alpha))
    .mockResolvedValueOnce(badResponse)
    .mockResolvedValueOnce(extraction("alpha planning", alpha))
    .mockResolvedValueOnce("[]");
  const runner = createRunner(run);

  await expect(runner({ sessionKey })).rejects.toThrow(`reason=${reason}`);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`l1-empty reason=${reason}`));
  expect(await cursor()).toBe(0);
  expect(store.countL1()).toBe(0);
  expect(existsSync(join(dir, "records"))).toBe(false);

  await expect(runner({ sessionKey })).resolves.toMatchObject({ storedCount: 1, processedCount: 3 });
  expect(await cursor()).toBe(started + 3);
  expect(store.countL1()).toBe(1);
});
