import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSkillAgentTaskQueue } from "./agent-task-queue.js";

describe("LocalSkillAgentTaskQueue.renewExtractLock", () => {
  const agent = {
    instance_id: "i", space_id: "s", user_id: "u", team_id: "t", agent_id: "a",
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([9, 10, 11])("checks a 10 ms lease at age %i ms", async (age) => {
    vi.useFakeTimers();
    const queue = new LocalSkillAgentTaskQueue();
    const lock = await queue.acquireExtractLock(agent, 10);
    expect(lock).not.toBeNull();

    vi.advanceTimersByTime(age);
    expect(await queue.renewExtractLock(lock!, 20)).toBe(age < 10);
    vi.advanceTimersByTime(1);
    const next = await queue.acquireExtractLock(agent, 10);
    if (age < 10) {
      expect(next).toBeNull();
    } else {
      expect(next).not.toBeNull();
      expect(await queue.renewExtractLock(lock!, 20)).toBe(false);
    }
  });
});
