import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseConfig } from "../../config.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { createL3Runner } from "../../utils/pipeline-factory.js";
import { syncSceneIndex } from "../scene/scene-index.js";
import { FakeProfileRowStore } from "../storage/__contract__/fake-profile-row-store.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { listLocalProfiles } from "./profile-sync.js";

vi.mock("../report/file-logger.js");

it("keeps the L3 request pending when a scene read fails after generation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-sync-l3-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const storage = new StorageAdapter(new LocalStorageBackend(dir));
  await storage.writeFile("scene_blocks/a.md", "Send weekly updates by email.");
  await storage.writeFile("scene_blocks/b.md", "Call for urgent alerts.");
  await storage.writeFile("persona.md", "# User Narrative Profile\n\nPrefers email.");
  await syncSceneIndex(dir, storage);
  const store = Object.assign(new FakeProfileRowStore().asStore(), { isDegraded: () => false });
  const initial = await listLocalProfiles(dir, storage);
  await store.syncProfiles(initial);
  const checkpoint = new CheckpointManager(dir, logger, storage);
  const pending = { ...(await checkpoint.read()), total_processed: 10, last_persona_at: 8, request_persona_update: true };
  await checkpoint.write(pending);

  const updated = "# User Narrative Profile\n\nPrefers email except for urgent alerts.";
  const generate = vi.fn().mockResolvedValue(updated);
  const run = createL3Runner({
    pluginDataDir: dir, cfg: parseConfig({ persona: { promptMode: "chat" } }),
    openclawConfig: undefined, logger, storage, vectorStore: store, llmRunner: { run: generate },
  });
  const read = storage.readFile.bind(storage);
  const fault = vi.spyOn(storage, "readFile").mockImplementation(async key => {
    if (generate.mock.calls.length && key === "scene_blocks/b.md") throw new Error("post-generation read failed");
    return read(key);
  });

  await expect(run()).rejects.toThrow("post-generation read failed");
  expect(generate).toHaveBeenCalledTimes(1);
  expect(await store.pullProfiles()).toEqual(initial);
  expect(await checkpoint.read()).toEqual(pending);

  fault.mockRestore();
  await run();
  expect(generate).toHaveBeenCalledTimes(2);
  expect(await store.pullProfiles()).toEqual([
    initial[0], initial[1], expect.objectContaining({ id: initial[2].id, content: updated }),
  ]);
  expect(await checkpoint.read()).toMatchObject({ last_persona_at: 10, request_persona_update: false });
});
