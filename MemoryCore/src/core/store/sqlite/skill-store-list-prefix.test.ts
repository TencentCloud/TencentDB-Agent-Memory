import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteSkillStore } from "./skill-store.js";

describe("SqliteSkillStore.listSkills name_prefix", () => {
  let db: DatabaseSync;
  let store: SqliteSkillStore;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
  });

  async function addSkill(id: string, name: string): Promise<void> {
    await store.appendVersion({
      skill_id: id,
      team_id: "team-1",
      owner_agent_id: "agent-1",
      user_id: "user-1",
      name,
      description: "test",
      content: "content",
      content_hash: id,
      manifest: [],
      storage_dir: id,
    });
  }

  it("treats percent, underscore, and backslash in name_prefix literally", async () => {
    await addSkill("s1", "foo_bar");
    await addSkill("s2", "fooXbar");
    await addSkill("s3", "percent%one");
    await addSkill("s4", "percentXone");
    await addSkill("s5", "back\\slash");
    await addSkill("s6", "backXslash");
    await addSkill("s7", "%leading");
    await addSkill("s8", "Foo_bar");

    const foo = await store.listSkills({ team_id: "team-1", name_prefix: "foo_" });
    expect(foo.total).toBe(1);
    expect(foo.items.map((item) => item.name)).toEqual(["foo_bar"]);

    const percent = await store.listSkills({ team_id: "team-1", name_prefix: "percent%" });
    expect(percent.total).toBe(1);
    expect(percent.items.map((item) => item.name)).toEqual(["percent%one"]);

    const leadingPercent = await store.listSkills({ team_id: "team-1", name_prefix: "%" });
    expect(leadingPercent.total).toBe(1);
    expect(leadingPercent.items.map((item) => item.name)).toEqual(["%leading"]);

    const backslash = await store.listSkills({ team_id: "team-1", name_prefix: "back\\" });
    expect(backslash.total).toBe(1);
    expect(backslash.items.map((item) => item.name)).toEqual(["back\\slash"]);
  });
});
