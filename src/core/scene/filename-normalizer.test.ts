import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isNormalizedSceneFilename,
  normalizeSceneFilename,
  normalizeSceneFilenames,
  resolveUniqueScenePath,
} from "./filename-normalizer.ts";

describe("filename-normalizer", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tdb-scene-norm-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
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
    expect(second.skipped).toBe(2);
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

  it("resolveUniqueScenePath treats same-inode case variant as excludePath", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "Summary.MD");
    await fs.writeFile(src, "content", "utf8");

    const resolved = await resolveUniqueScenePath(dir, "Summary.md", src);
    expect(resolved).toBe(path.join(dir, "Summary.md"));
  });
});
