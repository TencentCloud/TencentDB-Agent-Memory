/**
 * cascadeDeleteWikiPagesWithRefs must clean every [[wikilink]] form that the
 * page graph resolves to the deleted page (`.md` suffix, slug variants), not
 * only exact lower-cased file names / titles.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cascadeDeleteWikiPagesWithRefs } from "./cascade.js";

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("cascadeDeleteWikiPagesWithRefs", () => {
  it("removes wikilinks written with a .md suffix or slug variant of the deleted page", async () => {
    root = mkdtempSync(join(tmpdir(), "wiki-cascade-"));
    const entities = join(root, "wiki", "entities");
    mkdirSync(entities, { recursive: true });
    const deleted = join(entities, "redis-cluster.md");
    writeFileSync(deleted, "---\ntype: entity\ntitle: Redis Cluster\n---\n\nbody\n");
    const other = join(entities, "redis.md");
    writeFileSync(
      other,
      "---\ntype: entity\ntitle: Redis\n---\n\nSee [[redis-cluster.md]], [[Redis_Cluster|cluster mode]] and [[Redis Cluster]].\n",
    );

    const result = await cascadeDeleteWikiPagesWithRefs(root, [deleted]);

    expect(result.deletedPaths).toEqual([deleted]);
    expect(result.rewrittenFiles).toBe(1);
    const body = readFileSync(other, "utf-8");
    expect(body).not.toContain("[[");
    expect(body).toContain("See redis-cluster.md, cluster mode and Redis Cluster.");
  });
});
