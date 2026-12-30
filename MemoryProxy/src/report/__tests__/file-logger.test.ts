import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";

import { expect, it, onTestFinished, vi } from "vitest";

import { FileLogger } from "../file-logger.js";

it.each([
  { filename: "proxy.log", limit: 2 },
  { filename: "proxy[1]+.log", limit: 1 },
  { filename: "proxy.log", limit: 0 },
])("applies the backup limit $limit only to rotated files for $filename", async ({ filename, limit }) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "memory-proxy-log-"));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-04-03T12:34:56.789Z") });
  const oldest = `${filename}.2026-04-02_123456789`;
  const recent = `${filename}.2026-04-03_123456788`;
  const rotated = `${filename}.2026-04-03_123456789`;
  const unrelated = [
    `${filename}.1`,
    `${filename}.keep`,
    `${filename}.copy.2026-04-03_123456789`,
    `${filename}.2026-04-03_12345678`,
    `${rotated}0`,
    `${rotated}.gz`,
    "proxyXlog.2026-04-01_123456789",
  ];
  for (const name of [oldest, recent, ...unrelated]) {
    fs.writeFileSync(join(dir, name), name);
  }
  fs.writeFileSync(join(dir, filename), "full");

  // Wait for the real file descriptor to open before triggering rotation.
  const streams = vi.spyOn(fs, "createWriteStream");
  const logger = new FileLogger({ dir, filename, rotateSizeBytes: 4, rotateBackupLimit: limit });
  try {
    await once(streams.mock.results[0].value, "open");
    logger.write("INFO", "after rotation");
  } finally {
    await logger.shutdown();
  }
  await Promise.all(streams.mock.results.map(({ value }) => finished(value)));

  const kept = [rotated, recent].slice(0, limit);
  expect(fs.readdirSync(dir).sort()).toEqual([filename, ...kept, ...unrelated].sort());
  expect(fs.readFileSync(join(dir, filename), "utf8")).toContain("after rotation");
  if (limit > 0) expect(fs.readFileSync(join(dir, rotated), "utf8")).toBe("full");
});
