import fs, { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { normalizeSceneFilenames, resolveUniqueScenePath } from "./filename-normalizer.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "scene-filename-normalizer-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("normalizeSceneFilenames", () => {
  it("renames a case-only extension once without numbering the file", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "notes.MD"), "original");

    await normalizeSceneFilenames(dir);
    expect(await readdir(dir)).toEqual(["notes.md"]);
    expect(await fs.readFile(path.join(dir, "notes.md"), "utf8")).toBe("original");
    expect((await normalizeSceneFilenames(dir)).renamed).toBe(0);
  });

  it("numbers a real collision without overwriting either scene", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "Trip-Notes.md"), "first");
    await writeFile(path.join(dir, "Trip Notes.MD"), "second");

    await normalizeSceneFilenames(dir);
    expect(await fs.readFile(path.join(dir, "Trip-Notes.md"), "utf8")).toBe("first");
    expect(await fs.readFile(path.join(dir, "Trip-Notes-2.md"), "utf8")).toBe("second");
  });

  it("preserves distinct files differing only by extension case when the volume allows both", async ({ skip }) => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "notes.md"), "first");
    try {
      await writeFile(path.join(dir, "notes.MD"), "second", { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return skip();
      throw err;
    }

    await normalizeSceneFilenames(dir);
    expect(await fs.readFile(path.join(dir, "notes.md"), "utf8")).toBe("first");
    expect(await fs.readFile(path.join(dir, "notes-2.md"), "utf8")).toBe("second");
  });

  it("recognizes the source by file identity even at a numbered candidate", async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, "draft.MD");
    const alias = path.join(dir, "topic-2.md");
    await writeFile(path.join(dir, "topic.md"), "first");
    await writeFile(source, "second");
    await fs.link(source, alias);

    expect(await resolveUniqueScenePath(dir, "topic.md", source)).toBe(alias);
  });

  it("uses canonical paths when the filesystem does not report inode numbers", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "topic.md");
    const other = path.join(dir, "other.md");
    await writeFile(target, "first");
    await writeFile(other, "second");
    const stats = await fs.stat(target, { bigint: true });
    stats.ino = 0n;
    vi.spyOn(fs, "stat").mockResolvedValue(stats);

    expect(await resolveUniqueScenePath(dir, "topic.md", other)).toBe(path.join(dir, "topic-2.md"));
    expect(await resolveUniqueScenePath(dir, "topic.md", dir + "/./topic.md")).toBe(target);
  });

  it("normalizes uppercase .MD files", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "Daily Rhythm.MD"), "# Daily", "utf-8");
    await writeFile(path.join(dir, "already-normalized.md"), "# Stable", "utf-8");
    await writeFile(path.join(dir, "notes.txt"), "ignored", "utf-8");

    const result = await normalizeSceneFilenames(dir);

    expect(result).toEqual({
      renamed: 1,
      skipped: 1,
      renames: [{ from: "Daily Rhythm.MD", to: "Daily-Rhythm.md" }],
    });
    expect((await readdir(dir)).sort()).toEqual([
      "Daily-Rhythm.md",
      "already-normalized.md",
      "notes.txt",
    ]);
  });
});
