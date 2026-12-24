/**
 * listSceneFiles() must enumerate the scene directory a bounded number of
 * times, no matter how the backend pages.
 *
 * Review note on PR #2094 (scene-index.ts:101): paging a local backend used to
 * re-walk the whole tree per page — 9,000 collected entries for 3,000 files in
 * default 1,000-key pages, 36,000 for 6,000 files. `listObjects` has no cursor
 * to resume from, so the fix is a single-pass backends may opt into
 * (`listAllObjects`); this suite pins both the syscall count and the fact that
 * the marker loop remains equivalent for backends without the fast path.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { IStorageBackend, ListEntry, ListObjectsOptions, ListResult } from "../storage/types.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { CompositeStorageBackend } from "../storage/composite-backend.js";
import { StorageAdapter, createScopedStorageAdapter } from "../storage/adapter.js";
import { pageEntries, sortByKey } from "../storage/list-page.js";
import { listSceneFiles, syncSceneIndex } from "./scene-index.js";

/** `stat`/`readdir` calls issued by the filesystem backend, counted per test. */
const syscalls = { stat: 0, readdir: 0 };

vi.mock("node:fs/promises", async (importOriginal) => {
  const mod = await importOriginal<typeof import("node:fs/promises")>();
  const wrapped = { ...mod } as Record<string, unknown>;
  wrapped.stat = async (...args: unknown[]) => {
    syscalls.stat++;
    return (mod as unknown as { stat: (...a: unknown[]) => unknown }).stat(...args);
  };
  wrapped.readdir = async (...args: unknown[]) => {
    syscalls.readdir++;
    return (mod as unknown as { readdir: (...a: unknown[]) => unknown }).readdir(...args);
  };
  return { ...wrapped, default: wrapped };
});

async function seedScenes(root: string, count: number): Promise<void> {
  await fs.mkdir(path.join(root, "scene_blocks"), { recursive: true });
  await Promise.all(
    Array.from({ length: count }, (_, i) =>
      fs.writeFile(path.join(root, "scene_blocks", `scene-${String(i).padStart(4, "0")}.md`), "x"),
    ),
  );
  // A non-.md file and a nested directory: neither is a scene, both are walked.
  await fs.writeFile(path.join(root, "scene_blocks", "notes.txt"), "x");
  await fs.mkdir(path.join(root, "scene_blocks", "nested"), { recursive: true });
  await fs.writeFile(path.join(root, "scene_blocks", "nested", "deep.md"), "x");
}

/**
 * A leg that answers listings from memory and records how it was asked.
 * `listAll: false` models COS, which cannot list a whole prefix in one call.
 */
function makeLeg(
  type: IStorageBackend["type"],
  keys: string[],
  opts: { listAll: boolean },
): { backend: IStorageBackend; calls: { listObjects: number; listAllObjects: number } } {
  const calls = { listObjects: 0, listAllObjects: 0 };
  const entries: ListEntry[] = keys.map((key) => ({
    key,
    size: 1,
    lastModified: new Date(0),
    isDirectory: false,
  }));

  const backend: IStorageBackend = {
    type,
    async putObject() {},
    async appendObject() {},
    async getObject(key) {
      const entry = entries.find((e) => e.key === key);
      return entry ? { key, content: Buffer.from("x"), size: 1, lastModified: entry.lastModified } : null;
    },
    async exists(key) {
      return entries.some((e) => e.key === key);
    },
    async listObjects(prefix, listOpts) {
      calls.listObjects++;
      return pageEntries(entries.filter((e) => e.key.startsWith(prefix)), listOpts);
    },
    async deleteObject() {},
    async deleteByPrefix() {
      return 0;
    },
  };

  if (opts.listAll) {
    backend.listAllObjects = async (prefix) => {
      calls.listAllObjects++;
      return sortByKey(entries.filter((e) => e.key.startsWith(prefix)));
    };
  }
  return { backend, calls };
}

/** The same backend with the single-pass capability hidden — a marker-loop-only view. */
function pagedOnly(backend: IStorageBackend): IStorageBackend {
  return {
    type: backend.type,
    putObject: backend.putObject.bind(backend),
    appendObject: backend.appendObject.bind(backend),
    getObject: backend.getObject.bind(backend),
    exists: backend.exists.bind(backend),
    listObjects: (prefix: string, opts?: ListObjectsOptions): Promise<ListResult> =>
      backend.listObjects(prefix, opts),
    deleteObject: backend.deleteObject.bind(backend),
    deleteByPrefix: backend.deleteByPrefix.bind(backend),
  };
}

