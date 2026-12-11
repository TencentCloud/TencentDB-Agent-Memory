import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  __resetStorageEncryptionForTests,
  decryptStorageValue,
  deriveEncryptionKey,
  ENCRYPTION_KEY_ENV,
  ENCRYPTED_PREFIX,
  encryptStorageValue,
  isEncryptedValue,
  resolveStorageEncryptionSecret,
  setActiveStorageEncryptionKey,
} from "../crypto.js";
import { EncryptedProxyStorage } from "../encrypted-storage.js";
import { MemoryStorage } from "../memory-storage.js";
import { FsStorage } from "../fs-storage.js";
import { SqliteStorage } from "../sqlite-storage.js";
import { __resetProxyStorageForTests, getProxyStorage } from "../factory.js";
import { KvBindingRepo } from "../../db/kv-binding-repo.js";
import { KvHookCacheRepo } from "../../db/kv-hook-cache-repo.js";
import { KvSessionRepo } from "../../db/kv-session-repo.js";
import { __resetDbForTests } from "../../db/index.js";
import { __resetSessionRepoForTests, getSessionRepo } from "../../db/sessionRepo.js";
import { __resetHookCacheRepoForTests, getHookCacheRepo } from "../../db/hookCacheRepo.js";
import type { SessionInitState } from "../../session/types.js";

const _require = createRequire(import.meta.url);

function loadBetterSqlite3(): any | null {
  try {
    const Database = _require("better-sqlite3");
    const db = new Database(":memory:");
    db.close();
    return Database;
  } catch {
    return null;
  }
}

const BetterSqlite3 = loadBetterSqlite3();
const describeSqlite = BetterSqlite3 ? describe : describe.skip;

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env[ENCRYPTION_KEY_ENV];
  delete process.env.PROXY_DB_PATH;
  __resetStorageEncryptionForTests();
  __resetProxyStorageForTests();
  __resetSessionRepoForTests();
  __resetHookCacheRepoForTests();
  __resetDbForTests();
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore Windows file-lock cleanup races */
    }
  }
});

