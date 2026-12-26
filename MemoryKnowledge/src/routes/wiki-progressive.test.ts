import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { createDb } from "../db/client.js";
import { createKnowledgeModule } from "../module.js";
import * as indexDb from "../engines/wiki/index-db.js";
import * as llm from "../engines/wiki/ingest-v2/llm.js";
import { createToolsRoutes } from "./tools.js";
import { createWikiRoutes } from "./wiki.js";

async function fixture(sharedPage = false) {
  const root = mkdtempSync(join(tmpdir(), "wiki-preview-"));
  const { db, raw } = createDb({ path: join(root, "service.sqlite") });
  const config = { mode: "custom", provider: "custom", protocol: "openai", apiKey: "fake",
    baseUrl: "http://127.0.0.1:1/v1", model: "fixture", maxTokens: 8192, timeoutMs: 5000, stream: false } as const;
  const mod = createKnowledgeModule({ dataDir: root, db, llmConfig: config });
  const app = new Hono();
  app.route("/wiki", createWikiRoutes({ ...mod, publicBaseUrl: "http://localhost" }));
  app.route("/tools", createToolsRoutes(mod));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let merging = false;
  const chat = vi.fn(async ({ label = "" }: { label?: string }) => {
    if (label === "merge-rewrite") {
      merging = true;
      await gate;
      return "---\ntype: source\ntitle: alpha\n---\nalpha searchable knowledge and updated facts";
    }
    let name = label.split(":")[1]?.split(".")[0];
    if (name === "slow" || name === "aaslow") {
      await gate;
      if (sharedPage) name = "alpha";
    }
    const update = name === "update";
    if (name === "duplicate" || update) name = "alpha";
    if (name === "broken") throw new Error("source failed");
    if (!label.startsWith("generate:")) return "plan";
    return `<<<FILE path="wiki/sources/${name}.md">>>
---
type: source
title: ${name}
${name?.startsWith("foreign") ? "sources: [other.md]" : name === "pinned" ? "sources: [pinned.md]\nlocked: true" : ""}
---
${update ? "updated facts" : name + " searchable knowledge."}
<<<END>>>`;
  });
  vi.spyOn(llm, "createLlmClient").mockReturnValue({ chat, config: llm.normalizeLlmConfig(config) });
  let wiki_id = "";
  async function post(path: string, args = {}) {
    const res = await app.request(path === "tool" ? "/tools/call" : "/wiki/" + path, {
      method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "test" },
      body: JSON.stringify({ team_id: "team", wiki_id, knowledge_id: wiki_id, ...args }),
    });
    const json = await res.json() as any;
    expect(json.code).toBe(0);
    return json.data;
  }
  wiki_id = (await post("create", { name: "test" })).wiki_id;
  async function ingest(...names: string[]) {
    const files = names.map(name => ({ filename: name + ".md", content: name + " rawsecret", encoding: "utf8" }));
    await post("raw/write", { files });
    await post("ingest");
  }
  const idle = () => mod.wikiService.onIdle(wiki_id);
  async function close() {
    release();
    await idle();
    mod.wikiMgr.remove(wiki_id);
    raw.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
  const dir = mod.wikiService.dirFor("test", "team", wiki_id);
  const waitForSource = (name: string) => vi.waitFor(() => {
    expect(chat.mock.calls.some(([args]) => args.label?.includes(":" + name + ".md"))).toBe(true);
  }, { timeout: 5000 });
  return { post, ingest, chat, release, idle, close, dir, waitForSource,
    manager: mod.wikiMgr, wiki_id, merging: () => merging };
}

