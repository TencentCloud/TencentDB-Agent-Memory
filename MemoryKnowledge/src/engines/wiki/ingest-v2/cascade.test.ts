import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWikiLinkResolver, readWikiPageMetadata } from "../page-links.js";
import { cascadeDeleteWikiPagesWithRefs } from "./cascade.js";

describe("cascadeDeleteWikiPagesWithRefs", () => {
  let project: string;
  const page = (ref: string) => join(project, "wiki", ref);
  const write = (ref: string, content: string) => {
    const path = page(ref);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "tdai-wiki-unlink-"));
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it("unlinks path, extension and title references while preserving unrelated text", async () => {
    const target = write("concepts/alpha.md", "---\ntitle: Alpha Project\n---\n# Alpha");
    write("beta.md", "# Beta");
    const guide = write("guide.md", [
      "[[concepts/alpha|path]]",
      "[[concepts/alpha.md|full path]]",
      "[[alpha.md|extension]]",
      "[[alpha|short]]",
      "[[Alpha Project|title]]",
      "[[beta|other]]",
      "[[missing|unresolved]]",
    ].join("\r\n") + "\r\n");

    expect(await cascadeDeleteWikiPagesWithRefs(project, [target])).toEqual({
      deletedPaths: [target],
      rewrittenFiles: 1,
    });
    expect(readFileSync(guide, "utf8")).toBe([
      "path", "full path", "extension", "short", "title",
      "[[beta|other]]", "[[missing|unresolved]]",
    ].join("\r\n") + "\r\n");
  });

  it("resolves ambiguous aliases consistently regardless of filesystem enumeration order", () => {
    const first = { id: "concepts/alpha", title: "Shared" };
    const last = { id: "entities/alpha", title: "Shared" };
    for (const pages of [[last, first], [first, last]]) {
      const resolve = createWikiLinkResolver(pages);
      expect(resolve("alpha")).toBe(first.id);
      expect(resolve("Shared")).toBe(first.id);
      expect(resolve("entities/alpha.md")).toBe(last.id);
    }
  });

  it("does not unlink the surviving page with the same basename and title", async () => {
    const keep = write("concepts/alpha.md", "---\ntitle: Shared\n---\n# Keep\n");
    const before = readFileSync(keep);
    const target = write("entities/alpha.md", "---\ntitle: Shared\n---\n# Delete\n");
    const guide = write("guide.md", [
      "[[entities/alpha|remove]]",
      "[[concepts/alpha|keep]]",
      "[[alpha|short]]",
      "[[Shared|same title]]",
    ].join("\n"));
    await cascadeDeleteWikiPagesWithRefs(project, [target]);

    expect(readFileSync(keep)).toEqual(before);
    expect(readFileSync(guide, "utf8")).toBe([
      "remove", "[[concepts/alpha|keep]]", "[[alpha|short]]", "[[Shared|same title]]",
    ].join("\n"));
  });

  it("unlinks an indexed heading alias when no title frontmatter exists", async () => {
    const target = write("concepts/alpha.md", "# User preferences");
    const guide = write("guide.md", "Read [[User preferences|the guide]].");
    await cascadeDeleteWikiPagesWithRefs(project, [target]);
    expect(readFileSync(guide, "utf8")).toBe("Read the guide.");
  });

  it("does not rewrite references when the requested file was not deleted", async () => {
    const guide = write("guide.md", "Keep [[missing|the guide]] intact.");
    expect(await cascadeDeleteWikiPagesWithRefs(project, [page("missing.md")])).toEqual({
      deletedPaths: [],
      rewrittenFiles: 0,
    });
    expect(readFileSync(guide, "utf8")).toBe("Keep [[missing|the guide]] intact.");
  });

  it("keeps visible links when deleting a hidden query with the same name", async () => {
    const keep = write("concepts/alpha.md", "---\ntitle: Alpha\ntype: concept\n---\n# Visible");
    const target = write("queries/alpha.md", "---\ntitle: Alpha\ntype: query\n---\n# Query");
    const guide = write("guide.md", "[[alpha|visible]] / [[queries/alpha|query]]");
    await cascadeDeleteWikiPagesWithRefs(project, [target]);
    expect(readFileSync(keep, "utf8")).toContain("# Visible");
    expect(readFileSync(guide, "utf8")).toBe("[[alpha|visible]] / query");
  });

  it("preserves existing YAML title cleanup for CRLF frontmatter", async () => {
    const target = write("alpha.md", "---\r\ntitle: Long title\r\n---\r\n# Heading");
    const guide = write("guide.md", "[[Long title|label]]");
    await cascadeDeleteWikiPagesWithRefs(project, [target]);
    expect(readFileSync(guide, "utf8")).toBe("label");
  });

  it("does not expose hidden query metadata when another YAML field is malformed", () => {
    expect(readWikiPageMetadata("q.md", "---\ntype: query\ntags: [\n---\n# Private query").type).toBe("query");
  });

  it.skipIf(process.platform !== "linux")("preserves the canonical page when deleting a shadow extension", async () => {
    const shadow = write("alpha.MD", "# Uppercase");
    const canonical = write("alpha.md", "# Canonical");
    const guide = write("guide.md", "[[alpha|keep]]");
    expect(await cascadeDeleteWikiPagesWithRefs(project, [shadow])).toEqual({ deletedPaths: [shadow], rewrittenFiles: 0 });
    expect(readFileSync(canonical, "utf8")).toBe("# Canonical");
    expect(readFileSync(guide, "utf8")).toBe("[[alpha|keep]]");
  });

  it("handles batch deletion and preserves byte-identical unrelated pages", async () => {
    const alpha = write("concepts/alpha.md", "# Alpha");
    const beta = write("entities/beta.md", "# Beta");
    const guide = write("guide.md", "[[CONCEPTS/ALPHA.MD|A]] / [[entities/beta|B]] / [[keep]]");
    const keep = write("keep.md", "Unchanged\r\n\r\n[[missing]]\r\n");
    const before = readFileSync(keep);
    const result = await cascadeDeleteWikiPagesWithRefs(project, [alpha, page("missing.md"), beta]);
    expect(result).toEqual({ deletedPaths: [alpha, beta], rewrittenFiles: 1 });
    expect(readFileSync(guide, "utf8")).toBe("A / B / [[keep]]");
    expect(readFileSync(keep)).toEqual(before);
  });
});
