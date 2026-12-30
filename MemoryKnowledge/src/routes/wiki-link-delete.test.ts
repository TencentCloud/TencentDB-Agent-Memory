import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { createDb } from "../db/client.js";
import { createWikiSourceManager } from "../engines/wiki/manager.js";
import { cascadeDeleteWikiPagesWithRefs } from "../engines/wiki/ingest-v2/cascade.js";
import { SqliteKnowledgeStore } from "../store/sqlite-store.js";
import { WikiService } from "../store/wiki-service.js";
import { createWikiRoutes } from "./wiki.js";

it.each([
  {
    scenario: "path and extension aliases", file: "concepts/alpha.md", content: "# Alpha", ref: "concepts/alpha",
    links: "[[concepts/alpha|first]] [[concepts/alpha.md|full]] [[alpha.md|ext]]", plain: "first full ext",
  },
  {
    scenario: "a CRLF YAML title with a different heading", file: "concepts/alpha.md", ref: "concepts/alpha",
    content: '---\r\ntitle: "Long: title"\r\n---\r\n# Heading', links: "[[Long: title|title]]", plain: "title",
  },
  {
    scenario: "an explicit mixed-case Markdown extension", file: "concepts/alpha.MD", content: "# Alpha",
    ref: "concepts/alpha.MD", links: "[[concepts/alpha.MD|full]] [[alpha|short]]", plain: "full short",
  },
])("keeps graph, search and Markdown consistent for $scenario", async ({ file, content, ref, links, plain }) => {
  const root = mkdtempSync(join(tmpdir(), "tdai-wiki-routes-"));
  const { db, raw } = createDb({ path: ":memory:" });
  const store = new SqliteKnowledgeStore(db);
  const wikiService = new WikiService({ store, dataRoot: root, worker: async () => ({}) });
  const wikiMgr = createWikiSourceManager(root);
  const { row } = wikiService.create({ service_id: "service", team_id: "team", name: "test" });
  const wikiId = row.wiki_id;
  try {
    const project = wikiService.dirFor("service", "team", wikiId);
    const write = (ref: string, content: string) => {
      const path = join(project, "wiki", ref);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      return path;
    };
    const target = write(file, content);
    const other = write("entities/beta.md", "# Beta");
    const guide = write("guide.md", "guidekeyword " + links + " [[entities/beta|second]]");

    expect(wikiMgr.register({ name: wikiId, path: project }).status).toBe("ready");
    store.updateWikiStatus("service", wikiId, { status: "ready" });

    const app = new Hono().route("/v3/wiki", createWikiRoutes({
      wikiService, wikiMgr, publicBaseUrl: "http://localhost/v3",
    }));
    const post = async (route: string, extra: Record<string, unknown> = {}) => {
      const response = await app.request("/v3/wiki/" + route, {
        method: "POST",
        headers: { "x-tdai-service-id": "service", "Content-Type": "application/json" },
        body: JSON.stringify({ wiki_id: wikiId, team_id: "team", ...extra }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).data;
    };

    const pre = await post("graph");
    expect(pre.edges.map((edge: { source: string; target: string }) => [edge.source, edge.target].sort().join(":")).sort())
      .toEqual(["concepts/alpha:guide", "entities/beta:guide"]);

    if (process.platform === "win32") {
      // Existing resolvePageRef() uses a POSIX separator on Windows. Keep this
      // regression independent of that pre-existing route defect.
      await cascadeDeleteWikiPagesWithRefs(project, [target]);
      expect(wikiMgr.sync(wikiId).status).toBe("ready");
    } else {
      expect(await post("page/rm", { refs: [ref] })).toEqual({
        deleted_pages: [ref], rewritten_files: 1,
      });
    }

    expect(readFileSync(guide, "utf8")).toBe("guidekeyword " + plain + " [[entities/beta|second]]");
    expect(readFileSync(other, "utf8")).toBe("# Beta");
    const graph = await post("graph");
    expect(graph.nodes.map((node: { id: string }) => node.id).sort()).toEqual(["entities/beta", "guide"]);
    expect(graph.edges.map((edge: { source: string; target: string }) => [edge.source, edge.target].sort().join(":")))
      .toEqual(["entities/beta:guide"]);

    const search = await post("search", { query: "guidekeyword", hop: 1, minScore: 0 });
    expect(search.results.map((result: { path: string }) => result.path)).toContain("wiki/guide.md");
    const resultPaths = search.results.map((result: { path: string }) => result.path.replace(/\\/g, "/"));
    expect(resultPaths).toContain("wiki/entities/beta.md");
    expect(resultPaths).not.toContain("wiki/" + file);
  } finally {
    wikiMgr.remove(wikiId);
    raw.close();
    rmSync(root, { recursive: true, force: true });
  }
});
