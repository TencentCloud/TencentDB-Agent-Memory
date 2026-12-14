import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WikiService, type WikiServiceOptions } from "./wiki-service.js";

// Exercise the conversion of the absolute paths returned by the cascade.
vi.mock("../engines/wiki/ingest-v2/cascade.js", () => ({
  cascadeDeleteWikiPagesWithRefs: async (_root: string, paths: string[]) => ({
    deletedPaths: paths,
    rewrittenFiles: [],
  }),
}));

describe("WikiService page references", () => {
  const ids = ["service", "team", "wiki"] as const;
  let dataRoot: string;
  let service: WikiService;

  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), "wiki-ref-"));
    service = new WikiService({
      dataRoot,
      store: { getWiki: () => ({ status: "ready" }) } as WikiServiceOptions["store"],
      worker: {} as WikiServiceOptions["worker"],
    });
  });

  afterEach(() => rmSync(dataRoot, { recursive: true, force: true }));

  it("round-trips nested page IDs using forward slashes on every host", async () => {
    expect(service.pageWrite(...ids, "notes/hello", "hello world")).toMatchObject({ ref: "notes/hello" });
    expect(service.pageRead(...ids, "wiki/notes/hello.md")).toContain("hello world");
    expect(service.pageRead(...ids, "notes/hello")).toContain("hello world");
    expect(await service.pageRm(...ids, ["wiki/notes/hello.md"])).toMatchObject({
      deleted_pages: ["notes/hello"],
    });
  });

  it("rejects traversal and backslash references", () => {
    for (const ref of ["../outside", "/outside", "notes\\hello"]) {
      expect(service.pageWrite(...ids, ref, "invalid")).toBe("invalid_path");
    }
  });

  it.runIf(process.platform === "win32")("rejects Windows aliases and ambiguous segments", () => {
    for (const ref of ["wiki/InDeX.md", "SCHEMA", "Purpose"]) {
      expect(service.pageWrite(...ids, ref, "invalid")).toBe("forbidden_path");
    }
    for (const ref of ["C:/drive", "notes/page:stream", "notes./hello", "notes /hello", "notes//hello"]) {
      expect(service.pageWrite(...ids, ref, "invalid")).toBe("invalid_path");
    }
  });
});
