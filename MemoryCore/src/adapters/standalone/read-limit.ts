/**
 * Size guard for the standalone runner's `read` tool.
 *
 * Scene files (and any other files exposed to the tool loop) can grow far
 * beyond a model's context window. Reading one verbatim can wedge the request
 * in a permanent 400 context_length_exceeded loop (#1997), so every read is
 * bounded twice:
 *
 *   1. Per call: at most `maxBytes` of UTF-8 content is returned.
 *   2. Per run: all read results share `totalBudgetBytes`, so a tool loop that
 *      reads several large files still cannot blow the context window.
 *
 * Truncation always happens on a UTF-8 character boundary and appends a
 * marker carrying the file's full byte size so the model knows what it missed.
 */

/** Default per-call cap for one tool result (~16K tokens for ASCII). */
export const DEFAULT_READ_MAX_BYTES = 64 * 1024;
/** Default cumulative cap for all reads within one LLM run. */
export const DEFAULT_READ_BUDGET_BYTES = 256 * 1024;

export interface ReadToolOptions {
  /** Max bytes returned by a single read call. */
  readMaxBytes?: number;
  /** Max bytes returned across all reads in one runner invocation. */
  readBudgetBytes?: number;
}

export interface ReadLimiterOptions {
  maxBytes?: number;
  totalBudgetBytes?: number;
}

export interface ReadLimitResult {
  /** Content to hand back to the model (may include a truncation marker). */
  content: string;
  /** Full size of the original content in UTF-8 bytes. */
  bytes: number;
  /** UTF-8 bytes of original content actually included in `content`. */
  returnedBytes: number;
  /** True when the content was cut short (per-call cap or budget). */
  truncated: boolean;
  /** True when no bytes were returned because the per-run budget is spent. */
  budgetExhausted: boolean;
}

function normalizePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Take at most `maxBytes` UTF-8 bytes from the head of `content` without
 * splitting a multi-byte character.
 */
export function takeUtf8Head(content: string, maxBytes: number): { text: string; bytes: number } {
  if (maxBytes <= 0) return { text: "", bytes: 0 };
  const buf = Buffer.from(content, "utf8");
  if (buf.length <= maxBytes) return { text: content, bytes: buf.length };

  let end = maxBytes;
  // Walk back over continuation bytes (10xxxxxx) to the start of the last
  // sequence that overlaps the cut.
  let lead = end - 1;
  while (lead >= 0 && (buf[lead]! & 0xc0) === 0x80) lead--;
  if (lead < 0) return { text: "", bytes: 0 };

  const b = buf[lead]!;
  let seqLen = 1;
  if ((b & 0xe0) === 0xc0) seqLen = 2;
  else if ((b & 0xf0) === 0xe0) seqLen = 3;
  else if ((b & 0xf8) === 0xf0) seqLen = 4;
  if (lead + seqLen > end) end = lead;

  const head = buf.subarray(0, end);
  return { text: head.toString("utf8"), bytes: head.length };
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

  constructor(options: ReadLimiterOptions = {}) {
    this.maxBytes = normalizePositive(options.maxBytes, DEFAULT_READ_MAX_BYTES);
    this.totalBudgetBytes = normalizePositive(
      options.totalBudgetBytes,
      Math.max(DEFAULT_READ_BUDGET_BYTES, this.maxBytes),
    );
  }

  get used(): number {
    return this.usedBytes;
  }

  get remaining(): number {
    return Math.max(0, this.totalBudgetBytes - this.usedBytes);
  }

  read(content: string): ReadLimitResult {
    const totalBytes = Buffer.byteLength(content, "utf8");
    if (totalBytes === 0) {
      return { content, bytes: 0, returnedBytes: 0, truncated: false, budgetExhausted: false };
    }

    const remaining = this.remaining;
    if (remaining <= 0) {
      return {
        content: `…[read budget exhausted (max ${this.totalBudgetBytes} bytes per run), ${totalBytes} bytes total]`,
        bytes: totalBytes,
        returnedBytes: 0,
        truncated: true,
        budgetExhausted: true,
      };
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

    const { text, bytes } = takeUtf8Head(content, allowance);
    this.usedBytes += bytes;
    const budgetLimited = allowance < this.maxBytes;
    const marker = budgetLimited
      ? `\n…[truncated by read budget, ${totalBytes} bytes total]`
      : `\n…[truncated, ${totalBytes} bytes total]`;
    return {
      content: `${text}${marker}`,
      bytes: totalBytes,
      returnedBytes: bytes,
      truncated: true,
      budgetExhausted: false,
    };
  }
}
