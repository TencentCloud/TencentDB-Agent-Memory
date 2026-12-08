import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSourceFiles } from "./manager.js";

describe("findSourceFiles", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tdai-wiki-scan-"));
    mkdirSync(join(root, "Nested", "Deep"), { recursive: true });
    for (const file of [
      "lower.md",
      "README.MD",
      "Guide.markdown",
      "Notes.TXT",
      "Nested/Doc.Markdown",
      "Nested/Deep/Report.PDF",
      "ignored.log",
      "photo.PNG",
    ]) {
      writeFileSync(join(root, file), "# content");
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("matches registered extensions case-insensitively", () => {
    const found = findSourceFiles(root)
      .map((file) => relative(root, file).replace(/\\/g, "/"))
      .sort();

    expect(found).toEqual([
      "Guide.markdown",
      "Nested/Deep/Report.PDF",
      "Nested/Doc.Markdown",
      "Notes.TXT",
      "README.MD",
      "lower.md",
    ]);
  });

  it("keeps lowercase markdown working", () => {
    expect(findSourceFiles(root).map((file) => relative(root, file))).toContain("lower.md");
  });
});
