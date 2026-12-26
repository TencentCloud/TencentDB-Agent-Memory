import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSourceFiles } from "./manager.js";

const EXPECTED = [
  "Guide.markdown",
  "Nested/Deep/Report.PDF",
  "Nested/Doc.Markdown",
  "Notes.TXT",
  "README.MD",
  "lower.md",
];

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
      "README",
      ".md",
    ]) {
      writeFileSync(join(root, file), "# content");
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function found(): string[] {
    return findSourceFiles(root)
      .map((file) => relative(root, file).replace(/\\/g, "/"))
      .sort();
  }

  it("matches registered extensions case-insensitively", () => {
    expect(found()).toEqual(EXPECTED);
  });

  it("excludes dotfiles named like extensions and files without an extension", () => {
    const files = found();
    expect(files).not.toContain(".md");
    expect(files).not.toContain("README");
    expect(files).not.toContain("ignored.log");
    expect(files).not.toContain("photo.PNG");
  });

  it("skips symlinks instead of following loops or broken targets", () => {
    try {
      symlinkSync(root, join(root, "Nested", "loop"), "dir");
      symlinkSync(join(root, "missing.md"), join(root, "broken.md"));
      symlinkSync(join(root, "lower.md"), join(root, "alias.md"));
    } catch {
      // Symlink creation may require elevated privileges (e.g. Windows).
      return;
    }

    expect(found()).toEqual(EXPECTED);
  });
});