it("publishes generated pages and graph while a later source is blocked", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha", "beta", "broken", "delta", "slow");
    await vi.waitFor(async () => {
      const hits = await f.post("search", { query: "alpha" });
      expect(hits.results).toContainEqual(expect.objectContaining({ title: "alpha" }));
    }, { timeout: 5000 });
    expect((await f.post("get")).status).toBe("processing");
    expect((await f.post("graph")).nodes.length).toBeGreaterThan(0);
    const page = await f.post("page/read", { refs: ["wiki/sources/alpha.md"] });
    expect(page.items[0].content).toContain("alpha searchable knowledge");
    for (const query of ["rawsecret", "slow", "broken"]) expect((await f.post("search", { query })).count).toBe(0);
    f.release();
    await f.idle();
    expect((await f.post("get")).status).toBe("ready");
    expect((await f.post("search", { query: "slow" })).count).toBeGreaterThan(0);
    const pages = (await f.post("page/ls")).items.map((p: { id: string }) => p.id);
    expect(pages).toEqual(expect.arrayContaining(["sources/alpha", "sources/beta", "sources/delta", "sources/slow"]));
    expect(pages).not.toContain("sources/broken");
  } finally { await f.close(); }
}, 30_000);

it("keeps the last index searchable during an append without extracting unchanged files", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha");
    await f.idle();
    f.chat.mockClear();
    await f.ingest("slow");
    await f.waitForSource("slow");
    expect((await f.post("get")).status).toBe("processing");
    expect((await f.post("search", { query: "alpha" })).count).toBeGreaterThan(0);
    f.release();
    await f.idle();
    expect(f.chat.mock.calls.some(([args]) => args.label?.includes(":alpha.md"))).toBe(false);
    expect((await f.post("search", { query: "slow" })).count).toBeGreaterThan(0);
  } finally { await f.close(); }
}, 30_000);

it("does not expose an old index after overwriting a source", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha");
    await f.idle();
    await f.post("raw/write", { files: [{ filename: "alpha.md", content: "changed", encoding: "utf8" }] });
    f.chat.mockClear();
    await f.ingest("slow");
    await f.waitForSource("slow");
    expect((await f.post("get")).status).toBe("processing");
    expect((await f.post("search", { query: "alpha" })).count).toBe(0);
    expect((await f.post("graph")).nodes).toEqual([]);
  } finally { await f.close(); }
}, 30_000);

it("preserves a locked page across ingestion", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha");
    await f.idle();
    const ref = "wiki/sources/alpha.md";
    await f.post("page/write", { pages: [{ ref, content: "---\ntitle: alpha\ntype: source\n---\nmanualknowledge" }] });
    await f.post("raw/write", { files: [{ filename: "alpha.md", content: "changed", encoding: "utf8" }] });
    await f.post("ingest");
    await f.idle();
    expect((await f.post("get")).status).toBe("ready");
    const page = (await f.post("page/read", { refs: [ref] })).items[0];
    expect(page.content).toContain("manualknowledge");
    expect(page.content).toContain("locked: true");
  } finally { await f.close(); }
}, 30_000);

it("revokes a published preview when a new upload changes the version", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha", "slow");
    const search = () => f.post("search", { query: "alpha" });
    await vi.waitFor(async () => expect((await search()).count).toBeGreaterThan(0), { timeout: 5000 });
    await f.post("raw/write", { files: [{ filename: "alpha.md", content: "changed", encoding: "utf8" }] });
    expect((await search()).count).toBe(0);
    expect(f.manager.search(f.wiki_id, "alpha").count).toBe(0);
    expect(f.manager.graph(f.wiki_id).nodes).toEqual([]);
    expect((await f.post("page/ls")).items).toEqual([]);
    expect((await f.post("page/read", { refs: ["sources/alpha"] })).items[0].not_found).toBe(true);
    expect((await f.post("graph")).nodes).toEqual([]);
  } finally { await f.close(); }
}, 30_000);

it("merges repeated pages after preview once and keeps both sources", async () => {
  const f = await fixture(true);
  try {
    await f.ingest("alpha", "beta", "delta", "slow");
    await vi.waitFor(async () => {
      expect((await f.post("search", { query: "alpha" })).count).toBeGreaterThan(0);
    }, { timeout: 5000 });
    f.release();
    await f.idle();
    const page = (await f.post("page/read", { refs: ["wiki/sources/alpha.md"] })).items[0];
    expect(page.content).toContain("alpha.md");
    expect(page.content).toContain("slow.md");
    expect(page.content.match(/alpha searchable knowledge/g)).toHaveLength(1);
  } finally { await f.close(); }
}, 30_000);

