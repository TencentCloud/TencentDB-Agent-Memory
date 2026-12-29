import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bearerAuthMethod } from "../code-source/auth-methods/bearer.js";
import { createDb } from "../db/client.js";
import { evictWikiDb } from "../engines/wiki/index-db.js";
import { createCredentialStore } from "../source-auth/credential-store.js";
import { SqliteKnowledgeStore } from "../store/sqlite-store.js";
import { WikiService } from "../store/wiki-service.js";
import { WikiSourceRegistry } from "./registry.js";
import { createWikiSourceRoutes } from "./routes.js";
import type { RemotePageContent } from "./types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllEnvs();
});

function setup(bodies: Record<string, string | Error>, batch: boolean) {
  vi.stubEnv("WIKI_SOURCE_FIXTURE_MCP_URL", "https://example.invalid");
  vi.stubEnv("WIKI_IMPORT_PAGE_DELAY_MS", "0");
  const dataRoot = mkdtempSync(join(tmpdir(), "wiki-source-import-"));
  cleanups.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  const { db, raw } = createDb({ path: ":memory:" });
  cleanups.push(() => raw.close());
  const serviceId = "test-service";
  const teamId = "test-team";
  const wikiService = new WikiService({
    store: new SqliteKnowledgeStore(db),
    dataRoot,
    worker: vi.fn(),
  });
  const { row: { wiki_id: wikiId } } = wikiService.create({
    service_id: serviceId,
    team_id: teamId,
    name: "Import tests",
  });
  // rawLs 会缓存 index.db 的读连接，Windows 上删除临时目录前必须先释放。
  cleanups.push(() => evictWikiDb(wikiId));
  const credentialStore = createCredentialStore({ db });
  credentialStore.put(
    { type: "wiki", serviceId, resourceId: wikiId },
    { kind: "bearer", secret: "test-only" },
    "fixture",
  );
  const pages = Object.keys(bodies).map((id) => ({
    externalId: id, title: id, path: `/${id}`,
  }));
  const content = (id: string): RemotePageContent => {
    const markdown = bodies[id];
    if (markdown instanceof Error) throw markdown;
    return { externalId: id, markdown, fidelity: "lossless" };
  };
  const fetchPage = vi.fn(async (_ctx, id: string) => content(id));
  const fetchPages = vi.fn(async (_ctx, ids: string[]) => ids.map(content));
  const registry = new WikiSourceRegistry([]);
  registry.register({
    id: "fixture",
    authMethod: bearerAuthMethod,
    sitePaths: {},
    resolveRoot: async () => ({ rootId: "root", rootType: "dir", displayName: "Fixture" }),
    listPages: async () => pages,
    fetchPage,
    ...(batch && { fetchPages }),
  });
  const app = createWikiSourceRoutes({ registry, wikiService, credentialStore });
  return {
    async importPages() {
      const response = await app.request("/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tdai-service-id": serviceId,
          "x-tdai-team-id": teamId,
          "x-tdai-user-id": "test-user",
        },
        body: JSON.stringify({
          wiki_id: wikiId, provider_id: "fixture", source_url: "https://example.invalid/wiki",
        }),
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.code, result.message).toBe(0);
      return result.data;
    },
    fetchPages,
    filenames: () => wikiService.rawLs(serviceId, teamId, wikiId)?.map((file) => file.filename),
    read: (filename: string) => wikiService.rawRead(serviceId, teamId, wikiId, filename),
  };
}

it.each([true, false])("rejects empty and whitespace-only Markdown with batch fetch = %s (#1832)", async (batch) => {
  const markdown = "  # Valid\n\nContent\n";
  const wiki = setup({ empty: "", whitespace: " \r\n\t\u00a0", valid: markdown }, batch);
  expect(await wiki.importPages()).toEqual({
    imported: 1, skippedDirs: 0, warnings: [],
    failed: [
      { id: "empty", error: "empty markdown" },
      { id: "whitespace", error: "empty markdown" },
    ],
  });
  expect(wiki.filenames()).toEqual(["valid.md"]);
  expect(wiki.read("valid.md")).toBe(markdown);
  expect(wiki.fetchPages).toHaveBeenCalledTimes(batch ? 1 : 0);
});

it("reports batch fallback fetch errors separately from empty bodies (#1832)", async () => {
  const wiki = setup({ empty: "", unavailable: new Error("page unavailable") }, true);
  expect(await wiki.importPages()).toEqual({
    imported: 0, skippedDirs: 0,
    warnings: ["batch fetch failed, falling back to per-page: page unavailable"],
    failed: [
      { id: "unavailable", error: "page unavailable" },
      { id: "empty", error: "empty markdown" },
    ],
  });
  expect(wiki.filenames()).toEqual([]);
});

it("preserves a previously imported file when its source becomes blank (#1832)", async () => {
  const bodies = { page: "# Previous content" };
  const wiki = setup(bodies, false);
  expect(await wiki.importPages()).toMatchObject({ imported: 1, failed: [] });
  bodies.page = " \n\t";
  expect(await wiki.importPages()).toMatchObject({
    imported: 0, failed: [{ id: "page", error: "empty markdown" }],
  });
  expect(wiki.filenames()).toEqual(["page.md"]);
  expect(wiki.read("page.md")).toBe("# Previous content");
});
