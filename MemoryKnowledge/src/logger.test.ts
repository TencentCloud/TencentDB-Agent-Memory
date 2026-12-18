/**
 * Regression tests for the Knowledge logger:
 * - https://github.com/TencentCloud/TencentDB-Agent-Memory/issues/1264 (gap 1):
 *   local-time ISO 8601 timestamps with an explicit offset (instead of bare UTC).
 * - https://github.com/TencentCloud/TencentDB-Agent-Memory/issues/766:
 *   diagnostics must go to stderr, never stdout — the MCP stdio transport
 *   reads JSON-RPC from stdout, so log lines written there corrupt the stream.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "./logger.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createLogger timestamp", () => {
  it("emits local time with an explicit UTC offset, not bare UTC", () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    createLogger("test-tag").info("hello");

    expect(stderr).toHaveBeenCalledOnce();
    expect(stdout).not.toHaveBeenCalled();
    const line = String(stderr.mock.calls[0]?.[0] ?? "");

    // ISO 8601 local time with offset, e.g. 2026-09-06T18:03:04.123+08:00
    // Bare UTC output (the old behavior) has no offset and a space separator.
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2} /);
  });
});

describe("createLogger stdio safety (#766)", () => {
  it("writes info/warn/error to stderr and keeps stdout free for JSON-RPC", () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const logger = createLogger("mcp-server");

    logger.info("hello");
    logger.warn("careful");
    logger.error("boom");

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(3);
    const lines = stderr.mock.calls.map((call) => String(call[0] ?? ""));
    expect(lines[0]).toContain("[INFO ] [mcp-server] hello\n");
    expect(lines[1]).toContain("[WARN ] [mcp-server] careful\n");
    expect(lines[2]).toContain("[ERROR] [mcp-server] boom\n");
  });
});
