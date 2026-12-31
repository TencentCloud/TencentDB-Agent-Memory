import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveLogDir } from "./file-logger.js";

describe("resolveLogDir", () => {
  it("prefers an explicit LOG_PATH", () => {
    expect(resolveLogDir({ LOG_PATH: "/var/log/tdai" })).toBe("/var/log/tdai");
  });

  it("places logs under the configured data directory", () => {
    expect(resolveLogDir({ TDAI_DATA_DIR: "/data/tdai-memory" }))
      .toBe(path.join("/data/tdai-memory", "logs"));
  });

  it("uses the container data directory by default", () => {
    expect(resolveLogDir({})).toBe(path.join("/data/tdai-memory", "logs"));
  });
});
