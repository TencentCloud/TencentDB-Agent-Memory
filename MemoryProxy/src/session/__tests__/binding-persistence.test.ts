import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_CONFIG } from "../../config.js";
import type { MetadataClient } from "../../meta/client.js";
import { __resetDbForTests } from "../../db/index.js";
import { __resetSessionRepoForTests } from "../../db/sessionRepo.js";
import { __resetProxyStorageForTests } from "../../storage/factory.js";
import { createApp } from "../../server.js";
import type { ProxyConfig, SessionInitConfig } from "../../types.js";
import { handleSessionInit } from "../index.js";
import {
  __resetSessionStoreForTests,
  getSessionStore,
  type SessionIdentity,
} from "../store.js";

const SPACE_ID = "space-1";
const TEAM_ID = "team-1";
const AGENT_ID = "agt-1";
const USER_ID = "user-1";
const USER_KEY = "sk-user-1";
const SESSION_ID = "sess-1";
const COMPOSITE_KEY = `workbuddy:${SESSION_ID}`;

function makeConfig(): ProxyConfig {
  return {
    ...DEFAULT_CONFIG,
    redis: { ...DEFAULT_CONFIG.redis, enabled: false },
    storage: { ...DEFAULT_CONFIG.storage, enabled: false },
    sessionInit: { ...DEFAULT_CONFIG.sessionInit!, enabled: true },
  };
}

function makeMetadataClient(): MetadataClient {
  const teams = [{ team_id: TEAM_ID, name: "Team One" }];
  const agents = [
    {
      agent_id: AGENT_ID,
      name: "Agent One",
      description: "Agent description",
      prompt: "Agent prompt",
      status: "active",
      owner_user_id: USER_ID,
      visibility: "team",
    },
  ];
  return {
    listTeams: async () => teams,
    listAgents: async () => agents,
    listTasks: async () => [],
    getAgent: async (agentId: string) => {
      const agent = agents.find((item) => item.agent_id === agentId);
      if (!agent) throw new Error(`agent not found: ${agentId}`);
      return agent;
    },
    getTask: async (taskId: string) => {
      throw new Error(`task not found: ${taskId}`);
    },
    getUserSessionDefault: async () => null,
    appendParticipationLog: async () => {},
  } as unknown as MetadataClient;
}

function makeIdentity(): SessionIdentity {
  return {
    userId: USER_ID,
    agentSource: "workbuddy",
    sessionId: SESSION_ID,
    spaceId: SPACE_ID,
  };
}

const REQ_CTX = {
  stream: false,
  modelId: "model-1",
  protocol: "openai" as const,
  questionsAsArray: true,
};

let tempRoot: string;
let proxyDataDir: string;
let previousProxyDataDir: string | undefined;
let previousProxyDbPath: string | undefined;

function resetSingletons(): void {
  __resetSessionStoreForTests();
  __resetSessionRepoForTests();
  __resetDbForTests();
  __resetProxyStorageForTests();
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "tam-proxy-binding-"));
  proxyDataDir = join(tempRoot, "proxy-state");
  previousProxyDataDir = process.env.PROXY_DATA_DIR;
  previousProxyDbPath = process.env.PROXY_DB_PATH;
  process.env.PROXY_DATA_DIR = proxyDataDir;
  process.env.PROXY_DB_PATH = join(tempRoot, "proxy.db");
  resetSingletons();
});

