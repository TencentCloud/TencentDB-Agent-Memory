import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LocalMemoryCleaner } from "./memory-cleaner.js";

const tempDirs: string[] = [];

async function makeBaseDir(): Promise<string> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-cleaner-"));
  tempDirs.push(baseDir);
  return baseDir;
}

function makeCleaner(baseDir: string, retentionDays: number) {
  const errors: string[] = [];
  const cleaner = new LocalMemoryCleaner({
    baseDir,
    retentionDays,
    cleanTime: "03:00",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message: string) => errors.push(message),
    },
  });
  return { cleaner, errors };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("LocalMemoryCleaner retention cutoff", () => {
  it("cleans with retentionDays=1 instead of failing the sanity check", async () => {
    const baseDir = await makeBaseDir();
    const conversations = path.join(baseDir, "conversations");
    await fs.mkdir(conversations);
    const expired = path.join(conversations, "2026-11-08.jsonl");
    const today = path.join(conversations, "2026-11-09.jsonl");
    await fs.writeFile(expired, "{}\n");
    await fs.writeFile(today, "{}\n");

    const { cleaner, errors } = makeCleaner(baseDir, 1);
    await cleaner.runOnce(new Date(2026, 10, 9, 12, 0, 0).getTime());

    expect(errors).toEqual([]);
    await expect(fs.access(expired)).rejects.toThrow();
    await expect(fs.access(today)).resolves.toBeUndefined();
    cleaner.destroy();
  });

  it("keeps the documented window for retentionDays=2", async () => {
    const baseDir = await makeBaseDir();
    const conversations = path.join(baseDir, "conversations");
    await fs.mkdir(conversations);
    const expired = path.join(conversations, "2026-11-07.jsonl");
    const yesterday = path.join(conversations, "2026-11-08.jsonl");
    await fs.writeFile(expired, "{}\n");
    await fs.writeFile(yesterday, "{}\n");

    const { cleaner, errors } = makeCleaner(baseDir, 2);
    await cleaner.runOnce(new Date(2026, 10, 9, 12, 0, 0).getTime());

    expect(errors).toEqual([]);
    await expect(fs.access(expired)).rejects.toThrow();
    await expect(fs.access(yesterday)).resolves.toBeUndefined();
    cleaner.destroy();
  });
});
