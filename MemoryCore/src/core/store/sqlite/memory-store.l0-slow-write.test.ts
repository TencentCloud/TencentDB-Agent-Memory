/**
 * Regression tests for #2111 (slow/blocking L0 upsert).
 *
 * The SQLite backend runs on node:sqlite's synchronous `DatabaseSync`, so every
 * millisecond spent inside `upsertL0()` blocks the whole event loop. The
 * original implementation tokenized the message (jieba `cutForSearch`, which
 * lazily loads a native dictionary) *inside* the write transaction, so a cold
 * tokenizer held the SQLite write lock for the whole tokenization step.
 *
 * Two things are pinned here:
 *   1. tokenization happens before the transaction — the metadata row is
 *      committed even when tokenization is slow;
 *   2. any upsert above the slow threshold is reported at WARN with a phase
 *      breakdown (tokenize vs. write), so the next report of a multi-minute
 *      stall is attributable instead of invisible.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VectorStore } from "./memory-store.js";
import { _resetJiebaForTest, _setJiebaForTest } from "../tokenize.js";
import type { L0Record } from "../types.js";
import type { MemoryRecord } from "../types.js";

function makeL0(id: string): L0Record {
  return {
    id,
    sessionKey: "session-key",
    sessionId: "session-id",
    role: "user",
    messageText: "提单，严重性为一般",
    recordedAt: "2026-12-09T09:13:48.496Z",
    timestamp: 1765271628496,
  };
}

function makeL1(id: string, content = "提单，严重性为一般"): MemoryRecord {
  return {
    id,
    content,
    type: "persona",
    priority: 50,
    scene_name: "test",
    source_message_ids: [],
    metadata: {},
    timestamps: ["2026-12-09T09:13:48.496Z"],
    createdAt: "2026-12-09T09:13:48.496Z",
    updatedAt: "2026-12-09T09:13:48.496Z",
    version: 1,
    sessionKey: "session-key",
    sessionId: "session-id",
  };
}

function slowJieba(delayMs: number) {
  return {
    cutForSearch(text: string): string[] {
      const until = Date.now() + delayMs;
      while (Date.now() < until) {
        // Busy-wait: jieba is a native call, so the blocking behaviour under
        // test is exactly "the event loop is unavailable for `delayMs`".
      }
      return [text];
    },
  };
}

describe("VectorStore.upsertL0 slow-write reporting (#2111)", () => {
  let dir: string;
  let store: VectorStore;
  let logger: { debug: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "l0-slow-write-"));
    logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    store = new VectorStore(join(dir, "vectors.db"), 0, logger as never);
    store.init();
  });

  afterEach(() => {
    _resetJiebaForTest();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("warns with a tokenize/write breakdown when the upsert is slow", () => {
    _setJiebaForTest(slowJieba(1_100) as never);

    expect(store.upsertL0(makeL0("slow-1"), undefined)).toBe(true);

    const slow = logger.warn.mock.calls.map((c: unknown[]) => String(c[0])).find((m: string) => m.includes("SLOW"));
    expect(slow, "expected a [L0-upsert] SLOW warning").toBeDefined();
    expect(slow).toMatch(/total=\d+ms/);
    expect(slow).toMatch(/tokenize=\d+ms/);
    expect(slow).toMatch(/write=\d+ms/);
    // The metadata row must still be persisted — tokenization is not part of
    // the transaction any more.
    expect(store.queryL0Paginated({ limit: 10, offset: 0 }).rows).toHaveLength(1);
  });

  it("keeps the fast path at DEBUG with the elapsed time", () => {
    // Avoid the lazy native jieba dictionary load (and its first-call cost) in
    // this timing-sensitive fast-path test.
    _setJiebaForTest({ cutForSearch: (text: string) => [text] } as never);

    expect(store.upsertL0(makeL0("fast-1"), undefined)).toBe(true);

    const ok = logger.debug.mock.calls.map((c: unknown[]) => String(c[0])).find((m: string) => m.includes("OK"));
    expect(ok, "expected a [L0-upsert] OK debug line").toBeDefined();
    expect(ok).toMatch(/\(\d+ms\)$/);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("still persists the metadata row when tokenization throws", () => {
    _setJiebaForTest({
      cutForSearch(): string[] {
        throw new Error("jieba exploded");
      },
    } as never);

    expect(store.upsertL0(makeL0("tokenize-boom"), undefined)).toBe(true);
    expect(store.queryL0Paginated({ limit: 10, offset: 0 }).rows).toHaveLength(1);
    const warn = logger.warn.mock.calls.map((c: unknown[]) => String(c[0])).find((m: string) => m.includes("tokenize failed"));
    expect(warn, "expected a tokenize-failed warning").toBeDefined();
  });

  it("drops the stale FTS row when an update cannot be tokenized", () => {
    const record = makeL0("fts-1");
    expect(store.upsertL0(record, undefined)).toBe(true);
    expect(store.searchL0Fts("提单")).toHaveLength(1);

    _setJiebaForTest({
      cutForSearch(): string[] {
        throw new Error("jieba exploded");
      },
    } as never);
    expect(store.upsertL0({ ...record, messageText: "完全不同的内容" }, undefined)).toBe(true);

    // The pre-update text must not keep matching: delete runs, insert is skipped.
    expect(store.searchL0Fts("提单")).toHaveLength(0);
  });

  it("applies the same tokenize-before-transaction contract to L1 upserts", () => {
    _setJiebaForTest({
      cutForSearch(): string[] {
        throw new Error("jieba exploded");
      },
    } as never);

    expect(store.upsertL1(makeL1("l1-tokenize-boom"), undefined)).toBe(true);
    expect(store.queryL1Records({ sessionKey: "session-key" })).toHaveLength(1);
    const warn = logger.warn.mock.calls.map((c: unknown[]) => String(c[0])).find((m: string) => m.includes("[L1-upsert] tokenize failed"));
    expect(warn, "expected an L1 tokenize-failed warning").toBeDefined();
  });
});
