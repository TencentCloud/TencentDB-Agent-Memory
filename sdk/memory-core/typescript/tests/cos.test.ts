import { afterEach, describe, expect, it, vi } from "vitest";

import {
  StsCredentialManager,
  createMemoryFileReader,
} from "../src/cos.js";

const ENDPOINT = "https://memory.example";
const SECRET_URL = `${ENDPOINT}/v2/cos/secret`;

function secretResponse(secretId: string, expiresAtMs?: number): Response {
  return new Response(
    JSON.stringify({
      CosUrl: `https://bucket-${secretId}.cos.ap-guangzhou.myqcloud.com`,
      TmpSecretId: `secret-id-${secretId}`,
      TmpSecretKey: `secret-key-${secretId}`,
      TmpToken: `token-${secretId}`,
      ExpirationTime: new Date(
        expiresAtMs ?? Date.now() + 30 * 60 * 1000,
      ).toISOString(),
      PathPrefix: "memory",
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function authorizationOf(init?: RequestInit): string {
  return new Headers(init?.headers).get("authorization") ?? "";
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("STS credential invalidation", () => {
  it("coalesces concurrent 403 invalidations into one replacement refresh", async () => {
    const initialResponse = deferred<Response>();
    const replacementResponse = deferred<Response>();
    let secretRequests = 0;
    let cosRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        if (requestUrl(input) === SECRET_URL) {
          secretRequests += 1;
          return secretRequests === 1
            ? initialResponse.promise
            : replacementResponse.promise;
        }
        cosRequests += 1;
        const authorization = authorizationOf(init);
        if (authorization.includes("secret-id-initial")) {
          return Promise.resolve(new Response("forbidden", { status: 403 }));
        }
        if (authorization.includes("secret-id-replacement")) {
          return Promise.resolve(new Response("memory-content", { status: 200 }));
        }
        return Promise.reject(
          new Error(`unexpected COS request: ${authorization}`),
        );
      }),
    );

    const reader = createMemoryFileReader({
      endpoint: ENDPOINT,
      apiKey: "key",
      serviceId: "service",
    });
    const reads = Array.from({ length: 6 }, () =>
      reader.read("scene_blocks/a.md"),
    );

    await vi.waitFor(() => expect(secretRequests).toBe(1));
    initialResponse.resolve(secretResponse("initial"));
    await vi.waitFor(() => expect(cosRequests).toBe(6));
    await vi.waitFor(() => expect(secretRequests).toBe(2));

    replacementResponse.resolve(secretResponse("replacement"));
    await expect(Promise.all(reads)).resolves.toEqual(
      Array(6).fill("memory-content"),
    );
    expect(secretRequests).toBe(2);
    expect(cosRequests).toBe(12);
  });

  it("does not let an older refresh overwrite a newer credential", async () => {
    const olderResponse = deferred<Response>();
    const newerResponse = deferred<Response>();
    let secretRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        if (requestUrl(input) !== SECRET_URL) {
          return Promise.reject(new Error("unexpected request"));
        }
        secretRequests += 1;
        return secretRequests === 1 ? olderResponse.promise : newerResponse.promise;
      }),
    );

    const manager = new StsCredentialManager({
      endpoint: ENDPOINT,
      apiKey: "key",
      serviceId: "service",
    });

    const older = manager.getCredential();
    await vi.waitFor(() => expect(secretRequests).toBe(1));
    manager.invalidate();
    const newer = manager.getCredential();
    await vi.waitFor(() => expect(secretRequests).toBe(2));

    newerResponse.resolve(secretResponse("newer"));
    const newerCredential = await newer;
    olderResponse.resolve(secretResponse("older"));
    const olderCredential = await older;

    expect(olderCredential.tmpSecretId).toBe("secret-id-older");
    expect(newerCredential.tmpSecretId).toBe("secret-id-newer");
    await expect(manager.getCredential()).resolves.toBe(newerCredential);
    expect(secretRequests).toBe(2);
  });

  it("does not let a stale refresh failure clear a newer in-flight refresh", async () => {
    const staleResponse = deferred<Response>();
    const replacementResponse = deferred<Response>();
    let secretRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        if (requestUrl(input) !== SECRET_URL) {
          return Promise.reject(new Error("unexpected request"));
        }
        secretRequests += 1;
        return secretRequests === 1
          ? staleResponse.promise
          : replacementResponse.promise;
      }),
    );

    const manager = new StsCredentialManager({
      endpoint: ENDPOINT,
      apiKey: "key",
      serviceId: "service",
    });

    const staleResult = manager.getCredential().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(secretRequests).toBe(1));
    manager.invalidate();
    const replacement = manager.getCredential();
    await vi.waitFor(() => expect(secretRequests).toBe(2));

    staleResponse.reject(new Error("stale refresh failed"));
    expect(await staleResult).toBeInstanceOf(Error);

    const joined = manager.getCredential();
    await Promise.resolve();
    expect(secretRequests).toBe(2);

    replacementResponse.resolve(secretResponse("replacement"));
    const [replacementCredential, joinedCredential] = await Promise.all([
      replacement,
      joined,
    ]);
    expect(replacementCredential.tmpSecretId).toBe("secret-id-replacement");
    expect(joinedCredential).toBe(replacementCredential);
    expect(secretRequests).toBe(2);
  });

  it("ignores a late 403 for a superseded credential and reuses its replacement", async () => {
    const slowForbidden = deferred<Response>();
    let secretRequests = 0;
    let cosRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        if (requestUrl(input) === SECRET_URL) {
          secretRequests += 1;
          return Promise.resolve(
            secretResponse(secretRequests === 1 ? "initial" : "replacement"),
          );
        }
        cosRequests += 1;
        const authorization = authorizationOf(init);
        if (authorization.includes("secret-id-initial")) {
          if (cosRequests === 1) {
            return slowForbidden.promise;
          }
          return Promise.resolve(new Response("forbidden", { status: 403 }));
        }
        if (authorization.includes("secret-id-replacement")) {
          return Promise.resolve(
            new Response("replacement-content", { status: 200 }),
          );
        }
        return Promise.reject(
          new Error(`unexpected COS request: ${authorization}`),
        );
      }),
    );

    const reader = createMemoryFileReader({
      endpoint: ENDPOINT,
      apiKey: "key",
      serviceId: "service",
    });

    const firstRead = reader.read("file.md");
    await vi.waitFor(() => expect(cosRequests).toBe(1));
    const secondRead = reader.read("file.md");
    await expect(secondRead).resolves.toBe("replacement-content");
    expect(secretRequests).toBe(2);

    slowForbidden.resolve(new Response("forbidden", { status: 403 }));
    await expect(firstRead).resolves.toBe("replacement-content");
    expect(secretRequests).toBe(2);
    expect(cosRequests).toBe(4);

    await expect(reader.read("file.md")).resolves.toBe("replacement-content");
    expect(secretRequests).toBe(2);
    expect(cosRequests).toBe(5);
  });

  it("opens a new generation when the cached credential is rejected during an expiry refresh", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const refreshAResponse = deferred<Response>();
    const refreshBResponse = deferred<Response>();
    let secretRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        if (requestUrl(input) !== SECRET_URL) {
          return Promise.reject(new Error("unexpected request"));
        }
        secretRequests += 1;
        if (secretRequests === 1) {
          return Promise.resolve(secretResponse("initial", now + 30 * 60 * 1000));
        }
        if (secretRequests === 2) {
          return refreshAResponse.promise;
        }
        return refreshBResponse.promise;
      }),
    );

    const manager = new StsCredentialManager({
      endpoint: ENDPOINT,
      apiKey: "key",
      serviceId: "service",
    });

    const initialCredential = await manager.getCredential();
    now += 31 * 60 * 1000;

    const refreshing = manager.getCredential();
    await vi.waitFor(() => expect(secretRequests).toBe(2));
    manager.invalidate(initialCredential);

    const replacement = manager.getCredential();
    await vi.waitFor(() => expect(secretRequests).toBe(3));

    refreshBResponse.resolve(secretResponse("replacement"));
    const replacementCredential = await replacement;
    expect(replacementCredential.tmpSecretId).toBe("secret-id-replacement");

    refreshAResponse.resolve(secretResponse("older"));
    const olderCredential = await refreshing;
    expect(olderCredential.tmpSecretId).toBe("secret-id-older");

    await expect(manager.getCredential()).resolves.toBe(replacementCredential);
    expect(secretRequests).toBe(3);
  });

  it("invalidates only the matching cached credential unless called unconditionally", async () => {
    let secretRequests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        if (requestUrl(input) !== SECRET_URL) {
          return Promise.reject(new Error("unexpected request"));
        }
        secretRequests += 1;
        return Promise.resolve(secretResponse(`credential-${secretRequests}`));
      }),
    );

    const manager = new StsCredentialManager({
      endpoint: ENDPOINT,
      apiKey: "key",
      serviceId: "service",
    });

    const first = await manager.getCredential();
    manager.invalidate(first);
    const second = await manager.getCredential();
    expect(second.tmpSecretId).toBe("secret-id-credential-2");

    manager.invalidate(first);
    await expect(manager.getCredential()).resolves.toBe(second);
    expect(secretRequests).toBe(2);

    manager.invalidate();
    const third = await manager.getCredential();
    expect(third.tmpSecretId).toBe("secret-id-credential-3");
    expect(secretRequests).toBe(3);
  });

  it("invalidates the retried credential when the retried request is also rejected", async () => {
    let secretRequests = 0;
    let cosRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        if (requestUrl(input) === SECRET_URL) {
          secretRequests += 1;
          return Promise.resolve(secretResponse(`credential-${secretRequests}`));
        }
        cosRequests += 1;
        return Promise.resolve(new Response("forbidden", { status: 403 }));
      }),
    );

    const reader = createMemoryFileReader({
      endpoint: ENDPOINT,
      apiKey: "key",
      serviceId: "service",
    });

    await expect(reader.read("file.md")).rejects.toMatchObject({ code: 403 });
    expect(secretRequests).toBe(2);
    expect(cosRequests).toBe(2);

    await expect(reader.read("file.md")).rejects.toMatchObject({ code: 403 });
    expect(secretRequests).toBe(4);
    expect(cosRequests).toBe(4);
  });
});
