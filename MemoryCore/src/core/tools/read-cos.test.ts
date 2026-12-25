import { describe, expect, it, vi } from "vitest";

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

describe("executeReadCos validation", () => {
  it.each([
    "persona.md",
    "scene_blocks/work/2026Q1.md",
    "scene_blocks/v1..v2-notes.md",
    "notes/a..b.md",
  ])("reads valid relative path %j", async (path) => {
    const content = Buffer.from("hello memory", "utf-8");
    const { storage, getObject } = createMockStorage({
      key: path,
      content,
      size: content.length,
    });

    const result = await executeReadCos({ path }, storage, createMockLogger());

    expect(getObject).toHaveBeenCalledOnce();
    expect(getObject).toHaveBeenCalledWith(path);
    expect(result).toEqual({
      success: true,
      path,
      content: "hello memory",
      size: content.length,
    });
  });

  it.each([
    "",
    "   ",
    "..",
    "../secret.md",
    "scene_blocks/../../etc/passwd",
    "a/../b",
    "/etc/passwd",
    "\\\\server\\share\\a",
    "scene_blocks\\a.md",
    "..\\secret.md",
    "C:\\secret.txt",
    "C:secret.txt",
    "persona.md\0.txt",
    "scene_blocks/a\nb.md",
  ])("rejects unsafe or empty path %j without hitting storage", async (path) => {
    const { storage, getObject } = createMockStorage();

    const result = await executeReadCos({ path }, storage, createMockLogger());

    expect(result.success).toBe(false);
    expect(result.content).toBe("");
    expect(result.size).toBe(0);
    expect(result.error).toBeTruthy();
    expect(getObject).not.toHaveBeenCalled();
  });

  it.each(["gbk", "utf-8-sig", ""])(
    "rejects unsupported encoding %j before calling storage",
    async (encoding) => {
      const { storage, getObject } = createMockStorage({
        key: "persona.md",
        content: Buffer.from("hello", "utf-8"),
        size: 5,
      });

      const result = await executeReadCos(
        { path: "persona.md", encoding },
        storage,
        createMockLogger(),
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Unsupported encoding");
      expect(getObject).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["utf-8", "hello"],
    ["base64", Buffer.from("hello", "utf-8").toString("base64")],
    ["hex", Buffer.from("hello", "utf-8").toString("hex")],
  ])("supports valid encoding %j", async (encoding, expected) => {
    const buf = Buffer.from("hello", "utf-8");
    const { storage, getObject } = createMockStorage({
      key: "persona.md",
      content: buf,
      size: buf.length,
    });

    const result = await executeReadCos(
      { path: "persona.md", encoding },
      storage,
      createMockLogger(),
    );

    expect(getObject).toHaveBeenCalledOnce();
    expect(result.success).toBe(true);
    expect(result.content).toBe(expected);
  });
});
