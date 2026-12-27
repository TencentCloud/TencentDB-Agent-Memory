import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WikiService,
  type ImportNameMapReadResult,
  type ImportNameMapWriteResult,
} from "../store/wiki-service.js";
import { runImport, type WikiServiceLike } from "./import-runner.js";
import type { WikiSourceRegistry } from "./registry.js";
import type { RemotePageContent, WikiSourceProvider } from "./types.js";

const PAGES = [
  { externalId: "1", title: "Alpha", path: "/1" },
  { externalId: "2", title: "Beta", path: "/2" },
];

function makeProvider(
  fetchPage: (id: string) => Promise<RemotePageContent> = async (id) => ({
    externalId: id,
    markdown: `# ${id}`,
    fidelity: "lossless",
  }),
): WikiSourceProvider {
  return {
    id: "fake",
    authMethod: { kind: "token" },
    sitePaths: {},
    resolveRoot: async () => ({
      rootType: "dir",
      rootId: "root",
      displayName: "root",
    }),
    listPages: async () => PAGES,
    fetchPage: (_ctx, id) => fetchPage(id),
  } as unknown as WikiSourceProvider;
}

function makeRegistry(provider: WikiSourceProvider): WikiSourceRegistry {
  return {
    contextFor: () => ({
      provider,
      ctx: { secret: "secret", endpoint: "http://localhost" },
    }),
  } as unknown as WikiSourceRegistry;
}

interface FakeWikiService {
  service: WikiServiceLike;
  writes: string[];
  read: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
}

function makeWikiService(options: {
  read?: () => ImportNameMapReadResult;
  write?: () => ImportNameMapWriteResult;
  withMap?: boolean;
  rawWriteOutcome?: "null";
} = {}): FakeWikiService {
  const writes: string[] = [];
  const read = vi.fn(options.read ?? (() => ({ ok: true as const, map: {} })));
  const write = vi.fn(options.write ?? (() => ({ ok: true as const })));
  const service = {
    rawWriteMany: (_serviceId: string, _teamId: string, _wikiId: string, files: Array<{ filename: string; content: string }>) => {
      if (options.rawWriteOutcome === "null") return null;
      writes.push(...files.map((f) => f.filename));
      return files.map((f) => ({
        filename: f.filename,
        size: Buffer.byteLength(f.content, "utf-8"),
      }));
    },
    ...(options.withMap === false ? {} : { readImportNameMap: read, writeImportNameMap: write }),
  } as unknown as WikiServiceLike;
  return { service, writes, read, write };
}

function importParams(provider: WikiSourceProvider, wikiService: WikiServiceLike) {
  return {
    registry: makeRegistry(provider),
    wikiService,
    providerId: "fake",
    secret: "secret",
    serviceId: "svc",
    teamId: "team",
    wikiId: "wiki",
    sourceUrl: "https://example.test/root",
  };
}

