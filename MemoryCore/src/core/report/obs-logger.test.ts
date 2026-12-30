import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("./factory.js", () => ({
  getObservabilityBackend: () => ({ log: backend }),
}));

describe("obsLogger", () => {
  let dir: string;

  beforeEach(() => {
    // FileLogger captures LOG_PATH when the module is first loaded.
    vi.resetModules();
    dir = mkdtempSync(join(tmpdir(), "obs-logger-"));
    vi.stubEnv("LOG_PATH", dir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([undefined, "info"])("keeps worker polls out of the file at LOG_LEVEL=%s", async (level) => {
    vi.stubEnv("LOG_LEVEL", level);
    const { obsLogger } = await import("./obs-logger.js");

    obsLogger.debug("skill.worker.acquire_lock", { acquired: false });
    obsLogger.info("skill.worker.started");

    expect(backend.debug).toHaveBeenCalledWith("skill.worker.acquire_lock", { acquired: false });
    expect(backend.info).toHaveBeenCalledTimes(1);
    const log = readFileSync(join(dir, "observability.log"), "utf8");
    expect(log).toContain("[INFO] skill.worker.started");
    expect(log).not.toContain("skill.worker.acquire_lock");
  });

  it("writes worker diagnostics to the file when debug logging is requested", async () => {
    vi.stubEnv("LOG_LEVEL", "debug");
    const { obsLogger } = await import("./obs-logger.js");

    obsLogger.debug("skill.worker.acquire_lock", { acquired: false });

    const log = readFileSync(join(dir, "observability.log"), "utf8");
    expect(log).toContain("[DEBUG] skill.worker.acquire_lock");
  });
});
