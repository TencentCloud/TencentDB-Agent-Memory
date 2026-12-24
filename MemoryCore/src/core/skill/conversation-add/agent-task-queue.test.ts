import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSkillAgentTaskQueue, type AgentTuple } from "./agent-task-queue.js";

const tuple: AgentTuple = {
  instance_id: "instance",
  space_id: "space",
  user_id: "user",
  team_id: "team",
  agent_id: "agent",
};

describe("LocalSkillAgentTaskQueue extract lock renewal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews before expiry", async () => {
    const queue = new LocalSkillAgentTaskQueue();
    const handle = await queue.acquireExtractLock(tuple, 10);
    expect(handle).not.toBeNull();

    vi.setSystemTime(Date.now() + 5);
    await expect(queue.renewExtractLock(handle!, 20)).resolves.toBe(true);
  });

  it("rejects renewal once the lock has expired", async () => {
    const queue = new LocalSkillAgentTaskQueue();
    const handle = await queue.acquireExtractLock(tuple, 10);
    expect(handle).not.toBeNull();

    vi.setSystemTime(Date.now() + 10);
    await expect(queue.renewExtractLock(handle!, 20)).resolves.toBe(false);
  });

  it("lets a new caller acquire the expired lock", async () => {
    const queue = new LocalSkillAgentTaskQueue();
    const handle = await queue.acquireExtractLock(tuple, 10);
    expect(handle).not.toBeNull();

    vi.setSystemTime(Date.now() + 11);
    await expect(queue.renewExtractLock(handle!, 20)).resolves.toBe(false);
    await expect(queue.acquireExtractLock(tuple, 10)).resolves.not.toBeNull();
  });

  it("rejects renewal by a handle with the wrong token", async () => {
    const queue = new LocalSkillAgentTaskQueue();
    const handle = await queue.acquireExtractLock(tuple, 10);
    expect(handle).not.toBeNull();

    await expect(
      queue.renewExtractLock({ key: handle!.key, token: "stale" }, 20),
    ).resolves.toBe(false);
  });
});
