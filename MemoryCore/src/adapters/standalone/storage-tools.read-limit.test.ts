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
    putObject: async (key: string, content: string | Buffer) => {
      files[key] = typeof content === "string" ? content : content.toString("utf8");
    },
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

  it("refuses oversized files with an explicit error instead of a partial file", async () => {
    const big = "x".repeat(100);
    const execute = readTool(
      storageWithFiles({ "scene_blocks/big.md": big }),
      { readMaxBytes: 32 },
    );
    const result = await execute({ path: "big.md" });
    expect(result).not.toContain("x".repeat(32));
    expect(JSON.parse(result).error).toContain("too large");
  });

  it("caps multiple reads with the per-run budget", async () => {
    const execute = readTool(
      storageWithFiles({
        "scene_blocks/a.md": "a".repeat(12),
        "scene_blocks/b.md": "b".repeat(20),
        "scene_blocks/c.md": "c".repeat(12),
        "scene_blocks/d.md": "d".repeat(12),
      }),
      { readMaxBytes: 16, readBudgetBytes: 24 },
    );

    await expect(execute({ path: "a.md" })).resolves.toBe("a".repeat(12));

    // Over the per-call cap: refused, no bytes returned.
    const b = await execute({ path: "b.md" });
    expect(JSON.parse(b).error).toContain("too large");

    // Fits in the remaining 12 bytes of the 24-byte budget.
    await expect(execute({ path: "c.md" })).resolves.toBe("c".repeat(12));

    // Budget is now spent: refuse instead of returning file content.
    const d = await execute({ path: "d.md" });
    expect(JSON.parse(d).error).toContain("budget exhausted");
    expect(d).not.toContain("dddd");
  });

  it("accepts a valid scene file larger than 64 KiB with the default limit", async () => {
    const content = "a".repeat(100 * 1024);
    const execute = readTool(storageWithFiles({ "scene_blocks/big.md": content }));
    await expect(execute({ path: "big.md" })).resolves.toBe(content);
  });

  it("blocks write/edit after a refused read and keeps the original bytes", async () => {
    const original = "x".repeat(100);
    const files: Record<string, string> = { "scene_blocks/big.md": original };
    const tools = createStorageTools(storageWithFiles(files), "scene_blocks/", undefined, { readMaxBytes: 32 }) as any;

    const read = await tools.read.execute({ path: "big.md" });
    expect(JSON.parse(read).error).toContain("too large");

    const write = await tools.write.execute({ path: "big.md", content: "updated" });
    expect(JSON.parse(write).error).toMatch(/refused/i);
    expect(files["scene_blocks/big.md"]).toBe(original);

    const edit = await tools.edit.execute({ path: "big.md", edits: [{ oldText: "x", newText: "y" }] });
    expect(JSON.parse(edit).error).toMatch(/refused/i);
    expect(files["scene_blocks/big.md"]).toBe(original);
  });

  it("blocks writes after a per-run budget refusal too", async () => {
    const files: Record<string, string> = {
      "scene_blocks/a.md": "a".repeat(12),
      "scene_blocks/b.md": "b".repeat(9),
    };
    const tools = createStorageTools(storageWithFiles(files), "scene_blocks/", undefined, {
      readMaxBytes: 16,
      readBudgetBytes: 20,
    }) as any;

    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("a".repeat(12));
    const b = await tools.read.execute({ path: "b.md" });
    expect(JSON.parse(b).error).toContain("budget exhausted");

    const write = await tools.write.execute({ path: "b.md", content: "updated" });
    expect(JSON.parse(write).error).toMatch(/refused/i);
    expect(files["scene_blocks/b.md"]).toBe("b".repeat(9));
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
