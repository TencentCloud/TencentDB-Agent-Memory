import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isNormalizedSceneFilename,
  normalizeSceneFilename,
  normalizeSceneFilenames,
  resolveUniqueScenePath,
} from "./filename-normalizer.js";

describe("filename-normalizer", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tdb-scene-norm-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("normalizes uppercase and mixed-case .md extensions", () => {
    expect(normalizeSceneFilename("Daily Rhythm.MD")).toBe("Daily-Rhythm.md");
    expect(normalizeSceneFilename("notes.Md")).toBe("notes.md");
    expect(normalizeSceneFilename(".MD")).toBe("scene.md");
    expect(isNormalizedSceneFilename("notes.MD")).toBe(false);
    expect(isNormalizedSceneFilename("notes.md")).toBe(true);
  });

  it("renames uppercase .MD files on disk without spurious -2 suffix", async () => {
    const dir = await makeTempDir();
    await fs.writeFile(path.join(dir, "notes.MD"), "# notes\n", "utf8");
    await fs.writeFile(path.join(dir, "Daily Rhythm.Md"), "# rhythm\n", "utf8");
    await fs.writeFile(path.join(dir, "scene_index.json"), "{}", "utf8");

    const res = await normalizeSceneFilenames(dir);
    expect(res.renamed).toBe(2);
    expect(res.renames).toEqual(
      expect.arrayContaining([
        { from: "notes.MD", to: "notes.md" },
        { from: "Daily Rhythm.Md", to: "Daily-Rhythm.md" },
      ]),
    );

    const files = (await fs.readdir(dir)).sort();
    expect(files).toEqual(["Daily-Rhythm.md", "notes.md", "scene_index.json"]);

    // Second run is a clean no-op
    const second = await normalizeSceneFilenames(dir);
    expect(second.renamed).toBe(0);
    expect(second.renames).toEqual([]);
  });

  it("still appends numeric suffix when colliding with a distinct existing file", async () => {
    const dir = await makeTempDir();
    await fs.writeFile(path.join(dir, "Daily-Rhythm.md"), "# existing\n", "utf8");
    await fs.writeFile(path.join(dir, "Daily Rhythm.MD"), "# new\n", "utf8");

    const res = await normalizeSceneFilenames(dir);
    expect(res.renamed).toBe(1);
    expect(res.renames).toEqual([{ from: "Daily Rhythm.MD", to: "Daily-Rhythm-2.md" }]);

    const files = (await fs.readdir(dir)).sort();
    expect(files).toEqual(["Daily-Rhythm-2.md", "Daily-Rhythm.md"]);
  });

  it("resolveUniqueScenePath treats a second path to the same inode as excludePath", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "Summary-Source.md");
    const alias = path.join(dir, "Summary.md");
    await fs.writeFile(src, "content", "utf8");
    // Hard link guarantees `alias` exists on both case-sensitive (Linux) and
    // case-insensitive (macOS/Windows) filesystems, exercising isSameFile().
    await fs.link(src, alias);

    const resolved = await resolveUniqueScenePath(dir, "Summary.md", src);
    expect(resolved).toBe(alias);
  });

  it("resolveUniqueScenePath falls back to realpath when stat.ino is 0n", async () => {
    const dir = await makeTempDir();
    const existing = path.join(dir, "Daily-Rhythm.md");
    const incoming = path.join(dir, "Daily Rhythm.MD");
    await fs.writeFile(existing, "# existing\n", "utf8");
    await fs.writeFile(incoming, "# incoming\n", "utf8");

    const origStat = fs.stat.bind(fs);
    vi.spyOn(fs, "stat").mockImplementation((async (p, opts) => {
      const st = await origStat(p, opts as Parameters<typeof fs.stat>[1]);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
    }) as typeof fs.stat);

    // Distinct files with ino === 0n must NOT be conflated as the same file
    const resolvedDistinct = await resolveUniqueScenePath(dir, "Daily-Rhythm.md", incoming);
    expect(resolvedDistinct).toBe(path.join(dir, "Daily-Rhythm-2.md"));

    // Same file via non-canonical path spelling must resolve via realpath fallback (a !== b)
    const nonCanonicalExisting = `${dir}${path.sep}.${path.sep}Daily-Rhythm.md`;
    expect(nonCanonicalExisting).not.toBe(existing);
    const sameResolved = await resolveUniqueScenePath(dir, "Daily-Rhythm.md", nonCanonicalExisting);
    expect(sameResolved).toBe(existing);
  });
});
