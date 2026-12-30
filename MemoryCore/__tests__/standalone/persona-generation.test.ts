import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { StandaloneLLMRunner } from "../../src/adapters/standalone/llm-runner.js";
import { parseConfig } from "../../src/config.js";
import { metricProducer } from "../../src/core/report/kafka-metric-producer.js";
import { MetricTrackingRunner } from "../../src/core/report/metric-tracking-runner.js";
import { StorageAdapter } from "../../src/core/storage/adapter.js";
import { LocalStorageBackend } from "../../src/core/storage/local-backend.js";
import type { IMemoryStore } from "../../src/core/store/types.js";
import { CheckpointManager } from "../../src/utils/checkpoint.js";
import { createL3Runner } from "../../src/utils/pipeline-factory.js";

// Importing the pipeline otherwise opens the process-wide log directory.
vi.mock("../../src/core/report/file-logger.js");

const config = { baseUrl: "https://model.invalid/v1", apiKey: "test", model: "test" };
const original = "# User Narrative Profile\n\nThe user works remotely.";
const fragment = "# User Narrative Profile\n\nThe user prefers to";
const complete = "# User Narrative Profile\n\nThe user prefers to work remotely.";

// Exercise the real SDK, including final SSE chunks that carry no text or usage.
function completion(content: string, finish_reason: string | null, stream = false): Response {
  const message = { role: "assistant", content };
  if (!stream) {
    return Response.json({
      choices: [{ index: 0, message, finish_reason }],
      usage: { prompt_tokens: 100, completion_tokens: 64, total_tokens: 164 },
    });
  }
  const chunks = [
    { choices: [{ index: 0, delta: message, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason }] },
  ];
  const events = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  return new Response(events + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

function toolCall(name: string, args: Record<string, string>): Response {
  const call = { id: "call-1", type: "function", function: { name, arguments: JSON.stringify(args) } };
  return Response.json({
    choices: [{ index: 0, message: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }],
  });
}

function mockModel(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function setupL3(stream = false) {
  const dir = await mkdtemp(join(tmpdir(), "persona-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const storage = new StorageAdapter(new LocalStorageBackend(dir));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const checkpoint = new CheckpointManager(dir, logger, storage);
  await checkpoint.write({
    ...(await checkpoint.read()),
    total_processed: 23,
    last_persona_at: 16,
    last_persona_time: "2025-01-01T00:00:00.000Z",
    memories_since_last_persona: 7,
    request_persona_update: true,
  });
  await storage.writeFile("persona.md", original);
  await storage.writeFile(".metadata/scene_index.json", JSON.stringify([
    { filename: "work.md", updated: "2025-02-01T00:00:00.000Z" },
  ]));
  await storage.writeFile("scene_blocks/work.md", "Prefers remote work.");

  const syncProfiles = vi.fn<NonNullable<IMemoryStore["syncProfiles"]>>().mockResolvedValue(undefined);
  const store: Pick<IMemoryStore, "syncProfiles"> = { syncProfiles };
  const runner = new StandaloneLLMRunner({ config, stream, enableTools: true });
  const run = createL3Runner({
    pluginDataDir: dir,
    cfg: parseConfig({ persona: { promptMode: "chat" } }),
    openclawConfig: undefined,
    logger,
    storage,
    vectorStore: store as IMemoryStore,
    llmRunner: new MetricTrackingRunner(runner, () => "test"),
  });
  return { run, storage, checkpoint, syncProfiles };
}

describe("standalone persona text fallback", () => {
  it.each([false, true])("preserves pending work on length and accepts the next stop (stream=%s)", async stream => {
    const { run, storage, checkpoint, syncProfiles } = await setupL3(stream);
    const before = await checkpoint.read();
    const metrics = vi.spyOn(metricProducer, "send").mockImplementation(() => {});
    const fetch = mockModel(completion(fragment, "length", stream), completion(complete, "stop", stream));

    await expect(run()).rejects.toThrow("Persona generation failed");
    expect(await storage.readFile("persona.md")).toBe(original);
    expect(syncProfiles).not.toHaveBeenCalled();
    expect(await checkpoint.read()).toEqual(before);
    expect(metrics).toHaveBeenCalledWith(expect.objectContaining({
      metric: "llm_output_tokens", value: stream ? Math.ceil(fragment.length / 3) : 64,
    }));

    await run();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await storage.readFile("persona.md")).toContain(complete);
    expect(syncProfiles).toHaveBeenCalledTimes(1);
    expect(syncProfiles).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ type: "l3", content: complete }),
    ]));
    expect(await checkpoint.read()).toMatchObject({
      last_persona_at: 23, memories_since_last_persona: 0, request_persona_update: false,
    });
  });

  it("rejects a truncated final step after a read-only tool call", async () => {
    const { run, storage, syncProfiles } = await setupL3();
    const fetch = mockModel(toolCall("read", { path: "persona.md" }), completion(fragment, "length"));
    await expect(run()).rejects.toThrow("Persona generation failed");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await storage.readFile("persona.md")).toBe(original);
    expect(syncProfiles).not.toHaveBeenCalled();
  });

  it("keeps a successful write even if the final answer hits the length limit", async () => {
    const { run, storage, syncProfiles } = await setupL3();
    const fetch = mockModel(
      toolCall("write", { path: "persona.md", content: complete }),
      completion(fragment, "length"),
    );
    await run();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await storage.readFile("persona.md")).toContain(complete);
    expect(syncProfiles).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ type: "l3", content: complete }),
    ]));
  });

  it.each(["stop", null])("accepts the same text without an explicit length finish (%s)", async reason => {
    const { run, storage } = await setupL3();
    mockModel(completion(fragment, reason));
    await run();
    expect(await storage.readFile("persona.md")).toContain(fragment);
  });

  it.each(["l1-extraction", "scene-extract-1"])("still returns length-limited text for %s", async taskId => {
    mockModel(completion(fragment, "length"));
    const runner = new StandaloneLLMRunner({ config });
    await expect(runner.run({ taskId, prompt: "Extract" })).resolves.toBe(fragment);
  });
});
