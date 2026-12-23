import { describe, expect, it } from "vitest";
import { StorageAdapter } from "../../core/storage/adapter.js";
import type { IStorageBackend } from "../../core/storage/types.js";
import { createStorageTools } from "./storage-tools.js";

function storageWithFiles(files: Record<string, string>): StorageAdapter {
  const backend = {
    type: "local",
    getObject: async (key: string) =>
      Object.prototype.hasOwnProperty.call(files, key)
        ? { key, content: Buffer.from(files[key]!, "utf8") }
        : null,
  } as unknown as IStorageBackend;
  return new StorageAdapter(backend);
}

function readTool(storage: StorageAdapter, options?: Parameters<typeof createStorageTools>[3]) {
  const tools = createStorageTools(storage, "scene_blocks/", undefined, options);
  return (tools.read as unknown as { execute: (args: { path: string }) => Promise<string> }).execute;
}

describe("storage read tool size cap", () => {
  it("returns small files verbatim", async () => {
    const execute = readTool(storageWithFiles({ "scene_blocks/a.md": "small scene" }));
    await expect(execute({ path: "a.md" })).resolves.toBe("small scene");
  });

  it("truncates oversized files instead of returning them verbatim", async () => {
    const big = "x".repeat(100);
    const execute = readTool(
      storageWithFiles({ "scene_blocks/big.md": big }),
      { readMaxBytes: 32 },
    );
    const result = await execute({ path: "big.md" });
    expect(result).toBe(`${"x".repeat(32)}\n…[truncated, 100 bytes total]`);
    expect(Buffer.byteLength(result.replace(/\n…\[.*$/, ""), "utf8")).toBeLessThanOrEqual(32);
  });

  it("caps multiple reads with the per-run budget", async () => {
    const execute = readTool(
      storageWithFiles({
        "scene_blocks/a.md": "a".repeat(20),
        "scene_blocks/b.md": "b".repeat(20),
        "scene_blocks/c.md": "c".repeat(20),
      }),
      { readMaxBytes: 16, readBudgetBytes: 32 },
    );

    // First two reads fit exactly inside the 32-byte budget.
    await expect(execute({ path: "a.md" })).resolves.toBe("a".repeat(16) + "\n…[truncated, 20 bytes total]");
    await expect(execute({ path: "b.md" })).resolves.toBe("b".repeat(16) + "\n…[truncated, 20 bytes total]");

    // Third read gets no file content once the budget is spent.
    const third = await execute({ path: "c.md" });
    expect(third).toContain("read budget exhausted");
    expect(third).not.toContain("cccc");
  });

  it("leaves not-found and sandbox errors unchanged", async () => {
    const execute = readTool(storageWithFiles({}), { readMaxBytes: 8 });
    await expect(execute({ path: "missing.md" })).resolves.toBe(
      JSON.stringify({ error: "File not found: missing.md" }),
    );
    await expect(execute({ path: "../secret.md" })).resolves.toBe(
      JSON.stringify({ error: 'Path "../secret.md" escapes workspace boundary.' }),
    );
  });
});
