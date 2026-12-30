import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import registerOpenClawClientPlugin from "../../../openclaw-plugin/index.js";
import { buildProfileIsolationScope } from "../profile/profile-scope.js";
import { syncSceneIndex } from "../scene/scene-index.js";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryClient, type Transport } from "../../../../sdk/memory-core/typescript/src/index.js";
import { performRecall } from "../../../openclaw-plugin/src/hooks/recall.js";
import { handleReadCos } from "../../../openclaw-plugin/src/tools/read-cos.js";
import { parseConfig } from "../../config.js";
import { handleV2Route, type V2RouterDeps } from "../../gateway/v2-router.js";
import { codePointLength } from "../profile/profile-length.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { performAutoRecall } from "./auto-recall.js";

function createInProcessGatewayTransport(storage: StorageAdapter): Transport {
  const noopLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  const deps: V2RouterDeps = {
    getStore: () => undefined,
    getEmbedding: () => undefined,
    getStorage: () => storage,
    logger: noopLogger,
    deployMode: "standalone",
    isolationConfig: {
      enforce: true,
      legacyCompatMode: false,
      legacyPlaceholder: "default",
    },
    v3StrictIsolation: true,
  };

  return {
    async post<T>(pathname: string, body: Record<string, unknown>): Promise<T> {
      let status = 500;
      let envelope: any = null;
      const fakeReq = {
        headers: {
          authorization: "Bearer test-key",
          "x-tdai-service-id": "svc-test",
        },
      } as any;
      const fakeRes = {} as any;

      const handled = await handleV2Route(
        fakeReq,
        fakeRes,
        pathname,
        "POST",
        async () => body as any,
        (_res, code, payload) => {
          status = code;
          envelope = payload;
        },
        deps,
      );
      if (!handled) {
        throw new Error(`Unhandled route: ${pathname}`);
      }
      if (status !== 200 || envelope?.code !== 0) {
        throw new Error(`Gateway error (${status}): ${JSON.stringify(envelope)}`);
      }
      return envelope.data as T;
    },
  };
}