describe("listSceneFiles enumeration cost", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-scene-list-"));
    syscalls.stat = 0;
    syscalls.readdir = 0;
  });

  it("walks the local scene directory once regardless of page size", async () => {
    const fileCount = 40;
    await seedScenes(root, fileCount);
    const storage = new StorageAdapter(new LocalStorageBackend(root));

    const baseline = await listSceneFiles(root, storage, { pageSize: fileCount * 2 });
    const baselineStats = syscalls.stat;

    syscalls.stat = 0;
    syscalls.readdir = 0;
    const paged = await listSceneFiles(root, storage, { pageSize: 4 });
    const pagedStats = syscalls.stat;

    // Same answer either way.
    expect(paged.slice().sort()).toEqual(baseline.slice().sort());
    expect(paged).toContain("nested/deep.md");
    expect(paged).not.toContain("notes.txt");

    // One traversal: every file plus one non-.md file plus directories, and
    // crucially the same number of syscalls as the unpaged call — not
    // (files / pageSize) times more.
    expect(pagedStats).toBe(baselineStats);
    expect(pagedStats).toBeLessThanOrEqual(fileCount + 3);
  }, 20_000);

  it("still pages by marker when the backend has no single-pass listing", async () => {
    const fileCount = 12;
    await seedScenes(root, fileCount);
    const backend = pagedOnly(new LocalStorageBackend(root));
    expect(backend.listAllObjects).toBeUndefined();

    const files = await listSceneFiles(root, new StorageAdapter(backend), { pageSize: 2 });

    // 12 top-level scenes + nested/deep.md, collected across 7 marker pages.
    expect(files).toHaveLength(fileCount + 1);
    expect(new Set(files).size).toBe(files.length);
    // Marker paging costs one walk per page: this is exactly the behaviour the
    // single-pass path exists to avoid, and it must stay correct.
    expect(syscalls.stat).toBeGreaterThan(fileCount);
  }, 20_000);
});

describe("syncSceneIndex pagination", () => {
  const index = ".metadata/scene_index.json";
  const previous = JSON.stringify([{ filename: "old.md" }]);

  async function setup() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-scene-sync-"));
    const backend = pagedOnly(new LocalStorageBackend(root));
    const storage = new StorageAdapter(backend);
    await storage.writeFile(index, previous);
    await storage.writeFile("scene_blocks/a.md", "a");
    return { root, storage, list: vi.spyOn(backend, "listObjects") };
  }

  it.each(["error", "repeated marker", "marker cycle"])("keeps the previous index on %s", async (failure) => {
    const { root, storage, list } = await setup();
    const page = await storage.getBackend().listObjects("scene_blocks/");
    list.mockResolvedValueOnce({ ...page, nextMarker: "a" });
    if (failure === "error") {
      list.mockRejectedValueOnce(new Error("page two failed"));
    } else {
      if (failure === "marker cycle") list.mockResolvedValueOnce({ ...page, nextMarker: "b" });
      list.mockResolvedValueOnce({ ...page, nextMarker: "a" });
    }
    await expect(syncSceneIndex(root, storage)).rejects.toThrow();
    expect(await storage.readFile(index)).toBe(previous);
  });

  it("follows a continuation marker even on an empty page", async () => {
    const { root, storage, list } = await setup();
    list.mockResolvedValueOnce({ entries: [], nextMarker: "0" });
    expect(await syncSceneIndex(root, storage)).toMatchObject([{ filename: "a.md" }]);
  });

  it("clears a stale index after a complete empty listing", async () => {
    const { root, storage, list } = await setup();
    list.mockResolvedValueOnce({ entries: [] });
    await syncSceneIndex(root, storage);
    expect(await storage.readFile(index)).toBe("[]");
  });
});

describe("listSceneFiles single-pass routing across wrappers", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-scene-route-"));
  });

  it("asks only the routed composite leg, so a paging-only leg cannot disable the fast path", async () => {
    const profile = makeLeg("rowfs", ["scene_blocks/a.md", "scene_blocks/work/b.md"], { listAll: true });
    const others = makeLeg("cos", ["records/0001.md"], { listAll: false });
    const composite = new CompositeStorageBackend({
      profileBackend: profile.backend,
      others: others.backend,
    });

    const files = await listSceneFiles(root, new StorageAdapter(composite));

    expect(files).toEqual(["a.md", "work/b.md"]);
    expect(profile.calls.listAllObjects).toBe(1);
    expect(profile.calls.listObjects).toBe(0);
    expect(others.calls.listObjects).toBe(0);
    expect(others.calls.listAllObjects).toBe(0);
  });

  it("answers null for a namespace whose routed leg can only page", async () => {
    const profile = makeLeg("rowfs", ["scene_blocks/a.md"], { listAll: true });
    const others = makeLeg("cos", ["records/0001.md"], { listAll: false });
    const composite = new CompositeStorageBackend({
      profileBackend: profile.backend,
      others: others.backend,
    });

    expect(await composite.listAllObjects("scene_blocks/", { recursive: true })).not.toBeNull();
    expect(await composite.listAllObjects("records/", { recursive: true })).toBeNull();
  });

  it("scoped storage re-applies and strips the scope prefix on the single-pass path", async () => {
    const scoped = createScopedStorageAdapter(
      new StorageAdapter(new LocalStorageBackend(root)),
      "profiles/u1",
    );
    await scoped.writeFile("scene_blocks/a.md", "x");
    await scoped.writeFile("scene_blocks/work/b.md", "x");

    // A key outside the scope must never leak into the scoped listing.
    const unscoped = new StorageAdapter(new LocalStorageBackend(root));
    await unscoped.writeFile("scene_blocks/outside.md", "x");

    expect(await listSceneFiles(root, scoped)).toEqual(["a.md", "work/b.md"]);
  });
});
