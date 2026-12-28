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
  });
});
