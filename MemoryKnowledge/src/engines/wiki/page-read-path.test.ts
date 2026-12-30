import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveWikiPageReadPath } from "./page-read-path.js";

describe("resolveWikiPageReadPath", () => {
  const statePath = resolve("/data/proj");

  it("resolves valid raw and wiki pages", () => {
    expect(resolveWikiPageReadPath(statePath, "raw/notes.txt")).toEqual({
      path: join(statePath, "raw", "notes.txt"),
      appendMdOnMiss: true,
    });
    expect(resolveWikiPageReadPath(statePath, "wiki/concepts/page.md")).toEqual({
      path: join(statePath, "wiki", "concepts", "page.md"),
      appendMdOnMiss: false,
    });
    expect(resolveWikiPageReadPath(statePath, "concepts/page")).toEqual({
      path: join(statePath, "wiki", "concepts", "page"),
      appendMdOnMiss: true,
    });
  });

  it("rejects traversal and sibling-prefix directories", () => {
    expect(resolveWikiPageReadPath(statePath, "raw/../raw-private/secret.txt")).toBeNull();
    expect(resolveWikiPageReadPath(statePath, "../wiki-private/secret.md")).toBeNull();
    expect(resolveWikiPageReadPath(statePath, "wiki/../../outside.md")).toBeNull();
    expect(resolveWikiPageReadPath(statePath, "")).toBeNull();
    expect(resolveWikiPageReadPath(statePath, "raw/")).toBeNull();
    expect(resolveWikiPageReadPath(statePath, "wiki/")).toBeNull();
    expect(resolveWikiPageReadPath(statePath, ".")).toBeNull();
  });

  it("keeps the .md fallback read inside the wiki root", () => {
    const directory = mkdtempSync(join(tmpdir(), "wiki-page-read-"));
    try {
      mkdirSync(join(directory, "wiki", "concepts"), { recursive: true });
      writeFileSync(join(directory, "wiki", "concepts", "page.md"), "fallback content", "utf8");
      const resolved = resolveWikiPageReadPath(directory, "concepts/page");
      expect(resolved).not.toBeNull();
      expect(resolved?.appendMdOnMiss).toBe(true);
      const fallbackPath = `${resolved?.path}.md`;
      expect(existsSync(fallbackPath)).toBe(true);
      expect(readFileSync(fallbackPath, "utf8")).toBe("fallback content");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
