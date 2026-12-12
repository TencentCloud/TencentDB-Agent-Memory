import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const request = { prompt: "probe", taskId: "l1-extraction" };
const method = () => vi.fn(async (_params: { sessionId: string; sessionPersistence?: string }) => ({
  meta: { durationMs: 1 },
  payloads: [{ text: " first" }, { text: "second " }],
}));

let root: string;
let api: typeof import("./clean-context-runner.js");

function host(version: string) {
  fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "openclaw", version }));
}

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(join(tmpdir(), "runner-persistence-"));
  vi.stubEnv("OPENCLAW_ROOT", root);
  api = await import("./clean-context-runner.js");
});

afterEach(() => {
  api.setPreferredEmbeddedAgentRuntime(undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("L1 transcript persistence (#2065)", () => {
  it.each([
    ["2026.9.1", "l1-extraction", true],
    ["2026.11.3", "l1-conflict-detection", true],
    ["2026.11.3", "scene-extract", false],
    ["2026.11.3", "l1-extraction-preview", false],
    ["2026.9.1-beta.1", "l1-extraction", false],
    ["2026.9.1-1", "l1-extraction", false],
    ["2026.9.2-beta.1", "l1-extraction", true],
    ["2026.8.2", "l1-extraction", false],
    ["2026.4.24", "l1-extraction", false],
    ["unknown", "l1-conflict-detection", false],
  ] as const)("host %s, task %s, detached %s", async (version, taskId, detached) => {
    host(version);
    const invoke = method();
    const runner = new api.CleanContextRunner({ config: {}, agentRuntime: { runEmbeddedPiAgent: invoke } });
    await expect(runner.run({ ...request, taskId })).resolves.toBe("first\nsecond");
    expect(invoke).toHaveBeenCalledTimes(1);
    const [params] = invoke.mock.calls[0];
    if (detached) {
      expect(params.sessionPersistence).toBe("detached");
    } else {
      expect(params).not.toHaveProperty("sessionPersistence");
    }
    expect(params).not.toHaveProperty("hidden");
  });

  it.each([
    ["2026.11.3", "2026.4.24", true],
    ["2026.4.24", "2026.11.3", false],
  ] as const)("uses the selected registration %s if an instance of %s is empty", async (registered, instance, detached) => {
    const invoke = method();
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedPiAgent: invoke }, registered);
    const read = vi.fn(() => undefined);
    const agentRuntime = { get runEmbeddedPiAgent() { return read(); } };
    const runner = new api.CleanContextRunner({ config: {}, agentRuntime, hostVersion: instance });
    await runner.run(request);
    expect(read).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(1);
    if (detached) expect(invoke.mock.calls[0][0].sessionPersistence).toBe("detached");
    else expect(invoke.mock.calls[0][0]).not.toHaveProperty("sessionPersistence");
  });

  it("uses the registered version without a package root and clears it on re-registration", async () => {
    const invoke = method();
    const agent = { runEmbeddedPiAgent: invoke };
    const runner = new api.CleanContextRunner({ config: {} });
    api.setPreferredEmbeddedAgentRuntime(agent, "2026.11.3");
    await runner.run(request);
    api.setPreferredEmbeddedAgentRuntime(agent, "2026.4.24");
    await runner.run(request);
    api.setPreferredEmbeddedAgentRuntime(agent);
    await runner.run(request);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls[0][0].sessionPersistence).toBe("detached");
    expect(invoke.mock.calls[1][0]).not.toHaveProperty("sessionPersistence");
    expect(invoke.mock.calls[2][0]).not.toHaveProperty("sessionPersistence");
  });
});
