/**
 * Size guard for the standalone runner's `read` tool.
 *
 * Scene files (and any other files exposed to the tool loop) can grow far
 * beyond a model's context window. Reading one verbatim can wedge the request
 * in a permanent 400 context_length_exceeded loop (#1997), so every read is
 * bounded twice:
 *
 *   1. Per call: at most `maxBytes` of UTF-8 content is returned.
 *   2. Per run: all read results share `totalBudgetBytes`.
 *
 * A read that does not fit is refused with an explicit error rather than a
 * truncated prefix: the scene-extraction prompt has the model read a file and
 * then `write` it back whole, so a prefix would overwrite the tail of the
 * file. The error tells the model the file was not returned, so it cannot
 * treat a partial file as complete.
 */

/**
 * Default per-call cap for one tool result. Must not be below the default
 * `maxSceneBytes` (256 KiB) or a valid scene file could never be read.
 */
export const DEFAULT_READ_MAX_BYTES = 256 * 1024;
/** Default cumulative cap for all reads within one LLM run. */
export const DEFAULT_READ_BUDGET_BYTES = 512 * 1024;

export type ReadRefusalKind = "too-large" | "budget-exhausted" | "io-error";

export interface ReadToolOptions {
  /** Max bytes returned by a single read call. */
  readMaxBytes?: number;
  /** Max bytes returned across all reads in one runner invocation. */
  readBudgetBytes?: number;
  /**
   * Called when a read is refused. The runner uses this to fail the `run()`
   * instead of letting the refusal disappear as an ordinary tool result —
   * otherwise SceneExtractor sees success and advances the L2 cursor past
   * records that were never processed.
   */
  onReadRefused?: (kind: ReadRefusalKind, totalBytes: number) => void;
  /**
   * Optional write buffer. When provided, write/edit stage their changes here
   * and the runner commits them only after a clean tool loop; a failed or
   * refused run leaves the backend untouched.
   */
  staging?: import("./write-staging.js").WriteStaging;
}

export interface ReadLimiterOptions {
  maxBytes?: number;
  totalBudgetBytes?: number;
  onReadRefused?: (kind: ReadRefusalKind, totalBytes: number) => void;
}

export interface ReadLimitResult {
  /** Content to hand back to the model. An error payload when `error` is set. */
  content: string;
  /** Full size of the original content in UTF-8 bytes. */
  bytes: number;
  /** UTF-8 bytes of original content included in `content` (0 when refused). */
  returnedBytes: number;
  /** True when the file could not be returned in full. */
  truncated: boolean;
  /** True when the per-run budget is already spent. */
  budgetExhausted: boolean;
  /** Set when the read was refused; `content` is then a JSON error payload. */
  error?: ReadRefusalKind;
}

function normalizePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Stateful per-tool-set limiter. One instance is created per LLM run (each
 * `createStorageTools` / `createSandboxedTools` call), so the cumulative
 * budget resets naturally on the next run.
 */
export class ReadLimiter {
  readonly maxBytes: number;
  readonly totalBudgetBytes: number;
  private usedBytes = 0;
  private readonly onReadRefused?: (kind: ReadRefusalKind, totalBytes: number) => void;

  constructor(options: ReadLimiterOptions = {}) {
    this.maxBytes = normalizePositive(options.maxBytes, DEFAULT_READ_MAX_BYTES);
    this.totalBudgetBytes = normalizePositive(
      options.totalBudgetBytes,
      Math.max(DEFAULT_READ_BUDGET_BYTES, this.maxBytes),
    );
    this.onReadRefused = options.onReadRefused;
  }

  get used(): number {
    return this.usedBytes;
  }

  get remaining(): number {
    return Math.max(0, this.totalBudgetBytes - this.usedBytes);
  }

  private refuse(kind: ReadRefusalKind, totalBytes: number, message: string): ReadLimitResult {
    this.onReadRefused?.(kind, totalBytes);
    return {
      content: JSON.stringify({ error: message }),
      bytes: totalBytes,
      returnedBytes: 0,
      truncated: true,
      budgetExhausted: kind === "budget-exhausted",
      error: kind,
    };
  }

  read(content: string): ReadLimitResult {
    const totalBytes = Buffer.byteLength(content, "utf8");
    if (totalBytes === 0) {
      return { content, bytes: 0, returnedBytes: 0, truncated: false, budgetExhausted: false };
    }

    const remaining = this.remaining;
    if (remaining <= 0) {
      return this.refuse(
        "budget-exhausted",
        totalBytes,
        `Read budget exhausted (${this.totalBudgetBytes} bytes per run): the ${totalBytes}-byte file was not returned. Do not write this file back from partial content.`,
      );
    }

    const allowance = Math.min(this.maxBytes, remaining);
    if (totalBytes <= allowance) {
      this.usedBytes += totalBytes;
      return {
        content,
        bytes: totalBytes,
        returnedBytes: totalBytes,
        truncated: false,
        budgetExhausted: false,
      };
    }

    if (totalBytes > this.maxBytes) {
      return this.refuse(
        "too-large",
        totalBytes,
        `File too large to read in one call: ${totalBytes} bytes exceeds the ${this.maxBytes}-byte read limit. The file was not returned. Use the edit tool for a targeted change; do not write this file back from partial content.`,
      );
    }

    return this.refuse(
      "budget-exhausted",
      totalBytes,
      `Read budget exhausted: only ${remaining} of ${this.totalBudgetBytes} bytes remain, less than the ${totalBytes}-byte file. The file was not returned. Do not write this file back from partial content.`,
    );
  }
}
