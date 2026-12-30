import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { parseConfig } from "../../config.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { createL3Runner } from "../../utils/pipeline-factory.js";
import { buildProfileIsolationScope } from "../profile/profile-scope.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import type { LLMRunner } from "../types.js";

vi.mock("../report/file-logger.js");

const previous = "# User Narrative Profile\n\nPrefers email.";
const updated = "# User Narrative Profile\n\nPrefers email except for urgent alerts.";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "l3-scenes-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runner(dir: string, storage?: StorageAdapter) {
  const generate = vi.fn<LLMRunner["run"]>().mockResolvedValue(updated);
  const run = createL3Runner({
    pluginDataDir: dir, cfg: parseConfig({ persona: { promptMode: "chat" } }),
    openclawConfig: undefined, logger, storage, llmRunner: { run: generate },
  });
  return { generate, run };
}

async function seed(dir: string, files: string[], storage?: StorageAdapter) {
  await mkdir(join(dir, "scene_blocks"), { recursive: true });
  const checkpoint = new CheckpointManager(dir, logger, storage);
  const pending = {
    ...(await checkpoint.read()), total_processed: 10, last_persona_at: 8,
    last_persona_time: "2025-01-01T00:00:00.000Z", memories_since_last_persona: 2,
    request_persona_update: true, persona_update_reason: "Update notification preferences",
  };
  await checkpoint.write(pending);
  await writeFile(join(dir, "persona.md"), previous);
  await writeFile(join(dir, ".metadata", "scene_index.json"), JSON.stringify([
    ...files.map(filename => ({ filename, updated: "2025-02-01T00:00:00.000Z" })),
    // An unselected, older scene must not be required for this update.
    { filename: "old.md", updated: "2024-12-01T00:00:00.000Z" },
  ]));
  return { checkpoint, pending };
}

describe("L3 changed scene reads", () => {
  it("retries the complete input after a storage error partway through the scene list", async () => {
    const dir = await tempDir();
    const storage = new StorageAdapter(new LocalStorageBackend(dir));
    const { generate, run } = runner(dir, storage);
    const { checkpoint, pending } = await seed(dir, ["mail.md", "alerts.md"], storage);
    await storage.writeFile("scene_blocks/mail.md", "Send routine updates by email.");
    await storage.writeFile("scene_blocks/alerts.md", "Call for urgent alerts.");
    const read = storage.readFile.bind(storage);
    const fault = vi.spyOn(storage, "readFile").mockImplementation(async key => {
      if (key === "scene_blocks/alerts.md") throw new Error("temporary read failure");
      return read(key);
    });

    await expect(run()).rejects.toThrow(/Persona generation failed/);
    expect(generate).not.toHaveBeenCalled();
    expect(await read("persona.md")).toBe(previous);
    expect(await checkpoint.read()).toEqual(pending);

    fault.mockRestore();
    await run();
    expect(generate).toHaveBeenCalledTimes(1);
    const { prompt } = generate.mock.calls[0][0];
    expect(prompt).toContain("Send routine updates by email.");
    expect(prompt).toContain("Call for urgent alerts.");
    expect(await read("persona.md")).toContain(updated);
    expect(await checkpoint.read()).toMatchObject({
      last_persona_at: 10, memories_since_last_persona: 0, request_persona_update: false,
    });
    await run();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not recreate a missing persona when the indexed scene is also absent", async () => {
    const dir = await tempDir();
    const storage = new StorageAdapter(new LocalStorageBackend(dir));
    const { run, generate } = runner(dir, storage);
    const { checkpoint, pending } = await seed(dir, ["alerts.md"], storage);
    await storage.unlink("persona.md");

    await expect(run()).rejects.toThrow(/Persona generation failed/);
    expect(generate).not.toHaveBeenCalled();
    expect(await storage.readFile("persona.md")).toBeNull();
    expect(await checkpoint.read()).toEqual(pending);
  });

  it.each(["missing", "blank"])("does not acknowledge a %s changed scene as unchanged", async kind => {
    const dir = await tempDir();
    const { run, generate } = runner(dir);
    const { checkpoint, pending } = await seed(dir, ["alerts.md"]);
    if (kind === "blank") await writeFile(join(dir, "scene_blocks", "alerts.md"), " \n");

    await expect(run()).rejects.toThrow(/Persona generation failed/);
    expect(generate).not.toHaveBeenCalled();
    expect(await checkpoint.read()).toEqual(pending);
    expect(await readFile(join(dir, "persona.md"), "utf8")).toBe(previous);
  });

  it("still acknowledges a request when no scene has changed", async () => {
    const dir = await tempDir();
    const { run, generate } = runner(dir);
    const { checkpoint } = await seed(dir, []);

    await run();
    expect(generate).not.toHaveBeenCalled();
    expect(await checkpoint.read()).toMatchObject({ request_persona_update: false });
    expect(await readFile(join(dir, "persona.md"), "utf8")).toBe(previous);
  });

  it("still processes the next profile when the first one is missing a changed scene", async () => {
    const dir = await tempDir();
    const { run, generate } = runner(dir);
    const profile = (agentId: string) => join(dir, "profiles", encodeURIComponent(
      buildProfileIsolationScope({ teamId: "ops", agentId }),
    ));
    const first = await seed(profile("a"), ["alerts.md"]);
    const second = await seed(profile("b"), ["mail.md"]);
    await writeFile(join(profile("b"), "scene_blocks", "mail.md"), "Send routine updates by email.");

    await expect(run()).rejects.toThrow(/Persona generation failed/);
    expect(await first.checkpoint.read()).toEqual(first.pending);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await second.checkpoint.read()).toMatchObject({ request_persona_update: false });
    expect(await readFile(join(profile("b"), "persona.md"), "utf8")).toContain(updated);
  });
});
