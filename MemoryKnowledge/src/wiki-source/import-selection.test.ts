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
import type { RemotePageContent, RemotePageRef } from "./types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllEnvs();
});

function setup(bodies: Record<string, string>, directory = false) {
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
  const pages: RemotePageRef[] = Object.keys(bodies).map((id) => ({
    externalId: id, title: id, path: `/${id}`,
  }));
  if (directory) pages.push({
    externalId: "dir-a", title: "Folder", path: "/dir-a", isDir: true,
  });
  const content = (id: string): RemotePageContent => {
    const markdown = bodies[id];
    return { externalId: id, markdown, fidelity: "lossless" };
  };
  const fetchPage = vi.fn(async (_ctx, id: string) => content(id));
  const registry = new WikiSourceRegistry([]);
  registry.register({
    id: "fixture",
    authMethod: bearerAuthMethod,
    sitePaths: {},
    resolveRoot: async () => ({ rootId: "root", rootType: "dir", displayName: "Fixture" }),
    listPages: async () => pages,
    fetchPage,
  });
  const app = createWikiSourceRoutes({ registry, wikiService, credentialStore });
  return {
    async importPages(pageIds?: string[]) {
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
          page_ids: pageIds,
        }),
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.code, result.message).toBe(0);
      return result.data;
    },
    fetchPage,
    filenames: () => wikiService.rawLs(serviceId, teamId, wikiId)?.map((file) => file.filename),
  };
}

it("reports missing and reclassified selections, counting only real directories (#1793)", async () => {
  const wiki = setup({ "page-a": "# Selected", "page-b": "# Unselected" }, true);
  expect(await wiki.importPages(["page-a", "missing-page", "dir-a", "page-a", "missing-page"])).toEqual({
    imported: 1, skippedDirs: 1, warnings: [],
    failed: [
      { id: "missing-page", error: "requested page not found in current source listing" },
      { id: "dir-a", error: "requested page is a directory" },
    ],
  });
  expect(wiki.fetchPage.mock.calls.map(([, id]) => id)).toEqual(["page-a"]);
  expect(wiki.filenames()).toEqual(["page-a.md"]);
});

it("distinguishes an empty selection from importing all pages (#1793)", async () => {
  const wiki = setup({ "page-a": "# Page" }, true);
  expect(await wiki.importPages([])).toEqual({ imported: 0, skippedDirs: 1, failed: [], warnings: [] });
  expect(wiki.fetchPage).not.toHaveBeenCalled();
  expect(wiki.filenames()).toEqual([]);
  expect(await wiki.importPages()).toEqual({ imported: 1, skippedDirs: 1, failed: [], warnings: [] });
  expect(wiki.filenames()).toEqual(["page-a.md"]);
});

it("accepts a directory-only listing with no selected pages", async () => {
  const wiki = setup({}, true);
  expect(await wiki.importPages()).toEqual({ imported: 0, skippedDirs: 1, failed: [], warnings: [] });
  expect(wiki.fetchPage).not.toHaveBeenCalled();
});

it("reports an entirely invalid selection without fetching or writing pages (#1793)", async () => {
  const wiki = setup({ "page-a": "# Unselected" }, true);
  expect(await wiki.importPages(["missing-page", "dir-a"])).toEqual({
    imported: 0, skippedDirs: 1, warnings: [],
    failed: [
      { id: "missing-page", error: "requested page not found in current source listing" },
      { id: "dir-a", error: "requested page is a directory" },
    ],
  });
  expect(wiki.fetchPage).not.toHaveBeenCalled();
  expect(wiki.filenames()).toEqual([]);
});
