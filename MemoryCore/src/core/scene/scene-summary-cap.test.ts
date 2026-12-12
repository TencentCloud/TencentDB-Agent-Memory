import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { codePointLength, SCENE_SUMMARY_MAX_CODE_POINTS } from "../profile/profile-length.js";
import { buildProfileStableId, DEFAULT_PROFILE_SCOPE } from "../profile/profile-scope.js";
import { listLocalProfiles } from "../profile/profile-sync.js";
import { ProfileRowStorageBackend } from "../storage/profile-row-backend.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { StorageAdapter } from "../storage/adapter.js";
import type { IStorageBackend, ListEntry } from "../storage/types.js";
import type { ProfileFilter, ProfileRecord, ProfileRowCapableStore } from "../store/types.js";
import { deriveSceneIndexFromProfiles } from "./scene-derive.js";
import { SceneExtractor } from "./scene-extractor.js";
import { parseSceneBlock } from "./scene-format.js";
import { readSceneIndex, syncSceneIndex, writeSceneIndex } from "./scene-index.js";

function buildFakeRowStore(initialRows: ProfileRecord[]): ProfileRowCapableStore {
  const rows = new Map<string, ProfileRecord>(initialRows.map((r) => [r.id, r]));
  return {
    async queryProfiles(filter: ProfileFilter): Promise<ProfileRecord[]> {
      return [...rows.values()].filter((r) => {
        if (filter.type && r.type !== filter.type) return false;
        if (filter.pathPrefix && !r.filename.startsWith(filter.pathPrefix)) return false;
        return true;
      });
    },
    async queryProfilesByIds(ids: string[]): Promise<ProfileRecord[]> {
      return ids.map((id) => rows.get(id)).filter((r): r is ProfileRecord => Boolean(r));
    },
    async syncProfiles(records: ProfileRecord[]) {
      for (const rec of records) {
        rows.set(rec.id, { ...rec } as ProfileRecord);
      }
      return { synced: records.length };
    },
    async deleteProfiles(ids: string[]): Promise<number> {
      let count = 0;
      for (const id of ids) {
        if (rows.delete(id)) count++;
      }
      return count;
    },
    async countProfiles(): Promise<number> {
      return rows.size;
    },
  } as unknown as ProfileRowCapableStore;
}

