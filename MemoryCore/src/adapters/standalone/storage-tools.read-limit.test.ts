import { describe, expect, it, vi } from "vitest";
import { StorageAdapter } from "../../core/storage/adapter.js";
import type { IStorageBackend } from "../../core/storage/types.js";
import { createStorageTools } from "./storage-tools.js";
import { WriteStaging } from "./write-staging.js";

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

  it("stages write/edit until commitAll and lets later steps read staged content", async () => {
    const files: Record<string, string> = { "scene_blocks/a.md": "old" };
    const staging = new WriteStaging();
    const tools = createStorageTools(storageWithFiles(files), "scene_blocks/", undefined, { staging }) as any;

    staging.beginStep(); // step 1
    const write = await tools.write.execute({ path: "a.md", content: "new content" });
    expect(JSON.parse(write).success).toBe(true);
    expect(files["scene_blocks/a.md"]).toBe("old");
    // Same-step reads do not see a sibling write.
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("old");

    staging.beginStep(); // step 2
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("new content");

    const edit = await tools.edit.execute({
      path: "a.md",
      edits: [{ oldText: "new", newText: "edited" }],
    });
    expect(JSON.parse(edit).success).toBe(true);
    expect(files["scene_blocks/a.md"]).toBe("old");

    staging.beginStep(); // step 3
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("edited content");

    await staging.commitAll();
    expect(files["scene_blocks/a.md"]).toBe("edited content");
  });

  it("applies a concurrent edit after a pending write while reads keep the step snapshot", async () => {
    const files = { "scene_blocks/a.md": "old" };
    const storage = storageWithFiles(files);
    const staging = new WriteStaging();
    const tools = createStorageTools(storage, "scene_blocks/", undefined, { staging }) as any;
    const original = Promise.withResolvers<string | null>();
    const readFile = vi.spyOn(storage, "readFile").mockReturnValueOnce(original.promise);

    staging.beginStep();
    const write = tools.write.execute({ path: "a.md", content: "new draft" });
    const edit = tools.edit.execute({ path: "a.md", edits: [{ oldText: "draft", newText: "scene" }] });
    original.resolve("old");
    expect(JSON.parse(await write).success).toBe(true);
    expect(JSON.parse(await edit).success).toBe(true);
    expect(readFile).toHaveBeenCalledTimes(1);
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("old");
    expect(files["scene_blocks/a.md"]).toBe("old");

    staging.beginStep();
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("new scene");
    await staging.commitAll();
    expect(files["scene_blocks/a.md"]).toBe("new scene");
  });

  it("does not leak a same-step rewrite into that step's read view", async () => {
    const files: Record<string, string> = { "scene_blocks/a.md": "old" };
    const staging = new WriteStaging();
    const tools = createStorageTools(storageWithFiles(files), "scene_blocks/", undefined, { staging }) as any;

    staging.beginStep(); // step 1
    await tools.write.execute({ path: "a.md", content: "v1" });
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("old");

    staging.beginStep(); // step 2: sees v1
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("v1");
    await tools.write.execute({ path: "a.md", content: "v2" });
    // Same-step rewrite must not be visible to a sibling read in this step.
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("v1");

    staging.beginStep(); // step 3: now v2
    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("v2");
  });

  it("rolls back to the original before a write and edit when a later commit fails", async () => {
    const files: Record<string, string> = {
      "scene_blocks/a.md": "old-a",
      "scene_blocks/b.md": "old-b",
    };
    const backend = {
      type: "local",
      getObject: async (key: string) =>
        Object.prototype.hasOwnProperty.call(files, key)
          ? { key, content: Buffer.from(files[key]!, "utf8") }
          : null,
      putObject: async (key: string, content: string | Buffer) => {
        if (key === "scene_blocks/b.md") throw new Error("simulated storage failure");
        files[key] = typeof content === "string" ? content : content.toString("utf8");
      },
    } as unknown as IStorageBackend;
    const staging = new WriteStaging();
    const tools = createStorageTools(new StorageAdapter(backend), "scene_blocks/", undefined, { staging }) as any;

    staging.beginStep();
    await tools.write.execute({ path: "a.md", content: "new-a" });
    const edit = await tools.edit.execute({ path: "a.md", edits: [{ oldText: "new", newText: "edited" }] });
    expect(JSON.parse(edit).success).toBe(true);
    await tools.write.execute({ path: "b.md", content: "new-b" });

    await expect(staging.commitAll()).rejects.toThrow("simulated storage failure");
    // commitAll restores the entry already written before the failure.
    expect(files["scene_blocks/a.md"]).toBe("old-a");
    expect(files["scene_blocks/b.md"]).toBe("old-b");
    staging.discard();
  });

  it("discards writes staged before an oversized read refusal", async () => {
    const original = "x".repeat(100);
    const files: Record<string, string> = {
      "scene_blocks/big.md": original,
      "scene_blocks/other.md": "old",
    };
    const staging = new WriteStaging();
    const tools = createStorageTools(storageWithFiles(files), "scene_blocks/", undefined, {
      readMaxBytes: 32,
      staging,
    }) as any;

    await tools.write.execute({ path: "other.md", content: "updated" });
    expect(staging.size).toBe(1);
    const read = await tools.read.execute({ path: "big.md" });
    expect(JSON.parse(read).error).toContain("too large");

    // Runner calls discard() on a refused read; nothing may have reached storage.
    staging.discard();
    await staging.commitAll();
    expect(staging.size).toBe(0);
    expect(files["scene_blocks/big.md"]).toBe(original);
    expect(files["scene_blocks/other.md"]).toBe("old");
  });

  it("discards writes staged before a per-run budget refusal", async () => {
    const files: Record<string, string> = {
      "scene_blocks/a.md": "a".repeat(12),
      "scene_blocks/b.md": "b".repeat(9),
    };
    const staging = new WriteStaging();
    const tools = createStorageTools(storageWithFiles(files), "scene_blocks/", undefined, {
      readMaxBytes: 16,
      readBudgetBytes: 20,
      staging,
    }) as any;

    await expect(tools.read.execute({ path: "a.md" })).resolves.toBe("a".repeat(12));
    await tools.write.execute({ path: "c.md", content: "updated" });
    const b = await tools.read.execute({ path: "b.md" });
    expect(JSON.parse(b).error).toContain("budget exhausted");

    staging.discard();
    await staging.commitAll();
    expect(files["scene_blocks/a.md"]).toBe("a".repeat(12));
    expect(files["scene_blocks/b.md"]).toBe("b".repeat(9));
    expect(files["scene_blocks/c.md"]).toBeUndefined();
  });

  it("rejects both mutations on a shared storage read error and reports it once", async () => {
    const backend = {
      type: "local",
      getObject: async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
      putObject: async () => {},
    } as unknown as IStorageBackend;
    const staging = new WriteStaging();
    const events: Array<[string, number]> = [];
    const tools = createStorageTools(new StorageAdapter(backend), "scene_blocks/", undefined, {
      staging,
      onReadRefused: (kind, totalBytes) => events.push([kind, totalBytes]),
    }) as any;

    const [write, edit] = await Promise.all([
      tools.write.execute({ path: "a.md", content: "x" }),
      tools.edit.execute({ path: "a.md", edits: [{ oldText: "x", newText: "y" }] }),
    ]);
    expect(JSON.parse(write).error).toContain("EACCES");
    expect(JSON.parse(edit).error).toContain("EACCES");
    expect(events).toEqual([["io-error", 0]]);
    expect(staging.size).toBe(0);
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
