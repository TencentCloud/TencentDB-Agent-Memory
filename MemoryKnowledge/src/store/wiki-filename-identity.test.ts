import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createWikiRoutes, type WikiRouteDeps } from "../routes/wiki.js";

import {
  filenameCollisionKey,
  findDuplicateWikiFilename,
  isPortableWikiFilename,
} from "./wiki-filename-identity.js";
import { WikiService } from "./wiki-service.js";
import type { IKnowledgeStore, WikiRow } from "./types.js";

function createService(dataRoot = "D:/tmp/wiki-filename-identity-test"): WikiService {
  const row = {
    wiki_id: "wiki-test",
    service_id: "svc-test",
    team_id: "team-test",
    status: "ready",
  } as unknown as WikiRow;
  const store = {
    getWiki: () => row,
    getWikiById: () => row,
  } as unknown as IKnowledgeStore;
  return new WikiService({
    store,
    dataRoot,
    worker: async () => {},
  });
}

describe("wiki filename identity", () => {
  it("folds case and Unicode normalization", () => {
    expect(filenameCollisionKey("Café.MD")).toBe(
      filenameCollisionKey("Cafe\u0301.md"),
    );
  });

  it("folds path-equivalent names", () => {
    expect(filenameCollisionKey("./nested//Alpha.md")).toBe(
      filenameCollisionKey("nested/alpha.md"),
    );
  });

  it("finds exact duplicates", () => {
    expect(findDuplicateWikiFilename(["Notes.md", "Notes.md"])).toBe("Notes.md");
  });

  it("finds case-only duplicates", () => {
    expect(findDuplicateWikiFilename(["Alpha.md", "alpha.md"])).toBe("alpha.md");
  });

  it("finds canonically equivalent Unicode duplicates", () => {
    expect(
      findDuplicateWikiFilename(["Café.md", "Cafe\u0301.md"]),
    ).toBe("Cafe\u0301.md");
  });

  it("finds path-equivalent duplicates", () => {
    expect(
      findDuplicateWikiFilename([
        "nested/Alpha.md",
        "./nested//alpha.md",
      ]),
    ).toBe("./nested//alpha.md");
  });

  it("accepts distinct portable names", () => {
    expect(findDuplicateWikiFilename(["Alpha.md", "beta.md"])).toBeNull();
  });

  it("rejects Windows reserved device names in any path segment", () => {
    expect(isPortableWikiFilename("CON.md")).toBe(false);
    expect(isPortableWikiFilename("nested/AUX.txt")).toBe(false);
    expect(isPortableWikiFilename("nested/COM1.markdown")).toBe(false);
    expect(isPortableWikiFilename("nested/COM10.md")).toBe(true);
    expect(isPortableWikiFilename("bad:name.md")).toBe(false);
    expect(isPortableWikiFilename("trailing.md ")).toBe(false);
  });

  it("rejects duplicate raw filenames before touching the filesystem", () => {
    const service = createService();

    expect(
      service.rawWriteMany("svc-test", "team-test", "wiki-test", [
        { filename: "Alpha.md", content: "first" },
        { filename: "alpha.md", content: "second" },
      ]),
    ).toBe("duplicate_filename");
  });

  it("rejects Windows reserved raw filenames before touching the filesystem", () => {
    const service = createService();

    expect(
      service.rawWriteMany("svc-test", "team-test", "wiki-test", [
        { filename: "CON.md", content: "unsafe" },
      ]),
    ).toBe("unsafe_filename");
  });

  it("rejects raw filenames that collide after path normalization", () => {
    const service = createService();

    expect(
      service.rawWriteMany("svc-test", "team-test", "wiki-test", [
        { filename: "nested/Alpha.md", content: "first" },
        { filename: "./nested//alpha.md", content: "second" },
      ]),
    ).toBe("duplicate_filename");
  });

  it.each([".md", ".MD", ".Md", ".mD"])("rejects page refs that collide after adding %s", (ext) => {
    const service = createService();

    expect(
      service.pageWriteMany("svc-test", "team-test", "wiki-test", [
        { ref: "Guide", content: "first" },
        { ref: `guide${ext}`, content: "second" },
      ]),
    ).toBe("duplicate_filename");
  });

  it("returns HTTP 400 without changing any page when a batch aliases an existing ID", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-batch-"));
    try {
      const app = createWikiRoutes({
        wikiService: createService(root),
        publicBaseUrl: "http://wiki.test",
        wikiMgr: { sync: async () => {} } as unknown as WikiRouteDeps["wikiMgr"],
      });
      const dir = join(root, "svc-test", "team-test", "wiki-test", "wiki");
      mkdirSync(dir, { recursive: true });
      const original = join(dir, "Guide.MD");
      writeFileSync(original, "Original");
      const res = await app.request("/page/write", {
        method: "POST",
        headers: { "content-type": "application/json", "x-tdai-service-id": "svc-test" },
        body: JSON.stringify({
          team_id: "team-test",
          wiki_id: "wiki-test",
          pages: [
            { ref: "Other", content: "Unrelated" },
            { ref: "Guide", content: "Updated" },
            { ref: "wiki/guide.MD", content: "Overwritten" },
          ],
        }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).message).toContain("duplicate filename");
      expect(readdirSync(dir)).toEqual(["Guide.MD"]);
      expect(readFileSync(original, "utf8")).toBe("Original");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects Windows reserved page refs", () => {
    const service = createService();

    expect(
      service.pageWriteMany("svc-test", "team-test", "wiki-test", [
        { ref: "nested/NUL", content: "unsafe" },
      ]),
    ).toBe("unsafe_filename");
  });

  it("rejects page refs that collide after removing dot segments", () => {
    const service = createService();

    expect(
      service.pageWriteMany("svc-test", "team-test", "wiki-test", [
        { ref: "nested/Guide", content: "first" },
        { ref: "./nested//guide.md", content: "second" },
      ]),
    ).toBe("duplicate_filename");
  });
});
