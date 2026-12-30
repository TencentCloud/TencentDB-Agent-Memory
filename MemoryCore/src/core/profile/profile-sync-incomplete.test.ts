import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { createScopedStorageAdapter, StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { FakeProfileRowStore } from "../storage/__contract__/fake-profile-row-store.js";
import { listLocalProfiles, pullProfilesToLocal, syncLocalProfilesToStore } from "./profile-sync.js";

async function setup(useAdapter = true) {
  const dir = await fs.mkdtemp(join(tmpdir(), "profile-sync-"));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const storage = createScopedStorageAdapter(new StorageAdapter(new LocalStorageBackend(dir)), "team");
  const local = useAdapter ? storage : undefined;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const options = { isolation: { teamId: "release", agentId: "planner" } };

  await fs.mkdir(join(dir, "scene_blocks"));
  for (const file of ["a.md", "b.md", "c.md"]) {
    await fs.writeFile(join(dir, "scene_blocks", file), "Initial " + file);
  }
  await fs.writeFile(join(dir, "persona.md"), "Prefers short release notes");
  const records = (await listLocalProfiles(dir, undefined, options)).map(record => ({ ...record, version: 7 }));
  const store = new FakeProfileRowStore().asStore();
  await store.syncProfiles(records);
  const baseline = await pullProfilesToLocal(dir, store, logger, local, options);
  const syncProfiles = vi.spyOn(store, "syncProfiles");
  const deleteProfiles = vi.spyOn(store, "deleteProfiles");
  const sync = () => syncLocalProfilesToStore(dir, store, baseline, logger, local, options);
  const edit = "Updated release plan";
  if (local) await local.writeFile("scene_blocks/a.md", edit);
  else await fs.writeFile(join(dir, "scene_blocks", "a.md"), edit);

  async function expectAborted(message?: string) {
    await expect(sync()).rejects.toThrow(message);
    expect(syncProfiles).not.toHaveBeenCalled();
    expect(deleteProfiles).not.toHaveBeenCalled();
    expect(await store.pullProfiles()).toEqual(records);
  }

  return { dir, storage, records, store, sync, syncProfiles, deleteProfiles, expectAborted };
}

it.each(["scene_blocks/b.md", "persona.md"])("aborts on a read error at %s and retries cleanly", async key => {
  const { storage, records, store, expectAborted, sync, syncProfiles, deleteProfiles } = await setup();
  const read = storage.readFile.bind(storage);
  const fault = vi.spyOn(storage, "readFile").mockImplementation(async path => {
    if (path === key) throw new Error("temporary read failure");
    return read(path);
  });
  await expectAborted("temporary read failure");

  fault.mockRestore();
  await storage.unlink("scene_blocks/c.md");
  await sync();
  expect(syncProfiles).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ id: records[0].id, baselineVersion: 7, content: "Updated release plan" }),
  ]);
  expect(deleteProfiles).toHaveBeenCalledExactlyOnceWith([records[2].id]);
  expect(await store.pullProfiles()).toEqual([
    expect.objectContaining({ id: records[0].id, content: "Updated release plan" }),
    records[1],
    records[3],
  ]);
});

it("aborts when a listed scene goes missing between list and read", async () => {
  const { storage, expectAborted } = await setup();
  vi.spyOn(storage, "readFile").mockImplementationOnce(async key => {
    await storage.unlink(key);
    return null;
  });
  await expectAborted();
});

it("does not treat a failed scene listing as an empty directory", async () => {
  const { storage, expectAborted } = await setup();
  vi.spyOn(storage.getBackend(), "listObjects").mockRejectedValueOnce(new Error("list failed"));
  await expectAborted("list failed");
});

it("does not delete a pulled scene omitted from a partial storage listing", async () => {
  const { storage, expectAborted } = await setup();
  // Where both spellings are possible, a distinct B.md must not hide the loss of b.md.
  if (!(await storage.exists("scene_blocks/B.md"))) await storage.writeFile("scene_blocks/B.md", "Other scene");
  const backend = storage.getBackend();
  const list = backend.listObjects.bind(backend);
  vi.spyOn(backend, "listObjects").mockImplementationOnce(async prefix => {
    const entries = (await list(prefix)).entries.filter(entry => entry.key !== "scene_blocks/b.md");
    return { entries, total: entries.length };
  });
  await expectAborted("b.md");
});

it("aborts before writing when it cannot confirm a candidate deletion", async () => {
  const { storage, expectAborted } = await setup();
  await storage.unlink("scene_blocks/b.md");
  vi.spyOn(storage, "exists").mockRejectedValueOnce(new Error("lookup failed"));
  await expectAborted("lookup failed");
});

it("allows an absent persona without probing unchanged scenes", async () => {
  const { storage, records, sync, deleteProfiles } = await setup();
  await storage.unlink("persona.md");
  const exists = vi.spyOn(storage, "exists");
  await sync();
  expect(deleteProfiles).toHaveBeenCalledExactlyOnceWith([records[3].id]);
  expect(exists).not.toHaveBeenCalled();
});

it.each(["scene_blocks/b.md", "persona.md"])("propagates filesystem read errors at %s", async key => {
  const { dir, expectAborted } = await setup(false);
  await fs.unlink(join(dir, key));
  await fs.mkdir(join(dir, key));
  await expectAborted();
});

it("distinguishes a missing listed file from an absent scene directory", async () => {
  const { dir, expectAborted } = await setup(false);
  const path = join(dir, "scene_blocks", "a.md");
  const missing = Object.assign(new Error("missing"), { code: "ENOENT", path });
  const read = vi.spyOn(fs, "readFile").mockRejectedValueOnce(missing);
  onTestFinished(() => { read.mockRestore(); });
  await expectAborted();
});

it("still removes genuinely deleted profiles when the optional local paths are absent", async () => {
  const { dir, records, sync, syncProfiles, deleteProfiles } = await setup(false);
  await fs.rm(join(dir, "scene_blocks"), { recursive: true });
  await fs.unlink(join(dir, "persona.md"));
  await expect(sync()).resolves.toEqual([]);
  expect(syncProfiles).not.toHaveBeenCalled();
  expect(deleteProfiles).toHaveBeenCalledExactlyOnceWith(records.map(record => record.id));
});

it("allows a case-only rename even when the old spelling still resolves", async () => {
  const { dir, records, sync, store, deleteProfiles } = await setup();
  const blocks = join(dir, "team", "scene_blocks");
  await fs.rename(join(blocks, "b.md"), join(blocks, "B.md"));
  await sync();
  expect(deleteProfiles).toHaveBeenCalledExactlyOnceWith([records[1].id]);
  expect(await store.pullProfiles()).toContainEqual(
    expect.objectContaining({ filename: "B.md", content: "Initial b.md" }),
  );
});