it("hides the previous generation during replacement and publishes the replacement", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha", "slow");
    const search = () => f.post("search", { query: "alpha" });
    await vi.waitFor(async () => expect((await search()).count).toBeGreaterThan(0), { timeout: 5000 });
    const next = await f.post("ingest", { on_busy: "replace" });
    expect(next.queued).toBe(true);
    expect((await search()).count).toBe(0);
    expect(f.manager.search(f.wiki_id, "alpha").count).toBe(0);
    expect(f.manager.graph(f.wiki_id).nodes).toEqual([]);
    expect((await f.post("page/ls")).items).toEqual([]);
    expect((await f.post("page/read", { refs: ["sources/alpha"] })).items[0].not_found).toBe(true);
    f.release();
    await f.idle();
    expect((await f.post("get")).status).toBe("ready");
    expect((await search()).count).toBeGreaterThan(0);
  } finally { await f.close(); }
}, 30_000);

it("keeps a failed build unavailable", async () => {
  const f = await fixture();
  try {
    await f.ingest("broken");
    await f.idle();
    expect((await f.post("get")).status).toBe("failed");
    expect((await f.post("graph")).nodes).toEqual([]);
    expect((await f.post("search", { query: "broken" })).count).toBe(0);
  } finally { await f.close(); }
}, 30_000);

it("previews a later source without writing files or blocking on the first source", async () => {
  const f = await fixture();
  try {
    await f.ingest("aaslow", "alpha");
    const ref = "wiki/sources/alpha.md";
    const tool = (tool_name: string, params = {}) => f.post("tool", { tool_name, params });
    await vi.waitFor(async () => {
      expect((await tool("search", { query: "alpha" })).count).toBe(1);
    }, { timeout: 5000 });
    expect(existsSync(join(f.dir, ref))).toBe(false);
    const raw = await f.post("raw/read", { filenames: ["alpha.md"] });
    expect(raw.items[0].content).toContain("rawsecret");
    const items = (await f.post("page/ls")).items;
    expect(items).toEqual([expect.objectContaining({ path: ref })]);
    expect((await tool("list_pages")).items).toEqual(items);
    const read = await tool("read_page", { refs: [ref, "sources/alpha", "sources/aaslow"] });
    expect(read.items[0].content).toContain("alpha searchable knowledge");
    expect(read.items[1].content).toBe(read.items[0].content);
    expect(read.items[2].not_found).toBe(true);
    expect((await tool("get_graph")).nodes).toHaveLength(1);
    f.release();
    await f.idle();
    expect(existsSync(join(f.dir, ref))).toBe(true);
  } finally { await f.close(); }
}, 30_000);

it("withholds conflicting paths until the normal merge has both sources", async () => {
  const f = await fixture();
  try {
    vi.stubEnv("KNOWLEDGE_WIKI_INGEST_CONCURRENCY", "1");
    await f.ingest("alpha", "duplicate", "foreign", "slow");
    await f.waitForSource("slow");
    expect((await f.post("search", { query: "foreign" })).count).toBe(0);
    expect((await f.post("search", { query: "alpha" })).count).toBe(0);
    expect((await f.post("page/ls")).items).toEqual([]);
    f.release();
    await f.idle();
    const page = (await f.post("page/read", { refs: ["sources/alpha"] })).items[0];
    expect(page.content).toContain("alpha.md");
    expect(page.content).toContain("duplicate.md");
  } finally { await f.close(); }
}, 30_000);

it("continues the official build if the in-memory index fails", async () => {
  const f = await fixture();
  try {
    const init = vi.spyOn(indexDb, "createPreviewDb").mockImplementationOnce(() => {
      throw new Error("preview unavailable");
    });
    await f.ingest("alpha", "slow");
    await vi.waitFor(() => expect(init).toHaveBeenCalled(), { timeout: 5000 });
    expect((await f.post("search", { query: "alpha" })).count).toBe(0);
    f.release();
    await f.idle();
    expect((await f.post("get")).status).toBe("ready");
    expect((await f.post("search", { query: "alpha" })).count).toBeGreaterThan(0);
    expect((await f.post("search", { query: "slow" })).count).toBeGreaterThan(0);
  } finally { await f.close(); }
}, 30_000);

