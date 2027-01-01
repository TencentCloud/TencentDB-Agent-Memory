import { createHash } from "node:crypto";

/** Stable content fingerprint used to decide whether an injected MMD is stale. */
export function computeMmdFingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