afterEach(() => {
  resetSingletons();
  if (previousProxyDataDir === undefined) delete process.env.PROXY_DATA_DIR;
  else process.env.PROXY_DATA_DIR = previousProxyDataDir;
  if (previousProxyDbPath === undefined) delete process.env.PROXY_DB_PATH;
  else process.env.PROXY_DB_PATH = previousProxyDbPath;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("session binding persistence", () => {
  it("persists a binding when the interactive form completes registration", async () => {
    const config = makeConfig();
    createApp(config);
    const metadataClient = makeMetadataClient();
    const store = getSessionStore();
    await store.getOrRecover(COMPOSITE_KEY, makeIdentity(), { metadataClient });

    const first = await handleSessionInit(
      SESSION_ID,
      USER_ID,
      [{ role: "user", content: "hello" }],
      config.sessionInit as SessionInitConfig,
      store,
      REQ_CTX,
      "workbuddy",
      metadataClient,
      USER_KEY,
      SPACE_ID,
    );
    expect(first.intercepted).toBe(true);
    expect(store.get(COMPOSITE_KEY)?.status).toBe("pending_asset_confirm");

    const second = await handleSessionInit(
      SESSION_ID,
      USER_ID,
      [
        { role: "user", content: "hello" },
        { role: "assistant", content: "asset confirm form" },
        { role: "user", content: "是，关联团队资产" },
      ],
      config.sessionInit as SessionInitConfig,
      store,
      REQ_CTX,
      "workbuddy",
      metadataClient,
      USER_KEY,
      SPACE_ID,
    );
    expect(second.intercepted).toBe(false);
    expect(second.sessionInfo).toMatchObject({
      session_id: SESSION_ID,
      team_id: TEAM_ID,
      agent_id: AGENT_ID,
      task_id: "default",
      user_id: USER_ID,
      user_key: USER_KEY,
      space_id: SPACE_ID,
    });

    const bindingPath = join(proxyDataDir, "nottl", SPACE_ID, SESSION_ID, "binding.json");
    expect(existsSync(bindingPath)).toBe(true);
    expect(JSON.parse(readFileSync(bindingPath, "utf-8"))).toMatchObject({
      outcome: "initialized",
      userId: USER_ID,
      teamId: TEAM_ID,
      agentId: AGENT_ID,
      taskId: "default",
      agentSource: "workbuddy",
      userKey: USER_KEY,
    });

    const bindingRepo = store.getBindingRepo();
    expect(bindingRepo).toBeDefined();
    await expect(bindingRepo!.getBinding(SPACE_ID, SESSION_ID)).resolves.toMatchObject({
      outcome: "initialized",
      userId: USER_ID,
      teamId: TEAM_ID,
      agentId: AGENT_ID,
      taskId: "default",
      agentSource: "workbuddy",
      userKey: USER_KEY,
    });
    await expect(bindingRepo!.getBinding("space-2", SESSION_ID)).resolves.toBeNull();
  });

  it("initializes the persistent binding repo before the first registration after restart", async () => {
    const config = makeConfig();
    createApp(config);
    const firstStore = getSessionStore();
    expect(firstStore.getBindingRepo()).toBeDefined();

    const metadataClient = makeMetadataClient();
    const presetIdentity = { teamId: TEAM_ID, agentId: AGENT_ID, taskId: "default" };
    await firstStore.getOrRecover(COMPOSITE_KEY, makeIdentity(), {
      metadataClient,
      presetIdentity,
    });
    const registered = await handleSessionInit(
      SESSION_ID,
      USER_ID,
      [{ role: "user", content: "hello" }],
      config.sessionInit as SessionInitConfig,
      firstStore,
      REQ_CTX,
      "workbuddy",
      metadataClient,
      USER_KEY,
      SPACE_ID,
      presetIdentity,
    );
    expect(registered.sessionInfo).toMatchObject({
      team_id: TEAM_ID,
      agent_id: AGENT_ID,
      task_id: "default",
      user_id: USER_ID,
    });

    resetSingletons();
    createApp(config);
    await expect(
      getSessionStore().getBindingRepo()!.getBinding(SPACE_ID, SESSION_ID),
    ).resolves.toMatchObject({
      outcome: "initialized",
      userId: USER_ID,
      teamId: TEAM_ID,
      agentId: AGENT_ID,
      taskId: "default",
      agentSource: "workbuddy",
      userKey: USER_KEY,
    });
  });
});
