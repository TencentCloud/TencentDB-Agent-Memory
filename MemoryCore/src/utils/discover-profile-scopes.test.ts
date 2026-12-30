import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StorageAdapter } from "../core/storage/adapter.js";
import type { Logger } from "../core/types.js";
import { discoverProfileScopes } from "./profile-scope-discovery.js";

const directories: string[] = [];
const logger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function storageWithKeys(keys: readonly string[]): StorageAdapter {
  return {
    getBackend: () => ({
      listObjects: async () => ({ entries: keys.map((key) => ({ key })) }),
    }),
  } as unknown as StorageAdapter;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("discoverProfileScopes", () => {
  it("decodes valid scopes and preserves malformed % directory names", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "tdai-profile-scopes-"));
    directories.push(dataDir);
    await mkdir(join(dataDir, "profiles", "team%3At1%7Cagent%3Aa1%7Csession%3As1"), {
      recursive: true,
    });
    await mkdir(join(dataDir, "profiles", "qa%ZZ"), { recursive: true });

    await expect(discoverProfileScopes(dataDir, undefined, logger)).resolves.toEqual([
      "qa%ZZ",
      "team:t1|agent:a1|session:s1",
    ]);
  });

  it("decodes valid storage keys and preserves malformed % prefixes", async () => {
    const storage = storageWithKeys([
      "profiles/team%3At1%7Cagent%3Aa1/file.md",
      "profiles/qa%ZZ/file.md",
      "profiles/100%/file.md",
    ]);

    await expect(discoverProfileScopes("/unused", storage, logger)).resolves.toEqual([
      "100%",
      "qa%ZZ",
      "team:t1|agent:a1",
    ]);
  });
});
