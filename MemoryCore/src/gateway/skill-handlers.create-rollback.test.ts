/**
 * Issue #1578 regression tests:
 * In standalone mode, `handleCreate` writes the skill row via `SkillCore.create`
 * and then registers the corresponding metadata asset via `metaSvc.ensureSkillAsset`.
 *
 * When `ensureSkillAsset` or `getMetadataService` fails, `handleCreate` must
 * best-effort roll back the newly created skill row (and any partial asset row)
 * before returning the original error — otherwise retries with the same skill name
 * fail with `SKILL_NAME_DUPLICATE` and leave ghost rows in `skill/list`.
 *
 * Uses real `SqliteSkillStore` (`node:sqlite` `:memory:`) + `LocalStorageBackend`
 * + `SkillVersioning` + `SkillCore` + `handleCreate`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkillCore } from "../core/skill/skill-core.js";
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

  it("rolls back the skill row on ensureSkillAsset failure so retrying with the same name succeeds", async () => {
    let shouldFail = true;
    const deleteAssets = vi.fn(async () => {});
    const ensureSkillAsset = vi.fn(async () => {
      if (shouldFail) {
        throw new Error("agent_not_found: cannot ensure skill asset: agent agt-rollback-1 not found");
      }
    });

    const deps: SkillRouterDeps = {
      getSkillCore: () => core,
      getMetadataService: async () => ({ ensureSkillAsset, deleteAssets }) as never,
      logger,
    };

    const failed = await handleCreate(createBody(), auth, "req-fail-1", deps);
    expect(failed.code).toBe(50001);
    expect(failed.message).toContain("agent_not_found");
    expect(deleteAssets).toHaveBeenCalledTimes(1);

    // No half-created ghost row remains in the skills table
    const listedAfterFail = await core.list({ team_id: TEAM, agent_id: AGENT });
    expect(listedAfterFail.total).toBe(0);

    // Retrying once the metadata condition is fixed succeeds instead of hitting SKILL_NAME_DUPLICATE
    shouldFail = false;
    const retried = await handleCreate(createBody(), auth, "req-ok-2", deps);
    expect(retried.code).toBe(0);
    expect(retried.data).toMatchObject({ name: NAME, version: 1, team_id: TEAM });

    const listedAfterRetry = await core.list({ team_id: TEAM, agent_id: AGENT });
    expect(listedAfterRetry.total).toBe(1);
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
