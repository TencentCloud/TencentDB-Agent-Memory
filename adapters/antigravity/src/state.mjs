import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { post, stateDir } from './client.mjs';

const stateFile = (directory = stateDir) => join(directory, 'confirmed.sqlite');
// Static node:sqlite imports fail before the Hook can return an empty response.
export function checkRuntime() {
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (typeof DatabaseSync !== 'function' || typeof Map.groupBy !== 'function') {
    throw Error(
      `Node.js ${process.version} lacks node:sqlite or Map.groupBy. Use Node.js 22.16+ with SQLite enabled on the host PATH and restart Antigravity.`,
    );
  }
  return DatabaseSync;
}

export function digest(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// Only writers migrate a legacy file. Once migrated, a turn can verify its
// caller on a read-only connection without queuing behind a Stop transaction.
export function openState({ readOnly = false, directory = stateDir } = {}) {
  if (readOnly && !existsSync(stateFile(directory))) return null;
  const DatabaseSync = checkRuntime();
  if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(stateFile(directory), { readOnly });
  try {
    db.exec(readOnly ? 'PRAGMA busy_timeout=150' : 'PRAGMA busy_timeout=3000');
    const { user_version } = db.prepare('PRAGMA user_version').get();
    if (user_version > 4) throw Error('Local state needs a newer plugin');
    if (user_version === 4) return db;
    if (readOnly) {
      db.close();
      return null;
    }
    // Two processes can discover a new file together. Changing journal mode
    // can return SQLITE_BUSY immediately, even with a busy timeout.
    const deadline = performance.now() + 3000;
    for (;;) {
      try {
        if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal')
          throw Error('Local state requires SQLite WAL');
        break;
      } catch (error) {
        if (error.errcode !== 5 || performance.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    db.exec('BEGIN IMMEDIATE');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 4) throw Error('Local state needs a newer plugin');
    if (version < 2)
      db.exec(`
        CREATE TABLE IF NOT EXISTS confirmed (key TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS bindings (
          session TEXT PRIMARY KEY, target TEXT NOT NULL, actor TEXT
        );
        CREATE TABLE IF NOT EXISTS pending (
          session TEXT, channel TEXT, attempt TEXT NOT NULL,
          step INTEGER, fragment INTEGER, trace_id TEXT, PRIMARY KEY (session, channel)
        );
        CREATE TABLE IF NOT EXISTS session_callers (
          session TEXT PRIMARY KEY, user_id TEXT NOT NULL, proof TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS offsets (
          source TEXT PRIMARY KEY, identity TEXT NOT NULL, offset INTEGER NOT NULL,
          witness TEXT NOT NULL, size INTEGER NOT NULL, modified REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS isolated (
          source TEXT, session TEXT, channel TEXT, offset INTEGER, step INTEGER,
          message TEXT, PRIMARY KEY (source, offset)
        );
      `);
    if (version < 3)
      db.exec(`
        ALTER TABLE pending RENAME TO pending_legacy;
        CREATE TABLE pending (
          session TEXT, channel TEXT, source TEXT NOT NULL, attempt TEXT NOT NULL UNIQUE,
          step INTEGER, fragment INTEGER, trace_id TEXT, PRIMARY KEY(session,channel,source)
        );
        INSERT INTO pending SELECT session,channel,'',attempt,step,fragment,trace_id FROM pending_legacy;
        DROP TABLE pending_legacy;
        CREATE TABLE skill_observations (
          source TEXT PRIMARY KEY, identity TEXT NOT NULL, size INTEGER NOT NULL, gaps TEXT NOT NULL
        );
      `);
    if (version < 4)
      db.exec(`
        ALTER TABLE bindings ADD COLUMN startup_digest TEXT;
        ALTER TABLE bindings ADD COLUMN turn_digest TEXT;
        PRAGMA user_version=4;
      `);
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function pending(session, directory) {
  if (!existsSync(stateFile(directory))) return [];
  const db = openState({ directory });
  try {
    return db
      .prepare(
        `SELECT DISTINCT session, channel, step, fragment, trace_id FROM pending
      WHERE ? IS NULL OR session=? ORDER BY session, channel`,
      )
      .all(session ?? null, session ?? null);
  } finally {
    db.close();
  }
}

// Mark a channel *before* any I/O to the server. A hard exit leaves a replayable
// pointer. An older concurrent Stop cannot clear a newer attempt's marker.
function track(db, id, channel, source, history) {
  const attempt = randomUUID();
  // An explicit import may include events outside the automatic capture window.
  // A Stop or sync cannot retire that marker by skipping the private prefix.
  const prior = history && db.prepare(
    'SELECT * FROM pending WHERE session=? AND channel=? AND source=?',
  ).get(id, channel, source);
  db.prepare(
    `INSERT INTO pending(session,channel,source,attempt) VALUES (?,?,?,?)
    ON CONFLICT(session,channel,source) DO UPDATE SET attempt=excluded.attempt`,
  ).run(id, channel, history ? 'import:' + source : source, attempt);
  const update = db.prepare('UPDATE pending SET step=?,fragment=?,trace_id=? WHERE attempt=?');
  return {
    attempt,
    position(event, err) {
      update.run(event?.step ?? null, event?.fragment ?? null, err?.trace_id ?? null, attempt);
    },
    complete(positions) {
      db.prepare('DELETE FROM pending WHERE attempt=?').run(attempt);
      if (prior && (prior.step === null || positions.has(['agy-' + id, prior.step, prior.fragment].join(':'))))
        db.prepare('DELETE FROM pending WHERE attempt=?').run(prior.attempt);
    },
  };
}

function pinTarget(db, cfg, binding, reserve) {
  const target = digest(cfg.panel, cfg.service, binding);
  const session = binding.session_id;
  const created = reserve && db.prepare('INSERT OR IGNORE INTO bindings(session,target) VALUES (?,?)')
    .run(session, target).changes;
  const pinned = db.prepare('SELECT target FROM bindings WHERE session=?').get(session);
  if (pinned && pinned.target !== target) throw Error('BINDING_CONFLICT: restore the original profile');
  return created;
}

export function startCapture(db, cfg, binding, id, channels, paths, history) {
  // Keep the original destination even if the server is currently offline.
  const created = pinTarget(db, cfg, binding, true);
  const markers = paths.map((path) => channels.map((channel) => track(db, id, channel, digest(path), history)));
  return {
    markers,
    reject(err) {
      // Only a definite rejection of the first resolve releases a reservation.
      // Preserve earlier attempts, accepted actors and ambiguous transport failures.
      if (created && err.bindingRejected)
        db.prepare(`DELETE FROM bindings WHERE session=? AND target=? AND actor IS NULL
          AND EXISTS (SELECT 1 FROM pending WHERE attempt=?)`)
          .run(binding.session_id, digest(cfg.panel, cfg.service, binding), markers[0][0].attempt);
    },
  };
}

// The authenticated actor survives key rotation. Older v1 Panels lacking
// user_id can only prove continuity while the same credential is in use.
export async function authorize(db, cfg, binding, retry = false) {
  pinTarget(db, cfg, binding, false);
  if (!cfg.key) throw Error('Missing TDAI_USER_KEY');
  const response = await post(cfg, binding, 'binding/resolve', {}, retry);
  if (Object.entries(binding).some(([key, value]) => response[key] != null && response[key] !== value))
    throw Error('BINDING_CONFLICT: unexpected binding response');
  pinTarget(db, cfg, binding, true);
  const actor = response.user_id ? digest('user', response.user_id) : digest('key', cfg.key);
  const { changes } = db
    .prepare(
      `UPDATE bindings SET actor=?
    WHERE session=? AND (actor IS NULL OR actor=? OR actor=?)`,
    )
    .run(actor, binding.session_id, actor, digest('key', cfg.key));
  if (!changes) throw Error('ACCOUNT_CHANGED: restore the original account');
  cfg.userId = response.user_id;
  cfg.batch = response.capabilities.includes('capture/batch');
  if (cfg.userId) {
    db.prepare(
      `INSERT INTO session_callers(session,user_id,proof) VALUES (?,?,?)
       ON CONFLICT(session) DO UPDATE SET user_id=excluded.user_id,proof=excluded.proof
       WHERE session_callers.proof<>excluded.proof`,
    ).run(binding.session_id, cfg.userId, digest('read', binding.session_id, cfg.userId, cfg.key));
  }
  return response;
}

export async function checkSession(cfg, binding, { resume = false } = {}) {
  if (resume) {
    const db = openState({ readOnly: true, directory: cfg.directory });
    if (db) {
      try {
        pinTarget(db, cfg, binding, false);
        const last = db
          .prepare(
            `SELECT b.actor, b.turn_digest, c.user_id, c.proof FROM bindings b
           LEFT JOIN session_callers c ON b.session=c.session WHERE b.session=?`,
          )
          .get(binding.session_id);
        // Skip an extra round trip on the turn's critical path only if the
        // credential and target are unchanged. Key rotation must resolve again.
        if (
          last?.user_id &&
          last.actor === digest('user', last.user_id) &&
          last.proof === digest('read', binding.session_id, last.user_id, cfg.key)
        ) {
          cfg.userId = last.user_id;
          cfg.turnDigest = last.turn_digest;
          return true;
        }
      } finally {
        db.close();
      }
    }
  }
  const db = openState({ directory: cfg.directory });
  try {
    await authorize(db, cfg, binding);
    return false;
  } finally {
    db.close();
  }
}

// The host retains injected system messages. Compare the final rendered text
// only after a fresh read, and avoid a write entirely on identical warm turns.
export function shouldInject(cfg, binding, startup, text) {
  const hash = digest(text);
  if (!startup && cfg.turnDigest === hash) return false;
  const column = startup ? 'startup_digest' : 'turn_digest';
  const db = openState({ directory: cfg.directory });
  try {
    db.exec('PRAGMA busy_timeout=0');
    return !!db.prepare(`UPDATE bindings SET ${column}=? WHERE session=? AND ${column} IS NOT ?`)
      .run(hash, binding.session_id, hash).changes;
  } catch (error) {
    if (error.errcode === 5) return true; // A concurrent Stop must not stall recall.
    throw error;
  } finally {
    db.close();
  }
}

export function isolated(session, directory) {
  if (!existsSync(stateFile(directory))) return [];
  const db = openState({ directory });
  try {
    return db
      .prepare(
        'SELECT session, channel, offset, step, message FROM isolated WHERE ? IS NULL OR session=? ORDER BY session, offset',
      )
      .all(session ?? null, session ?? null);
  } finally {
    db.close();
  }
}
