import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  read?: () => Record<string, string>;
  write?: () => void;
  withMap?: boolean;
  rawWriteOutcome?: "null";
} = {}): FakeWikiService {
  const writes: string[] = [];
  const read = vi.fn(options.read ?? (() => ({})));
  const write = vi.fn(options.write ?? (() => undefined));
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

  it("keeps the import when both map load and save fail", async () => {
    const provider = makeProvider();
    const fake = makeWikiService({
      read: () => {
        throw new Error("read boom");
      },
      write: () => {
        throw new Error("write boom");
      },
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
      read: () => ({ "1": "stable-a.md" }),
      write: () => {
        throw new Error("disk full");
      },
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
      read: () => {
        throw new Error("read boom");
      },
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
