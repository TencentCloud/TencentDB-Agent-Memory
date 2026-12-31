import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "./metadata-service.js";
import { V3_ROUTES } from "../router/v3-meta-router.js";
import type {
  AgentEntity,
  TeamEntity,
  UserEntity,
} from "../types.js";

async function createUser(store: SqliteMetadataStore, name: string): Promise<UserEntity> {
  return store.createUser({
    auth_provider: "local",
    external_id: `ext-${name}`,
    username: name,
  });
}

describe("UserSessionDefaultService listByAgent + audit logs", () => {
  let store: SqliteMetadataStore;
  let svc: MetadataService["userSessionDefault"];
  let owner: UserEntity;
  let member: UserEntity;
  let admin: UserEntity;
  let team: TeamEntity;
  let sharedAgent: AgentEntity;
  let privateAgent: AgentEntity;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    store.init();
    const meta = new MetadataService(store);
    svc = meta.userSessionDefault;

    owner = await createUser(store, "owner");
    member = await createUser(store, "member");
    admin = await createUser(store, "admin");
    team = await store.createTeam({ name: "Team", owner_user_id: owner.user_id });
    await store.addTeamMember({
      team_id: team.team_id,
      user_id: member.user_id,
      role: "member",
      status: "active",
    });
    await store.addTeamMember({
      team_id: team.team_id,
      user_id: admin.user_id,
      role: "admin",
      status: "active",
    });
    sharedAgent = await store.createAgent({
      team_id: team.team_id,
      owner_user_id: owner.user_id,
      name: "Shared Agent",
      visibility: "team",
    });
    privateAgent = await store.createAgent({
      team_id: team.team_id,
      owner_user_id: owner.user_id,
      name: "Private Agent",
      visibility: "private",
    });
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    store.close();
  });

  it("registers the list-by-agent route", () => {
    expect(V3_ROUTES).toContain("/v3/meta/user-session-default/list-by-agent");
  });

  it("lets the agent owner and team admins list who bound a team-visible agent", async () => {
    await svc.set(owner.user_id, {
      user_id: owner.user_id,
      team_id: team.team_id,
      agent_id: sharedAgent.agent_id,
      task_id: "default",
    });
    await svc.set(member.user_id, {
      user_id: member.user_id,
      team_id: team.team_id,
      agent_id: sharedAgent.agent_id,
      task_id: "default",
    });

    const rows = await svc.listByAgent(owner.user_id, sharedAgent.agent_id);
    expect(rows.map((r) => r.user_id).sort()).toEqual(
      [owner.user_id, member.user_id].sort(),
    );
    expect(rows.every((r) => r.agent_id === sharedAgent.agent_id)).toBe(true);

    // Team admin (not the agent owner) can also audit the binding.
    const adminRows = await svc.listByAgent(admin.user_id, sharedAgent.agent_id);
    expect(adminRows).toHaveLength(2);

    // A regular member who is neither owner nor admin cannot query the list.
    await expect(
      svc.listByAgent(member.user_id, sharedAgent.agent_id),
    ).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("keeps private agents inaccessible to non-owners and reports unknown agents", async () => {
    await expect(
      svc.set(member.user_id, {
        user_id: member.user_id,
        team_id: team.team_id,
        agent_id: privateAgent.agent_id,
        task_id: "default",
      }),
    ).rejects.toMatchObject({ code: "agent_not_accessible" });

    await svc.set(owner.user_id, {
      user_id: owner.user_id,
      team_id: team.team_id,
      agent_id: privateAgent.agent_id,
      task_id: "default",
    });
    const rows = await svc.listByAgent(owner.user_id, privateAgent.agent_id);
    expect(rows.map((r) => r.user_id)).toEqual([owner.user_id]);

    await expect(
      svc.listByAgent(owner.user_id, "agt-missing"),
    ).rejects.toMatchObject({ code: "entity_not_found" });
  });

  it("writes audit logs for get/set/delete/list-by-agent", async () => {
    await svc.set(owner.user_id, {
      user_id: owner.user_id,
      team_id: team.team_id,
      agent_id: sharedAgent.agent_id,
      task_id: "default",
    });
    await svc.set(member.user_id, {
      user_id: member.user_id,
      team_id: team.team_id,
      agent_id: sharedAgent.agent_id,
      task_id: "default",
    });
    await svc.get(member.user_id, member.user_id);
    await svc.listByAgent(owner.user_id, sharedAgent.agent_id);
    await svc.delete(member.user_id, member.user_id);

    const lines = logSpy.mock.calls.map((args) => String(args[0]));
    expect(lines).toContainEqual(
      expect.stringContaining(
        `[user-session-default] set user=${owner.user_id} create team=${team.team_id} ` +
          `agent=${sharedAgent.agent_id} agent_owner=${owner.user_id} shared=false task=default`,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        `[user-session-default] set user=${member.user_id} create team=${team.team_id} ` +
          `agent=${sharedAgent.agent_id} agent_owner=${owner.user_id} shared=true task=default`,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        `[user-session-default] get user=${member.user_id} by=${member.user_id} found=true ` +
          `team=${team.team_id} agent=${sharedAgent.agent_id} task=default`,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        `[user-session-default] list-by-agent agent=${sharedAgent.agent_id} ` +
          `by=${owner.user_id} count=2`,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        `[user-session-default] delete user=${member.user_id} by=${member.user_id} ` +
          `removed team=${team.team_id} agent=${sharedAgent.agent_id} task=default`,
      ),
    );
  });
});
