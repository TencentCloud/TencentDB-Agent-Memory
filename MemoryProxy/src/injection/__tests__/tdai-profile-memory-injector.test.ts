import { afterEach, describe, expect, it, vi } from "vitest";

import { TdaiClient } from "../../tdai/client.js";
import * as fixedAssetMod from "../injectors/tdai-fixed-asset.js";
import {
  TdaiProfileMemoryInjector,
  capProfileText,
  capSceneSummary,
  stripSceneNavigation,
} from "../injectors/tdai-profile-memory-injector.js";

describe("TdaiProfileMemoryInjector code-point caps (#2085)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("caps L3 to <= 2000 code points and L2 summary to <= 200 code points across self/imported and prewarm/execute", async () => {
    const bloatedPersona =
      `# User Narrative Profile\n\n` +
      `${"代理侧注入的长期画像内容🔥，超过两千码点时必须确定性截断。".repeat(120)}\n\n` +
      `---\n## 🗺️ Scene Navigation (Scene Index)\nlegacy embedded nav`;
    const bloatedSummary = "多行超长摘要\n".concat("用于代理注入预算校验🚀".repeat(40));

    vi.spyOn(fixedAssetMod, "resolveFixedAssetCtxs").mockResolvedValue([
      {
        teamId: "t1",
        userId: "u1",
        agentId: "agt_self",
        agentName: "self-agent",
        isSelf: true,
      },
      {
        teamId: "t1",
        userId: "u1",
        agentId: "agt_shared",
        agentName: "shared-agent",
        isSelf: false,
      },
    ]);

    vi.spyOn(TdaiClient.prototype, "readL3ForCtx").mockImplementation(async (ctx) => ({
      content: `${ctx.agentId}: ${bloatedPersona}`,
      version: 1,
    }));
    vi.spyOn(TdaiClient.prototype, "listL2ForCtx").mockResolvedValue([
      { path: "scene_blocks/arch.md", summary: bloatedSummary },
      { path: "scene_blocks/empty.md" },
    ]);

    const injector = new TdaiProfileMemoryInjector({
      enabled: true,
      endpoint: "http://127.0.0.1:9999",
      apiKey: "tok",
      serviceId: "svc",
      writeL0: true,
      recallL1: true,
      injectL2L3: true,
      l1Limit: 5,
      l2Limit: 15,
      timeoutMs: 1000,
    });

    const sessionInfo = {
      session_id: "sess_1",
      team_id: "t1",
      user_id: "u1",
      agent_id: "agt_self",
      space_id: "svc",
    } as any;

    const execBlocks = await injector.execute({
      messages: [],
      tools: [],
      requestParams: {},
      metadata: {
        protocol: "anthropic",
        traceId: "tr_1",
        keyId: "k1",
        modelId: "m1",
        stream: false,
        agentSource: "chat",
        custom: { session: sessionInfo },
      },
    });

    const prewarmBlocks = await injector.prewarm({
      keyId: "k1",
      userId: "u1",
      agentSource: "claude-code",
      sessionInfo,
      agentDetail: null,
      taskDetail: null,
    });

    expect(execBlocks).toHaveLength(1);
    expect(prewarmBlocks).toEqual(execBlocks);

    const rendered = execBlocks[0]!.content;
    expect(rendered).not.toContain("legacy embedded nav");
    expect(rendered).not.toContain("...[truncated");
    expect(rendered).not.toContain("\uFFFD");

    const l3Matches = [...rendered.matchAll(/<l3_core_memory>\n([\s\S]*?)\n<\/l3_core_memory>/g)];
    expect(l3Matches).toHaveLength(2);
    for (const m of l3Matches) {
      expect(Array.from(m[1]!).length).toBeLessThanOrEqual(2000);
    }

    const summaryLines = rendered
      .split("\n")
      .filter((l) => l.startsWith("- `scene_blocks/arch.md` — "));
    expect(summaryLines).toHaveLength(2);
    for (const line of summaryLines) {
      const summaryText = line.slice("- `scene_blocks/arch.md` — ".length);
      expect(Array.from(summaryText).length).toBeLessThanOrEqual(200);
    }

    expect(capProfileText(capProfileText(bloatedPersona, 2000), 2000)).toBe(
      capProfileText(bloatedPersona, 2000),
    );
    expect(capSceneSummary(capSceneSummary(bloatedSummary, 200), 200)).toBe(
      capSceneSummary(bloatedSummary, 200),
    );
  });

  it("handles entity-at-0, full escaped-tag cut sweep, orphan heading before paragraph break, Unicode separators, and anchored CRLF/LF stripSceneNavigation", () => {
    expect(capProfileText("&amp;xyz", 4)).toBe("…");
    expect(capProfileText(`${"a".repeat(80)}\n## Title\n\n${"b".repeat(50)}`, 100)).toBe(
      `${"a".repeat(80)}…`,
    );

    for (const sample of ["&lt;/user-persona&gt;rest", "prefix &lt;/user-persona&gt; rest"]) {
      for (let limit = 1; limit <= sample.length + 2; limit++) {
        const out = capProfileText(sample, limit);
        expect(Array.from(out).length).toBeLessThanOrEqual(limit);
        const withoutCompleteTags = out.replace(/&lt;\/?[a-zA-Z0-9_-]+&gt;/g, "");
        expect(withoutCompleteTags).not.toContain("&lt;");
        expect(withoutCompleteTags).not.toMatch(/&[a-zA-Z0-9#]*…$/);
      }
    }

    expect(capSceneSummary("left\u2028middle\u2029right", 200)).toBe("left middle right");

    expect(
      stripSceneNavigation(
        "# Persona\r\n\r\nBody quotes `## 🗺️ Scene Navigation` inline.\r\n\r\n---\r\n## 🗺️ Scene Navigation (Scene Index)\r\n- a.md",
      ),
    ).toBe("# Persona\r\n\r\nBody quotes `## 🗺️ Scene Navigation` inline.");
    expect(stripSceneNavigation("# Persona\n\nBody\n## 🗺️ Scene Navigation\n- a.md")).toBe(
      "# Persona\n\nBody",
    );
  });
});
