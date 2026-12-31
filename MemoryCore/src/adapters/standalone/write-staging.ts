/**
 * Stages write/edit tool mutations for one standalone LLM run.
 *
 * A storage-backed run has no BackupManager rollback. If a write landed before
 * a later read was refused (or before the run failed for any other reason),
 * the storage change would persist even though `run()` throws and the caller
 * does not advance its cursor — so the next batch would retry against a
 * modified store. Buffering every write/edit and committing only after a clean
 * run keeps storage untouched on failure (#1997 review).
 *
 * Reads within the same run see staged content from *earlier* SDK steps, so a
 * model that writes a file in one step and reads it in a later step observes a
 * consistent view. Mutations staged during the current step are deliberately
 * not visible to sibling reads in the same assistant response: otherwise a
 * same-turn `write(notes.md)` before `read(notes.md)` would hide the original
 * oversized file from the read limiter.
 *
 * Failure boundaries:
 * - Refusal (or any error) before `commitAll()`: `discard()` drops the buffer
 *   and the backend is untouched.
 * - A write throws during `commitAll()`: entries already committed in that
 *   call are restored, in reverse order, from the content snapshotted at their
 *   first `stage()`. Restoration is best-effort — a restore that throws is
 *   swallowed and the original commit error propagates. This is not a
 *   cross-object transaction.
 */
export interface StagedEntry {
  content: string;
  commit: (content: string | null) => Promise<void>;
  /** Content before the first stage; null = the key did not exist. */
  original: string | null;
}

export class WriteStaging {
  /** Latest staged content across all steps of the run. */
  private staged = new Map<string, StagedEntry>();
  /** Snapshot of `staged` taken at the start of the current SDK step. */
  private visible = new Map<string, StagedEntry>();
  private readonly originals = new Map<string, Promise<string | null>>();

  /**
   * Refresh the read view before an SDK step starts (wired via AI SDK
   * `prepareStep`). Writes staged during this step become visible to reads
   * starting from the next step.
   */
  beginStep(): void {
    this.originals.clear();
    this.visible = new Map(this.staged);
  }

  /** Staged content visible to reads in the current step, or undefined. */
  get(key: string): string | undefined {
    return this.visible.get(key)?.content;
  }

  /** Edit base, including all changes staged so far in this step. */
  latest(key: string): string | undefined {
    return this.staged.get(key)?.content;
  }

  /**
   * The SDK starts sibling tools concurrently. Same-key mutations await the
   * same read, so they resume in invocation order even on a slow backend.
   * Keep the update from latest() through stage() synchronous.
   */
  originalFor(key: string, load: () => Promise<string | null>): Promise<string | null> {
    let original = this.originals.get(key);
    if (!original) {
      original = load();
      this.originals.set(key, original);
    }
    return original;
  }

  get size(): number {
    return this.staged.size;
  }

  /**
   * Buffer `content` for `key`; `commit` is invoked only in `commitAll()`.
   * `original` is the content before the first stage (null = did not exist);
   * it is kept from the first call for the same key so rollback restores the
   * pre-run state.
   */
  stage(
    key: string,
    content: string,
    commit: (content: string | null) => Promise<void>,
    original: string | null,
  ): void {
    const existing = this.staged.get(key);
    if (existing) {
      // Replace the entry instead of mutating it: `visible` (the beginStep
      // snapshot) holds references to the previous entry, and same-step reads
      // must still see that earlier content.
      this.staged.set(key, { content, commit, original: existing.original });
    } else {
      this.staged.set(key, { content, commit, original });
    }
  }

  /**
   * Persist every staged write sequentially. On success the buffer is cleared.
   * On failure the entries already written during this call are restored from
   * their original content in reverse order (best-effort), then the error
   * propagates.
   */
  async commitAll(): Promise<void> {
    const committed: StagedEntry[] = [];
    try {
      for (const entry of this.staged.values()) {
        await entry.commit(entry.content);
        committed.push(entry);
      }
    } catch (err) {
      for (let i = committed.length - 1; i >= 0; i--) {
        const entry = committed[i]!;
        try {
          await entry.commit(entry.original);
        } catch {
          // best-effort: keep the original commit error
        }
      }
      throw err;
    }
    this.discard();
  }

  /** Drop all staged writes without touching the backend. */
  discard(): void {
    this.originals.clear();
    this.staged.clear();
    this.visible.clear();
  }
}
