import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { IMemoryStore } from "../store/types.js";
import { extractL1Memories } from "./l1-extractor.js";

const memory = {
  content: "The application uses PostgreSQL for durable storage.",
  type: "episodic",
  priority: 60,
  source_message_ids: ["m1", "m2"],
  metadata: { detail: { source: "user", version: 1 }, labels: ["database"] },
};
const scene = {
  scene_name: "Database selection",
  message_ids: ["m1", "m2"],
};

async function extract(
  scenes: Array<typeof scene & { memories: Array<typeof memory> }>,
  maxMemoriesPerSession = 10,
) {
  const baseDir = await mkdtemp(join(tmpdir(), "l1-extractor-duplicates-"));
  const upsertL1 = vi.fn(async () => true);
  try {
    const result = await extractL1Memories({
      baseDir,
      config: {},
      sessionKey: "session",
      sessionId: "session",
      messages: [
        { id: "m1", role: "user", content: "The application uses PostgreSQL for durable storage.", timestamp: 1000 },
        { id: "m2", role: "assistant", content: "I recorded the database selection for the application.", timestamp: 2000 },
      ],
      options: {
        maxMemoriesPerSession,
        // Exact duplicates should never reach disk even with LLM conflict
        // detection against existing memories disabled.
        enableDedup: false,
        llmRunner: { run: async () => JSON.stringify(scenes) },
        vectorStore: { upsertL1 } as unknown as IMemoryStore,
      },
    });

    const recordsDir = join(baseDir, "records");
    const [file] = await readdir(recordsDir);
    const lines = (await readFile(join(recordsDir, file), "utf8")).trimEnd().split("\n");
    return { result, lines, upsertL1 };
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

it("stores equivalent extraction rows once and applies the cap after removing duplicates", async () => {
  const repeated = {
    ...memory,
    source_message_ids: ["m2", "m1", "m1"],
    metadata: { labels: ["database"], detail: { version: 1, source: "user" } },
  };
  const distinct = { ...memory, content: "The application uses Redis for caching." };
  const { result, lines, upsertL1 } = await extract([
    { ...scene, memories: [memory, repeated, distinct] },
  ], 2);

  expect(result.success).toBe(true);
  expect(result.records.map((record) => record.content)).toEqual([memory.content, distinct.content]);
  expect(result.records[0].source_message_ids).toEqual(memory.source_message_ids);
  expect(lines.map((line) => JSON.parse(line).id)).toEqual(result.records.map((record) => record.id));
  expect(upsertL1).toHaveBeenCalledTimes(2);
});

it("keeps identical text when the evidence, metadata, or scene differs", async () => {
  const { result, lines, upsertL1 } = await extract([
    { ...scene, memories: [
      memory,
      { ...memory, source_message_ids: ["m2"] },
      { ...memory, metadata: { ...memory.metadata, labels: ["backup"] } },
    ] },
    { ...scene, scene_name: "Operations", memories: [memory] },
  ]);

  expect(result.storedCount).toBe(4);
  expect(lines).toHaveLength(4);
  expect(upsertL1).toHaveBeenCalledTimes(4);
});
