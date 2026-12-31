/**
 * Regression tests for issue #2000 — title-only wikilinks to Korean (Hangul)
 * page titles never produced a graph edge.
 *
 * `slugify()` drops Hangul, so `[[복리 계산]]` normalized to an empty slug and
 * a mixed target such as `[[Redis 운영]]` collapsed to `redis` and could hit an
 * unrelated page. The resolver now keeps a normalized title → page id index for
 * Hangul titles (exact page ids still win) without changing page paths.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWikiSourceManager } from "../manager.js";

describe("wiki graph links by Korean page title (#2000)", () => {
  let root: string;
  let name: string;
  let manager: ReturnType<typeof createWikiSourceManager>;

  function page(id: string, title: string, content = "", type = "entity") {
    writeFileSync(
      join(root, "wiki", "entities", `${id}.md`),
      `---\ntitle: ${title}\ntype: ${type}\n---\n${content}\n`,
    );
  }

  function register() {
    expect(manager.register({ name, path: root }).status).toBe("ready");
  }

  function resync() {
    expect(manager.sync(name).status).toBe("ready");
  }

  function targets() {
    return manager.graph(name).edges.map((edge) => edge.target).sort();
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wiki-graph-links-"));
    name = basename(root);
    mkdirSync(join(root, "wiki", "entities"), { recursive: true });
    manager = createWikiSourceManager(join(root, "state"));
  });

  afterEach(() => {
    try {
      manager.remove(name);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves a title-only Korean wikilink to the existing page", () => {
    page("compound-interest", "복리 계산");
    page("glossary", "Glossary", "See [[복리 계산]] for details.");

    register();

    expect(targets()).toEqual(["entities/compound-interest"]);
  });

  it.each([
    ["NFC title", "NFC link", "NFC", "NFC"],
    ["NFC title", "NFD link", "NFC", "NFD"],
    ["NFD title", "NFC link", "NFD", "NFC"],
    ["NFD title", "NFD link", "NFD", "NFD"],
  ])("normalizes Hangul to NFC (%s, %s)", (_tLabel, _lLabel, titleForm, linkForm) => {
    page("compound-interest", "복리 계산".normalize(titleForm as "NFC" | "NFD"));
    page("glossary", "Glossary", `See [[${"복리 계산".normalize(linkForm as "NFC" | "NFD")}|자세히]].`);

    register();

    expect(targets()).toEqual(["entities/compound-interest"]);
  });

  it("resolves a Korean title with a .md suffix like other wikilink forms", () => {
    page("compound-interest", "복리 계산");
    page("glossary", "Glossary", "See [[복리 계산.md]].");

    register();

    expect(targets()).toEqual(["entities/compound-interest"]);
  });

  it("keeps exact page ids valid and ahead of title matches", () => {
    page("compound-interest", "복리 계산");
    page("other", "복리 계산");
    page("glossary", "Glossary", "See [[entities/compound-interest]] and [[entities/other]].");

    register();

    expect(targets()).toEqual(["entities/compound-interest", "entities/other"]);
  });

  it("does not resolve a mixed Korean title to the shorter Latin slug", () => {
    page("redis", "Redis");
    page("redis-operations", "Redis 운영");
    page("glossary", "Glossary", "See [[Redis]].");

    register();
    expect(targets()).toEqual(["entities/redis"]);

    page("glossary", "Glossary", "See [[Redis 운영]].");
    resync();
    expect(targets()).toEqual(["entities/redis-operations"]);
  });

  it("matches the Latin part of a mixed title case-insensitively", () => {
    page("redis", "Redis");
    page("redis-operations", "Redis 운영");
    page("glossary", "Glossary", "See [[redis 운영]].");

    register();

    expect(targets()).toEqual(["entities/redis-operations"]);
  });

  it("skips an ambiguous normalized title instead of picking one page", () => {
    page("redis", "Redis");
    page("operations-a", "Redis 운영");
    page("operations-b", "Redis 운영".normalize("NFD"));
    page("glossary", "Glossary", "See [[Redis 운영]] and [[entities/operations-a]].");

    register();

    expect(targets()).toEqual(["entities/operations-a"]);
  });

  it("ignores hidden pages when matching a Korean title", () => {
    page("hidden-query", "복리 계산", "", "query");
    page("glossary", "Glossary", "See [[복리 계산]].");

    register();

    expect(targets()).toEqual([]);
  });

  it("preserves English, Chinese and explicit page id links", () => {
    page("cluster-doc", "Redis Cluster");
    page("cache-cn", "缓存集群");
    page("compound-interest", "복리 계산");
    page(
      "glossary",
      "Glossary",
      "See [[Redis Cluster]], [[缓存集群]] and [[entities/compound-interest]].",
    );

    register();

    expect(targets()).toEqual([
      "entities/cache-cn",
      "entities/cluster-doc",
      "entities/compound-interest",
    ]);
  });
});
