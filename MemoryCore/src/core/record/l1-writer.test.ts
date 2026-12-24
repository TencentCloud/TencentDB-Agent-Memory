import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoopEmbeddingService } from "../store/embedding.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore } from "../store/types.js";
import { executeMemorySearch } from "../tools/memory-search.js";
import { readMemoryRecords } from "./l1-reader.js";
import { writeMemory, type DedupAction } from "./l1-writer.js";

describe("replacing L1 memories", () => {
  const sessionKey = "billing";
  let baseDir: string;
  let store: VectorStore;
  let embeddingService: NoopEmbeddingService | undefined;

  function openStore(dimensions = 0) {
    store = new VectorStore(join(baseDir, "vectors.db"), dimensions);
    store.init();
  }

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "l1-replace-"));
    embeddingService = undefined;
  });

  afterEach(() => {
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  });

  function save(id: string, action: DedupAction = "store", targets: string[] = [], sessionId = "release") {
    return writeMemory({
      baseDir, sessionKey, sessionId, vectorStore: store, embeddingService,
      memory: {
        content: `Billing cutover is scheduled for ${id}.`,
        scene_name: "Release", type: "instruction", priority: 80, source_message_ids: [id], metadata: {},
      },
      decision: { record_id: id, action, target_ids: targets },
    });
  }

  async function searchIds() {
    const result = await executeMemorySearch({ query: "cutover", limit: 10, vectorStore: store });
    return result.results.map((r) => r.id).sort();
  }

  it.each(["update", "merge"] as const)("keeps the targets searchable after a failed %s", async (action) => {
    openStore();
    const targets = action === "merge" ? ["monday", "tuesday"] : ["monday"];
    for (const id of targets) await save(id);
    expect(await searchIds()).toEqual(targets);

    // Abort only the replacement insert. SQLite returns false, and JSONL still accepts the record.
    store.getRawDb().exec(`
      CREATE TEMP TRIGGER reject_replacement BEFORE INSERT ON l1_records
      WHEN NEW.record_id = 'friday' BEGIN SELECT RAISE(ABORT, 'write failed'); END;
    `);
    await save("friday", action, targets);
    expect((await readMemoryRecords(sessionKey, baseDir)).map((r) => r.id)).toContain("friday");

    store.close();
    openStore();
    expect(await searchIds()).toEqual(targets);
    await save("saturday", action, targets);
    expect(await searchIds()).toEqual(["saturday"]);
  });

  it("preserves both indexes when the replacement embedding has the wrong dimensions", async () => {
    const vector = new Float32Array([1, 0, 0]);
    openStore(vector.length);
    embeddingService = new NoopEmbeddingService();
    const embed = vi.spyOn(embeddingService, "embed").mockResolvedValue(vector);
    const vectorIds = () => store.searchL1Vector(vector).map((r) => r.record_id);

    await save("monday");
    expect(vectorIds()).toEqual(["monday"]);
    embed.mockResolvedValueOnce(new Float32Array([1, 0]));
    await save("friday", "update", ["monday"]);
    store.close();
    openStore(vector.length);
    expect(vectorIds()).toEqual(["monday"]);
    expect(await searchIds()).toEqual(["monday"]);

    await save("saturday", "update", ["monday"]);
    expect(vectorIds()).toEqual(["saturday"]);
    expect(await searchIds()).toEqual(["saturday"]);
  });

  it("keeps the old memory visible during an asynchronous write and after rejection", async () => {
    openStore();
    await save("monday");
    const backend: IMemoryStore = store;
    let duringWrite: string[] | undefined;
    vi.spyOn(backend, "upsertL1").mockImplementationOnce(async () => {
      duringWrite = await searchIds();
      throw new Error("store unavailable");
    });

    await save("friday", "update", ["monday"]);
    expect(duringWrite).toEqual(["monday"]);
    expect(await searchIds()).toEqual(["monday"]);
  });

  it("keeps the committed replacement if cleanup fails", async () => {
    openStore();
    await save("monday");
    vi.spyOn(store, "deleteL1Batch").mockReturnValueOnce(false);
    await save("friday", "update", ["monday"]);
    expect(await searchIds()).toEqual(["friday", "monday"]);
  });

  it("never deletes the replacement itself or a target outside the session", async () => {
    openStore();
    await save("monday");
    await save("tuesday", "store", [], "other");
    await save("friday", "merge", ["monday", "tuesday", "friday"]);
    expect(await searchIds()).toEqual(["friday", "tuesday"]);
  });
});