describe("storage/crypto", () => {
  it("encrypts and decrypts UTF-8 payloads with random IV per call", () => {
    const key = deriveEncryptionKey("test-passphrase-123");
    const plaintext = JSON.stringify({ userKey: "sk-mem-super-secret", persona: "中文画像内容" });

    const c1 = encryptStorageValue(plaintext, key);
    const c2 = encryptStorageValue(plaintext, key);

    expect(isEncryptedValue(c1)).toBe(true);
    expect(c1.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(c1).not.toBe(c2); // random IV
    expect(c1).not.toContain("sk-mem-super-secret");
    expect(c1).not.toContain("中文画像内容");

    expect(decryptStorageValue(c1, key)).toBe(plaintext);
    expect(decryptStorageValue(c2, key)).toBe(plaintext);
  });

  it("passes through legacy plaintext unchanged for backward compatibility", () => {
    const key = deriveEncryptionKey("any-key");
    const legacy = '{"userKey":"sk-mem-legacy"}';
    expect(decryptStorageValue(legacy, key)).toBe(legacy);
    expect(decryptStorageValue(legacy, null)).toBe(legacy);
  });

  it("throws when encrypted value is read without a key, with wrong key, or after tampering", () => {
    const key1 = deriveEncryptionKey("key-one");
    const key2 = deriveEncryptionKey("key-two");
    const enc = encryptStorageValue("secret-data", key1);

    expect(() => decryptStorageValue(enc, null)).toThrow(/no encryption key is configured/i);
    expect(() => decryptStorageValue(enc, key2)).toThrow();

    // Tamper with ciphertext byte
    const tampered = enc.slice(0, -2) + (enc.endsWith("AA") ? "BB" : "AA");
    expect(() => decryptStorageValue(tampered, key1)).toThrow();
  });

  it("prefers PROXY_STORAGE_ENCRYPTION_KEY env var over config key", () => {
    expect(resolveStorageEncryptionSecret("from-config")).toBe("from-config");
    process.env[ENCRYPTION_KEY_ENV] = "from-env";
    expect(resolveStorageEncryptionSecret("from-config")).toBe("from-env");
  });
});

describe("EncryptedProxyStorage", () => {
  it("encrypts user_key in binding/session repos and injection blocks in hook cache repo", async () => {
    const raw = new MemoryStorage();
    const key = deriveEncryptionKey("proxy-secret");
    const encrypted = new EncryptedProxyStorage(raw, key);

    const bindingRepo = new KvBindingRepo(encrypted);
    const sessionRepo = new KvSessionRepo(encrypted);
    const hookCacheRepo = new KvHookCacheRepo(encrypted);

    await bindingRepo.putBinding("default", "sess-1", {
      outcome: "initialized",
      userId: "usr-1",
      teamId: "team-1",
      agentId: "agt-1",
      agentSource: "dsh",
      userKey: "sk-mem-binding-secret-999",
    });

    const state: SessionInitState = {
      status: "initialized",
      keyId: "key-1",
      startedAt: Date.now(),
      attemptCount: 1,
      sessionInfo: {
        session_id: "sess-1",
        user_id: "usr-1",
        team_id: "team-1",
        agent_id: "agt-1",
        user_key: "sk-mem-session-secret-888",
      },
    };

    await sessionRepo.upsert("default", "usr-1", "dsh", "sess-1", state);
    await hookCacheRepo.put("default", "usr-1", "dsh", "sess-1", "tdai-profile-memory-injector", [
      { type: "text", content: "<persona>Confidential L3 Persona Content</persona>" },
    ]);

    // Verify raw underlying storage contains no plaintext secrets or injection content
    const rawBinding = await raw.getText("nottl/default/sess-1/binding.json");
    expect(rawBinding).toBeTruthy();
    expect(isEncryptedValue(rawBinding!)).toBe(true);
    expect(rawBinding).not.toContain("sk-mem-binding-secret-999");

    const rawSession = await raw.getText("ttl/default/usr-1/dsh/sess-1/inj-sess.json");
    expect(rawSession).toBeTruthy();
    expect(isEncryptedValue(rawSession!)).toBe(true);
    expect(rawSession).not.toContain("sk-mem-session-secret-888");

    const rawHook = await raw.getText(
      "ttl/default/usr-1/dsh/sess-1/inj-hook/tdai-profile-memory-injector.json",
    );
    expect(rawHook).toBeTruthy();
    expect(isEncryptedValue(rawHook!)).toBe(true);
    expect(rawHook).not.toContain("Confidential L3 Persona Content");

    // Verify transparent round-trip decryption through repos
    const loadedBinding = await bindingRepo.getBinding("default", "sess-1");
    expect(loadedBinding?.userKey).toBe("sk-mem-binding-secret-999");

    const loadedSession = await sessionRepo.getBySessionId("default", "usr-1", "dsh", "sess-1");
    expect(loadedSession?.sessionInfo?.user_key).toBe("sk-mem-session-secret-888");

    const loadedBlocks = await hookCacheRepo.get(
      "default",
      "usr-1",
      "dsh",
      "sess-1",
      "tdai-profile-memory-injector",
    );
    expect(loadedBlocks?.[0]?.content).toContain("Confidential L3 Persona Content");
  });

  it("transparently reads legacy plaintext entries and upgrades them on rewrite", async () => {
    const raw = new MemoryStorage();
    await raw.putJSON("ttl/default/legacy.json", { userKey: "sk-mem-old-plaintext" });

    const encrypted = new EncryptedProxyStorage(raw, deriveEncryptionKey("new-key"));
    const read1 = await encrypted.getJSON<{ userKey: string }>("ttl/default/legacy.json");
    expect(read1?.userKey).toBe("sk-mem-old-plaintext");

    await encrypted.putJSON("ttl/default/legacy.json", { userKey: "sk-mem-old-plaintext" });
    const rawAfter = await raw.getText("ttl/default/legacy.json");
    expect(isEncryptedValue(rawAfter!)).toBe(true);
    expect(rawAfter).not.toContain("sk-mem-old-plaintext");
  });

  it("supports putTextIfAbsent CAS semantics with encrypted payloads", async () => {
    const raw = new MemoryStorage();
    const encrypted = new EncryptedProxyStorage(raw, deriveEncryptionKey("cas-key"));

    expect(await encrypted.putTextIfAbsent("nottl/k1", "sk-mem-first")).toBe(true);
    expect(await encrypted.putTextIfAbsent("nottl/k1", "sk-mem-second")).toBe(false);
    expect(await encrypted.getText("nottl/k1")).toBe("sk-mem-first");
    expect(await raw.getText("nottl/k1")).not.toContain("sk-mem-first");
  });
});

describe("FsStorage permissions & factory wiring", () => {
  it("encrypts FsStorage files via factory when encryptionKey is configured", async () => {
    const root = makeTmpDir("proxy-fs-enc-");
    const storage = getProxyStorage({
      backend: "fs",
      ttlDays: 7,
      encryptionKey: "fs-secret-key",
      cos: { rootPrefix: "proxy_cache/", shark: { baseUrl: "" } },
      sqlite: { dbPath: "" },
      fs: { fsRoot: root },
    });

    await storage.putJSON("nottl/default/s1/binding.json", { userKey: "sk-mem-fs-secret" });
    const onDisk = fs.readFileSync(path.join(root, "nottl/default/s1/binding.json"), "utf8");
    expect(isEncryptedValue(onDisk)).toBe(true);
    expect(onDisk).not.toContain("sk-mem-fs-secret");

    const parsed = await storage.getJSON<{ userKey: string }>("nottl/default/s1/binding.json");
    expect(parsed?.userKey).toBe("sk-mem-fs-secret");

    if (process.platform !== "win32") {
      const fileMode = fs.statSync(path.join(root, "nottl/default/s1/binding.json")).mode & 0o777;
      const dirMode = fs.statSync(path.join(root, "nottl/default/s1")).mode & 0o777;
      expect(fileMode).toBe(0o600);
      expect(dirMode).toBe(0o700);
    }
  });

  it("warns on startup when local fs backend runs without encryptionKey", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = makeTmpDir("proxy-fs-warn-");
    const storage = new FsStorage(root);
    expect(storage.type).toBe("fs");

    getProxyStorage({
      backend: "fs",
      ttlDays: 7,
      cos: { rootPrefix: "proxy_cache/", shark: { baseUrl: "" } },
      sqlite: { dbPath: "" },
      fs: { fsRoot: root },
    });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(ENCRYPTION_KEY_ENV));
  });
});

