import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({
  failRename: false,
  createdMode: 0,
  target: "",
  partial: '{"version":"partial"',
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      fault.createdMode = (await handle.stat()).mode & 0o777;
      return handle;
    },
    writeFile: async (
      file: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) => {
      if (fault.failRename && String(file) === fault.target) {
        await actual.writeFile(file, fault.partial, "utf8");
        throw new Error("simulated interruption before durable replacement");
      }
      return actual.writeFile(file, data, options);
    },
    rename: async (
      oldPath: Parameters<typeof actual.rename>[0],
      newPath: Parameters<typeof actual.rename>[1],
    ) => {
      if (fault.failRename) {
        throw new Error("simulated interruption before atomic rename");
      }
      return actual.rename(oldPath, newPath);
    },
  };
});

import { createStorageContext, patchMmd, readMmd, writeMmd, writeStateFile } from "../storage.js";

const tempDirs: string[] = [];

afterEach(async () => {
  fault.failRename = false;
  fault.createdMode = 0;
  fault.target = "";
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("offload atomic state writes", () => {
  it.skipIf(process.platform === "win32")("keeps private state permissions from temporary file creation through replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "offload-atomic-"));
    tempDirs.push(root);
    const ctx = createStorageContext(root, "agent-test", "session-test");
    await mkdir(dirname(ctx.stateFile), { recursive: true });
    await writeFile(ctx.stateFile, "{}");
    await chmod(ctx.stateFile, 0o600);

    await writeStateFile(ctx, { version: 2 });
    expect((await stat(ctx.stateFile)).mode & 0o777).toBe(0o600);
    expect(fault.createdMode).toBe(0o600);
    expect(JSON.parse(await readFile(ctx.stateFile, "utf8"))).toEqual({ version: 2 });

    await chmod(ctx.stateFile, 0o660);
    await writeStateFile(ctx, { version: 3 });
    expect((await stat(ctx.stateFile)).mode & 0o777).toBe(0o660);
  });

  it("writes and patches long MMD filenames without extending the basename", async () => {
    const root = await mkdtemp(join(tmpdir(), "offload-atomic-"));
    tempDirs.push(root);
    const ctx = createStorageContext(root, "agent-test", "session-test");
    const name = "a".repeat(227) + ".mmd";

    await writeMmd(ctx, name, "old\nkeep");
    expect(await patchMmd(ctx, name, [{ startLine: 1, endLine: 1, content: "new" }])).toBe(true);
    expect(await readMmd(ctx, name)).toBe("new\nkeep");
    expect(await readdir(ctx.mmdsDir)).toEqual([name]);
  });

  it("preserves the last durable state when replacement is interrupted", async () => {
    const root = await mkdtemp(join(tmpdir(), "offload-atomic-"));
    tempDirs.push(root);
    const ctx = createStorageContext(root, "agent-test", "session-test");
    const oldState = { version: "old", durable: true };
    await mkdir(dirname(ctx.stateFile), { recursive: true });
    await writeFile(ctx.stateFile, JSON.stringify(oldState), "utf8");

    fault.target = ctx.stateFile;
    fault.failRename = true;

    await expect(writeStateFile(ctx, { version: "new", durable: false }))
      .rejects.toThrow("simulated interruption");

    fault.failRename = false;
    expect(JSON.parse(await readFile(ctx.stateFile, "utf8"))).toEqual(oldState);

    const newState = { version: "new", durable: true };
    await writeStateFile(ctx, newState);
    expect(JSON.parse(await readFile(ctx.stateFile, "utf8"))).toEqual(newState);
    expect((await readdir(dirname(ctx.stateFile))).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });
});
