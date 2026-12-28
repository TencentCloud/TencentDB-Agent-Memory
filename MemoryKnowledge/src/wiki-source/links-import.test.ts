import { afterEach, expect, it, vi } from "vitest";
import { getMetadata } from "./providers/iwiki/mcp-client.js";
import { WikiSourceRegistry } from "./registry.js";
import { createWikiSourceRoutes } from "./routes.js";

vi.mock("./providers/iwiki/mcp-client.js", () => ({
  getMetadata: vi.fn(),
  getDocument: async (_ctx: unknown, id: string) => ({
    markdown: id === "100" ? "[Direct](/p/200) [Folder](/p/400)" : "[Further](/p/300)",
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

const crawl = { mode: "links", maxDepth: 1 };

function setup() {
  vi.stubEnv("WIKI_SOURCE_IWIKI_MCP_URL", "https://example.invalid");
  vi.stubEnv("WIKI_IMPORT_PAGE_DELAY_MS", "0");
  const folders = new Set(["400"]);
  vi.mocked(getMetadata).mockImplementation(async (_ctx, id) => ({
    title: "Doc" + id,
    contentType: folders.has(id) ? "FOLDER" : "DOCUMENT",
  }));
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

  return { post, rawWriteMany, folders };
}

it("does not write a linked document that became a folder after preview", async () => {
  const { post, rawWriteMany, folders } = setup();
  const preview = await post("/list", { crawl });
  expect(preview.pages).toContainEqual(expect.objectContaining({ externalId: "200", isDir: false }));

  folders.add("200");
  expect(await post("/import", { crawl, page_ids: ["200"] })).toMatchObject({
    imported: 0,
    failed: [{ id: "200", error: "requested page is a directory" }],
  });
  expect(rawWriteMany).not.toHaveBeenCalled();
});

it("rechecks selected pages against the same one-hop iWiki listing used for preview", async () => {
  const { post, rawWriteMany } = setup();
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
