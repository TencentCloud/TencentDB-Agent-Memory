import { describe, expect, it, vi } from "vitest";

import { handleReadCos } from "../../../openclaw-plugin/src/tools/read-cos.js";
import type { IStorageBackend, StorageLogger, StorageObject } from "../storage/types.js";
import { executeReadCos } from "./read-cos.js";

function createMockStorage(obj: StorageObject | null = null) {
  const getObject = vi.fn(async (_key: string) => obj);
  const storage: IStorageBackend = {
    type: "local",
    putObject: vi.fn(),
    appendObject: vi.fn(),
    getObject,
    exists: vi.fn(),
    listObjects: vi.fn(),
    deleteObject: vi.fn(),
    deleteByPrefix: vi.fn(),
  };
  return { storage, getObject };
}

function createMockLogger(): StorageLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

const VALID_PATH_CASES: Array<[string, string]> = [
  ["persona.md", "persona.md"],
  ["scene_blocks/work/2026Q1.md", "scene_blocks/work/2026Q1.md"],
  ["scene_blocks/v1..v2-notes.md", "scene_blocks/v1..v2-notes.md"],
  ["notes/a..b.md", "notes/a..b.md"],
  ["scene_blocks\\a.md", "scene_blocks/a.md"],
  ["scene_blocks\\work\\2026Q1.md", "scene_blocks/work/2026Q1.md"],
];

const INVALID_PATH_CASES = [
  "",
  "   ",
  "..",
  "../secret.md",
  "scene_blocks/../../etc/passwd",
  "a/../b",
  "/etc/passwd",
  "\\\\server\\share\\a",
  "..\\secret.md",
  "scene_blocks\\..\\..\\etc\\passwd",
  "C:\\secret.txt",
  "C:secret.txt",
  "persona.md\0.txt",
  "scene_blocks/a\nb.md",
];

describe("executeReadCos validation", () => {
  it.each(VALID_PATH_CASES)(
    "reads valid relative path %j as %j",
    async (inputPath, expectedPath) => {
      const content = Buffer.from("hello memory", "utf-8");
      const { storage, getObject } = createMockStorage({
        key: expectedPath,
        content,
        size: content.length,
      });

      const result = await executeReadCos({ path: inputPath }, storage, createMockLogger());

      expect(getObject).toHaveBeenCalledOnce();
      expect(getObject).toHaveBeenCalledWith(expectedPath);
      expect(result).toEqual({
        success: true,
        path: expectedPath,
        content: "hello memory",
        size: content.length,
      });
    },
  );

  it.each(INVALID_PATH_CASES)(
    "rejects unsafe or empty path %j without hitting storage",
    async (path) => {
      const { storage, getObject } = createMockStorage();

      const result = await executeReadCos({ path }, storage, createMockLogger());

      expect(result.success).toBe(false);
      expect(result.content).toBe("");
      expect(result.size).toBe(0);
      expect(result.error).toBeTruthy();
      expect(getObject).not.toHaveBeenCalled();
    },
  );

  it.each(["scene_blocks/a\nb.md", "persona.md\0.txt"])(
    "escapes control characters when logging rejected path %j",
    async (path) => {
      const { storage, getObject } = createMockStorage();
      const logger = createMockLogger();

      const result = await executeReadCos({ path }, storage, logger);

      expect(result.success).toBe(false);
      expect(getObject).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledOnce();
      const logged = vi.mocked(logger.warn).mock.calls[0][0];
      expect(logged).toContain(JSON.stringify(path));
      expect(logged).not.toContain("\n");
      expect(logged).not.toContain("\0");
    },
  );
});

describe("openclaw-plugin handleReadCos parity", () => {
  it.each(VALID_PATH_CASES)(
    "reads valid relative path %j as %j",
    async (inputPath, expectedPath) => {
      const read = vi.fn(async (_key: string) => "hello memory");
      const result = await handleReadCos(
        { read } as any,
        { path: inputPath },
        createMockLogger(),
      );

      expect(read).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledWith(expectedPath);
      expect(result).toEqual({
        content: [{ type: "text", text: "hello memory" }],
      });
    },
  );

  it.each(INVALID_PATH_CASES)(
    "rejects unsafe or empty path %j without calling reader",
    async (path) => {
      const read = vi.fn(async (_key: string) => "should not be called");
      const result = await handleReadCos({ read } as any, { path }, createMockLogger());

      expect(read).not.toHaveBeenCalled();
      expect(result.content[0].text).toMatch(
        path.trim().length === 0 ? /^Path cannot be empty\.$/ : /^Invalid path:/,
      );
    },
  );
});