describeSqlite("SQLite storage permissions & encryption (proxy_kv + legacy repos)", () => {
  it("encrypts proxy_kv via factory, delegates sweep, and tightens DB permissions to 0600 on POSIX", async () => {
    const dir = makeTmpDir("proxy-sqlite-enc-");
    const dbPath = path.join(dir, "nested", "proxy.db");

    const storage = getProxyStorage({
      backend: "sqlite",
      ttlDays: 7,
      encryptionKey: "sqlite-secret-key",
      cos: { rootPrefix: "proxy_cache/", shark: { baseUrl: "" } },
      sqlite: { dbPath },
      fs: { fsRoot: "" },
    });

    await storage.putJSON("ttl/default/u1/dsh/s1/inj-sess.json", {
      user_key: "sk-mem-sqlite-secret",
    });

    // Inspect raw SQLite row directly
    const rawDb = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const row = rawDb
        .prepare("SELECT v FROM proxy_kv WHERE k = ?")
        .get("ttl/default/u1/dsh/s1/inj-sess.json") as { v: Buffer };
      const rawStr = row.v.toString("utf8");
      expect(isEncryptedValue(rawStr)).toBe(true);
      expect(rawStr).not.toContain("sk-mem-sqlite-secret");
    } finally {
      rawDb.close();
    }

    // Decrypted read works
    const loaded = await storage.getJSON<{ user_key: string }>(
      "ttl/default/u1/dsh/s1/inj-sess.json",
    );
    expect(loaded?.user_key).toBe("sk-mem-sqlite-secret");

    // Sweep delegation works on EncryptedProxyStorage
    const swept = (storage as unknown as SqliteStorage).sweep({ ttlMs: 0, now: Date.now() + 1000 });
    expect(swept.removedTtl).toBe(1);

    if (process.platform !== "win32") {
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
    }
  });

  it("encrypts legacy sessions and hook_cache tables and stays backward-compatible with plaintext rows", async () => {
    const dir = makeTmpDir("proxy-legacy-enc-");
    const dbPath = path.join(dir, "proxy.db");
    process.env.PROXY_DB_PATH = dbPath;

    // 1. Write a legacy plaintext row before encryption is enabled
    const plainSessionRepo = getSessionRepo();
    const plainHookRepo = getHookCacheRepo();
    const legacyState: SessionInitState = {
      status: "initialized",
      keyId: "key-legacy",
      startedAt: Date.now(),
      attemptCount: 1,
      sessionInfo: {
        session_id: "legacy-s1",
        user_id: "u1",
        team_id: "t1",
        agent_id: "a1",
        user_key: "sk-mem-legacy-row",
      },
    };
    await plainSessionRepo.upsert("default", "u1", "dsh", "legacy-s1", legacyState);
    await plainHookRepo.put("default", "u1", "dsh", "legacy-s1", "h1", [
      { type: "text", content: "legacy-block-text" },
    ]);

    // 2. Enable encryption and write a new encrypted row
    setActiveStorageEncryptionKey("legacy-table-secret");
    const encState: SessionInitState = {
      status: "initialized",
      keyId: "key-enc",
      startedAt: Date.now(),
      attemptCount: 1,
      sessionInfo: {
        session_id: "enc-s2",
        user_id: "u1",
        team_id: "t1",
        agent_id: "a1",
        user_key: "sk-mem-encrypted-row",
      },
    };
    await plainSessionRepo.upsert("default", "u1", "dsh", "enc-s2", encState);
    await plainHookRepo.put("default", "u1", "dsh", "enc-s2", "h1", [
      { type: "text", content: "secret-persona-block" },
    ]);

    // 3. Verify raw DB has encrypted columns for enc-s2
    const rawDb = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const sRow = rawDb
        .prepare("SELECT session_info_json, state_json FROM sessions WHERE session_key = ?")
        .get("enc-s2") as { session_info_json: string; state_json: string };
      expect(isEncryptedValue(sRow.session_info_json)).toBe(true);
      expect(isEncryptedValue(sRow.state_json)).toBe(true);
      expect(sRow.session_info_json).not.toContain("sk-mem-encrypted-row");
      expect(sRow.state_json).not.toContain("sk-mem-encrypted-row");

      const hRow = rawDb
        .prepare("SELECT blocks_json FROM hook_cache WHERE session_id = ?")
        .get("default:u1:dsh:enc-s2") as { blocks_json: string };
      expect(isEncryptedValue(hRow.blocks_json)).toBe(true);
      expect(hRow.blocks_json).not.toContain("secret-persona-block");
    } finally {
      rawDb.close();
    }

    // 4. Both legacy plaintext row AND new encrypted row read back cleanly
    const readLegacy = await plainSessionRepo.getBySessionId("default", "u1", "dsh", "legacy-s1");
    expect(readLegacy?.sessionInfo?.user_key).toBe("sk-mem-legacy-row");

    const readEnc = await plainSessionRepo.getBySessionId("default", "u1", "dsh", "enc-s2");
    expect(readEnc?.sessionInfo?.user_key).toBe("sk-mem-encrypted-row");

    const readLegacyHook = await plainHookRepo.get("default", "u1", "dsh", "legacy-s1", "h1");
    expect(readLegacyHook?.[0]?.content).toBe("legacy-block-text");

    const readEncHook = await plainHookRepo.get("default", "u1", "dsh", "enc-s2", "h1");
    expect(readEncHook?.[0]?.content).toBe("secret-persona-block");
  });
});
