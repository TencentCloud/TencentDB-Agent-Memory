import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isForbiddenPageRef, isValidPageRef, WikiService, type WikiServiceOptions } from "./wiki-service.js";

// Exercise the conversion of the absolute paths returned by the cascade.
vi.mock("../engines/wiki/ingest-v2/cascade.js", () => ({
  cascadeDeleteWikiPagesWithRefs: async (_root: string, paths: string[]) => ({
    deletedPaths: paths,
    rewrittenFiles: [],
  }),
}));

describe("page reference rules", () => {
  it("checks each Windows device name, including nested paths and extensions", () => {
    const devices = ["CON", "prn", "AuX", "nul"];
    for (const digit of "123456789¹²³") devices.push("Com" + digit, "lPt" + digit);
    for (const name of devices) {
      for (const ref of [name, "notes/" + name + ".md", "wiki/" + name + ".txt.md/child"]) {
        expect(isValidPageRef(ref, "\\"), ref).toBe(false);
        expect(isValidPageRef(ref, "/"), ref).toBe(true);
      }
    }
  });

  it("applies Windows aliases and path restrictions independently of the host", () => {
    for (const ref of ["C:/drive", "notes/page:stream", "notes./hello", "notes /hello", "notes//hello", "nul .txt"]) {
      expect(isValidPageRef(ref, "\\"), ref).toBe(false);
      expect(isValidPageRef(ref, "/"), ref).toBe(true);
    }
    for (const ref of ["wiki/InDeX.MD", "SCHEMA", "Purpose"]) {
      expect(isForbiddenPageRef(ref, "\\")).toBe(true);
      expect(isForbiddenPageRef(ref, "/")).toBe(false);
    }
  });

  it.each(["/", "\\"] as const)("checks whole path segments for %s", separator => {
    for (const ref of ["", "/root", "notes\\hello", "wiki/../page", "notes/./hello", "bad\0id"]) {
      expect(isValidPageRef(ref, separator), ref).toBe(false);
    }
    for (const ref of ["notes/a..b.md", "console", "COM10", "LPT12", "auxiliary", "notes/file.nul"]) {
      expect(isValidPageRef(ref, separator), ref).toBe(true);
    }
  });
});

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

  it("allows consecutive dots within a page name", async () => {
    expect(service.pageWrite(...ids, "notes/a..b", "hello")).toMatchObject({ ref: "notes/a..b" });
    expect(service.pageRead(...ids, "notes/a..b.md")).toContain("hello");
    expect(await service.pageRm(...ids, ["notes/a..b"])).toMatchObject({ deleted_pages: ["notes/a..b"] });
  });

  it("rejects invalid refs consistently when writing, reading and deleting", async () => {
    // A traversal to an existing page must fail before normalization.
    service.pageWrite(...ids, "hello", "original");
    expect(service.pageRead(...ids, "hello")).toContain("original");
    const invalid = ["../outside", "/outside", "notes\\hello", "wiki/notes/../hello"];
    if (sep === "\\") invalid.push("notes/NuL.md", "aux/child", "notes//hello", "notes/page:stream");
    for (const ref of invalid) {
      expect(service.pageWrite(...ids, ref, "invalid")).toBe("invalid_path");
      expect(service.pageRead(...ids, ref)).toBeNull();
      expect(service.pageReadMany(...ids, [ref])).toBe("invalid_path");
      expect(await service.pageRm(...ids, [ref])).toBe("invalid_path");
    }
  });

  it("protects structural pages against writes and deletes", async () => {
    const ref = sep === "\\" ? "wiki/InDeX.MD" : "wiki/index.md";
    expect(service.pageWrite(...ids, ref, "invalid")).toBe("forbidden_path");
    expect(await service.pageRm(...ids, [ref])).toBe("forbidden_path");
  });
});
