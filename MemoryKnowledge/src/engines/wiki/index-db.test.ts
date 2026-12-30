import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  classifySources,
  initIndexDb,
  readSourceStates,
  recordSourceIngestResult,
  sha256,
  upsertSource,
  withWriteDb,
} from "./index-db.js";

describe("Wiki source ingestion", () => {
  const filename = "个人介绍.md";
  const revision = (text: string) => ({
    filename,
    sha256: sha256(text),
    size: Buffer.byteLength(text),
  });
  const original = revision("我是小明");
  const replacement = revision("我是小黑");
  let wikiDir: string;

  beforeEach(() => {
    wikiDir = mkdtempSync(join(tmpdir(), "wiki-source-ingest-"));
    initIndexDb(wikiDir);
  });

  afterEach(() => {
    rmSync(wikiDir, { recursive: true, force: true });
  });

  function upload(source: typeof original) {
    withWriteDb(wikiDir, (db) => upsertSource(db, source));
  }

  function finishIngest(source: typeof original, ok = true) {
    withWriteDb(wikiDir, (db) => recordSourceIngestResult(db, { ...source, ok }));
  }

  it.each([true, false])(
    "keeps a same-name replacement pending when the original ingest finishes late (ok=%s, #2326)",
    (ok) => {
      upload(original);
      // The first ingest has read the original, but has not recorded its result yet.
      upload(replacement);
      const before = withWriteDb(wikiDir, readSourceStates).get(filename);
      expect(before).toEqual({ sha256: replacement.sha256, status: "uploaded" });

      finishIngest(original, ok);

      const states = withWriteDb(wikiDir, readSourceStates);
      expect.soft(states.get(filename)).toEqual(before);
      expect(classifySources([replacement], states)).toMatchObject({ toIngest: [filename], skipped: [] });
    },
  );

  it("skips a replacement only after its own ingest succeeds", () => {
    upload(original);
    finishIngest(original);
    upload(replacement);

    const pending = withWriteDb(wikiDir, readSourceStates);
    expect(classifySources([replacement], pending).toIngest).toEqual([filename]);

    finishIngest(replacement);
    const completed = withWriteDb(wikiDir, readSourceStates);
    expect(classifySources([replacement], completed).skipped).toEqual([filename]);
  });
});
