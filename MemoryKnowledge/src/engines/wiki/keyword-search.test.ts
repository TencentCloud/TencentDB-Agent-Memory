import Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWikiRoutes } from "../../routes/wiki.js";
import type { WikiService } from "../../store/index.js";
import { createWikiSourceManager } from "./manager.js";
import { evictWikiDb, getReadDb, initIndexDb, withWriteDb } from "./index-db.js";
import type { SearchResponse } from "./types.js";

type Page = { id: string; text?: string; type?: string };
type Edge = [string, string];

const fixtures: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of fixtures.splice(0)) cleanup();
});

function fixture(pages: Page[], edges: Edge[]) {
  const root = mkdtempSync(join(tmpdir(), "tdai-wiki-keyword-"));
  const project = join(root, "project");
  const wikiId = "wiki-keyword";
  mkdirSync(join(project, "wiki"), { recursive: true });
  const manager = createWikiSourceManager(join(root, "state"));
  fixtures.push(() => {
    manager.remove(wikiId);
    rmSync(root, { recursive: true, force: true });
  });
  expect(manager.register({ name: wikiId, path: project }).status).toBe("ready");
  // Deterministic synthetic index: real production schema, FTS5 and SQLite paths.
  withWriteDb(project, (db) => {
    const meta = db.prepare("INSERT INTO page_meta VALUES (?,?,?,?,?)");
    const fts = db.prepare("INSERT INTO wiki_fts VALUES (?,?,?)");
    const edge = db.prepare("INSERT INTO graph_edge VALUES (?,?)");
    for (const p of pages) {
      meta.run(p.id, p.id, p.type ?? "concept", "wiki/" + p.id + ".md", p.text ?? p.id);
      fts.run(p.id, p.id, p.text ?? p.id);
    }
    for (const [s, t] of edges) edge.run(s, t);
  });
  const db = getReadDb(wikiId, project);
  // Stub only the already-authorized asset lookup; use the real HTTP route
  // and real manager/index for all retrieval and graph processing.
  const wikiService = {
    getById: () => ({ status: "ready" }),
  } as unknown as WikiService;
  const routes = createWikiRoutes({ wikiService, wikiMgr: manager, publicBaseUrl: "http://localhost/v3" });

  async function search(query: string, limit = 20, extra: Record<string, unknown> = {}) {
    const res = await routes.request("/search", {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-service-id": "test-service" },
      body: JSON.stringify({ wiki_id: wikiId, query, limit, ...extra }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { code: number; data: SearchResponse };
    return body.data;
  }
  // Force the full-graph path; decay 0 leaves every neighbour below the positive
  // threshold. The parity test below also asserts that no non-seed is returned.
  const fullGraph = (q: string, limit = 20) => search(q, limit, { hop: 1, decay: 0, minScore: Number.MIN_VALUE });
  return { search, fullGraph, db, project, wikiId };
}

describe("direct Wiki keyword search", () => {
  it("keeps result order, directional links, global degree and the top ten related pages", async () => {
    const related: Page[] = Array.from({ length: 12 }, (_, i) => ({ id: "r" + String(i).padStart(2, "0") }));
    const pages = [{ id: "hit-a", text: "needle needle needle" }, { id: "hit-b", text: "needle" },
      ...related, { id: "far-a" }, { id: "far-b" }, { id: "hidden", type: "query", text: "privatecard" }];
    const edges: Edge[] = [
      ["hit-a", "hit-b"], ["hit-b", "hit-a"],
      ...[...related].reverse().map((p): Edge => ["hit-a", p.id]),
      ["r11", "hit-a"], // reciprocal: still one related item/degree edge
      ["far-a", "r11"], ["r11", "far-b"], ["far-b", "r11"], // degree outside hit-neighbour edges
      ["hit-a", "hidden"], ["hidden", "r11"], ["hit-a", "missing"], // defensive read filtering
    ];
    const f = fixture(pages, edges);
    const direct = await f.search("needle");
    const full = await f.fullGraph("needle");
    expect(full.results.map((r) => r.title).sort()).toEqual(["hit-a", "hit-b"]);
    expect(direct).toEqual(full);
    const a = direct.results.find((r) => r.title === "hit-a")!;
    expect(a.related).toHaveLength(10);
    expect(a.related![0]).toMatchObject({ title: "r11", direction: "both" });
    expect(a.related!.find((r) => r.title === "hit-b")).toMatchObject({ direction: "both" });
    expect(direct.links).toHaveLength(1);
    expect(await f.search("needle", 1)).toEqual(await f.fullGraph("needle", 1));
    expect(await f.search("needle", 20, { hop: 0 })).toEqual(direct);
    expect(await f.search("noresult")).toEqual({ count: 0, links: [], results: [] });
    const hidden = await f.search("privatecard");
    expect(hidden.results).toHaveLength(1);
    expect(hidden.results[0]).toMatchObject({ title: "hidden", related: [] });
  });

  it("keeps the existing default and explicit-threshold semantics for hop zero", async () => {
    const f = fixture([{ id: "a", text: "needle" }, { id: "b", text: "other" }], []);
    const expected = await f.search("needle");
    expect(expected.count).toBe(1);
    // minScore previously only applied to graph expansion. Not part of this PR.
    expect(await f.search("needle", 20, { hop: 0, minScore: 100 })).toEqual(expected);
  });

  it("keeps a single read snapshot if the index changes between FTS and metadata", async () => {
    const f = fixture([{ id: "a", text: "needle" }], []);
    const writer = new Database(join(f.project, "index.db"));
    let writeDone = false;
    const prepare = f.db.prepare.bind(f.db);
    const spy = vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
      const stmt = prepare(sql);
      if (!writeDone && sql.includes("bm25(wiki_fts")) {
        const all = stmt.all.bind(stmt);
        vi.spyOn(stmt, "all").mockImplementation((...args: unknown[]) => {
          const rows = all(...args);
          writer.prepare("UPDATE page_meta SET title = ? WHERE page_id = ?").run("new-title", "a");
          writeDone = true;
          return rows;
        });
      }
      return stmt;
    }) as typeof f.db.prepare);
    try {
      expect((await f.search("needle")).results[0].title).toBe("a");
      expect(writeDone).toBe(true);
      expect((await f.search("needle")).results[0].title).toBe("new-title");
    } finally {
      spy.mockRestore();
      writer.close();
    }
  });

  it("adds the reverse-edge lookup index to existing databases", () => {
    const f = fixture([{ id: "a" }], []);
    f.db.exec("DROP INDEX graph_edge_target_idx");
    evictWikiDb(f.wikiId);
    initIndexDb(f.project);
    const db = getReadDb(f.wikiId, f.project);
    expect(db.prepare("PRAGMA index_list(graph_edge)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "graph_edge_target_idx" })]),
    );
  });

  const benchmark = process.env.RUN_WIKI_SEARCH_BENCHMARK === "1";
  for (const size of (benchmark ? [1000, 10000] : [1000])) {
    it("selective reads at " + size + " pages", async () => {
      const pages: Page[] = Array.from({ length: size }, (_, i) => ({
        id: "p" + i, text: i === 0 ? "needle" : "filler",
      }));
      const edges: Edge[] = Array.from({ length: size - 1 }, (_, i) => ["p" + i, "p" + (i + 1)]);
      const f = fixture(pages, edges);
      let rows = 0;
      const degreePlans: string[][] = [];
      const prepare = f.db.prepare.bind(f.db);
      const spy = vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
        const stmt = prepare(sql);
        const all = stmt.all.bind(stmt);
        vi.spyOn(stmt, "all").mockImplementation((...args: unknown[]) => {
          if (/\bFROM neighbours n\b/i.test(sql)) {
            // Compile the exact statement and bindings from the real route.
            // A single returned degree row can otherwise hide a full page scan.
            const plan = prepare("EXPLAIN QUERY PLAN " + sql).all(...args) as Array<{ detail: string }>;
            degreePlans.push(plan.map((step) => step.detail));
          }
          const data = all(...args);
          rows += data.length;
          return data;
        });
        return stmt;
      }) as typeof f.db.prepare);
      try {
        const full = await f.fullGraph("needle", 1);
        const fullRows = rows;
        rows = 0;
        const optimized = await f.search("needle", 1);
        const optimizedRows = rows;
        expect(optimized).toEqual(full);
        expect(fullRows).toBe(2 * size); // 1 FTS hit + N metadata rows + N-1 edge rows.
        expect(optimizedRows).toBe(5); // 1 FTS + 1 incident edge + 2 metadata + 1 neighbour degree.
        expect(degreePlans).toHaveLength(1);
        const plan = degreePlans[0].join("\n");
        // Scanning the small neighbours CTE is fine; both page_meta lookups
        // must be indexed point searches, not table or whole-index scans.
        expect(plan).not.toMatch(/\bSCAN (?:a|b|page_meta)\b/i);
        for (const alias of ["a", "b"]) {
          expect(plan).toMatch(new RegExp(`\\bSEARCH ${alias}\\b[^\n]*\\(page_id=\\?\\)`, "i"));
        }
        if (benchmark) console.log(JSON.stringify({ pages: size, fullJsRows: fullRows, keywordJsRows: optimizedRows }));
      } finally {
        spy.mockRestore();
      }
      if (benchmark) {
        // Warm up both routes. Alternating order reduces warm-cache bias.
        for (let i = 0; i < 5; i++) {
          await f.fullGraph("needle", 1);
          await f.search("needle", 1);
        }
        const fullMs: number[] = [], keywordMs: number[] = [];
        const timed = async (arr: number[], fn: () => Promise<SearchResponse>) => {
          const start = performance.now();
          await fn();
          arr.push(performance.now() - start);
        };
        for (let i = 0; i < 21; i++) {
          if (i % 2 === 0) {
            await timed(fullMs, () => f.fullGraph("needle", 1));
            await timed(keywordMs, () => f.search("needle", 1));
          } else {
            await timed(keywordMs, () => f.search("needle", 1));
            await timed(fullMs, () => f.fullGraph("needle", 1));
          }
        }
        const summary = (a: number[]) => {
          const sorted = [...a].sort((x, y) => x - y);
          return { medianMs: sorted[10], p95Ms: sorted[19] };
        };
        console.log(JSON.stringify({ pages: size, full: summary(fullMs), keyword: summary(keywordMs) }));
      }
    }, 60000);
  }
});
