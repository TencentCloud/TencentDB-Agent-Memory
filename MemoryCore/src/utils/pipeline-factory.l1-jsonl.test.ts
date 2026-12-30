import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../config.js";
import { readConversationMessagesGroupedBySessionId } from "../core/conversation/l0-recorder.js";
import { readMemoryRecords } from "../core/record/l1-reader.js";
import { CheckpointManager } from "./checkpoint.js";
import { createL1Runner, L1_BATCH_QUERY } from "./pipeline-factory.js";

describe("L1 extraction from a JSONL backlog", () => {
  const sessionKey = "payments";
  const rule = "Verify the export before restarting the payment workers.";
  const start = Date.parse("2026-12-01T23:59:59.990Z");
  const logger = { info() {}, warn() {}, error() {} };
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "l1-jsonl-"));
    mkdirSync(join(dir, "conversations"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seed(count: number, reverseEvents = false, pairAtCutoff = false) {
    const rows = Array.from({ length: count }, (_, i) => ({
      id: `turn-${i}`,
      sessionKey,
      sessionId: i % 2 ? "second" : "first",
      role: "user",
      content: i === 0 ? rule : `Review the payments checklist step ${i}.`,
      recordedAt: new Date(start + (pairAtCutoff && i === 10 ? 9 : i)).toISOString(),
      timestamp: start + (reverseEvents ? -i : i),
    }));
    // Each daily file can also contain unrelated sessions.
    const other = { ...rows[0], sessionKey: "other", id: "turn-999" };
    for (const date of ["2026-12-01", "2026-12-02"]) {
      const lines = [other, ...rows].filter((row) => row.recordedAt.startsWith(date));
      const jsonl = lines.map((r) => JSON.stringify(r)).join("\n");
      writeFileSync(join(dir, "conversations", date + ".jsonl"), jsonl + "\n");
    }
    return rows;
  }

  it.each([
    { name: "a full page", count: 20, sizes: [10, 10] },
    { name: "one row past the page", count: 21, sizes: [10, 10, 1] },
    { name: "multiple pages", count: 33, sizes: [10, 10, 10, 3] },
    { name: "reversed event times", count: 33, sizes: [10, 10, 10, 3], reverse: true },
    { name: "a capture straddling the cutoff", count: 33, sizes: [11, 10, 10, 2], pair: true },
  ])("processes each eligible message once with $name", async ({ count, sizes, reverse, pair }) => {
    const rows = seed(count, reverse, pair);
    const batches: string[][] = [];
    const cfg = parseConfig({ extraction: { enableDedup: false } });
    const llmRunner = {
      async run({ prompt }: { prompt: string }) {
        const fresh = prompt.split("【待提取的新消息】")[1] ?? "";
        const ids = Array.from(fresh.matchAll(/\[(turn-\d+)\]/g), (match) => match[1]);
        batches.push(ids);
        const memories = fresh.includes(rule)
          ? [{ content: rule, type: "instruction", priority: 80, source_message_ids: ["turn-0"] }]
          : [];
        return JSON.stringify([{ scene_name: "Payments", message_ids: ids, memories }]);
      },
    };

    // Start a fresh runner each time so progress has to come from the persisted checkpoint.
    const run = () => createL1Runner({
      pluginDataDir: dir, cfg, logger, llmRunner, openclawConfig: undefined,
      vectorStore: undefined, embeddingService: undefined,
    })({ sessionKey });

    let offset = 0;
    for (const size of sizes) {
      const page = rows.slice(offset, offset + size);
      const result = await run();
      expect(result.processedCount).toBe(size);
      expect(result.hasFullBacklog).toBe(count - offset >= L1_BATCH_QUERY);
      expect(result.hasMore).toBe(count - offset > size && count - offset < L1_BATCH_QUERY);
      const prompts = batches.splice(0);
      expect(prompts.flat().sort(), "Message IDs under 【待提取的新消息】").toEqual(page.map((row) => row.id).sort());
      for (const ids of prompts) {
        const sessions = page.filter((row) => ids.includes(row.id)).map((row) => row.sessionId);
        expect(new Set(sessions).size).toBe(1);
      }
      const checkpoint = new CheckpointManager(dir, logger);
      const state = checkpoint.getRunnerState(await checkpoint.read(), sessionKey);
      offset += size;
      expect(state.last_l1_cursor).toBe(Date.parse(rows[offset - 1].recordedAt));
    }
    expect(await run()).toMatchObject({ processedCount: 0, storedCount: 0 });
    expect(batches).toHaveLength(0);
    const saved = await readMemoryRecords(sessionKey, dir);
    expect(saved.map((m) => m.content)).toEqual([rule]);
  });

  it("preserves the default newest-by-event-time window for other readers", async () => {
    seed(6);
    const groups = await readConversationMessagesGroupedBySessionId(sessionKey, dir, undefined, logger, 2);
    expect(groups.flatMap((group) => group.messages.map((m) => m.id)).sort()).toEqual(["turn-4", "turn-5"]);
  });

  it("applies the recording cursor before selecting the newest events across daily files", async () => {
    seed(13, true);
    // After turn-7, turns 8–10 are the newest events even though 11 and 12 were recorded later.
    const groups = await readConversationMessagesGroupedBySessionId(sessionKey, dir, start + 7, logger, 3);
    expect(groups).toMatchObject([
      { sessionId: "first", messages: [{ id: "turn-10" }, { id: "turn-8" }] },
      { sessionId: "second", messages: [{ id: "turn-9" }] },
    ]);
  });
});
