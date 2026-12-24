/**
 * EncryptedProxyStorage —— transparent AES-256-GCM decorator over any ProxyStorage.
 *
 * Encrypts all values on write (`putText`, `putJSON`, `putTextIfAbsent`, `putJSONIfAbsent`)
 * and decrypts on read (`getText`, `getJSON`). Legacy plaintext values without the
 * `enc:v1:` prefix remain readable for zero-downtime migration.
 */

import type { ProxyStorage, ProxyStorageType } from "./proxy-storage.js";
import type { SweepOptions } from "./sqlite-storage.js";
import { decryptStorageValue, encryptStorageValue } from "./crypto.js";

interface SweepableStorage {
  sweep(opts: SweepOptions): { removedTtl: number };
}

export class EncryptedProxyStorage implements ProxyStorage {
  readonly type: ProxyStorageType;

  constructor(
    private readonly inner: ProxyStorage,
    private readonly key: Buffer,
  ) {
    this.type = inner.type;
  }

  async putText(key: string, value: string): Promise<void> {
    return this.inner.putText(key, encryptStorageValue(value, this.key));
  }

  async putJSON(key: string, value: unknown): Promise<void> {
    return this.putText(key, JSON.stringify(value));
  }

  async putTextIfAbsent(key: string, value: string): Promise<boolean> {
    return this.inner.putTextIfAbsent(key, encryptStorageValue(value, this.key));
  }

  async putJSONIfAbsent(key: string, value: unknown): Promise<boolean> {
    return this.putTextIfAbsent(key, JSON.stringify(value));
  }

  async getText(key: string): Promise<string | null> {
    const raw = await this.inner.getText(key);
    if (raw === null) return null;
    return decryptStorageValue(raw, this.key);
  }

  async getJSON<T>(key: string): Promise<T | null> {
    const raw = await this.getText(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async exists(key: string): Promise<boolean> {
    return this.inner.exists(key);
  }

  async del(key: string): Promise<void> {
    return this.inner.del(key);
  }

  async delPrefix(prefix: string): Promise<number> {
    return this.inner.delPrefix(prefix);
  }

  async listNames(prefix: string): Promise<string[]> {
    return this.inner.listNames(prefix);
  }

  /** Forward TTL sweep to underlying SqliteStorage when supported. */
  sweep(opts: SweepOptions): { removedTtl: number } {
    const maybeSweepable = this.inner as unknown as Partial<SweepableStorage>;
    if (typeof maybeSweepable.sweep === "function") {
      return maybeSweepable.sweep(opts);
    }
    return { removedTtl: 0 };
  }
}
