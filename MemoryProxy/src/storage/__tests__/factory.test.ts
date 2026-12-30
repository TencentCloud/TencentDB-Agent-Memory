import { afterEach, expect, it, vi } from "vitest";
import type { CosLikeBackend } from "../cos-types.js";
import type { StorageConfig } from "../factory.js";

const extension = "@context-proxy/cost-guard";
const config: StorageConfig = {
  backend: "cos",
  ttlDays: 7,
  cos: { rootPrefix: "test/", shark: { baseUrl: "https://shark.test" } },
  sqlite: { dbPath: ":memory:" },
  fs: { fsRoot: "" },
};

afterEach(() => {
  vi.doUnmock(extension);
  vi.resetModules();
  vi.restoreAllMocks();
});

it("does not load the optional extension for memory storage", async () => {
  const load = vi.fn(() => { throw new Error("extension unavailable"); });
  vi.doMock(extension, load);
  const { initProxyStorage } = await import("../factory.js");
  const storage = await initProxyStorage({ ...config, backend: "memory" });
  expect(storage.type).toBe("memory");
  expect(load).not.toHaveBeenCalled();
});

it.each(["unavailable", "missing export"])("fails COS startup without fallback when the extension is %s", async (state) => {
  vi.doMock(extension, () => {
    if (state === "unavailable") throw new Error("extension unavailable");
    return { openKernelStsCosBackend: undefined };
  });
  const { initProxyStorage } = await import("../factory.js");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fatal = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(initProxyStorage(config)).rejects.toThrow(/cos backend init failed \(no fallback\).*cost-guard/);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(
    state === "unavailable" ? "cost-guard submodule unavailable" : "openKernelStsCosBackend missing",
  ));
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("will fall back"));
  expect(fatal).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("fallback is DISABLED"));
});

it("passes the COS options to the extension and reads through its backend", async () => {
  const backend: CosLikeBackend = {
    getObject: vi.fn().mockResolvedValue(Buffer.from("hello")),
    putObject: vi.fn(), headObject: vi.fn(), deleteObject: vi.fn(), listKeys: vi.fn(),
  };
  const openKernelStsCosBackend = vi.fn(() => backend);
  vi.doMock(extension, () => ({ openKernelStsCosBackend }));
  const { initProxyStorage } = await import("../factory.js");
  const storage = await initProxyStorage(config);
  expect(openKernelStsCosBackend).toHaveBeenCalledExactlyOnceWith(config.cos);
  expect(storage.type).toBe("cos");
  await expect(storage.getText("ttl/demo/example")).resolves.toBe("hello");
  expect(backend.getObject).toHaveBeenCalledExactlyOnceWith("ttl/demo/example");
});
