import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const writeFailure = vi.hoisted(() => ({ failNextWrite: false, createdModes: [] as number[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      writeFailure.createdModes.push((await handle.stat()).mode & 0o777);
      return handle;
    },
    writeFile: async (
      path: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) => {
      if (writeFailure.failNextWrite) {
        writeFailure.failNextWrite = false;
        await actual.writeFile(path, String(data).slice(0, 4), options);
        throw new Error("simulated process interruption");
      }
      return actual.writeFile(path, data, options);
    },
  };
});

import { LocalStorageBackend } from "./local-backend.js";

const roots: string[] = [];

afterEach(() => {
  writeFailure.createdModes.length = 0;
  writeFailure.failNextWrite = false;
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("LocalStorageBackend atomic replacement", () => {
  it.skipIf(process.platform === "win32")("keeps private object and sidecar modes from creation through rename", async () => {
    const root = mkdtempSync(join(tmpdir(), "tdai-local-storage-"));
    roots.push(root);
    const backend = new LocalStorageBackend(root);
    const options = { contentType: "application/json" };
    const file = join(root, "state.json");
    await backend.putObject("state.json", "old", options);
    chmodSync(file, 0o600);
    chmodSync(file + ".meta.json", 0o600);

    writeFailure.createdModes.length = 0;
    await backend.putObject("state.json", "new", options);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file + ".meta.json").mode & 0o777).toBe(0o600);
    expect(writeFailure.createdModes).toEqual([0o600, 0o600]);

    // The sidecar may have its own group permissions, even under a stricter umask.
    chmodSync(file + ".meta.json", 0o660);
    await backend.putObject("state.json", "latest", options);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file + ".meta.json").mode & 0o777).toBe(0o660);
  });

  it("replaces long object names without extending their basename", async () => {
    const root = mkdtempSync(join(tmpdir(), "tdai-local-storage-"));
    roots.push(root);
    const backend = new LocalStorageBackend(root);
    const key = "a".repeat(227) + ".md";

    await backend.putObject(key, "old");
    await backend.putObject(key, "new");
    expect((await backend.getObject(key))?.content.toString()).toBe("new");
    expect(readdirSync(root)).toEqual([key]);
  });

  it("keeps the previous object when an overwrite is interrupted", async () => {
    const root = mkdtempSync(join(tmpdir(), "tdai-local-storage-"));
    roots.push(root);
    const backend = new LocalStorageBackend(root);
    await backend.putObject("state.json", "old-valid");

    writeFailure.failNextWrite = true;
    await expect(backend.putObject("state.json", "new-value")).rejects.toThrow(
      "simulated process interruption",
    );

    const current = await backend.getObject("state.json");
    expect(current?.content.toString()).toBe("old-valid");
    expect(readdirSync(root)).toEqual(["state.json"]);

    await backend.putObject("state.json", "new-value");
    const replaced = await backend.getObject("state.json");
    expect(replaced?.content.toString()).toBe("new-value");
  });
});
