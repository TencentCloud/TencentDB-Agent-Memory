import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  initIndexDb,
  listSources,
  recordSourceIngestResult,
  sha256,
  upsertSource,
  withWriteDb,
} from "./index-db.js";

it("clears ingested_at only when a same-name upload changes the content", () => {
  const wikiDir = mkdtempSync(join(tmpdir(), "wiki-source-upsert-"));
  const revision = (text: string) => ({
    filename: "intro.md",
    sha256: sha256(text),
    size: Buffer.byteLength(text),
  });
  const original = revision("Alice");
  const replacement = revision("Carol");

  try {
    initIndexDb(wikiDir);
    withWriteDb(wikiDir, (db) => {
      upsertSource(db, original);
      recordSourceIngestResult(db, { ...original, ok: true });
      const [ingested] = listSources(db);
      expect(ingested.ingested_at).toBeTypeOf("string");

      upsertSource(db, original);
      expect(listSources(db)).toEqual([ingested]);

      upsertSource(db, replacement);
      expect(listSources(db)[0]).toMatchObject({
        sha256: replacement.sha256,
        status: "uploaded",
        created_at: ingested.created_at,
        ingested_at: null,
      });
    });
  } finally {
    rmSync(wikiDir, { recursive: true, force: true });
  }
});
