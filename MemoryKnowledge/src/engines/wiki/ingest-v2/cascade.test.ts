import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cascadeDeleteWikiPagesWithRefs, deleteSourceFiles } from "./cascade.js";

describe("cascade structural protection and path normalization", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tdai-wiki-cascade-"));
    mkdirSync(join(root, "raw", "sources"), { recursive: true });
    mkdirSync(join(root, "wiki", "concepts"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("does not delete or rewrite overview.md and log.md during deleteSourceFiles", async () => {
    const src = join(root, "raw", "sources", "alpha.md");
    const overview = join(root, "wiki", "overview.md");
    const logFile = join(root, "wiki", "log.md");
    const concept = join(root, "wiki", "concepts", "alpha.md");

    writeFileSync(src, "# Alpha\n", "utf-8");
    writeFileSync(
      overview,
      "---\ntype: overview\ntitle: Overview\nsources:\n  - alpha.md\n---\n\nSee [[Alpha]].\n",
      "utf-8",
    );
    writeFileSync(
      logFile,
      "---\ntype: log\ntitle: Log\nsources:\n  - alpha.md\n---\n\n* **ingest** alpha.md\n",
      "utf-8",
    );
    writeFileSync(
      concept,
      "---\ntype: concept\ntitle: Alpha\nsources:\n  - alpha.md\n---\n\nAlpha body.\n",
      "utf-8",
    );

    const res = await deleteSourceFiles(root, [src]);
    expect(existsSync(src)).toBe(false);
    expect(existsSync(concept)).toBe(false);
    expect(res.deletedWikiPaths).toEqual([concept]);
    expect(res.rewrittenSourcePages).toBe(0);
    expect(existsSync(overview)).toBe(true);
    expect(existsSync(logFile)).toBe(true);
  });

  it("skips structural files and normalizes delete paths in cascadeDeleteWikiPagesWithRefs", async () => {
    const target = join(root, "wiki", "concepts", "redis.md");
    const other = join(root, "wiki", "concepts", "cache.md");
    const overview = join(root, "wiki", "overview.md");
    const logFile = join(root, "wiki", "log.md");

    writeFileSync(target, "---\ntype: concept\ntitle: Redis\n---\n\nStore.\n", "utf-8");
    writeFileSync(other, "---\ntype: concept\ntitle: Cache\n---\n\nUses [[Redis]].\n", "utf-8");
    writeFileSync(overview, "---\ntype: overview\ntitle: Overview\n---\n\nSee [[Redis]].\n", "utf-8");
    writeFileSync(logFile, "# Ingest Log\n\nMentions [[Redis]].\n", "utf-8");

    // Pass a POSIX-normalized path to exercise resolve() normalization across platforms.
    const posixTarget = target.replace(/\\/g, "/");
    const res = await cascadeDeleteWikiPagesWithRefs(root, [posixTarget]);

    expect(existsSync(target)).toBe(false);
    expect(res.deletedPaths).toHaveLength(1);
    expect(res.rewrittenFiles).toBe(1);
    expect(readFileSync(other, "utf-8")).toContain("Uses Redis.");
    expect(readFileSync(overview, "utf-8")).toContain("[[Redis]]");
    expect(readFileSync(logFile, "utf-8")).toContain("[[Redis]]");
  });
});