describe("Recall profile & scene navigation length caps (#2085)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-recall-cap-"));
    await fs.mkdir(path.join(tmpDir, "scene_blocks"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, ".metadata"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("caps legacy 3364-char persona and 15 x 392-char scene summaries deterministically on first recall", async () => {
    const bloatedPersona = `# User Narrative Profile\n\n${"历史超长画像段落，每轮注入上下文。".repeat(210)}`; // 3570+ code points
    const bloatedSummary = "历史超长场景摘要内容，原本长达三百九十二字未受约束。".repeat(16); // 416 code points

    // Default isolation resolves to `profiles/team%3Adefault%7Cagent%3Adefault/`
    const scopedDir = path.join(tmpDir, "profiles", encodeURIComponent("team:default|agent:default"));
    await fs.mkdir(path.join(scopedDir, ".metadata"), { recursive: true });

    await fs.writeFile(
      path.join(scopedDir, "persona.md"),
      `${bloatedPersona}\n\n---\n## 🗺️ Scene Navigation\nstale embedded nav`,
      "utf-8",
    );

    const entries = Array.from({ length: 15 }, (_, idx) => ({
      filename: `scene_${idx + 1}.md`,
      summary: bloatedSummary,
      heat: 100 - idx,
      created: "2026-12-01T00:00:00.000Z",
      updated: "2026-12-05T00:00:00.000Z",
    }));
    await fs.writeFile(
      path.join(scopedDir, ".metadata", "scene_index.json"),
      JSON.stringify(entries, null, 2),
      "utf-8",
    );

    const chatCfg = parseConfig({});
    const first = await performAutoRecall({
      userText: "",
      actorId: "u1",
      sessionKey: "s1",
      cfg: chatCfg,
      pluginDataDir: tmpDir,
    });
    const second = await performAutoRecall({
      userText: "",
      actorId: "u1",
      sessionKey: "s1",
      cfg: chatCfg,
      pluginDataDir: tmpDir,
    });

    expect(first?.appendSystemContext).toBeDefined();
    // Byte-for-byte deterministic across repeated turns for KV prompt caching
    expect(second?.appendSystemContext).toBe(first?.appendSystemContext);

    expect(first?.recalledL3Persona).toBeTruthy();
    expect(codePointLength(first!.recalledL3Persona!)).toBeLessThanOrEqual(2000);
    expect(first!.appendSystemContext).not.toContain("stale embedded nav");

    // Verify all 15 Summary lines are <= 200 code points while preserving paths and tools guide
    const summaryLines = first!.appendSystemContext!
      .split("\n")
      .filter((line) => line.startsWith("Summary: "));
    expect(summaryLines).toHaveLength(15);
    for (const line of summaryLines) {
      expect(codePointLength(line.slice("Summary: ".length))).toBeLessThanOrEqual(200);
    }
    expect(first!.appendSystemContext).toContain("<memory-tools-guide>");

    // Code mode respects the stricter 1200-code-point persona limit
    const codeCfg = parseConfig({ persona: { promptMode: "code" } });
    const codeRecall = await performAutoRecall({
      userText: "",
      actorId: "u1",
      sessionKey: "s1",
      cfg: codeCfg,
      pluginDataDir: tmpDir,
    });
    expect(codePointLength(codeRecall!.recalledL3Persona!)).toBeLessThanOrEqual(1200);
  });

  it("handles standalone HTTP openclaw-plugin embedded nav stripping, includeSceneNav=false, and partial RPC failure", async () => {
    const serverPersonaWithNav =
      `# User Narrative Profile\n\nBody quotes \`## 🗺️ Scene Navigation\` mid-line in normal prose. ` +
      `${"画像补充信息。".repeat(320)}\n\n---\n## 🗺️ Scene Navigation (Scene Index)\n### Path: scene_blocks/leaked.md\nSummary: ${"x".repeat(400)}`;
    const bloatedScenarioSummary = "服务端 scenario/ls 返回的三百九十二字超长摘要测试🔥".repeat(14);

    const fakeClient = {
      searchAtomic: vi.fn(async () => ({ items: [] })),
      readCore: vi.fn(async () => ({ content: serverPersonaWithNav })),
      listScenarios: vi.fn(async () => ({
        entries: [
          { path: "foo.md", summary: bloatedScenarioSummary },
          { path: "scene_blocks/already-prefixed.md", summary: "concise summary" },
          { path: "subdir/" },
        ],
      })),
    } as any;

    // 1. includeSceneNav=false must NOT leak embedded Scene Navigation from /core/read
    const noNavRes = await performRecall(fakeClient, {
      query: "hi",
      maxResults: 5,
      includePersona: true,
      includeSceneNav: false,
    });
    expect(noNavRes.appendSystemContext).not.toContain("scene_blocks/leaked.md");
    expect(noNavRes.appendSystemContext).not.toContain("\n## 🗺️ Scene Navigation");
    const personaMatch = noNavRes.appendSystemContext!.match(
      /<user-persona>\n([\s\S]*?)\n<\/user-persona>/,
    );
    expect(personaMatch).not.toBeNull();
    expect(personaMatch![1]).toContain("Body quotes `## 🗺️ Scene Navigation` mid-line");
    expect(codePointLength(personaMatch![1]!)).toBeLessThanOrEqual(2000);

    // 2. includeSceneNav=true prefixes `scene_blocks/`, caps summary <= 200, and skips directories
    const withNavRes = await performRecall(fakeClient, {
      query: "hi",
      maxResults: 5,
      includePersona: true,
      includeSceneNav: true,
    });
    expect(withNavRes.appendSystemContext).not.toContain("scene_blocks/leaked.md");
    expect(withNavRes.appendSystemContext).not.toContain("subdir/");
    expect(withNavRes.appendSystemContext).toContain("- `scene_blocks/already-prefixed.md` — concise summary");

    const fooNavLine = withNavRes.appendSystemContext!
      .split("\n")
      .find((line) => line.startsWith("- `scene_blocks/foo.md` — "));
    expect(fooNavLine).toBeDefined();
    expect(codePointLength(fooNavLine!.slice("- `scene_blocks/foo.md` — ".length))).toBeLessThanOrEqual(200);

    // 3. Partial failure: listScenarios rejects -> degrades gracefully without leaking embedded nav
    fakeClient.listScenarios.mockRejectedValueOnce(new Error("network timeout"));
    const degradedRes = await performRecall(fakeClient, {
      query: "hi",
      maxResults: 5,
      includePersona: true,
      includeSceneNav: true,
    });
    expect(degradedRes.appendSystemContext).toContain("<user-persona>");
    expect(degradedRes.appendSystemContext).not.toContain("scene_blocks/leaked.md");
  });

  it("reads the right isolated foo.md and persona.md via client.readScenario/readCore and registered tdai_read_file across two scopes sharing the same Gateway", async () => {
    const storage = new StorageAdapter(new LocalStorageBackend(tmpDir));

    // Seed pre-existing L2 scene `foo.md` + L3 `persona.md` in two isolated tenant scopes
    for (const [teamId, label, char] of [
      ["team-alpha", "Alpha", "甲"],
      ["team-beta", "Beta", "乙"],
    ] as const) {
      const scope = buildProfileIsolationScope({ teamId, agentId: "agent-shared" });
      const scopedDir = path.join(tmpDir, "profiles", encodeURIComponent(scope));
      await fs.mkdir(path.join(scopedDir, "scene_blocks"), { recursive: true });
      await fs.mkdir(path.join(scopedDir, ".metadata"), { recursive: true });
      await fs.writeFile(
        path.join(scopedDir, "persona.md"),
        `# ${label} Persona\n\n${`${label} 画像详情。`.repeat(260)}`,
        "utf-8",
      );
      await fs.writeFile(
        path.join(scopedDir, "scene_blocks", "foo.md"),
        [
          "-----META-START-----",
          "created: 2026-12-01T00:00:00.000Z",
          "updated: 2026-12-06T00:00:00.000Z",
          `summary: ${label} 场景摘要 ${char.repeat(300)}`,
          "heat: 5",
          "-----META-END-----",
          "",
          `## ${label} Exclusive Content`,
          `Only visible to ${teamId}.`,
        ].join("\n"),
        "utf-8",
      );
      await syncSceneIndex(scopedDir);
    }

    const transport = createInProcessGatewayTransport(storage);
    const clientAlpha = new MemoryClient(transport, {
      team_id: "team-alpha",
      agent_id: "agent-shared",
      user_id: "user-1",
    });
    const clientBeta = new MemoryClient(transport, {
      team_id: "team-beta",
      agent_id: "agent-shared",
      user_id: "user-1",
    });
    vi.spyOn(clientAlpha, "searchAtomic").mockResolvedValue({ items: [], total: 0 } as any);
    vi.spyOn(clientBeta, "searchAtomic").mockResolvedValue({ items: [], total: 0 } as any);

    const alphaRecall = await performRecall(clientAlpha, {
      query: "check",
      maxResults: 5,
      includePersona: true,
      includeSceneNav: true,
    });
    const betaRecall = await performRecall(clientBeta, {
      query: "check",
      maxResults: 5,
      includePersona: true,
      includeSceneNav: true,
    });

    // Both isolated recalls render `- \`scene_blocks/foo.md\` — <capped <=200 summary>`
    const alphaNavLine = alphaRecall.appendSystemContext!
      .split("\n")
      .find((l) => l.startsWith("- `scene_blocks/foo.md` — "));
    const betaNavLine = betaRecall.appendSystemContext!
      .split("\n")
      .find((l) => l.startsWith("- `scene_blocks/foo.md` — "));
    expect(alphaNavLine).toContain("Alpha 场景摘要");
    expect(betaNavLine).toContain("Beta 场景摘要");
    expect(codePointLength(alphaNavLine!.slice("- `scene_blocks/foo.md` — ".length))).toBeLessThanOrEqual(200);
    expect(codePointLength(betaNavLine!.slice("- `scene_blocks/foo.md` — ".length))).toBeLessThanOrEqual(200);

    const navPath = alphaNavLine!.match(/^- `([^`]+)`/)?.[1]!;
    expect(navPath).toBe("scene_blocks/foo.md");

    // Unscoped COS reader has NO team/agent/user prefix and must NOT be called for profile files
    const unscopedReader = {
      read: vi.fn(async () => {
        throw new Error("unscoped MemoryFileReader must not be used for isolated profile files");
      }),
    } as any;

    const alphaRead = await handleReadCos(unscopedReader, { path: navPath }, undefined, clientAlpha);
    const betaRead = await handleReadCos(unscopedReader, { path: navPath }, undefined, clientBeta);
    expect(alphaRead.content[0]?.text).toContain("## Alpha Exclusive Content");
    expect(alphaRead.content[0]?.text).not.toContain("Beta Exclusive Content");
    expect(betaRead.content[0]?.text).toContain("## Beta Exclusive Content");
    expect(betaRead.content[0]?.text).not.toContain("Alpha Exclusive Content");

    const alphaCoreRead = await handleReadCos(unscopedReader, { path: "persona.md" }, undefined, clientAlpha);
    const betaCoreRead = await handleReadCos(unscopedReader, { path: "persona.md" }, undefined, clientBeta);
    expect(alphaCoreRead.content[0]?.text).toContain("# Alpha Persona");
    expect(betaCoreRead.content[0]?.text).toContain("# Beta Persona");

    const missingRead = await handleReadCos(
      unscopedReader,
      { path: "scene_blocks/nonexistent.md" },
      undefined,
      clientBeta,
    );
    expect(missingRead.content[0]?.text).toContain("File not found");
    expect(unscopedReader.read).not.toHaveBeenCalled();

    for (const key of ["foo.md", "notes/project.md"]) {
      unscopedReader.read.mockResolvedValueOnce("ordinary object");
      const result = await handleReadCos(unscopedReader, { path: key }, undefined, clientAlpha);
      expect(result.content[0]?.text).toBe("ordinary object");
      expect(unscopedReader.read).toHaveBeenLastCalledWith(key);
    }

    // End-to-end check on wired `openclaw-plugin/index.ts` `register(api)` -> `tdai_read_file.execute`
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      const bodyJson = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : {};
      const handled = await handleV2Route(
        req,
        res,
        url.pathname,
        req.method ?? "POST",
        async () => bodyJson,
        (r, code, payload) => {
          r.statusCode = code;
          r.setHeader("content-type", "application/json");
          r.end(JSON.stringify(payload));
        },
        {
          getStore: () => undefined,
          getEmbedding: () => undefined,
          getStorage: () => storage,
          logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
          deployMode: "standalone",
          isolationConfig: { enforce: true, legacyCompatMode: false, legacyPlaceholder: "default" },
          v3StrictIsolation: true,
        },
      );
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const buildRegisteredReadTool = (teamId: string) => {
        const tools = new Map<string, any>();
        registerOpenClawClientPlugin({
          pluginConfig: {
            server: {
              url: `http://127.0.0.1:${port}`,
              apiKey: "test-key",
              instanceId: "svc-test",
              teamId,
              agentId: "agent-shared",
              userId: "user-1",
            },
            capture: { enabled: false },
          },
          logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
          registerTool: (def: any) => tools.set(def.name, def),
          on: () => {},
        });
        return tools.get("tdai_read_file");
      };

      const alphaTool = buildRegisteredReadTool("team-alpha");
      const betaTool = buildRegisteredReadTool("team-beta");
      const alphaToolOut = await alphaTool.execute("tc-1", { path: navPath });
      const betaToolOut = await betaTool.execute("tc-2", { path: navPath });
      expect(alphaToolOut.content[0]?.text).toContain("## Alpha Exclusive Content");
      expect(betaToolOut.content[0]?.text).toContain("## Beta Exclusive Content");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
