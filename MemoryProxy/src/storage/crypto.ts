/**
 * At-rest encryption & file-permission helpers for MemoryProxy local state.
 *
 * Addresses issue #2057:
 *   1. Tightens local SQLite/FS directory (0700) and file (0600) permissions.
 *   2. Provides optional AES-256-GCM encryption for persisted values (containing
 *      `user_key` credentials and cached injection blocks) using Node's built-in
 *      `node:crypto` — zero external dependencies.
 *   3. Backward-compatible: plaintext values written before encryption was
 *      enabled are still readable and transparently upgraded on next write.
 *
 * Ciphertext wire format:
 *   `enc:v1:<12B-iv-base64>:<16B-authTag-base64>:<ciphertext-base64>`
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CIPHER_ALGO = "aes-256-gcm";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
export const ENCRYPTED_PREFIX = "enc:v1:";

/** Env var that enables at-rest encryption for MemoryProxy local state. */
export const ENCRYPTION_KEY_ENV = "PROXY_STORAGE_ENCRYPTION_KEY";

/** Process-level configured secret (set from config.storage.encryptionKey). */
let _configuredSecret: string | undefined;
let _configuredExplicitly = false;

/**
 * Derive a 32-byte AES-256 key from an arbitrary non-empty passphrase or hex string.
 */
export function deriveEncryptionKey(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

/**
 * Resolve the effective encryption secret:
 *   `process.env.PROXY_STORAGE_ENCRYPTION_KEY` > explicit config value.
 */
export function resolveStorageEncryptionSecret(configSecret?: string): string | undefined {
  const fromEnv = process.env[ENCRYPTION_KEY_ENV]?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const fromConfig = configSecret?.trim();
  if (fromConfig && fromConfig.length > 0) return fromConfig;
  return undefined;
}

/**
 * Configure the process-wide encryption secret (called during config/storage init
 * so both ProxyStorage and legacy SQLite repos share the same key).
 */
export function setActiveStorageEncryptionKey(secret?: string): void {
  const trimmed = secret?.trim();
  _configuredSecret = trimmed && trimmed.length > 0 ? trimmed : undefined;
  _configuredExplicitly = true;
}

/**
 * Return the active 32-byte encryption key, or `null` when encryption is disabled.
 * Env var `PROXY_STORAGE_ENCRYPTION_KEY` always takes precedence over config.
 */
export function getActiveStorageEncryptionKey(configSecret?: string): Buffer | null {
  const effectiveSecret = resolveStorageEncryptionSecret(
    configSecret ?? (_configuredExplicitly ? _configuredSecret : undefined),
  );
  return effectiveSecret ? deriveEncryptionKey(effectiveSecret) : null;
}

/** Tests only: reset module-level encryption key state. */
export function __resetStorageEncryptionForTests(): void {
  _configuredSecret = undefined;
  _configuredExplicitly = false;
}

/** Returns true if `value` is formatted with our `enc:v1:` envelope. */
export function isEncryptedValue(value: string): boolean {
  return value.startsWith(ENCRYPTED_PREFIX);
}

/**
 * Encrypt a UTF-8 string using AES-256-GCM.
 */
export function encryptStorageValue(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER_ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * Decrypt a stored value if it carries the `enc:v1:` prefix.
 * Legacy plaintext values (without the prefix) are returned unchanged.
 */
export function decryptStorageValue(stored: string, key: Buffer | null): string {
  if (!isEncryptedValue(stored)) return stored;
  if (!key) {
    throw new Error(
      `Encrypted storage value found, but no encryption key is configured ` +
        `(set ${ENCRYPTION_KEY_ENV} or storage.encryptionKey)`,
    );
  }
  const body = stored.slice(ENCRYPTED_PREFIX.length);
  const parts = body.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted storage value");
  }
  const [ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const ciphertext = Buffer.from(ctB64, "base64");
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
    throw new Error("Invalid encrypted storage envelope parameters");
  }
  const decipher = createDecipheriv(CIPHER_ALGO, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

/**
 * Encrypt if an active key is configured; otherwise return plaintext unchanged.
 */
export function maybeEncryptStorageValue(plaintext: string): string {
  const key = getActiveStorageEncryptionKey();
  return key ? encryptStorageValue(plaintext, key) : plaintext;
}

/**
 * Decrypt using the active key if the value is encrypted; plaintext passes through.
 */
export function maybeDecryptStorageValue(stored: string): string {
  if (!isEncryptedValue(stored)) return stored;
  return decryptStorageValue(stored, getActiveStorageEncryptionKey());
}

/**
 * Ensure parent directory exists with mode 0700 (owner-only).
 * Safe on non-POSIX filesystems (chmod errors are ignored).
 */
export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  // mkdirSync only applies mode on initial creation; tighten existing dirs too.
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    /* ignore — non-POSIX FS */
  }
}

/**
 * Tighten permissions on a SQLite database file and its WAL/SHM siblings to 0600.
 * No-op for `:memory:` or non-POSIX filesystems.
 */
export function tightenSqliteFilePermissions(dbPath: string): void {
  if (!dbPath || dbPath === ":memory:") return;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (fs.existsSync(p)) fs.chmodSync(p, 0o600);
    } catch {
      /* ignore — non-POSIX FS */
    }
  }
}

/**
 * Prepare parent directory (0700) for a SQLite DB file path.
 * No-op for `:memory:`.
 */
export function ensureSqliteParentDir(dbPath: string): void {
  if (!dbPath || dbPath === ":memory:") return;
  ensurePrivateDir(path.dirname(dbPath));
}