it("does not treat a deletion followed by an addition as a pure append", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha", "beta");
    await f.idle();
    await f.post("raw/rm", { filenames: ["beta.md"] });
    f.chat.mockClear();
    await f.ingest("slow");
    await vi.waitFor(() => expect(f.chat).toHaveBeenCalled(), { timeout: 5000 });
    expect((await f.post("get")).status).toBe("processing");
    expect((await f.post("search", { query: "alpha" })).count).toBe(0);
    f.release();
    await f.idle();
    expect((await f.post("search", { query: "alpha" })).count).toBeGreaterThan(0);
    // 上游的历史 ingest 日志会保留文件名，已删除的知识页不能再返回。
    const hits = await f.post("search", { query: "beta" });
    for (const hit of hits.results) expect(hit.path).toBe("wiki/log.md");
    const page = await f.post("page/read", { refs: ["sources/beta"] });
    expect(page.items[0].not_found).toBe(true);
  } finally { await f.close(); }
}, 30_000);

it("counts only sources that publish pages and preserves lock metadata", async () => {
  const f = await fixture();
  try {
    vi.stubEnv("KNOWLEDGE_WIKI_INGEST_CONCURRENCY", "1");
    // 已声明自身来源的候选保留原始元数据，避免 ensureSources 重建时移除 locked。
    await f.ingest("foreign", "pinned", "quota", "slow");
    await f.waitForSource("slow");
    const pages = async () => (await f.post("page/ls")).items;
    expect(await pages()).toEqual([expect.objectContaining({ id: "sources/pinned", locked: true })]);
    expect(f.manager.search(f.wiki_id, "pinned").count).toBe(1);
    expect(f.manager.graph(f.wiki_id).nodes).toHaveLength(1);
    f.release();
    await f.idle();
    expect(await pages()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "sources/pinned", locked: true }),
      expect.objectContaining({ id: "sources/quota" }),
    ]));
  } finally { await f.close(); }
}, 30_000);

it("reuses the post-deletion index on the next pure append", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha", "beta");
    await f.idle();
    await f.post("raw/rm", { filenames: ["beta.md"] });
    await f.post("ingest");
    await f.idle();
    await f.ingest("slow");
    await f.waitForSource("slow");
    expect((await f.post("search", { query: "alpha" })).count).toBeGreaterThan(0);
    const { items } = await f.post("page/read", { refs: ["sources/alpha", "sources/beta"] });
    expect(items[0].content).toContain("alpha searchable knowledge");
    expect(items[1].not_found).toBe(true);
  } finally { await f.close(); }
}, 30_000);

it("withdraws the disk view during append merge but preserves direct REST file reads", async () => {
  const f = await fixture();
  try {
    await f.ingest("alpha");
    await f.idle();
    await f.ingest("update");
    await vi.waitFor(() => expect(f.merging()).toBe(true), { timeout: 5000 });
    const params = { refs: ["sources/alpha"] };
    expect((await f.post("get")).status).toBe("processing");
    expect((await f.post("search", { query: "alpha" })).count).toBe(0);
    expect((await f.post("page/ls")).items).toEqual([]);
    for (const tool_name of ["list_pages", "read_page"]) {
      expect((await f.post("tool", { tool_name, params })).items).toEqual([]);
    }
    expect((await f.post("page/read", params)).items[0].content).toContain("alpha searchable knowledge");
    expect(f.manager.search(f.wiki_id, "alpha").count).toBe(0);
    expect(f.manager.graph(f.wiki_id).nodes).toEqual([]);
    f.release();
    await f.idle();
    expect((await f.post("page/read", params)).items[0].content).toContain("updated facts");
    expect((await f.post("search", { query: "updated" })).count).toBeGreaterThan(0);
  } finally { await f.close(); }
}, 30_000);
