/**
 * `handleDelete` + `SkillCore.delete` — omitting `team_id` on a non-default-team
 * skill must still clean up metadata assets and emit resolved team/agent telemetry.
 *
 * Uses real `SqliteSkillStore` (in-memory `node:sqlite`) and `LocalStorageBackend`
 * rather than mocking the store, so head resolution and physical deletion match
 * production behavior.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkillCore } from "../core/skill/skill-core.js";
import { SkillResourceStore } from "../core/skill/skill-resource-store.js";
import { SkillVersioning } from "../core/skill/skill-versioning.js";
import { SqliteSkillStore } from "../core/store/sqlite/skill-store.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { trace } from "../core/report/trace.js";
import { handleDelete, type SkillRouterDeps } from "./skill-handlers.js";
import type { V2AuthContext } from "./v2-schemas.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";

const TEAM = "team-alpha";
const OTHER_TEAM = "team-beta";
const AGENT = "agt-owner-1";
const USER = "u-1";
const NAME = "deploy-helper";

function skillMd(name = NAME): string {
  return `---\nname: ${name}\ndescription: helper skill\n---\n\n# ${name}\n\nbody`;
}

function makeAuth(): V2AuthContext {
  return {
    serviceId: "svc-standalone",
    authenticated: true,
    isAdmin: false,
  };
}

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("handleDelete / SkillCore.delete — metadata asset sync when team_id is omitted", () => {
  let db: DatabaseSync;
  let dir: string;
  let store: SqliteSkillStore;
  let core: SkillCore;
  let onSkillArchived: ReturnType<typeof vi.fn>;
  let deleteAssets: ReturnType<typeof vi.fn>;
  let getMetadataService: ReturnType<typeof vi.fn>;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();

    dir = mkdtempSync(join(tmpdir(), "skill-delete-asset-sync-"));
    const storage = new StorageAdapter(new LocalStorageBackend({ rootDir: dir }));
    const resources = new SkillResourceStore({ storage });
    const versioning = new SkillVersioning({ store, resources, storage });

    onSkillArchived = vi.fn();
    core = new SkillCore({
      store,
      resources,
      versioning,
      ulid: () => "skl-del0000001",
      onSkillArchived,
    });

    deleteAssets = vi.fn().mockResolvedValue({ deleted_ids: ["skl-del0000001"] });
    getMetadataService = vi.fn().mockResolvedValue({
      deleteAssets,
    } as unknown as MetadataService);
    logger = makeLogger();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try { db.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  function makeDeps(): SkillRouterDeps {
    return {
      getSkillCore: () => core,
      getMetadataService,
      logger,
    };
  }

  async function createTeamSkill() {
    return core.create({
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      name: NAME,
      content: skillMd(),
    });
  }

  it("syncs metadata asset cleanup, passes resolved team_id to hooks/trace, and keeps exact wire shape when team_id is omitted", async () => {
    const created = await createTeamSkill();
    const traceSpy = vi.spyOn(trace, "report").mockImplementation(() => {});

    const res = await handleDelete(
      { skill_id: created.skill_id },
      makeAuth(),
      "req-del-1",
      makeDeps(),
    );

    expect(res.code).toBe(0);
    expect(res.data).toEqual({ skill_id: created.skill_id, archived: true });
    expect(Object.keys(res.data as Record<string, unknown>).sort()).toEqual([
      "archived",
      "skill_id",
    ]);

    expect(await store.getHeadIncludingArchived(created.skill_id)).toBeNull();
    expect(getMetadataService).toHaveBeenCalledWith("svc-standalone");
    expect(deleteAssets).toHaveBeenCalledWith([created.skill_id]);
    expect(onSkillArchived).toHaveBeenCalledWith({
      skill_id: created.skill_id,
      team_id: TEAM,
    });
    expect(traceSpy).toHaveBeenCalledTimes(1);
    expect(traceSpy).toHaveBeenCalledWith("skill.delete", {
      skill_id: created.skill_id,
      team_id: TEAM,
      agent_id: AGENT,
      asset_synced: true,
    });
  });

  it("preserves asset cleanup and telemetry when team_id and agent_id are explicitly provided", async () => {
    const created = await createTeamSkill();
    const traceSpy = vi.spyOn(trace, "report").mockImplementation(() => {});

    const res = await handleDelete(
      { skill_id: created.skill_id, team_id: TEAM, agent_id: AGENT },
      makeAuth(),
      "req-del-2",
      makeDeps(),
    );

    expect(res.code).toBe(0);
    expect(res.data).toEqual({ skill_id: created.skill_id, archived: true });
    expect(deleteAssets).toHaveBeenCalledWith([created.skill_id]);
    expect(onSkillArchived).toHaveBeenCalledWith({
      skill_id: created.skill_id,
      team_id: TEAM,
    });
    expect(traceSpy).toHaveBeenCalledTimes(1);
    expect(traceSpy).toHaveBeenCalledWith("skill.delete", {
      skill_id: created.skill_id,
      team_id: TEAM,
      agent_id: AGENT,
      asset_synced: true,
    });
  });

  it("rejects mismatched team_id without deleting skill rows or calling deleteAssets", async () => {
    const created = await createTeamSkill();

    const res = await handleDelete(
      { skill_id: created.skill_id, team_id: OTHER_TEAM },
      makeAuth(),
      "req-del-3",
      makeDeps(),
    );

    expect(res.code).toBe(40401);
    expect(await store.getHeadIncludingArchived(created.skill_id)).not.toBeNull();
    expect(deleteAssets).not.toHaveBeenCalled();
    expect(onSkillArchived).not.toHaveBeenCalled();
  });

  it("keeps fire-and-forget semantics when deleteAssets fails on a team-less delete", async () => {
    const created = await createTeamSkill();
    deleteAssets.mockRejectedValueOnce(new Error("metadata store unavailable"));
    const traceSpy = vi.spyOn(trace, "report").mockImplementation(() => {});

    const res = await handleDelete(
      { skill_id: created.skill_id },
      makeAuth(),
      "req-del-4",
      makeDeps(),
    );

    expect(res.code).toBe(0);
    expect(res.data).toEqual({ skill_id: created.skill_id, archived: true });
    expect(await store.getHeadIncludingArchived(created.skill_id)).toBeNull();
    expect(deleteAssets).toHaveBeenCalledWith([created.skill_id]);
    expect(logger.warn).toHaveBeenCalled();
    expect(traceSpy).toHaveBeenCalledTimes(1);
    expect(traceSpy).toHaveBeenCalledWith("skill.delete", {
      skill_id: created.skill_id,
      team_id: TEAM,
      agent_id: AGENT,
      asset_synced: false,
    });
  });

  it("skips deleteAssets and onSkillArchived when a concurrent delete wins the race (deleted === 0)", async () => {
    const created = await createTeamSkill();
    vi.spyOn(store, "deleteAllVersions").mockResolvedValueOnce(0);
    const traceSpy = vi.spyOn(trace, "report").mockImplementation(() => {});

    const res = await handleDelete(
      { skill_id: created.skill_id },
      makeAuth(),
      "req-del-5",
      makeDeps(),
    );

    expect(res.code).toBe(0);
    expect(res.data).toEqual({ skill_id: created.skill_id, archived: false });
    expect(getMetadataService).not.toHaveBeenCalled();
    expect(deleteAssets).not.toHaveBeenCalled();
    expect(onSkillArchived).not.toHaveBeenCalled();
    expect(traceSpy).toHaveBeenCalledTimes(1);
    expect(traceSpy).toHaveBeenCalledWith("skill.delete", {
      skill_id: created.skill_id,
      team_id: TEAM,
      agent_id: AGENT,
      asset_synced: false,
    });
  });
});
