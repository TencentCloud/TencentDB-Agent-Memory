import { describe, expect, it, vi } from "vitest";
import { parseCommandFromText, getHelpText } from "../mem-command/index.js";
import { stageMemCommandIntercept, type MemCommandInterceptInput } from "../pipeline/stages/mem-command-intercept.js";

const sessionInfo = { user_id: "u", space_id: "s", team_id: "team1", agent_id: "agent1", user_key: "secret" };

async function query(overrides: Partial<MemCommandInterceptInput> = {}) {
  const createTdaiClientFn = vi.fn();
  const response = await stageMemCommandIntercept({
    enabled: true, protocol: "responses", userText: "mem:status", agentSource: "codex",
    body: { messages: [{ role: "user", content: "mem:status" }] },
    sessionInfo, spaceId: "s", userId: "u", createTdaiClientFn, isStream: false,
    ...overrides,
  } as MemCommandInterceptInput);
  expect(createTdaiClientFn).not.toHaveBeenCalled();
  expect(response?.status).toBe(200);
  return response!.text();
}

describe("mem:status", () => {
  it("documents the command and leaves follow-up questions alone", () => {
    expect(getHelpText()).toContain("mem:status");
    expect(parseCommandFromText("MEM:STATUS help")).toBeNull();
  });
  it("shows only the selected bindings and effective flags", async () => {
    const text = await query({ sessionInfo: { ...sessionInfo, task_id: "task1" },
      assetCapabilities: { skill: false, chat_memory: true, code_graph: false, llm_wiki: true } });
    for (const value of ["team1", "agent1", "task1", "Memory：开启", "Skill：关闭"]) expect(text).toContain(value);
    expect(text).not.toContain("secret");
  });
  it.each(["openai", "anthropic", "responses"] as const)("renders %s streams", async protocol => {
    const text = await query({ protocol, agentSource: "claude-code", isStream: true });
    expect(text).toContain("未绑定");
    expect(text).toContain("Memory：未知");
  });
  it.each([{ userId: "other" }, { spaceId: "other" }, { injectionSkipped: true }, { sessionInfo: null }])(
    "does not expose unavailable bindings %o", async overrides => {
      expect(await query(overrides)).not.toContain("team1");
    });
});