describe("runImport import name map", () => {
  beforeEach(() => {
    vi.stubEnv("WIKI_IMPORT_PAGE_DELAY_MS", "0");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["short", "short.md", "short-2.md"],
    ["文".repeat(85), "文".repeat(84) + ".md", "文".repeat(83) + "-2.md"],
  ])("reserves space for the extension and suffix for %s", async (title, first, second) => {
    const provider = makeProvider();
    provider.listPages = async () => PAGES.map((page) => ({ ...page, title }));
    const fake = makeWikiService();

    await runImport(importParams(provider, fake.service));

    expect(fake.writes).toEqual([first, second]);
  });

  it("shortens the stem when the counter gains another digit", async () => {
    const provider = makeProvider();
    const stem = "文".repeat(83);
    provider.listPages = async () => Array.from({ length: 10 }, (_, i) => ({
      externalId: String(i), path: "/" + i, title: stem + "a",
    }));
    const fake = makeWikiService();

    await runImport(importParams(provider, fake.service));

    expect(fake.writes[8]).toBe(stem + "a-9.md");
    expect(fake.writes[9]).toBe(stem + "-10.md");
  });

  it("keeps whole code points at the title length limit", async () => {
    const provider = makeProvider();
    provider.listPages = async () => [
      { ...PAGES[0], title: "a".repeat(119) + "😀" },
      { ...PAGES[1], title: "b".repeat(118) + "😀" },
    ];
    const fake = makeWikiService();

    await runImport(importParams(provider, fake.service));

    expect(fake.writes).toEqual(["a".repeat(119) + ".md", "b".repeat(118) + "😀.md"]);
  });

  it("keeps the import when both map load and save fail", async () => {
    const provider = makeProvider();
    const fake = makeWikiService({
      read: () => ({ ok: false, error: "read boom" }),
      write: () => ({ ok: false, error: "write boom" }),
    });

    const result = await runImport(importParams(provider, fake.service));

    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.warnings.some((w) => w.includes("import name map load failed"))).toBe(true);
    expect(fake.write).not.toHaveBeenCalled();
    expect(fake.writes).toEqual(["Alpha.md", "Beta.md"]);
  });

  it("reuses stable names and warns when map save fails", async () => {
    const provider = makeProvider();
    const fake = makeWikiService({
      read: () => ({ ok: true, map: { "1": "stable-a.md" } }),
      write: () => ({ ok: false, error: "disk full" }),
    });

    const result = await runImport(importParams(provider, fake.service));

    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toContain("import name map save failed: disk full");
    expect(fake.writes).toEqual(["stable-a.md", "Beta.md"]);
  });

  it("does not swallow a page fetch failure while map load fails", async () => {
    const provider = makeProvider(async (id) => {
      if (id === "2") throw new Error("page boom");
      return { externalId: id, markdown: `# ${id}`, fidelity: "lossless" };
    });
    const fake = makeWikiService({
      read: () => ({ ok: false, error: "read boom" }),
    });

    const result = await runImport(importParams(provider, fake.service));

    expect(result.imported).toBe(1);
    expect(result.failed).toEqual([{ id: "2", error: "page boom" }]);
    expect(result.warnings.some((w) => w.includes("import name map load failed"))).toBe(true);
  });

  it("still rejects when listing pages fails", async () => {
    const provider = makeProvider();
    provider.listPages = async () => {
      throw new Error("list boom");
    };
    const fake = makeWikiService();

    await expect(runImport(importParams(provider, fake.service))).rejects.toThrow("list boom");
  });

  it("still rejects when raw writes fail", async () => {
    const provider = makeProvider();
    const fake = makeWikiService({ rawWriteOutcome: "null" });

    await expect(runImport(importParams(provider, fake.service))).rejects.toThrow(
      "rawWriteMany failed",
    );
  });

  it("works without optional map methods", async () => {
    const provider = makeProvider();
    const fake = makeWikiService({ withMap: false });

    const result = await runImport(importParams(provider, fake.service));

    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});

/**
 * 真实 WikiService 映射方法的回归测试。
 *
 * 之前只用"抛错的替身"测 runner，测不到真实实现的真实行为：它会吞掉读写异常
 * （读返回空映射 / 写只记日志），导致损坏的 import-map.json 被当成"没有历史映射"，
 * 本轮写回时整份覆盖、丢掉其他 provider 的条目，且 result.warnings 为空。
 * 这里用真实 WikiService + 临时目录复现并锁住修复后的契约。
 */
describe("runImport with real WikiService import name map", () => {
  let dataRoot: string;
  let mapPath: string;

  function makeRealMapService() {
    const real = new WikiService({
      store: {} as never,
      dataRoot,
      worker: async () => ({}),
    });
    const writes: string[] = [];
    const service: WikiServiceLike = {
      rawWriteMany: (_serviceId, _teamId, _wikiId, files) => {
        writes.push(...files.map((f) => f.filename));
        return files.map((f) => ({
          filename: f.filename,
          size: Buffer.byteLength(f.content, "utf-8"),
        }));
      },
      readImportNameMap: (...args) => real.readImportNameMap(...args),
      writeImportNameMap: (...args) => real.writeImportNameMap(...args),
    };
    return { service, writes, real };
  }

  beforeEach(() => {
    vi.stubEnv("WIKI_IMPORT_PAGE_DELAY_MS", "0");
    dataRoot = mkdtempSync(join(tmpdir(), "wiki-import-map-"));
    mapPath = join(dataRoot, "svc", "team", "wiki", "import-map.json");
    mkdirSync(dirname(mapPath), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataRoot, { recursive: true, force: true });
  });

  it("warns and skips write-back when an existing import-map.json is corrupted", async () => {
    const corrupted = "{ not valid json";
    writeFileSync(mapPath, corrupted, "utf-8");
    const provider = makeProvider();
    const { service, writes, real } = makeRealMapService();

    expect(real.readImportNameMap("svc", "team", "wiki", "fake")).toEqual({
      ok: false,
      error: expect.any(String),
    });

    const result = await runImport(importParams(provider, service));

    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.warnings.some((w) => w.includes("import name map load failed"))).toBe(true);
    expect(writes).toEqual(["Alpha.md", "Beta.md"]);
    // 损坏文件保持原样，不被本轮映射覆盖
    expect(readFileSync(mapPath, "utf-8")).toBe(corrupted);
  });

  it("warns and skips write-back when import-map.json cannot be read (EISDIR)", async () => {
    rmSync(mapPath, { force: true });
    mkdirSync(mapPath);
    const provider = makeProvider();
    const { service, writes } = makeRealMapService();

    const result = await runImport(importParams(provider, service));

    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.warnings.some((w) => w.includes("import name map load failed"))).toBe(true);
    expect(writes).toEqual(["Alpha.md", "Beta.md"]);
    expect(statSync(mapPath).isDirectory()).toBe(true);
  });

  it("refuses to overwrite an unreadable map from writeImportNameMap", async () => {
    const corrupted = "{ broken";
    writeFileSync(mapPath, corrupted, "utf-8");
    const { real } = makeRealMapService();

    const res = real.writeImportNameMap("svc", "team", "wiki", "fake", { "1": "a.md" });

    expect(res.ok).toBe(false);
    expect(readFileSync(mapPath, "utf-8")).toBe(corrupted);
  });

  it("reuses stable names and preserves other providers on a real round-trip", async () => {
    writeFileSync(
      mapPath,
      JSON.stringify({
        version: 1,
        providers: {
          other: { "9": "keep.md" },
          fake: { "1": { filename: "legacy-a.md", title: "Alpha" } },
        },
      }),
      "utf-8",
    );
    const provider = makeProvider();
    const { service, writes } = makeRealMapService();

    const result = await runImport(importParams(provider, service));

    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(writes).toEqual(["legacy-a.md", "Beta.md"]);
    const saved = JSON.parse(readFileSync(mapPath, "utf-8")) as {
      providers: Record<string, Record<string, string>>;
    };
    expect(saved.providers.other).toEqual({ "9": "keep.md" });
    expect(saved.providers.fake).toEqual({ "1": "legacy-a.md", "2": "Beta.md" });
  });

  it("creates the map on first import (file absent)", async () => {
    rmSync(mapPath, { force: true });
    const provider = makeProvider();
    const { service, writes } = makeRealMapService();

    const result = await runImport(importParams(provider, service));

    expect(result.imported).toBe(2);
    expect(result.warnings).toEqual([]);
    expect(writes).toEqual(["Alpha.md", "Beta.md"]);
    const saved = JSON.parse(readFileSync(mapPath, "utf-8")) as {
      providers: Record<string, Record<string, string>>;
    };
    expect(saved.providers.fake).toEqual({ "1": "Alpha.md", "2": "Beta.md" });
  });

  it("warns when the real write fails but keeps imported", async () => {
    rmSync(mapPath, { force: true });
    // 让 wiki 目录无法创建：把其父目录 svc/team 换成一个普通文件
    rmSync(join(dataRoot, "svc", "team"), { recursive: true, force: true });
    writeFileSync(join(dataRoot, "svc", "team"), "not a directory");
    const provider = makeProvider();
    const { service, writes } = makeRealMapService();

    const result = await runImport(importParams(provider, service));

    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.warnings.some((w) => w.startsWith("import name map save failed:"))).toBe(true);
    expect(writes).toEqual(["Alpha.md", "Beta.md"]);
  });
});
