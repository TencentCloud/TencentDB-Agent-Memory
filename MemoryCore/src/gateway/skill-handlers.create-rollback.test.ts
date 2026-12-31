/**
 * Issue #1578 regression tests:
 * In standalone mode, `handleCreate` writes the skill row via `SkillCore.create`
 * and then registers the corresponding metadata asset via `metaSvc.ensureSkillAsset`.
 *
 * When `ensureSkillAsset` or `getMetadataService` fails, `handleCreate` must
 * mirror `handleDelete`: delete the authoritative skill row first, and only then
 * best-effort clean up any partial asset row via `metaSvc.deleteAssets([skill_id])`
 * before returning the original error. If deleting the skill row fails with a
 * non-NOT_FOUND error, `deleteAssets` must be skipped so a later retry/delete can
 * still converge.
 *
 * Uses real `SqliteSkillStore` (`node:sqlite` `:memory:`) + `LocalStorageBackend`
 * + `SkillVersioning` + `SkillCore` + `handleCreate`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkillCore, SkillCoreError } from "../core/skill/skill-core.js";
import { SkillResourceStore } from "../core/skill/skill-resource-store.js";
import { SkillVersioning } from "../core/skill/skill-versioning.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { SqliteSkillStore } from "../core/store/sqlite/skill-store.js";
import { handleCreate, type SkillRouterDeps } from "./skill-handlers.js";
import type { V2AuthContext } from "./v2-schemas.js";

const TEAM = "team-rollback-1";
const AGENT = "agt-rollback-1";
const USER = "usr-rollback-1";
const NAME = "novel-reader";

function skillMd(name = NAME, body = "# Novel Reader\n\nInstructions"): string {
  return `---\nname: ${name}\ndescription: reads novels\n---\n\n${body}`;
}

describe("handleCreate — roll back skill row when asset registration fails (#1578)", () => {
  let db: DatabaseSync;
  let dir: string;
  let core: SkillCore;
  let idSeq = 0;

  const auth: V2AuthContext = { apiKey: "test-key", serviceId: "default" };
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };

  beforeEach(() => {
    idSeq = 0;
    db = new DatabaseSync(":memory:");
    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();

    dir = mkdtempSync(join(tmpdir(), "skill-create-rollback-"));
    const storage = new StorageAdapter(new LocalStorageBackend({ rootDir: dir }));
    const resources = new SkillResourceStore({ storage });
    const versioning = new SkillVersioning({ store, resources, storage });
    core = new SkillCore({
      store,
      resources,
      versioning,
      ulid: () => `skl-rb${String(++idSeq).padStart(10, "0")}`,
    });
  });

  afterEach(() => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  function createBody() {
    return {
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      name: NAME,
      content: skillMd(),
      resources: [{ path: "notes/guide.md", content: "hello", encoding: "utf-8" as const }],
    };
  }

  it("deletes the skill row before calling deleteAssets([skill_id]) and allows retry with a fresh mock", async () => {
    const order: string[] = [];
    const origDelete = core.delete.bind(core);
    vi.spyOn(core, "delete").mockImplementation(async (input) => {
      order.push("core.delete");
      return origDelete(input);
    });

    const failDeleteAssets = vi.fn(async (_ids: string[]) => {
      order.push("metaSvc.deleteAssets");
    });
    const failEnsureSkillAsset = vi.fn(async () => {
      throw new Error("agent_not_found: cannot ensure skill asset: agent agt-rollback-1 not found");
    });

    const failDeps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () =>
        ({ ensureSkillAsset: failEnsureSkillAsset, deleteAssets: failDeleteAssets }) as never,
      logger,
    };

    const failed = await handleCreate(createBody(), auth, "req-fail-1", failDeps);
    expect(failed.code).toBe(50001);
    expect(failed.message).toContain("agent_not_found");
    expect(order).toEqual(["core.delete", "metaSvc.deleteAssets"]);
    expect(failDeleteAssets).toHaveBeenCalledTimes(1);
    expect(failDeleteAssets).toHaveBeenCalledWith(["skl-rb0000000001"]);

    // No half-created ghost row remains in the skills table
    const listedAfterFail = await core.list({ team_id: TEAM, agent_id: AGENT });
    expect(listedAfterFail.total).toBe(0);

    // Retrying with a fresh metadata mock succeeds and does not invoke deleteAssets
    const retryDeleteAssets = vi.fn(async () => {});
    const retryEnsureSkillAsset = vi.fn(async () => {});
    const retryDeps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () =>
        ({ ensureSkillAsset: retryEnsureSkillAsset, deleteAssets: retryDeleteAssets }) as never,
      logger,
    };

    const retried = await handleCreate(createBody(), auth, "req-ok-2", retryDeps);
    expect(retried.code).toBe(0);
    expect(retried.data).toMatchObject({ name: NAME, version: 1, team_id: TEAM });
    expect(retryEnsureSkillAsset).toHaveBeenCalledTimes(1);
    expect(retryDeleteAssets).not.toHaveBeenCalled();

    const listedAfterRetry = await core.list({ team_id: TEAM, agent_id: AGENT });
    expect(listedAfterRetry.total).toBe(1);
  });

  it("skips deleteAssets when core.delete fails with a non-NOT_FOUND error and returns the original error", async () => {
    vi.spyOn(core, "delete").mockRejectedValueOnce(new Error("sqlite busy"));
    const deleteAssets = vi.fn(async () => {});
    const deps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () =>
        ({
          ensureSkillAsset: async () => {
            throw new Error("primary registration failure");
          },
          deleteAssets,
        }) as never,
      logger,
    };

    const res = await handleCreate(createBody(), auth, "req-del-fail", deps);
    expect(res.code).toBe(50001);
    expect(res.message).toContain("primary registration failure");
    expect(deleteAssets).not.toHaveBeenCalled();
  });

  it("treats SKILL_NOT_FOUND from core.delete as already converged and still cleans up the asset", async () => {
    vi.spyOn(core, "delete").mockRejectedValueOnce(new SkillCoreError("SKILL_NOT_FOUND"));
    const deleteAssets = vi.fn(async () => {});
    const warn = vi.fn();
    const deps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () =>
        ({
          ensureSkillAsset: async () => {
            throw new Error("primary registration failure");
          },
          deleteAssets,
        }) as never,
      logger: { debug: noop, info: noop, warn, error: noop },
    };

    const res = await handleCreate(createBody(), auth, "req-already-gone", deps);
    expect(res.code).toBe(50001);
    expect(res.message).toContain("primary registration failure");
    expect(deleteAssets).toHaveBeenCalledTimes(1);
    expect(deleteAssets).toHaveBeenCalledWith(["skl-rb0000000001"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("rolls back the skill row when getMetadataService itself rejects", async () => {
    const deps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () => {
        throw new Error("metadata store unavailable");
      },
      logger,
    };

    const res = await handleCreate(createBody(), auth, "req-meta-err", deps);
    expect(res.code).toBe(50001);
    expect(res.message).toContain("metadata store unavailable");

    const listed = await core.list({ team_id: TEAM, agent_id: AGENT });
    expect(listed.total).toBe(0);
  });

  it("surfaces the original ensureSkillAsset error even if rollback deleteAssets throws", async () => {
    const deps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () =>
        ({
          ensureSkillAsset: async () => {
            throw new Error("primary registration failure");
          },
          deleteAssets: async () => {
            throw new Error("secondary cleanup failure");
          },
        }) as never,
      logger,
    };

    const res = await handleCreate(createBody(), auth, "req-rb-err", deps);
    expect(res.code).toBe(50001);
    expect(res.message).toContain("primary registration failure");

    // Skill row itself is still removed even though deleteAssets threw
    const listed = await core.list({ team_id: TEAM, agent_id: AGENT });
    expect(listed.total).toBe(0);
  });

  it("succeeds normally and keeps the skill row when ensureSkillAsset succeeds", async () => {
    const deleteAssets = vi.fn(async () => {});
    const ensureSkillAsset = vi.fn(async () => {});
    const deps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () => ({ ensureSkillAsset, deleteAssets }) as never,
      logger,
    };

    const res = await handleCreate(createBody(), auth, "req-success", deps);
    expect(res.code).toBe(0);
    expect(ensureSkillAsset).toHaveBeenCalledTimes(1);
    expect(deleteAssets).not.toHaveBeenCalled();

    const listed = await core.list({ team_id: TEAM, agent_id: AGENT });
    expect(listed.total).toBe(1);
  });
});
