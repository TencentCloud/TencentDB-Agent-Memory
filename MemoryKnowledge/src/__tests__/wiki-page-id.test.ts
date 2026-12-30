import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWikiRoutes, type WikiRouteDeps } from "../routes/wiki.js";
import type { IKnowledgeStore } from "../store/types.js";
import { WikiService } from "../store/wiki-service.js";

describe("Wiki page IDs returned by page/ls", () => {
  let dataRoot: string;

  function setup() {
    dataRoot = mkdtempSync(join(tmpdir(), "wiki-page-ref-"));
    const row = { team_id: "team", status: "ready" };
    const store = { getWiki: () => row, getWikiById: () => row } as unknown as IKnowledgeStore;
    const wikiService = new WikiService({ store, dataRoot, worker: async () => {} });
    const app = createWikiRoutes({
      wikiService, publicBaseUrl: "http://wiki.test",
      wikiMgr: { sync: vi.fn() } as unknown as WikiRouteDeps["wikiMgr"],
    });
    const post = (op: string, body: object = {}) => app.request(`/page/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-service-id": "svc" },
      body: JSON.stringify({ team_id: "team", wiki_id: "docs", ...body }),
    });
    const write = (ref: string, content: string) => post("write", { pages: [{ ref, content }] });
    const list = async () => {
      const res = await post("ls");
      expect(res.status).toBe(200);
      return (await res.json()).data.items;
    };
    return { post, write, list, dir: join(dataRoot, "svc", "team", "docs", "wiki", "concepts") };
  }

  afterEach(() => rmSync(dataRoot, { recursive: true, force: true }));

  it.each([".MD", ".Md", ".mD", ".md"])("reads and edits a listed %s page by ID", async (ext) => {
    const { post, write, list } = setup();
    const ref = `concepts/Guide${ext}`;
    expect((await write(ref, "Original")).status).toBe(200);
    const [page] = await list();
    expect(page).toMatchObject({ id: "concepts/Guide", path: `wiki/${ref}` });

    const read = async (text: string) => {
      const res = await post("read", { refs: [page.id, page.path] });
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data.items.map((item: { content: string }) => item.content))
        .toEqual([expect.stringContaining(text), expect.stringContaining(text)]);
    };
    await read("Original");
    expect((await write(page.id, "Revised")).status).toBe(200);
    await read("Revised");
    expect(await list()).toMatchObject([{ id: page.id, path: page.path }]);
  });

  it("still accepts case aliases on case-insensitive volumes", async (ctx) => {
    const { dir, post, write } = setup();
    expect((await write("concepts/Guide.MD", "Original")).status).toBe(200);
    if (!existsSync(join(dir, "guide.md"))) return ctx.skip();
    const res = await post("read", { refs: ["concepts/guide"] });
    expect(res.status).toBe(200);
    expect((await res.json()).data.items[0].content).toContain("Original");
  });

  it("defaults new IDs to .md", async () => {
    const { write, list } = setup();
    expect((await write("concepts/New", "Created")).status).toBe(200);
    expect(await list()).toMatchObject([{ path: "wiki/concepts/New.md" }]);
  });

  it("rejects ambiguous IDs but accepts explicit paths", async (ctx) => {
    const { dir, post, write } = setup();
    mkdirSync(dir, { recursive: true });
    const upper = join(dir, "Guide.MD");
    const lower = join(dir, "Guide.md");
    writeFileSync(upper, "First");
    if (existsSync(lower)) return ctx.skip();
    writeFileSync(lower, "Second");

    for (const res of [
      await post("read", { refs: ["concepts/Guide"] }),
      await write("concepts/Guide", "Wrong"),
    ]) {
      expect(res.status).toBe(400);
      expect((await res.json()).message).toMatch(/ambiguous/i);
    }
    expect(readFileSync(upper, "utf8")).toBe("First");
    expect(readFileSync(lower, "utf8")).toBe("Second");
    expect((await write("wiki/concepts/Guide.MD", "Selected")).status).toBe(200);
    expect(readFileSync(upper, "utf8")).toContain("Selected");
    expect(readFileSync(lower, "utf8")).toBe("Second");
  });
});
