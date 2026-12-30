import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  selectProfilesForLayers,
  verifyMigratedCounts,
  type MigrationPreflightSummary,
  type MigrationTargetStore,
} from "../scripts/migrate-sqlite-to-tcvdb/sqlite-to-tcvdb.js";
import type { ProfileRecord } from "../src/core/store/types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function seedPluginData(files: { l2?: string[]; l3?: boolean }): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "migration-layer-scope-"));
  tempDirs.push(dir);
  if (files.l2?.length) {
    await fs.mkdir(path.join(dir, "scene_blocks"), { recursive: true });
    for (const name of files.l2) {
      await fs.writeFile(path.join(dir, "scene_blocks", name), "An L2 note");
    }
  }
  if (files.l3) {
    await fs.writeFile(path.join(dir, "persona.md"), "An L3 persona");
  }
  return dir;
}

function summaryFor(
  pluginDataDir: string,
  layers: MigrationPreflightSummary["layers"],
  source: { l0Count: number; l1Count: number; profileCount: number },
): MigrationPreflightSummary {
  return {
    pluginId: "memory-tencentdb",
    dryRun: false,
    layers,
    paths: { pluginDataDir, sqlitePath: "", openclawConfigPath: "" },
    source: {
      ...source,
      manifestExists: false,
      manifestStoreType: null,
    },
    target: {
      url: "",
      username: "",
      database: "",
      alias: "",
      embeddingModel: "",
      timeout: 0,
      bm25Enabled: false,
      bm25Language: "en",
    },
    options: {
      applyConfig: false,
      configBackup: false,
      rewriteManifest: false,
      failIfTargetNonempty: true,
      verifyCounts: true,
      yes: true,
    },
  };
}

function targetStore(counts: {
  l0: number;
  l1: number;
  profiles: ProfileRecord[];
}): MigrationTargetStore {
  return {
    init: () => ({ ok: true }),
    isDegraded: () => false,
    close: () => {},
    upsertL1: () => true,
    upsertL0: () => true,
    countL0: () => counts.l0,
    countL1: () => counts.l1,
    pullProfiles: async () => counts.profiles,
  } as MigrationTargetStore;
}

function profile(type: "l2" | "l3", filename: string): ProfileRecord {
  return {
    id: `profile:v1:${type}:${filename}`,
    type,
    filename,
    content: "x",
    contentMd5: "x",
    version: 0,
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

describe("migration layer scope", () => {
  it("selects only the requested profile layers", () => {
    const profiles = [profile("l2", "a.md"), profile("l3", "persona.md")];

    expect(selectProfilesForLayers(profiles, ["l2"]).map((p) => p.type)).toEqual(["l2"]);
    expect(selectProfilesForLayers(profiles, ["l3"]).map((p) => p.type)).toEqual(["l3"]);
    expect(selectProfilesForLayers(profiles, ["l0", "l1"]).map((p) => p.type)).toEqual([]);
    expect(selectProfilesForLayers(profiles, ["l0", "l1", "l2", "l3"]).map((p) => p.type))
      .toEqual(["l2", "l3"]);
  });

  it("does not verify L0 when only L1 was requested", async () => {
    const dir = await seedPluginData({});
    const counts = await verifyMigratedCounts(
      summaryFor(dir, ["l1"], { l0Count: 1, l1Count: 1, profileCount: 0 }),
      targetStore({ l0: 0, l1: 1, profiles: [] }),
      0,
    );

    expect(counts).toMatchObject({ l0Count: 0, l1Count: 1, profileCount: 0 });
  });

  it("does not require omitted L0/L1 data when only L2 is requested", async () => {
    const dir = await seedPluginData({ l2: ["one.md"] });
    const counts = await verifyMigratedCounts(
      summaryFor(dir, ["l2"], { l0Count: 1, l1Count: 1, profileCount: 1 }),
      targetStore({ l0: 0, l1: 0, profiles: [profile("l2", "one.md")] }),
      0,
    );

    expect(counts).toMatchObject({ l0Count: 0, l1Count: 0, profileCount: 1 });
  });

  it("fails when a selected profile layer is missing on the target", async () => {
    const dir = await seedPluginData({ l2: ["one.md"], l3: true });

    await expect(
      verifyMigratedCounts(
        summaryFor(dir, ["l2"], { l0Count: 0, l1Count: 0, profileCount: 2 }),
        targetStore({ l0: 0, l1: 0, profiles: [profile("l2", "one.md")] }),
        0,
      ),
    ).resolves.toMatchObject({ profileCount: 1 });

    await expect(
      verifyMigratedCounts(
        summaryFor(dir, ["l2", "l3"], { l0Count: 0, l1Count: 0, profileCount: 2 }),
        targetStore({ l0: 0, l1: 0, profiles: [profile("l2", "one.md")] }),
        0,
      ),
    ).rejects.toThrow("Profile count verification failed: source=2, target=1");
  });

  it("still verifies every layer for the default all-layer migration", async () => {
    const dir = await seedPluginData({ l2: ["one.md"], l3: true });

    await expect(
      verifyMigratedCounts(
        summaryFor(dir, ["l0", "l1", "l2", "l3"], { l0Count: 1, l1Count: 1, profileCount: 2 }),
        targetStore({
          l0: 1,
          l1: 1,
          profiles: [profile("l2", "one.md"), profile("l3", "persona.md")],
        }),
        0,
      ),
    ).resolves.toMatchObject({ l0Count: 1, l1Count: 1, profileCount: 2 });

    await expect(
      verifyMigratedCounts(
        summaryFor(dir, ["l0", "l1", "l2", "l3"], { l0Count: 1, l1Count: 1, profileCount: 2 }),
        targetStore({ l0: 0, l1: 1, profiles: [] }),
        0,
      ),
    ).rejects.toThrow("L0 count verification failed: source=1, target=0");
  });
});
