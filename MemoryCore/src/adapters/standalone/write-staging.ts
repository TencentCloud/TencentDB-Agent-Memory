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
 * Reads within the same run see staged content, so a model that writes a file
 * and then reads it back (or edits after writing) observes a consistent view.
 */
export interface StagedEntry {
  content: string;
  commit: (content: string) => Promise<void>;
}

export class WriteStaging {
  private entries = new Map<string, StagedEntry>();

  /** Staged content for `key`, or undefined when the backend still holds the truth. */
  get(key: string): string | undefined {
    return this.entries.get(key)?.content;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Buffer `content` for `key`; `commit` is invoked only in `commitAll()`. */
  stage(key: string, content: string, commit: (content: string) => Promise<void>): void {
    this.entries.set(key, { content, commit });
  }

  /** Persist every staged write. Call only after the tool loop completes cleanly. */
  async commitAll(): Promise<void> {
    for (const entry of this.entries.values()) {
      await entry.commit(entry.content);
    }
    this.entries.clear();
  }

  /** Drop all staged writes without touching the backend. */
  discard(): void {
    this.entries.clear();
  }
}
