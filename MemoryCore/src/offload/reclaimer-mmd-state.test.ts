import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { reclaimOffloadData } from "./reclaimer.js";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

let tempRoot: string | undefined;

async function createOldMmds(count: number): Promise<{ agentDir: string; mmdsDir: string; names: string[] }> {
  tempRoot = await mkdtemp(join(tmpdir(), "tdai-reclaimer-mmd-"));
  const agentDir = join(tempRoot, "agent");
  const mmdsDir = join(agentDir, "mmds");
  await mkdir(mmdsDir, { recursive: true });

  const names: string[] = [];
  const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  for (let i = 0; i < count; i++) {
    const name = `mth_${String(i).padStart(3, "0")}.mmd`;
    const filePath = join(mmdsDir, name);
    await writeFile(filePath, "flowchart TD\n", "utf-8");
    await utimes(filePath, oldTime, oldTime);
    names.push(name);
  }
  return { agentDir, mmdsDir, names };
}

afterEach(async () => {
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

describe("reclaimOffloadData active MMD protection", () => {
  it("skips MMD pruning when state.json is missing", async () => {
    const { mmdsDir } = await createOldMmds(17);

    const stats = await reclaimOffloadData(tempRoot!, { retentionDays: 3, logMaxSizeMb: 0 }, logger);

    expect(stats.deletedMmds).toBe(0);
    expect(await readdir(mmdsDir)).toHaveLength(17);
  });

  it("skips MMD pruning when state.json is corrupt", async () => {
    const { agentDir, mmdsDir } = await createOldMmds(17);
    await writeFile(join(agentDir, "state.json"), "{not-json", "utf-8");

    const stats = await reclaimOffloadData(tempRoot!, { retentionDays: 3, logMaxSizeMb: 0 }, logger);

    expect(stats.deletedMmds).toBe(0);
    expect(await readdir(mmdsDir)).toHaveLength(17);
  });

  it("prunes expired non-active MMDs when state.json is readable", async () => {
    const { agentDir, mmdsDir, names } = await createOldMmds(17);
    await writeFile(
      join(agentDir, "state.json"),
      JSON.stringify({ activeMmdFile: names[0] }),
      "utf-8",
    );

    const stats = await reclaimOffloadData(tempRoot!, { retentionDays: 3, logMaxSizeMb: 0 }, logger);

    const remaining = await readdir(mmdsDir);
    expect(stats.deletedMmds).toBe(2);
    expect(remaining).toHaveLength(15);
    expect(remaining).toContain(names[0]);
  });
});
