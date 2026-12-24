import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { deleteSourceFiles } from "./cascade.js";
import { buildPage, parseFrontmatter } from "./frontmatter.js";

function setupSharedPage() {
  const root = mkdtempSync(join(tmpdir(), "wiki-cascade-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const sources = join(root, "raw", "sources");
  mkdirSync(sources, { recursive: true });
  mkdirSync(join(root, "wiki"));
  for (const name of ["a.md", "b.md"]) writeFileSync(join(sources, name), name);

  return { root, page: join(root, "wiki", "note.md"), source: join(sources, "a.md") };
}

it.each([true, false, undefined])("preserves a shared page when removing one source (locked=%s)", async (locked) => {
  const { root, page, source } = setupSharedPage();
  const body = "\n    indented code\n\nManual edit  \nnext line\n\n";
  const lock = locked === undefined ? "" : `locked: ${locked}\n`;
  writeFileSync(page, `---\ntype: concept\nsources: [a.md, b.md]\n${lock}tags: [demo]\n---\n${body}`);

  const result = await deleteSourceFiles(root, [source]);
  expect(result).toEqual({ deletedWikiPaths: [], rewrittenSourcePages: 1 });
  expect(existsSync(source)).toBe(false);
  const updated = parseFrontmatter(readFileSync(page, "utf8"));
  expect(updated.frontmatter.locked).toBe(locked);
  expect(updated.frontmatter.sources).toEqual(["b.md"]);
  expect(updated.frontmatter.tags).toEqual(["demo"]);
  expect(updated.body).toBe(body);
});

it("omits null metadata without dropping false or zero when removing a source", async () => {
  const { root, page, source } = setupSharedPage();
  writeFileSync(page, `---
type: concept
title:
description:
extra: null
priority: 0
locked: false
sources: [a.md, b.md]
---
Body
`);

  await deleteSourceFiles(root, [source]);
  const { frontmatter } = parseFrontmatter(readFileSync(page, "utf8"));
  expect(frontmatter).toStrictEqual({ type: "concept", sources: ["b.md"], priority: 0, locked: false });
});

it("still strips lock flags from generated pages", () => {
  const generated = buildPage({ type: "concept", locked: true }, "Generated");
  expect(parseFrontmatter(generated).frontmatter.locked).toBeUndefined();
});
