import { describe, expect, it } from "vitest";
import { buildPage, parseFrontmatter } from "./frontmatter.js";

describe("parseFrontmatter", () => {
  it("parses valid YAML mapping frontmatter", () => {
    const input = "---\ntype: entity\ntitle: Redis\n---\n\nIn-memory store.\n";
    const result = parseFrontmatter(input);
    expect(result.hasFrontmatter).toBe(true);
    expect(result.frontmatter).toEqual({ type: "entity", title: "Redis" });
    expect(result.body).toBe("\nIn-memory store.\n");
  });

  it("rejects YAML array frontmatter instead of spreading numeric indices", () => {
    const input = "---\n- first\n- second\n---\n\nBody text.\n";
    const result = parseFrontmatter(input);
    expect(result.hasFrontmatter).toBe(false);
    expect(result.frontmatter).toEqual({ type: "other" });
    expect(result.body).toBe("\nBody text.\n");

    const rebuilt = buildPage(result.frontmatter, result.body);
    expect(rebuilt).not.toContain('"0"');
    expect(rebuilt).not.toContain("0: first");
  });

  it("falls back safely for scalar YAML frontmatter", () => {
    const input = "---\njust-a-string\n---\n\nBody.\n";
    const result = parseFrontmatter(input);
    expect(result.hasFrontmatter).toBe(false);
    expect(result.frontmatter).toEqual({ type: "other" });
  });

  it("rejects non-plain objects such as !!binary Buffer frontmatter", () => {
    const input = "---\n!!binary aGk=\n---\n\nBinary body.\n";
    const result = parseFrontmatter(input);
    expect(result.hasFrontmatter).toBe(false);
    expect(result.frontmatter).toEqual({ type: "other" });
    expect(result.body).toBe("\nBinary body.\n");

    const rebuilt = buildPage(result.frontmatter, result.body);
    expect(rebuilt).not.toContain('"0"');
    expect(rebuilt).toContain("type: other");
  });
});
