import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../config.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { createL1Runner } from "../../utils/pipeline-factory.js";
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
});
