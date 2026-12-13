import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { buildProfileStableId, DEFAULT_PROFILE_SCOPE } from "../../profile/profile-scope.js";
import { listLocalProfiles, syncLocalProfilesToStore, type ProfileBaseline } from "../../profile/profile-sync.js";
import { TcvdbClient } from "./client.js";
import { TcvdbMemoryStore } from "./memory-store.js";

const logger = { info: vi.fn() };
let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "tdai-profile-sync-"));
  await mkdir(join(dataDir, "scene_blocks"));
  await writeFile(join(dataDir, "scene_blocks", "a-current.md"), "Updated project notes");
  await writeFile(join(dataDir, "scene_blocks", "b-concurrent.md"), "Updated travel notes");
});

afterEach(async () => {
  await rm(dataDir, { force: true, recursive: true });
});

function createStore() {
  return new TcvdbMemoryStore({
    url: "http://unused.invalid",
    username: "test",
    apiKey: "test",
    database: "test",
    embeddingModel: "",
    timeout: 1_000,
  });
}

it("rejects a stale profile batch before writing or deleting, then permits a fresh retry", async () => {
  const store = createStore();
  const profiles = await listLocalProfiles(dataDir);
  const [current, concurrent] = profiles;
  const removedId = buildProfileStableId(DEFAULT_PROFILE_SCOPE, "l2", "c-removed.md");
  const baseline = new Map<string, ProfileBaseline>([
    [current.id, { version: 1, contentMd5: "old-current", createdAtMs: 100 }],
    [concurrent.id, { version: 2, contentMd5: "old-concurrent", createdAtMs: 200 }],
    [removedId, { version: 1, contentMd5: "old-removed", createdAtMs: 300 }],
  ]);
  vi.spyOn(TcvdbClient.prototype, "query").mockResolvedValue({
    documents: [
      { id: current.id, version: 1, content_md5: "old-current", created_at_ms: 100 },
      { id: concurrent.id, version: 3, content_md5: "remote-concurrent", created_at_ms: 200 },
    ],
  });
  const upsert = vi.spyOn(TcvdbClient.prototype, "upsert").mockResolvedValue(undefined);
  const remove = vi.spyOn(store, "deleteProfiles").mockResolvedValue(undefined);

  await expect(syncLocalProfilesToStore(dataDir, store, baseline, logger))
    .rejects.toThrow("optimistic-lock conflict");
  expect(upsert).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();

  baseline.set(concurrent.id, { version: 3, contentMd5: "remote-concurrent", createdAtMs: 200 });
  // Model output re-generated against the newly pulled profile.
  await writeFile(join(dataDir, "scene_blocks", concurrent.filename), "Travel notes merged with the latest edits");
  const regenerated = (await listLocalProfiles(dataDir))[1];
  await expect(syncLocalProfilesToStore(dataDir, store, baseline, logger)).resolves.toHaveLength(2);
  expect(upsert).toHaveBeenCalledExactlyOnceWith("test_profiles", [
    expect.objectContaining({ id: current.id, version: 2, content: current.content }),
    expect.objectContaining({ id: concurrent.id, version: 4, content: regenerated.content }),
  ]);
  expect(remove).toHaveBeenCalledExactlyOnceWith([removedId]);
});

it("accepts identical remote content without an upsert even when its version advanced", async () => {
  const store = createStore();
  const [profile] = await listLocalProfiles(dataDir);
  vi.spyOn(TcvdbClient.prototype, "query").mockResolvedValue({
    documents: [{ id: profile.id, version: 3, content_md5: profile.contentMd5 }],
  });
  const upsert = vi.spyOn(TcvdbClient.prototype, "upsert").mockResolvedValue(undefined);

  await expect(store.syncProfiles([{ ...profile, baselineVersion: 2 }])).resolves.toBeUndefined();
  expect(upsert).not.toHaveBeenCalled();
});
