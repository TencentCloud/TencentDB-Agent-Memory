import { expect, it, vi } from "vitest";
import { MemoryClient } from "../src/v3/client.js";

it("counts the legacy session ID after trimming and deduplication", async () => {
  const post = vi.fn().mockResolvedValue({});
  const client = new MemoryClient({ post }, { team_id: "t", agent_id: "a", user_id: "u" });
  const session_ids = Array.from({ length: 100 }, (_, i) => String(i));

  expect(() => client.deleteConversation({ session_ids, session_id: "extra" })).toThrow(/at most 100/);
  expect(() => client.deleteConversation({ session_id: " " })).toThrow(/non-empty/);
  expect(post).not.toHaveBeenCalled();

  await client.deleteConversation({ session_ids, session_id: " 42 " });
  expect(post.mock.calls[0][1].session_ids).toEqual(session_ids);
});
