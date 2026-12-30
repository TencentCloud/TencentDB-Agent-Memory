import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../config.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { createL1Runner, L1_BATCH_PROCESS } from "../../utils/pipeline-factory.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { LLMRunParams } from "../types.js";
import { extractL1Memories } from "./l1-extractor.js";

const messages = [
  { id: "user-1", role: "user", content: "I prefer morning appointments." },
  { id: "call-1", role: "tool_call", content: "Calendar search input for this week." },
  { id: "result-1", role: "tool_result", content: "Calendar search returned five appointments." },
  { id: "assistant-1", role: "assistant", content: "I can look for morning appointments." },
  { id: "result-2", role: "toolResult", content: "Calendar search returned two appointments." },
  { id: "result-3", role: "tool", content: "Calendar search returned three appointments." },
].map((message, i) => ({ ...message, timestamp: Date.UTC(2026, 0, i + 1) }));

describe("L1 extraction conversation roles", () => {
  const common = { sessionKey: "test", baseDir: ".", config: {} };

  it("keeps only user and assistant turns when constructing the new and background windows", async () => {
    const run = vi.fn(async (_params: LLMRunParams) => "[]");
    const result = await extractL1Memories({
      ...common,
      messages,
      options: { maxMessagesPerExtraction: 1, maxBackgroundMessages: 1, llmRunner: { run } },
    });

    expect(result.success).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    const prompt = run.mock.calls[0][0].prompt;
    const [background, newMessages] = prompt.split("【待提取的新消息】");
    expect(background).toContain("[user-1] [user]");
    expect(newMessages).toContain("[assistant-1] [assistant]");
    expect(prompt).not.toContain("Calendar search");
  });

  it("skips the LLM entirely for a batch containing only tool activity", async () => {
    const run = vi.fn(async (_params: LLMRunParams) => "[]");
    const result = await extractL1Memories({
      ...common,
      messages: messages.filter((message) => message.role !== "user" && message.role !== "assistant"),
      options: { llmRunner: { run } },
    });

    expect(result).toMatchObject({ success: true, extractedCount: 0, storedCount: 0 });
    expect(run).not.toHaveBeenCalled();
  });

  it("reports unsupported human/ai aliases separately from tool roles", async () => {
    const run = vi.fn(async (_params: LLMRunParams) => "[]");
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const legacyMessages = messages.map((message) => ({
      ...message,
      role: message.role === "user" ? "human" : message.role === "assistant" ? "ai" : message.role,
    }));

    const result = await extractL1Memories({
      ...common,
      messages: legacyMessages,
      logger,
      options: { llmRunner: { run } },
    });

    expect(result).toMatchObject({ success: true, extractedCount: 0, storedCount: 0 });
    expect(run).not.toHaveBeenCalled();
    const debug = logger.debug.mock.calls.map(([line]) => String(line)).join("\n");
    expect(debug).toContain("roleDropped=6 qualityDropped=0");
    for (const role of ["human", "ai", "tool_call", "tool_result", "toolResult", "tool"]) {
      expect(debug).toContain(`${role}=1`);
    }
    for (const message of legacyMessages) {
      expect(debug).not.toContain(message.content);
    }
  });

  it("preserves stored tool rows and advances the cursor when the L1 runner skips them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l1-roles-"));
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    const run = vi.fn(async (_params: LLMRunParams) => "[]");
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    try {
      store.init();
      for (const message of messages) {
        store.upsertL0({
          id: message.id,
          role: message.role,
          messageText: message.content,
          timestamp: message.timestamp,
          recordedAt: new Date(message.timestamp).toISOString(),
          sessionKey: common.sessionKey,
          sessionId: common.sessionKey,
        }, undefined);
      }

      const runner = createL1Runner({
        pluginDataDir: dir,
        cfg: parseConfig({}),
        openclawConfig: undefined,
        vectorStore: store,
        embeddingService: undefined,
        logger,
        llmRunner: { run },
      });
      expect(await runner({ sessionKey: common.sessionKey })).toMatchObject({
        processedCount: messages.length, storedCount: 0, hasMore: false,
      });
      expect(run).toHaveBeenCalledTimes(1);
      const prompt = run.mock.calls[0][0].prompt;
      expect(prompt).toContain("[user-1] [user]");
      expect(prompt).toContain("[assistant-1] [assistant]");
      expect(prompt).not.toContain("Calendar search");
      const checkpoint = new CheckpointManager(dir, logger);
      expect(checkpoint.getRunnerState(await checkpoint.read(), common.sessionKey).last_l1_cursor)
        .toBe(messages.at(-1)?.timestamp);
      expect(store.queryL0GroupedBySessionId(common.sessionKey).flatMap((g) => g.messages))
        .toHaveLength(messages.length);
      expect(await runner({ sessionKey: common.sessionKey })).toMatchObject({ processedCount: 0 });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports dropped legacy roles without logging payloads and keeps progress on JSONL fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l1-jsonl-roles-"));
    const run = vi.fn(async (_params: LLMRunParams) => "[]");
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const legacyRoles = ["human", "ai", "system", "developer", "tool_call", "tool_result", "tool", "toolResult", "raw-role-marker", "__proto__"];
    const rows = [
      ...Array.from({ length: L1_BATCH_PROCESS }, (_, i) => ({
        role: legacyRoles[i % legacyRoles.length],
        content: "Private legacy payload marker",
      })),
      { role: "user", content: "I prefer morning appointments." },
      { role: "assistant", content: "I can look for morning appointments." },
      { role: "user", content: "?" },
    ].map((message, i) => {
      const recordedAtMs = Date.UTC(2026, 0, 1) + i;
      return {
        ...message,
        id: `jsonl-turn-${i}`,
        sessionKey: common.sessionKey,
        sessionId: common.sessionKey,
        recordedAt: new Date(recordedAtMs).toISOString(),
        timestamp: recordedAtMs - 1000,
      };
    });
    const file = join(dir, "conversations", "2026-01-01.jsonl");
    const original = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    try {
      await mkdir(join(dir, "conversations"));
      await writeFile(file, original);
      const runner = createL1Runner({
        pluginDataDir: dir,
        cfg: parseConfig({}),
        openclawConfig: undefined,
        vectorStore: undefined,
        embeddingService: undefined,
        logger,
        llmRunner: { run },
      });
      const checkpoint = new CheckpointManager(dir, logger);
      const readCursor = async () => checkpoint.getRunnerState(await checkpoint.read(), common.sessionKey).last_l1_cursor;

      expect(await runner({ sessionKey: common.sessionKey })).toMatchObject({
        processedCount: L1_BATCH_PROCESS, storedCount: 0, hasMore: true,
      });
      expect(run).not.toHaveBeenCalled();
      expect(await readCursor()).toBe(Date.parse(rows[L1_BATCH_PROCESS - 1].recordedAt));

      expect(await runner({ sessionKey: common.sessionKey })).toMatchObject({
        processedCount: 3, storedCount: 0, hasMore: false,
      });
      expect(run).toHaveBeenCalledTimes(1);
      const prompt = run.mock.calls[0][0].prompt;
      expect(prompt).toContain(`[${rows[L1_BATCH_PROCESS].id}] [user]`);
      expect(prompt).toContain(`[${rows[L1_BATCH_PROCESS + 1].id}] [assistant]`);
      expect(prompt).not.toContain(rows.at(-1)!.id);
      expect(prompt).not.toContain("Private legacy payload marker");
      expect(await readCursor()).toBe(Date.parse(rows.at(-1)!.recordedAt));
      expect(await runner({ sessionKey: common.sessionKey })).toMatchObject({ processedCount: 0 });
      expect(run).toHaveBeenCalledTimes(1);
      expect(await readFile(file, "utf8")).toBe(original);

      const debug = logger.debug.mock.calls.map(([line]) => String(line)).join("\n");
      expect(debug).toContain(`roleDropped=${L1_BATCH_PROCESS}`);
      expect(debug).toContain("human=1");
      expect(debug).toContain("ai=1");
      expect(debug).toContain("system=1");
      expect(debug).toContain("developer=1");
      expect(debug).toContain("tool_result=1");
      expect(debug).toContain("other=2");
      expect(debug).toContain("roleDropped=0 qualityDropped=1");
      expect(debug).not.toMatch(/Private legacy payload marker|raw-role-marker|__proto__|jsonl-turn-/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

});
