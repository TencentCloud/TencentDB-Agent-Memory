// Read-only bridge for installations predating per-session JSON. Never read
// or copy individual message receipts. New installations do not load SQLite.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function legacy(directory, read) {
  const file = join(directory, 'confirmed.sqlite');
  if (!existsSync(file)) return;
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (!DatabaseSync) throw Error('Legacy state needs a Node.js build with SQLite enabled for migration');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    if (db.prepare('PRAGMA user_version').get().user_version > 4) throw Error('Local state needs a newer plugin');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    return read((table, where = '', ...params) => tables.has(table)
      ? db.prepare('SELECT * FROM ' + table + where).all(...params) : []);
  } finally {
    db.close();
  }
}

export function restoreSession(directory, state) {
  const { session } = state;
  legacy(directory, rows => {
    const bySession = ' WHERE session=?';
    const binding = rows('bindings', bySession, 'agy-' + session)[0];
    if (binding) {
      const { target, actor, startup_digest, turn_digest } = binding;
      Object.assign(state, { target, actor, startup_digest, turn_digest });
    }
    for (const { channel, source, step, fragment, trace_id } of rows('pending', bySession, session))
      state.pending[channel + ':' + (source || '')] = { session, channel, step, fragment, trace_id };
    for (const { source, ...issue } of rows('isolated', bySession, session))
      state.isolated[source + ':' + issue.offset] = issue;
  });
}

// Legacy keys are hashes of the path and verified binding. Resolve them
// lazily when that source is first seen, including for read-only previews.
export function restoreSource(directory, state, source, observation) {
  legacy(directory, rows => {
    const bySource = ' WHERE source=?';
    if (source) {
      const row = rows('offsets', bySource, source)[0];
      // Older checkpoints do not encode excluded ranges. Only automatic
      // capture can reuse them until an explicit history scan reconciles them.
      if (row) state.cursors[source] = { ...row, legacyPrefix: row.offset, excluded: [[0, row.offset]] };
    }
    if (observation) {
      const row = rows('skill_observations', bySource, observation)[0];
      if (row) state.observations[observation] = { ...row, gaps: JSON.parse(row.gaps) };
    }
  });
}
