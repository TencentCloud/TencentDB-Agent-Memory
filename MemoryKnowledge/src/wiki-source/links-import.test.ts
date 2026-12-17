import { afterEach, expect, it, vi } from "vitest";
import { WikiSourceRegistry } from "./registry.js";
import { createWikiSourceRoutes } from "./routes.js";

vi.mock("./providers/iwiki/mcp-client.js", () => ({
  getMetadata: async (_ctx: unknown, id: string) => ({
    title: "Doc" + id,
    contentType: id === "400" ? "FOLDER" : "DOCUMENT",
  }),
  getDocument: async (_ctx: unknown, id: string) => ({
    markdown: id === "100" ? "[Direct](/p/200) [Folder](/p/400)" : "[Further](/p/300)",
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it("rechecks selected pages against the same one-hop iWiki listing used for preview", async () => {
  vi.stubEnv("WIKI_SOURCE_IWIKI_MCP_URL", "https://example.invalid");
  vi.stubEnv("WIKI_IMPORT_PAGE_DELAY_MS", "0");
  const rawWriteMany = vi.fn((_service, _team, _wiki, files: { filename: string; content: string }[]) =>
    files.map(({ filename, content }) => ({ filename, size: Buffer.byteLength(content) })),
  );
  const app = createWikiSourceRoutes({
    registry: new WikiSourceRegistry(["iwiki"]),
    credentialStore: {
      get: () => ({ kind: "bearer", secret: "test-only" }),
      status: () => null,
      put: vi.fn(), delete: vi.fn(), listAllByType: vi.fn(), recordVerify: vi.fn(),
    },
    wikiService: { rawWriteMany },
  });
  const post = async (path: string, params: object) => {
    const res = await app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tdai-service-id": "service", "x-tdai-team-id": "team", "x-tdai-user-id": "user",
      },
      body: JSON.stringify({
        wiki_id: "wiki", provider_id: "iwiki", source_url: "https://example.invalid/p/100",
        ...params,
      }),
    });
    const result = await res.json();
    expect(result.code, result.message).toBe(0);
    return result.data;
  };

  const crawl = { mode: "links", maxDepth: 1 };
  expect((await post("/list", {})).pages).toHaveLength(1);
  expect(await post("/list", { crawl })).toMatchObject({
    importable: 2,
    pages: [{ externalId: "100" }, { externalId: "200" }, { externalId: "400", isDir: true }],
  });
  expect(await post("/import", { page_ids: ["200"] })).toMatchObject({
    imported: 0, failed: [{ id: "200" }],
  });
  expect(rawWriteMany).not.toHaveBeenCalled();

  const result = await post("/import", { crawl, page_ids: ["200", "300", "400"] });
  expect(result).toMatchObject({
    imported: 1,
    skippedDirs: 1,
    failed: [{ id: "300" }, { id: "400", error: "requested page is a directory" }],
  });
  expect(rawWriteMany).toHaveBeenCalledTimes(1);
  expect(rawWriteMany).toHaveBeenCalledWith("service", "team", "wiki", [
    { filename: "Doc200.md", content: "[Further](/p/300)" },
  ]);
});
