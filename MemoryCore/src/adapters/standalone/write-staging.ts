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
 * Commit boundary: `commitAll()` persists entries sequentially and is NOT a
 * multi-file transaction. Refusals or any failure before `commitAll()` leave
 * the backend untouched. If a write fails partway through `commitAll()`, paths
 * already written earlier in that call remain changed (StorageAdapter has no
 * cross-object rollback); callers should treat the run as failed.
 */
export interface StagedEntry {
  content: string;
  commit: (content: string) => Promise<void>;
}

export class WriteStaging {
  /** Latest staged content across all steps of the run. */
  private staged = new Map<string, StagedEntry>();
  /** Snapshot of `staged` taken at the start of the current SDK step. */
  private visible = new Map<string, StagedEntry>();

  /**
   * Refresh the read view before an SDK step starts (wired via AI SDK
   * `prepareStep`). Writes staged during this step become visible to reads
   * starting from the next step.
   */
  beginStep(): void {
    this.visible = new Map(this.staged);
  }

  /** Staged content visible to reads in the current step, or undefined. */
  get(key: string): string | undefined {
    return this.visible.get(key)?.content;
  }

  get size(): number {
    return this.staged.size;
  }

  /** Buffer `content` for `key`; `commit` is invoked only in `commitAll()`. */
  stage(key: string, content: string, commit: (content: string) => Promise<void>): void {
    this.staged.set(key, { content, commit });
  }

  /**
   * Persist every staged write sequentially. On success the buffer is cleared;
   * on failure the error propagates and the caller should `discard()`. Paths
   * written before the failing entry are not rolled back.
   */
  async commitAll(): Promise<void> {
    for (const entry of this.staged.values()) {
      await entry.commit(entry.content);
    }
    this.staged.clear();
    this.visible.clear();
  }

  /** Drop all staged writes without touching the backend. */
  discard(): void {
    this.staged.clear();
    this.visible.clear();
  }
}
