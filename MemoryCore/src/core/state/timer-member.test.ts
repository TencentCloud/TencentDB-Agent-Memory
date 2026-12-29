import { describe, expect, it } from "vitest";
import {
  buildPipelineTimerMember,
  legacyPipelineTimerMember,
  normalizePipelineTenant,
  parsePipelineTimerMember,
} from "./timer-member.js";
import { LocalStateBackend } from "./local-backend.js";

describe("pipeline timer member tenant normalization", () => {
  it("normalizes missing/empty team and agent to default", () => {
    expect(normalizePipelineTenant()).toEqual({ teamId: "default", agentId: "default" });
    expect(normalizePipelineTenant("", "")).toEqual({ teamId: "default", agentId: "default" });
    expect(normalizePipelineTenant("team-a", "agent-a")).toEqual({ teamId: "team-a", agentId: "agent-a" });
  });

  it("always builds and parses a scoped member, and legacy members still parse to default scope", () => {
    const sessionKey = "profile:team:default|agent:default|session:s1";
    const member = buildPipelineTimerMember(sessionKey, "L2_schedule");
    expect(member.startsWith("scope:team:default|agent:default|session:")).toBe(true);
    const parsed = parsePipelineTimerMember(member);
    expect(parsed).toMatchObject({
      sessionId: sessionKey,
      timerType: "L2_schedule",
      taskType: "L2",
      teamId: "default",
      agentId: "default",
    });

    const legacy = parsePipelineTimerMember(legacyPipelineTimerMember(sessionKey, "L2_schedule"));
    expect(legacy).toMatchObject({
      sessionId: sessionKey,
      taskType: "L2",
      teamId: "default",
      agentId: "default",
    });
  });

  it("LocalStateBackend reads the same state key with omitted and default tenant", async () => {
    const backend = new LocalStateBackend();
    await backend.updateSessionState("inst", "profile:team:default|agent:default|session:s1", {
      last_extraction_updated_time: "2026-01-01T00:00:00.000Z",
    });
    const hit = await backend.getSessionState(
      "inst",
      "profile:team:default|agent:default|session:s1",
      "default",
      "default",
    );
    expect(hit?.last_extraction_updated_time).toBe("2026-01-01T00:00:00.000Z");
  });
});
