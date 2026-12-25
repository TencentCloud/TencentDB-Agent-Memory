/**
 * Issue #1577 regression tests:
 * `/v3/skill/*` write actions (`update`, `patch`, `files/write`, `files/remove`)
 * accept an optional `team_id` and locate the target skill globally by `skill_id`.
 *
 * When `team_id` is omitted on a skill created under a non-default team,
 * the appended version row and FTS entry must stay in `head.team_id` rather than
 * falling back to `"default"` (which previously miscomputed `newVersion = 1` and
 * tripped `UNIQUE constraint failed: skills.skill_id, skills.version`).
 *
 * Uses real `SqliteSkillStore` (`node:sqlite` `:memory:`) + `LocalStorageBackend`
 * + `SkillVersioning` + `SkillCore` + HTTP handlers (no store/versioning mocks).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  handleFilesRemove,
  handleFilesWrite,
  handlePatch,
  handleUpdate,
  type SkillRouterDeps,
} from "../../gateway/skill-handlers.js";
import type { V2AuthContext } from "../../gateway/v2-schemas.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { SqliteSkillStore } from "../store/sqlite/skill-store.js";
import { SkillCore, type CreateInput } from "./skill-core.js";
import { SkillResourceStore, type SkillResourcePayload } from "./skill-resource-store.js";
import { SkillVersioning } from "./skill-versioning.js";

const NON_DEFAULT_TEAM = "team-vcjclzn2wk";
const AGENT = "agt-owner-1";
const USER = "usr-creator-1";
const NAME = "deploy-helper";

function skillMd(name = NAME, body = "# Deploy Helper\n\nInitial step"): string {
  return `---\nname: ${name}\ndescription: deployment runbook helper\n---\n\n${body}`;
}

function resource(path: string, content: string): SkillResourcePayload {
  return { path, content, encoding: "utf-8" };
}

describe("SkillCore write paths — preserve head.team_id when team_id is omitted (#1577)", () => {
  let db: DatabaseSync;
  let dir: string;
  let core: SkillCore;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();

    dir = mkdtempSync(join(tmpdir(), "skill-team-fallback-"));
    const storage = new StorageAdapter(new LocalStorageBackend({ rootDir: dir }));
    const resources = new SkillResourceStore({ storage });
    const versioning = new SkillVersioning({ store, resources, storage });
    core = new SkillCore({ store, resources, versioning, ulid: () => "skl-teamtest0001" });
  });

  afterEach(() => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  function baseCreateInput(extra: Partial<CreateInput> = {}): CreateInput {
    return {
      user_id: USER,
      team_id: NON_DEFAULT_TEAM,
      agent_id: AGENT,
      name: NAME,
      content: skillMd(),
      resources: [resource("scripts/check.sh", "echo ok")],
      ...extra,
    };
  }

  it("writeFiles without team_id appends v2 into head.team_id instead of 'default'", async () => {
    const created = await core.create(baseCreateInput());
    expect(created.version).toBe(1);
    expect(created.team_id).toBe(NON_DEFAULT_TEAM);

    const updated = await core.writeFiles({
      skill_id: created.skill_id,
      expected_version: 1,
      files: [resource("scripts/deploy.py", "print('deploy')")],
    });

    expect(updated.version).toBe(2);
    expect(updated.team_id).toBe(NON_DEFAULT_TEAM);
    expect(updated.owner_agent_id).toBe(AGENT);

    const versionsInTeam = await core.listVersions({
      skill_id: created.skill_id,
      team_id: NON_DEFAULT_TEAM,
    });
    expect(versionsInTeam.total).toBe(2);
    expect(versionsInTeam.items.map((v) => v.version)).toEqual([2, 1]);

    const defaultTeamList = await core.list({ team_id: "default" });
    expect(defaultTeamList.total).toBe(0);

    const readBack = await core.readFile({
      skill_id: created.skill_id,
      team_id: NON_DEFAULT_TEAM,
      path: "scripts/deploy.py",
    });
    expect(readBack.content).toBe("print('deploy')");
    expect(readBack.version).toBe(2);
  });

  it("update (with and without replace_resources) without team_id stays in head.team_id and keeps FTS scoped", async () => {
    const created = await core.create(baseCreateInput());

    const v2 = await core.update({
      user_id: "usr-editor-2",
      skill_id: created.skill_id,
      expected_version: 1,
      content: skillMd(NAME, "# Deploy Helper\n\nUpdated canary step"),
    });
    expect(v2.version).toBe(2);
    expect(v2.team_id).toBe(NON_DEFAULT_TEAM);
    expect(v2.user_id).toBe("usr-editor-2");

    const v3 = await core.update({
      skill_id: created.skill_id,
      expected_version: 2,
      content: skillMd(NAME, "# Deploy Helper\n\nReplaced resources release"),
      replace_resources: true,
      resources: [resource("docs/rollout.md", "rollout guide")],
    });
    expect(v3.version).toBe(3);
    expect(v3.team_id).toBe(NON_DEFAULT_TEAM);
    expect(v3.manifest.map((m) => m.path)).toEqual(["docs/rollout.md"]);

    // FTS index must remain under NON_DEFAULT_TEAM, never leak into "default"
    const hitsInOwnerTeam = await core.search({
      team_id: NON_DEFAULT_TEAM,
      query: "Replaced",
    });
    expect(hitsInOwnerTeam.map((h) => h.skill.skill_id)).toEqual([created.skill_id]);

    const hitsInDefaultTeam = await core.search({
      team_id: "default",
      query: "Replaced",
    });
    expect(hitsInDefaultTeam).toEqual([]);
  });

  it("patch without team_id appends v2 into head.team_id", async () => {
    const created = await core.create(baseCreateInput());

    const patched = await core.patch({
      skill_id: created.skill_id,
      expected_version: 1,
      old_string: "Initial step",
      new_string: "Patched rollback step",
    });

    expect(patched.version).toBe(2);
    expect(patched.team_id).toBe(NON_DEFAULT_TEAM);
    expect(patched.content).toContain("Patched rollback step");

    const head = await core.get({ skill_id: created.skill_id, team_id: NON_DEFAULT_TEAM });
    expect(head.version).toBe(2);
    expect(head.team_id).toBe(NON_DEFAULT_TEAM);
  });

  it("removeFiles without team_id appends v2 into head.team_id", async () => {
    const created = await core.create(
      baseCreateInput({
        resources: [resource("a.txt", "A"), resource("b.txt", "B")],
      }),
    );

    const afterRemove = await core.removeFiles({
      skill_id: created.skill_id,
      expected_version: 1,
      paths: ["a.txt"],
    });

    expect(afterRemove.version).toBe(2);
    expect(afterRemove.team_id).toBe(NON_DEFAULT_TEAM);
    expect(afterRemove.manifest.map((m) => m.path)).toEqual(["b.txt"]);
  });

  it("explicit mismatched team_id is still rejected with SKILL_NOT_FOUND across all write paths", async () => {
    const created = await core.create(baseCreateInput());

    await expect(
      core.update({
        team_id: "team-wrong",
        skill_id: created.skill_id,
        expected_version: 1,
        content: skillMd(NAME, "# Hijack"),
      }),
    ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });

    await expect(
      core.patch({
        team_id: "team-wrong",
        skill_id: created.skill_id,
        expected_version: 1,
        old_string: "Initial step",
        new_string: "Hijack",
      }),
    ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });

    await expect(
      core.writeFiles({
        team_id: "team-wrong",
        skill_id: created.skill_id,
        expected_version: 1,
        files: [resource("x.txt", "x")],
      }),
    ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });

    await expect(
      core.removeFiles({
        team_id: "team-wrong",
        skill_id: created.skill_id,
        expected_version: 1,
        paths: ["scripts/check.sh"],
      }),
    ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });

    const head = await core.get({ skill_id: created.skill_id, team_id: NON_DEFAULT_TEAM });
    expect(head.version).toBe(1);
  });

  it("HTTP /v3/skill/* write handlers succeed sequentially when body omits team_id", async () => {
    const created = await core.create(baseCreateInput());
    const auth: V2AuthContext = { apiKey: "test-key", serviceId: "default" };
    const noop = () => {};
    const deps: SkillRouterDeps = {
      getSkillCore: () => core,
      logger: { debug: noop, info: noop, warn: noop, error: noop },
    };

    const rWrite = await handleFilesWrite(
      {
        skill_id: created.skill_id,
        expected_version: 1,
        files: [resource("extra.txt", "hello")],
      },
      auth,
      "req-1",
      deps,
    );
    expect(rWrite.code).toBe(0);
    expect(rWrite.data).toMatchObject({ version: 2, team_id: NON_DEFAULT_TEAM });

    const rPatch = await handlePatch(
      {
        skill_id: created.skill_id,
        expected_version: 2,
        old_string: "Initial step",
        new_string: "Step after patch",
      },
      auth,
      "req-2",
      deps,
    );
    expect(rPatch.code).toBe(0);
    expect(rPatch.data).toMatchObject({ version: 3, team_id: NON_DEFAULT_TEAM });

    const rRemove = await handleFilesRemove(
      {
        skill_id: created.skill_id,
        expected_version: 3,
        paths: ["extra.txt"],
      },
      auth,
      "req-3",
      deps,
    );
    expect(rRemove.code).toBe(0);
    expect(rRemove.data).toMatchObject({ version: 4, team_id: NON_DEFAULT_TEAM });

    const rUpdate = await handleUpdate(
      {
        skill_id: created.skill_id,
        expected_version: 4,
        content: skillMd(NAME, "# Deploy Helper\n\nFinal body"),
      },
      auth,
      "req-4",
      deps,
    );
    expect(rUpdate.code).toBe(0);
    expect(rUpdate.data).toMatchObject({ version: 5, team_id: NON_DEFAULT_TEAM });
  });
});
