import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createStorageContext, ensureDirs, readRefMd, writeRefMd } from "./storage.js";

let tempRoot: string | undefined;

afterEach(async () => {
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

describe("writeRefMd", () => {
  it("keeps distinct ref files when parallel results share a timestamp", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "tdai-offload-ref-"));
    const ctx = createStorageContext(tempRoot, "agent", "session");
    await ensureDirs(ctx);

    const timestamp = "2026-03-24T03:48:51.178+08:00";
    const firstPath = await writeRefMd(ctx, timestamp, "ToolA", "first result");
    const secondPath = await writeRefMd(ctx, timestamp, "ToolB", "second result");

    expect(firstPath).not.toBe(secondPath);
    await expect(readRefMd(ctx, firstPath)).resolves.toContain("first result");
    await expect(readRefMd(ctx, secondPath)).resolves.toContain("second result");
  });
});
