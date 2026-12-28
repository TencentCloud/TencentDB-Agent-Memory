import { beforeEach, describe, expect, it, vi } from "vitest";
import { TcvdbSkillStore } from "./skill-store.js";

const client = vi.hoisted(() => ({
  createDatabase: vi.fn(),
  createCollection: vi.fn(),
  query: vi.fn(),
  count: vi.fn(),
  update: vi.fn(),
}));

vi.mock("./client.js", () => ({
  TcvdbClient: class {
    createDatabase = client.createDatabase;
    createCollection = client.createCollection;
    query = client.query;
    count = client.count;
    update = client.update;
  },
  TcvdbApiError: class extends Error {},
}));

function makeDocuments(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `row-${i}`, skill_id: `skill-${i}`, version: 1, is_head: 1,
    team_id: "team-a", owner_agent_id: "agent-a", user_id: "user-a", task_id: "task-a",
    name: `unrelated-${i}`, description: "test skill", content: "test content",
    content_hash: `hash-${i}`, storage_dir: `skills/skill-${i}/v1`, status: "active",
    created_at_ms: count - i, updated_at_ms: count - i,
  }));
}

describe("TcvdbSkillStore prefix listing", () => {
  let documents: ReturnType<typeof makeDocuments>;
  let store: TcvdbSkillStore;
  const warn = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    documents = [];
    client.createDatabase.mockResolvedValue(false);
    client.createCollection.mockResolvedValue(undefined);
    client.update.mockResolvedValue(undefined);
    client.count.mockImplementation(async () => documents.length);
    client.query.mockImplementation(async (_collection, params) => ({
      documents: documents.slice(params.offset ?? 0, (params.offset ?? 0) + params.limit),
    }));
    store = new TcvdbSkillStore({
      url: "https://example.test", username: "root", apiKey: "test-key",
      database: "test", embeddingModel: "test-model", timeout: 1000,
      logger: { info: vi.fn(), warn, error: vi.fn() },
    });
    store.init();
  });

  it("finds the only match beyond the first 1000 rows", async () => {
    documents = makeDocuments(1001);
    documents[1000].name = "billing-release";

    const result = await store.listSkills({ team_id: "team-a", name_prefix: "billing-" });

    expect(result.total).toBe(1);
    expect(result.items.map((s) => s.name)).toEqual(["billing-release"]);
    expect(client.query.mock.calls.map(([, params]) => params.offset ?? 0)).toEqual([0, 1000]);
    for (const [, params] of client.query.mock.calls) {
      expect(params.filter).toBe('is_head=1 and team_id="team-a" and status="active"');
      expect(params.limit).toBe(1000);
    }
  });

  it("applies the requested offset and limit after filtering all pages", async () => {
    documents = makeDocuments(1003);
    for (const i of [998, 1000, 1002]) documents[i].name = `billing-${i}`;

    const result = await store.listSkills({ name_prefix: "billing-", offset: 1, limit: 1 });

    expect(result.total).toBe(3);
    expect(result.items.map((s) => s.name)).toEqual(["billing-1000"]);
  });

  it("reads the empty final page when the row count is an exact page multiple", async () => {
    documents = makeDocuments(2000);
    documents[999].name = "billing-first";
    documents[1999].name = "billing-last";

    const result = await store.listSkills({ name_prefix: "billing-" });

    expect(result.total).toBe(2);
    expect(result.items.map((s) => s.name)).toEqual(["billing-first", "billing-last"]);
    expect(client.query.mock.calls.map(([, params]) => params.offset ?? 0)).toEqual([0, 1000, 2000]);
  });

  it("chooses the duplicate-head winner across pages before paginating", async () => {
    documents = makeDocuments(1001);
    documents[0].name = "billing-release";
    Object.assign(documents[1000], { name: "billing-release", skill_id: "skill-0", version: 2 });

    const result = await store.listSkills({ name_prefix: "billing-", limit: 1 });

    expect(result.total).toBe(1);
    expect(result.items[0].row_id).toBe("row-1000");
    expect(result.items[0].version).toBe(2);
    expect(client.update).toHaveBeenCalledWith("test_skills", {
      documentIds: ["row-0"], update: { is_head: 0 },
    });
  });

  it("returns an empty result for an empty catalog", async () => {
    await expect(store.listSkills({ name_prefix: "billing-" })).resolves.toEqual({ items: [], total: 0 });
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it("keeps prefix matching literal", async () => {
    documents = makeDocuments(2);
    documents[0].name = "billing_%release";
    documents[1].name = "billing-other";

    const result = await store.listSkills({ name_prefix: "billing_%" });

    expect(result.total).toBe(1);
    expect(result.items[0].name).toBe("billing_%release");
  });

  it("preserves the empty-result fallback when a later page fails", async () => {
    documents = makeDocuments(1001);
    documents[0].name = "billing-release";
    client.query.mockImplementationOnce(async () => ({ documents: documents.slice(0, 1000) }))
      .mockRejectedValueOnce(new Error("page unavailable"));

    await expect(store.listSkills({ name_prefix: "billing-" })).resolves.toEqual({ items: [], total: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("page unavailable"));
    expect(client.update).not.toHaveBeenCalled();
  });

  it("keeps listings without a prefix on the existing server pagination path", async () => {
    documents = makeDocuments(4);

    const result = await store.listSkills({ offset: 1, limit: 2 });

    expect(result.total).toBe(4);
    expect(result.items.map((s) => s.skill_id)).toEqual(["skill-1", "skill-2"]);
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.count).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenCalledWith("test_skills", expect.objectContaining({ offset: 1, limit: 2 }));
  });
});