describe("L2 scene summary length cap across extractor, sidecar, and RowFS (#2085)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l2-cap-"));
    await fs.mkdir(path.join(tmpDir, "scene_blocks"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, ".metadata"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("clamps summary-only updates even without valid event timestamps, preserving body, unknown META, last_event_time, and CRLF", async () => {
    const initialBody = "## 核心特征\r\n用户偏好严格的单测覆盖。\r\n";
    const initialRaw = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-01T00:00:00.000Z",
      "custom_flag: preserve_me",
      "summary: Short initial summary",
      "heat: 3",
      "last_event_time: 2026-12-05T10:00:00.000Z",
      "-----META-END-----",
      "",
      initialBody,
    ].join("\r\n");

    const sceneFile = path.join(tmpDir, "scene_blocks", "testing.md");
    await fs.writeFile(sceneFile, initialRaw, "utf-8");
    await syncSceneIndex(tmpDir);

    const bloatedSummary = "超长摘要内容测试，模型忽略三十到四十词约束直接塞入近四百字场景概述，".repeat(12); // > 400 code points
    const runSpy = vi.fn(async () => {
      // LLM updates ONLY summary + renamed new file; body of testing.md is unchanged!
      const updatedRaw = initialRaw.replace("summary: Short initial summary", `summary: ${bloatedSummary}`);
      await fs.writeFile(sceneFile, updatedRaw, "utf-8");

      const unnormalizedName = path.join(tmpDir, "scene_blocks", "New Topic Scene.md");
      await fs.writeFile(
        unnormalizedName,
        [
          "-----META-START-----",
          "created: 2026-12-06T00:00:00.000Z",
          "updated: 2026-12-06T00:00:00.000Z",
          `summary: ${bloatedSummary}`,
          "heat: 1",
          "-----META-END-----",
          "",
          "## 新场景正文\n有效内容。",
        ].join("\n"),
        "utf-8",
      );
      return "done";
    });

    const extractor = new SceneExtractor({
      dataDir: tmpDir,
      config: {},
      llmRunner: { run: runSpy },
    });

    // Empty created_at/event_time exercises the !batchMaxEventTime path
    const res = await extractor.extract([{ content: "memory item", created_at: "" }]);
    expect(res.success).toBe(true);

    const persistedTesting = await fs.readFile(sceneFile, "utf-8");
    const parsedTesting = parseSceneBlock(persistedTesting, "testing.md");
    expect(codePointLength(parsedTesting.meta.summary)).toBeLessThanOrEqual(SCENE_SUMMARY_MAX_CODE_POINTS);
    // Body, last_event_time, unknown META field, and CRLF preserved
    expect(parsedTesting.meta.last_event_time).toBe("2026-12-05T10:00:00.000Z");
    expect(persistedTesting).toContain("\r\ncustom_flag: preserve_me\r\n");
    expect(persistedTesting.endsWith(`\r\n\r\n${initialBody}`)).toBe(true);

    // Renamed file ("New Topic Scene.md" -> "New-Topic-Scene.md") also clamped on disk and in index
    const index = await readSceneIndex(tmpDir);
    expect(index.length).toBe(2);
    for (const entry of index) {
      expect(codePointLength(entry.summary)).toBeLessThanOrEqual(SCENE_SUMMARY_MAX_CODE_POINTS);
    }
  });

  it("advances last_event_time AND clamps multiline summary without losing unknown META keys or CRLF when batch has valid event_time", async () => {
    const initialRaw = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-01T00:00:00.000Z",
      "summary: Short initial summary",
      "heat:7",
      "custom_flag: preserve_me",
      "last_event_time: 2026-12-02T00:00:00.000Z",
      "-----META-END-----",
      "",
      "## 核心特征\r\n旧正文。\r\n",
    ].join("\r\n");

    const sceneFile = path.join(tmpDir, "scene_blocks", "workflow.md");
    await fs.writeFile(sceneFile, initialRaw, "utf-8");
    await syncSceneIndex(tmpDir);

    const multilineBloated = `第一行摘要描述\r\n  第二行溢出摘要内容${"补充细节说明，".repeat(35)}`;
    const runSpy = vi.fn(async () => {
      const modified = [
        "-----META-START-----",
        "created: 2026-12-01T00:00:00.000Z",
        "updated: 2026-12-06T15:00:00.000Z",
        `summary: ${multilineBloated}`,
        "heat:8",
        "custom_flag: preserve_me",
        "last_event_time: 2026-12-02T00:00:00.000Z",
        "-----META-END-----",
        "",
        "## 核心特征\r\n更新后的新正文内容。\r\n",
      ].join("\r\n");
      await fs.writeFile(sceneFile, modified, "utf-8");
      return "done";
    });

    const extractor = new SceneExtractor({
      dataDir: tmpDir,
      config: {},
      llmRunner: { run: runSpy },
    });

    const res = await extractor.extract([
      {
        content: "updated workflow preference",
        created_at: "2026-12-06T15:00:00.000Z",
        event_time: "2026-12-06T15:00:00.000Z",
      },
    ]);
    expect(res.success).toBe(true);

    const persisted = await fs.readFile(sceneFile, "utf-8");
    const parsed = parseSceneBlock(persisted, "workflow.md");
    expect(parsed.meta.last_event_time).toBe("2026-12-06T15:00:00.000Z");
    expect(parsed.meta.heat).toBe(8);
    expect(codePointLength(parsed.meta.summary)).toBeLessThanOrEqual(SCENE_SUMMARY_MAX_CODE_POINTS);
    expect(parsed.meta.summary.startsWith("第一行摘要描述 第二行溢出摘要内容")).toBe(true);
    expect(persisted).toContain("\r\nheat:8\r\ncustom_flag: preserve_me\r\n");
    expect(persisted.endsWith("\r\n\r\n## 核心特征\r\n更新后的新正文内容。\r\n")).toBe(true);
  });

  it("remaps pre-extract snapshots across filename normalization so untouched legacy files are not restamped or mutated", async () => {
    const legacyUntouchedRaw = [
      "-----META-START-----",
      "created: 2026-11-01T00:00:00.000Z",
      "updated: 2026-11-02T00:00:00.000Z",
      "summary: Concise historical summary",
      "heat: 4",
      "custom_legacy: untouched_value",
      "last_event_time: 2026-11-02T00:00:00.000Z",
      "-----META-END-----",
      "",
      "## 历史场景\n完全未被本轮 LLM 触碰的正文。",
    ].join("\n");
    const expectedMd5 = createHash("md5").update(legacyUntouchedRaw).digest("hex");

    await fs.writeFile(path.join(tmpDir, "scene_blocks", "Legacy Spaced.md"), legacyUntouchedRaw, "utf-8");
    await writeSceneIndex(tmpDir, [
      {
        filename: "Legacy Spaced.md",
        summary: "Concise historical summary",
        heat: 4,
        created: "2026-11-01T00:00:00.000Z",
        updated: "2026-11-02T00:00:00.000Z",
      },
    ]);

    const runSpy = vi.fn(async () => {
      // LLM creates only `fresh.md` and never touches `Legacy Spaced.md`
      await fs.writeFile(
        path.join(tmpDir, "scene_blocks", "fresh.md"),
        [
          "-----META-START-----",
          "created: 2026-12-06T18:00:00.000Z",
          "updated: 2026-12-06T18:00:00.000Z",
          "summary: Fresh scene summary",
          "heat: 1",
          "-----META-END-----",
          "",
          "## 新建场景\n新增内容。",
        ].join("\n"),
        "utf-8",
      );
      return "done";
    });

    const extractor = new SceneExtractor({
      dataDir: tmpDir,
      config: {},
      llmRunner: { run: runSpy },
    });

    const res = await extractor.extract([
      {
        content: "brand new topic",
        created_at: "2026-12-06T18:00:00.000Z",
        event_time: "2026-12-06T18:00:00.000Z",
      },
    ]);
    expect(res.success).toBe(true);

    // `Legacy Spaced.md` was renamed to `Legacy-Spaced.md`, with byte-for-byte identical content & original last_event_time
    const renamedRaw = await fs.readFile(path.join(tmpDir, "scene_blocks", "Legacy-Spaced.md"), "utf-8");
    expect(renamedRaw).toBe(legacyUntouchedRaw);
    expect(createHash("md5").update(renamedRaw).digest("hex")).toBe(expectedMd5);
    expect(parseSceneBlock(renamedRaw, "Legacy-Spaced.md").meta.last_event_time).toBe(
      "2026-11-02T00:00:00.000Z",
    );
  });

  it("synthesizes META with last_event_time when LLM creates a pure-Markdown scene without META header, preserving empty fields and leading blank lines", async () => {
    const bareBody = "\n\n## 纯正文新场景\n只有 Markdown 正文，没有 META 区块。\n";
    const runSpy = vi.fn(async () => {
      await fs.writeFile(path.join(tmpDir, "scene_blocks", "bare-body.md"), bareBody, "utf-8");
      return "done";
    });

    const extractor = new SceneExtractor({
      dataDir: tmpDir,
      config: {},
      llmRunner: { run: runSpy },
    });

    const res = await extractor.extract([
      {
        content: "new bare scene memory",
        created_at: "2026-12-06T19:00:00.000Z",
        event_time: "2026-12-06T19:00:00.000Z",
      },
    ]);
    expect(res.success).toBe(true);

    const persisted = await fs.readFile(path.join(tmpDir, "scene_blocks", "bare-body.md"), "utf-8");
    const parsed = parseSceneBlock(persisted, "bare-body.md");
    expect(parsed.meta.created).toBe("");
    expect(parsed.meta.updated).toBe("");
    expect(parsed.meta.summary).toBe("");
    expect(parsed.meta.heat).toBe(0);
    expect(parsed.meta.last_event_time).toBe("2026-12-06T19:00:00.000Z");
    expect(parsed.content).toBe("## 纯正文新场景\n只有 Markdown 正文，没有 META 区块。");
    expect(
      persisted.slice(persisted.indexOf("-----META-END-----") + "-----META-END-----".length),
    ).toBe(`\n\n${bareBody}`);

    const idx = await readSceneIndex(tmpDir);
    expect(idx[0]?.summary).toBe("");
  });

  it("clamps oversized summary in nested subdirectory scene (work/q1.md) without touching same-named top-level q1.md across storage and local FS", async () => {
    const topRaw = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-01T00:00:00.000Z",
      "summary: Top-level Q1 short summary",
      "heat: 5",
      "-----META-END-----",
      "",
      "## Top-level Q1",
    ].join("\n");
    const nestedUnclamped = [
      "-----META-START-----",
      "created: 2026-12-06T00:00:00.000Z",
      "updated: 2026-12-06T00:00:00.000Z",
      `summary: ${"子目录场景摘要超长测试文本，用于验证递归枚举与完整相对路径写回，".repeat(12)}`,
      "heat: 2",
      "-----META-END-----",
      "",
      "## Nested Work Q1",
    ].join("\n");

    // 1. StorageAdapter + LocalStorageBackend forced to 1-key pages (verifying recursive + nextMarker pagination)
    const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l2-nested-storage-"));
    try {
      const localBackend = new LocalStorageBackend(storageRoot);
      const origListObjects = localBackend.listObjects.bind(localBackend);
      vi.spyOn(localBackend, "listObjects").mockImplementation((prefix, opts) =>
        origListObjects(prefix, { ...opts, maxKeys: 1 }),
      );
      // Hide the single-pass fast path so this test keeps exercising recursive
      // + nextMarker pagination instead of silently taking listAllObjects().
      Object.defineProperty(localBackend, "listAllObjects", { value: undefined, configurable: true });
      const storage = new StorageAdapter(localBackend);
      await storage.writeFile("scene_blocks/a-first.md", topRaw.replace("Top-level Q1", "Page 1 scene"));
      await storage.writeFile("scene_blocks/q1.md", topRaw);
      await syncSceneIndex(storageRoot, storage);

      let failNestedOnce = false;
      const origWriteFile = storage.writeFile.bind(storage);
      vi.spyOn(storage, "writeFile").mockImplementation(async (key, content, opts) => {
        if (failNestedOnce && key === "scene_blocks/work/q1.md") {
          throw new Error("nested write transient failure");
        }
        return origWriteFile(key, content, opts);
      });

      let attempt = 0;
      const extractor = new SceneExtractor({
        dataDir: storageRoot,
        config: {},
        storage,
        llmRunner: {
          run: vi.fn(async () => {
            attempt++;
            if (attempt === 1) {
              // `scene_blocks/work/q1.md` sorts onto page 3 (after `a-first.md` and `q1.md`)
              await origWriteFile("scene_blocks/work/q1.md", nestedUnclamped);
              failNestedOnce = true;
            }
            return "done";
          }),
        },
      });

      const res1 = await extractor.extract([{ content: "nested mem", created_at: "" }]);
      expect(res1.success).toBe(false);

      failNestedOnce = false;
      const res2 = await extractor.extract([{ content: "nested mem", created_at: "" }]);
      expect(res2.success).toBe(true);

      // Top-level q1.md untouched byte-for-byte; nested work/q1.md on page 3 clamped & indexed
      expect(await storage.readFile("scene_blocks/q1.md")).toBe(topRaw);
      const nestedAfter = await storage.readFile("scene_blocks/work/q1.md");
      expect(nestedAfter).not.toBeNull();
      expect(codePointLength(parseSceneBlock(nestedAfter!, "work/q1.md").meta.summary)).toBeLessThanOrEqual(
        SCENE_SUMMARY_MAX_CODE_POINTS,
      );
      const idx = await readSceneIndex(storageRoot, storage);
      expect(idx).toHaveLength(3);
      expect(idx.find((e) => e.filename === "q1.md")?.summary).toBe("Top-level Q1 short summary");
      expect(codePointLength(idx.find((e) => e.filename === "work/q1.md")!.summary)).toBeLessThanOrEqual(
        SCENE_SUMMARY_MAX_CODE_POINTS,
      );
    } finally {
      await fs.rm(storageRoot, { recursive: true, force: true });
    }

    // 2. Local filesystem mode (`!this.storage`) including index verification
    await fs.writeFile(path.join(tmpDir, "scene_blocks", "q1.md"), topRaw, "utf-8");
    await syncSceneIndex(tmpDir);
    const fsExtractor = new SceneExtractor({
      dataDir: tmpDir,
      config: {},
      llmRunner: {
        run: vi.fn(async () => {
          await fs.mkdir(path.join(tmpDir, "scene_blocks", "work"), { recursive: true });
          await fs.writeFile(path.join(tmpDir, "scene_blocks", "work", "q1.md"), nestedUnclamped, "utf-8");
          return "done";
        }),
      },
    });
    const fsRes = await fsExtractor.extract([{ content: "nested fs mem", created_at: "" }]);
    expect(fsRes.success).toBe(true);
    expect(await fs.readFile(path.join(tmpDir, "scene_blocks", "q1.md"), "utf-8")).toBe(topRaw);
    const fsNestedAfter = await fs.readFile(path.join(tmpDir, "scene_blocks", "work", "q1.md"), "utf-8");
    expect(codePointLength(parseSceneBlock(fsNestedAfter, "work/q1.md").meta.summary)).toBeLessThanOrEqual(
      SCENE_SUMMARY_MAX_CODE_POINTS,
    );
    const fsIdx = await readSceneIndex(tmpDir);
    expect(fsIdx.find((e) => e.filename === "q1.md")?.summary).toBe("Top-level Q1 short summary");
    expect(codePointLength(fsIdx.find((e) => e.filename === "work/q1.md")!.summary)).toBeLessThanOrEqual(
      SCENE_SUMMARY_MAX_CODE_POINTS,
    );
  });

  it("clamps leftover oversized summary on retry even when pre-existing indexed scene fails write-back and retry LLM makes no further edits", async () => {
    const files = new Map<string, Buffer>();
    let failOnNormalizedSceneWrite = false;

    const fakeBackend: IStorageBackend = {
      type: "cos",
      async putObject(key: string, content: string | Buffer): Promise<void> {
        if (failOnNormalizedSceneWrite && key === "scene_blocks/topic.md") {
          throw new Error("simulated COS write failure");
        }
        files.set(key, Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8"));
      },
      async appendObject(key: string, content: string | Buffer): Promise<void> {
        const prev = files.get(key) ?? Buffer.alloc(0);
        const next = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8");
        files.set(key, Buffer.concat([prev, next]));
      },
      async getObject(key: string) {
        const buf = files.get(key);
        return buf ? { key, content: buf, size: buf.length, lastModified: new Date() } : null;
      },
      async exists(key: string): Promise<boolean> {
        return files.has(key);
      },
      async listObjects(prefix: string) {
        const entries: ListEntry[] = [];
        for (const [key, buf] of files) {
          if (key.startsWith(prefix)) {
            entries.push({ key, size: buf.length, lastModified: new Date(), isDirectory: false });
          }
        }
        return { entries };
      },
      async deleteObject(key: string): Promise<void> {
        files.delete(key);
      },
      async deleteByPrefix(prefix: string): Promise<number> {
        let deleted = 0;
        for (const key of [...files.keys()]) {
          if (key.startsWith(prefix)) {
            files.delete(key);
            deleted++;
          }
        }
        return deleted;
      },
    };
    const storage = new StorageAdapter(fakeBackend);

    // Seed an already-indexed scene before Run #1
    const initialRaw = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-01T00:00:00.000Z",
      "summary: Short initial summary",
      "heat: 2",
      "-----META-END-----",
      "",
      "## 正文\n初始内容。",
    ].join("\n");
    await storage.writeFile("scene_blocks/topic.md", initialRaw);
    await syncSceneIndex(tmpDir, storage);

    const unclampedRaw = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-06T00:00:00.000Z",
      `summary: ${"超长摘要写回失败回退测试，".repeat(25)}`,
      "heat: 3",
      "-----META-END-----",
      "",
      "## 正文\n更新后存储写回异常测试。",
    ].join("\n");

    let attempt = 0;
    const runSpy = vi.fn(async () => {
      attempt++;
      if (attempt === 1) {
        // Attempt 1: LLM writes unclamped 325-char summary, then COS fails on cap write-back
        await storage.writeFile("scene_blocks/topic.md", unclampedRaw);
        failOnNormalizedSceneWrite = true;
      }
      // Attempt 2: Retry runner sees facts already in topic.md and makes zero edits
      return "done";
    });

    const extractor = new SceneExtractor({
      dataDir: tmpDir,
      config: {},
      storage,
      llmRunner: { run: runSpy },
    });

    // Attempt 1 fails and refuses to sync index or advance checkpoint
    const res1 = await extractor.extract([{ content: "mem", created_at: "" }]);
    expect(res1.success).toBe(false);
    expect(res1.memoriesProcessed).toBe(0);
    expect(res1.error).toContain("simulated COS write failure");
    expect((await readSceneIndex(tmpDir, storage))[0]!.summary).toBe("Short initial summary");

    // Storage recovers; retry of the same batch clamps the leftover oversized summary on disk & index
    failOnNormalizedSceneWrite = false;
    const res2 = await extractor.extract([{ content: "mem", created_at: "" }]);
    expect(res2.success).toBe(true);
    expect(res2.memoriesProcessed).toBe(1);

    const finalRaw = await storage.readFile("scene_blocks/topic.md");
    expect(finalRaw).not.toBeNull();
    const finalSummary = parseSceneBlock(finalRaw!, "topic.md").meta.summary;
    expect(codePointLength(finalSummary)).toBeLessThanOrEqual(SCENE_SUMMARY_MAX_CODE_POINTS);
    expect((await readSceneIndex(tmpDir, storage))[0]!.summary).toBe(finalSummary);
  });

  it("produces identical 200-code-point summaries across legacy sidecar JSON, rebuilt file index, and RowFS projection while preserving raw MD5", async () => {
    const summary392 = "用于验证三百九十二字历史超长场景摘要在三种索引投影入口输出完全一致的测试文本🔥".repeat(10).slice(0, 392);
    expect(codePointLength(summary392)).toBeGreaterThan(200);

    const rawScene = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-02T00:00:00.000Z",
      `summary: ${summary392}`,
      "heat: 10",
      "-----META-END-----",
      "",
      "## 历史完整正文\n保留原始字节用于 MD5 校验。",
    ].join("\n");
    const expectedRawMd5 = createHash("md5").update(rawScene).digest("hex");

    // 1. Legacy sidecar `.metadata/scene_index.json` read directly without rebuild
    await fs.writeFile(
      path.join(tmpDir, ".metadata", "scene_index.json"),
      JSON.stringify([
        {
          filename: "legacy.md",
          summary: summary392,
          heat: 10,
          created: "2026-12-01T00:00:00.000Z",
          updated: "2026-12-02T00:00:00.000Z",
        },
      ]),
      "utf-8",
    );
    const fromLegacyJson = await readSceneIndex(tmpDir);

    // 2. File-backed `syncSceneIndex` scanning raw historical `scene_blocks/legacy.md`
    await fs.writeFile(path.join(tmpDir, "scene_blocks", "legacy.md"), rawScene, "utf-8");
    const localProfiles = await listLocalProfiles(tmpDir);
    expect(localProfiles.find((p) => p.filename === "legacy.md")?.contentMd5).toBe(expectedRawMd5);
    const fromSyncedFiles = await syncSceneIndex(tmpDir);

    // 3. RowFS live projection (`deriveSceneIndexFromProfiles` + `ProfileRowStorageBackend`)
    const rowStore = buildFakeRowStore([
      {
        id: buildProfileStableId(DEFAULT_PROFILE_SCOPE, "l2", "legacy.md"),
        type: "l2",
        filename: "legacy.md",
        content: rawScene,
        contentMd5: expectedRawMd5,
        version: 1,
        createdAtMs: 1000,
        updatedAtMs: 2000,
      },
      {
        id: buildProfileStableId(DEFAULT_PROFILE_SCOPE, "l3", "persona.md"),
        type: "l3",
        filename: "persona.md",
        content: "# User Narrative Profile\n\nConcise profile.",
        contentMd5: createHash("md5").update("# User Narrative Profile\n\nConcise profile.").digest("hex"),
        version: 1,
        createdAtMs: 1000,
        updatedAtMs: 2000,
      },
    ]);
    const fromRowDerive = await deriveSceneIndexFromProfiles(rowStore);

    const rowBackend = new ProfileRowStorageBackend({
      store: rowStore,
      navigation: { readTool: "tdai_read_file" },
    });
    const rowAdapter = new StorageAdapter(rowBackend);
    const fromRowAdapter = await readSceneIndex(tmpDir, rowAdapter);

    // Full-text raw scene read via RowFS remains completely untouched
    expect(await rowAdapter.readFile("scene_blocks/legacy.md")).toBe(rawScene);

    expect(codePointLength(fromLegacyJson[0]!.summary)).toBeLessThanOrEqual(200);
    expect(fromSyncedFiles[0]!.summary).toBe(fromLegacyJson[0]!.summary);
    expect(fromRowDerive[0]!.summary).toBe(fromLegacyJson[0]!.summary);
    expect(fromRowAdapter[0]!.summary).toBe(fromLegacyJson[0]!.summary);
  });
});
