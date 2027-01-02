import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SkillCore, type CreateInput } from "./skill-core.js";
import { SkillResourceStore, type SkillResourcePayload } from "./skill-resource-store.js";
import { SkillVersioning } from "./skill-versioning.js";
import { SqliteSkillStore } from "../store/sqlite/skill-store.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { StorageAdapter } from "../storage/adapter.js";

const TEAM = "team-1";
const AGENT = "agt-1";
const USER = "u-1";
const NAME = "resource-paths";

function skillMd(body = "# Resource Paths\n\n原文"): string {
  return `---\nname: ${NAME}\ndescription: resource path helper\n---\n\n${body}`;
}

function file(path: string, content: string): SkillResourcePayload {
  return { path, content, encoding: "utf-8" };
}

describe("SkillCore resource path normalization", () => {
  let db: DatabaseSync;
  let dir: string;
  let versioning: SkillVersioning;
  let core: SkillCore;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();

    dir = mkdtempSync(join(tmpdir(), "skill-resource-paths-"));
    const storage = new StorageAdapter(new LocalStorageBackend({ rootDir: dir }));
    const resources = new SkillResourceStore({ storage });
    versioning = new SkillVersioning({ store, resources, storage });
    core = new SkillCore({
      store,
      resources,
      versioning,
      ulid: () => "skl-test000001",
    });
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function createInput(extra: Partial<CreateInput> = {}): CreateInput {
    return {
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      name: NAME,
      content: skillMd(),
      ...extra,
    };
  }

  async function seedLegacySkill(
    skillId: string,
    resources: SkillResourcePayload[],
  ): Promise<string> {
    const created = await versioning.createNewSkill(
      skillId,
      AGENT,
      { user_id: USER, team_id: TEAM, agent_id: AGENT },
      {
        content: skillMd(),
        name: NAME,
        description: "resource path helper",
        resourcesToWrite: resources,
      },
    );
    return created.skill_id;
  }

  it("create normalizes aliases and keeps only the last duplicate payload", async () => {
    const created = await core.create(
      createInput({
        resources: [
          file("scripts/run.sh", "first"),
          file("./scripts//run.sh", "second"),
          file("scripts\\run.sh", "third"),
        ],
      }),
    );

    expect(created.manifest.map((m) => m.path)).toEqual(["scripts/run.sh"]);
    expect(created.manifest[0]?.size_bytes).toBe(Buffer.byteLength("third"));
    expect(
      readFileSync(join(dir, "skills", created.skill_id, "v1", "files", "scripts", "run.sh"), "utf8"),
    ).toBe("third");

    const viaAlias = await core.readFile({
      skill_id: created.skill_id,
      team_id: TEAM,
      path: "./scripts//run.sh",
    });
    expect(viaAlias.content).toBe("third");
    expect(viaAlias.path).toBe("scripts/run.sh");
  });

  it("writeFiles normalizes incoming aliases and replaces a legacy manifest path", async () => {
    const skillId = await seedLegacySkill("skl-legacy00001", [file("./docs/a.md", "old")]);
    expect((await core.get({ skill_id: skillId, team_id: TEAM })).manifest.map((m) => m.path)).toEqual([
      "./docs/a.md",
    ]);

    const legacyRead = await core.readFile({
      skill_id: skillId,
      team_id: TEAM,
      path: "docs/a.md",
    });
    expect(legacyRead.content).toBe("old");

    const updated = await core.writeFiles({
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      skill_id: skillId,
      expected_version: 1,
      files: [file("docs\\a.md", "new"), file("./docs//a.md", "newer")],
    });

    expect(updated.version).toBe(2);
    expect(updated.manifest.map((m) => m.path)).toEqual(["docs/a.md"]);
    expect(updated.manifest[0]?.size_bytes).toBe(Buffer.byteLength("newer"));
    const readBack = await core.readFile({
      skill_id: skillId,
      team_id: TEAM,
      path: "./docs/a.md",
    });
    expect(readBack.content).toBe("newer");
  });

  it("removeFiles matches normalized aliases, including legacy manifest entries", async () => {
    const created = await core.create(
      createInput({
        resources: [file("docs/a.md", "A"), file("docs/b.md", "B")],
      }),
    );

    const removed = await core.removeFiles({
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      skill_id: created.skill_id,
      expected_version: 1,
      paths: ["./docs/a.md", "docs//a.md"],
    });

    expect(removed.version).toBe(2);
    expect(removed.manifest.map((m) => m.path)).toEqual(["docs/b.md"]);
    await expect(
      core.readFile({ skill_id: created.skill_id, team_id: TEAM, path: "docs/a.md" }),
    ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
  });

  it("removeFiles removes a legacy manifest entry by its normalized path", async () => {
    const legacyId = await seedLegacySkill("skl-legacy00002", [file("./docs/c.md", "C")]);
    const removedLegacy = await core.removeFiles({
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      skill_id: legacyId,
      expected_version: 1,
      paths: ["docs/c.md"],
    });
    expect(removedLegacy.version).toBe(2);
    expect(removedLegacy.manifest).toEqual([]);
  });

  it("update replace_resources canonicalizes a retained legacy alias", async () => {
    const skillId = await seedLegacySkill("skl-legacy00003", [
      file("./docs/a.md", "old"),
      file("./docs/b.md", "keep"),
    ]);

    const updated = await core.update({
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      skill_id: skillId,
      expected_version: 1,
      content: skillMd("# Updated"),
      replace_resources: true,
      resources: [file("docs/a.md", "new"), file("docs/b.md", "keep")],
    });

    expect(updated.version).toBe(2);
    expect(updated.manifest.map((m) => m.path).sort()).toEqual(["docs/a.md", "docs/b.md"]);
    expect(updated.manifest.find((m) => m.path === "docs/a.md")?.size_bytes).toBe(
      Buffer.byteLength("new"),
    );
    expect(
      (await core.readFile({ skill_id: skillId, team_id: TEAM, path: "docs/a.md" })).content,
    ).toBe("new");
    expect(
      (await core.readFile({ skill_id: skillId, team_id: TEAM, path: "docs/b.md" })).content,
    ).toBe("keep");
  });

  it("update replace_resources collapses legacy duplicate manifest entries", async () => {
    const skillId = await seedLegacySkill("skl-legacy00004", [
      file("docs/a.md", "same"),
      file("docs/a.md", "same"),
    ]);
    expect((await core.get({ skill_id: skillId, team_id: TEAM })).manifest).toHaveLength(2);

    const updated = await core.update({
      user_id: USER,
      team_id: TEAM,
      agent_id: AGENT,
      skill_id: skillId,
      expected_version: 1,
      content: skillMd("# Updated"),
      replace_resources: true,
      resources: [file("docs/a.md", "same")],
    });

    expect(updated.version).toBe(2);
    expect(updated.manifest.map((m) => m.path)).toEqual(["docs/a.md"]);
    expect(
      (await core.readFile({ skill_id: skillId, team_id: TEAM, path: "docs/a.md" })).content,
    ).toBe("same");
  });

  it("rejects invalid paths before mutating resources", async () => {
    await expect(
      core.create(createInput({ resources: [file("../outside.sh", "x")] })),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });

    const created = await core.create(createInput({ resources: [file("docs/a.md", "A")] }));

    await expect(
      core.writeFiles({
        user_id: USER,
        team_id: TEAM,
        agent_id: AGENT,
        skill_id: created.skill_id,
        expected_version: 1,
        files: [file("/absolute.sh", "x")],
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      core.removeFiles({
        user_id: USER,
        team_id: TEAM,
        agent_id: AGENT,
        skill_id: created.skill_id,
        expected_version: 1,
        paths: ["docs/../outside.sh"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      core.readFile({
        skill_id: created.skill_id,
        team_id: TEAM,
        path: "docs/../outside.sh",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });

    const head = await core.get({ skill_id: created.skill_id, team_id: TEAM });
    expect(head.version).toBe(1);
    expect(head.manifest.map((m) => m.path)).toEqual(["docs/a.md"]);
  });
});
