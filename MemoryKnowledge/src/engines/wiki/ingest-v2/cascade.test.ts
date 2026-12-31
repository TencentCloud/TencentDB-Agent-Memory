/**
 * Regression test for https://github.com/TencentCloud/TencentDB-Agent-Memory/issues/2241
 *
 * Removing one of a page's sources rewrote the page through `buildPage`, which never
 * emits `locked` and trims leading whitespace from the body. A hand-edited (locked)
 * page therefore lost its lock and its leading indented code block when an unrelated
 * source was deleted.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deleteSourceFiles } from "./cascade.js";
import { rewriteSources } from "./frontmatter.js";
import { mergePage } from "./merge.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setupProject(sources: string[], pages: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "wiki-cascade-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const sourceDir = join(root, "raw", "sources");
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(join(root, "wiki"), { recursive: true });
  for (const source of sources) writeFileSync(join(sourceDir, source), source);
  for (const [name, content] of Object.entries(pages)) {
    writeFileSync(join(root, "wiki", name), content);
  }
  return { root, sourceDir };
}

describe("deleteSourceFiles keeps hand edits", () => {
  it("keeps locked and the body byte-for-byte for a flow-style source list", async () => {
    const original = "---\ntype: concept\nsources: [a.md, b.md]\nlocked: true\n---\n\n    indented code\nManual edit\n";
    const { root, sourceDir } = setupProject(["a.md", "b.md"], { "note.md": original });

    const result = await deleteSourceFiles(root, [join(sourceDir, "a.md")]);

    expect(result.rewrittenSourcePages).toBe(1);
    expect(readFileSync(join(root, "wiki", "note.md"), "utf-8")).toBe(
      "---\ntype: concept\nsources: [b.md]\nlocked: true\n---\n\n    indented code\nManual edit\n",
    );
  });

  it("keeps locked and the body for a block-style source list", async () => {
    const original = "---\ntype: concept\nsources:\n  - a.md\n  - b.md\nlocked: true\n---\n\nManual edit\n";
    const { root, sourceDir } = setupProject(["a.md", "b.md"], { "note.md": original });

    await deleteSourceFiles(root, [join(sourceDir, "b.md")]);

    expect(readFileSync(join(root, "wiki", "note.md"), "utf-8")).toBe(
      "---\ntype: concept\nsources:\n  - a.md\nlocked: true\n---\n\nManual edit\n",
    );
  });

  it("leaves the rewritten page skipped by mergePage", async () => {
    const original = "---\ntype: concept\nsources: [a.md, b.md]\nlocked: true\n---\n\nManual edit\n";
    const { root, sourceDir } = setupProject(["a.md", "b.md"], { "note.md": original });
    await deleteSourceFiles(root, [join(sourceDir, "a.md")]);

    const unchanged = readFileSync(join(root, "wiki", "note.md"), "utf-8");
    const decision = await mergePage(
      unchanged,
      "---\ntype: concept\nsources: [c.md]\n---\n\nGenerated\n",
      {} as never,
    );

    expect(decision).toEqual({ action: "skip", reason: expect.any(String) });
  });

  it("still deletes a page that only had the removed source", async () => {
    const { root, sourceDir } = setupProject(["a.md"], {
      "only.md": "---\ntype: concept\nsources: [a.md]\n---\n\nbody\n",
    });

    const result = await deleteSourceFiles(root, [join(sourceDir, "a.md")]);

    expect(result.deletedWikiPaths).toHaveLength(1);
  });

  it("does not touch pages that do not reference the removed source", async () => {
    const untouched = "---\ntype: concept\nsources: [other.md]\nlocked: true\n---\n\n    code\n";
    const { root, sourceDir } = setupProject(["a.md"], { "note.md": untouched });

    const result = await deleteSourceFiles(root, [join(sourceDir, "a.md")]);

    expect(result.rewrittenSourcePages).toBe(0);
    expect(readFileSync(join(root, "wiki", "note.md"), "utf-8")).toBe(untouched);
  });
});

describe("rewriteSources", () => {
  it("returns null without frontmatter or a sources key", () => {
    expect(rewriteSources("no frontmatter", ["a.md"])).toBeNull();
    expect(rewriteSources("---\ntype: concept\n---\n\nbody\n", ["a.md"])).toBeNull();
  });

  it("rewrites a flow list that spans lines", () => {
    const content = "---\ntype: concept\nsources: [a.md,\n  b.md]\nlocked: true\n---\n\nbody\n";
    expect(rewriteSources(content, ["b.md"])).toBe(
      "---\ntype: concept\nsources: [b.md]\nlocked: true\n---\n\nbody\n",
    );
  });

  it("quotes source names that are not plain YAML scalars", () => {
    const content = "---\ntype: concept\nsources: [a.md]\n---\nbody\n";
    expect(rewriteSources(content, ["my notes.md", "b#1.md"])).toBe(
      '---\ntype: concept\nsources: ["my notes.md", "b#1.md"]\n---\nbody\n',
    );
  });
});
