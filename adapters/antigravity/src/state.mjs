import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { post, stateDir, uuid } from './client.mjs';
import { legacy, restoreSession } from './legacy.mjs';

export function checkRuntime() {
  if (typeof Map.groupBy !== 'function')
    throw Error(`Node.js ${process.version} lacks Map.groupBy. Use Node.js 22.16+ on the host PATH and restart Antigravity.`);
}

export function digest(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function fileFor(directory, id) {
  if (!uuid.test(id)) throw Error('Invalid conversation ID');
  return join(directory, 'sessions', id + '.json');
}

export function readSession(directory = stateDir, id) {
  const file = fileFor(directory, id);
  if (!existsSync(file)) {
    const state = { version: 1, session: id, pending: {}, isolated: {}, cursors: {}, observations: {} };
    restoreSession(directory, state);
    return state;
  }
  // Never silently discard a damaged binding or consent boundary.
  const text = readFileSync(file, 'utf8');
  try {
    const { checksum, ...state } = JSON.parse(text);
    if (state.version === 1 && state.session === id && checksum === digest(state)) return state;
  } catch { /* Do not echo file contents in diagnostics. */ }
  throw Error('INVALID_SESSION_STATE: check backup for ' + id);
}

function save(file, state) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify({ ...state, checksum: digest(state) }), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

// Windows can report a disappearing lock as access denied while another
// process still holds a directory handle. Retry through the bounded lock loop.
function lockChanged({ code }) {
  return ['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code) ||
    (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(code));
}

const exec = promisify(execFile);
const started = Math.ceil(performance.timeOrigin);

async function ownerGone(lock, owner, probe) {
  const pid = Number(owner.split('-')[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid session lock');
  try { process.kill(pid, 0); } catch (err) { return err.code === 'ESRCH'; }

  // Only probe a live PID once per marker after sustained contention. A zero-wait
  // turn must never start a subprocess or wait for another capture.
  const now = performance.now();
  const timeout = Math.floor(probe.until - now);
  if (now < probe.after || timeout <= 0 || probe.checked === owner) return false;
  probe.checked = owner;
  const marker = join(lock, owner);
  const text = readFileSync(marker, 'utf8');
  // Older versions wrote empty markers. Their creation also postdates startup.
  const recorded = text === '' ? statSync(marker).mtimeMs : Number(text);
  if (!Number.isFinite(recorded) || recorded <= 0) return false;
  if (pid === process.pid) return started > recorded;
  const options = { timeout, signal: probe.signal, windowsHide: true };
  try {
    if (process.platform === 'win32') {
      const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
      const { stdout } = await exec(shell, ['-NoProfile', '-NonInteractive', '-Command',
        `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`], options);
      return Number(stdout.trim()) > recorded;
    }
    const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'lstart='],
      { ...options, env: { LC_ALL: 'C', TZ: 'UTC0' } });
    // ps only reports whole seconds. Keep the lock if the times are ambiguous.
    return Date.parse(stdout.trim() + ' UTC') > recorded + 1000;
  } catch {
    return false; // An unavailable or denied probe cannot establish PID reuse.
  }
}

// Publish an already populated directory. A competing process cannot replace
// a non-empty lock. Only unlink the exact dead owner's unique marker.
async function tryLock(file, probe) {
  const lock = file + '.lock';
  const token = process.pid + '-' + randomUUID();
  const staging = file + '.' + token;
  function release(dir, owner) {
    unlinkSync(join(dir, owner));
    try { rmdirSync(dir); } catch (err) {
      if (!lockChanged(err)) throw err;
    }
  }
  if (existsSync(lock)) {
    try {
      const [owner] = readdirSync(lock);
      if (owner) {
        if (!await ownerGone(lock, owner, probe)) return;
        release(lock, owner);
      } else rmdirSync(lock);
    } catch (err) {
      if (!lockChanged(err)) throw err;
      return;
    }
  }
  mkdirSync(staging, { mode: 0o700 });
  writeFileSync(join(staging, token), String(started), { mode: 0o600 });
  try {
    renameSync(staging, lock);
    return () => release(lock, token);
  } catch (err) {
    release(staging, token);
    if (!['EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY'].includes(err.code)) throw err;
  }
}

export async function withSession(cfg, id, run, wait = 3000) {
  const directory = cfg.directory ?? stateDir;
  const file = fileFor(directory, id);
  mkdirSync(join(directory, 'sessions'), { recursive: true, mode: 0o700 });
  const now = performance.now();
  const probe = { after: now + 250, until: now + wait, signal: cfg.signal };
  let unlock;
  while (!(unlock = await tryLock(file, probe))) {
    if (performance.now() >= probe.until) throw Error('SESSION_BUSY');
    // Desynchronize simultaneous Stop hooks and imports.
    await sleep(5 + Math.random() * 20, undefined, { signal: cfg.signal });
  }
  try {
    const state = readSession(directory, id);
    return await run(state, () => save(file, state));
  } finally {
    unlock();
  }
}

// Status and doctor need both lists from the same per-session snapshot.
export function recovery(session, directory = stateDir) {
  const root = join(directory, 'sessions');
  const ids = new Set();
  if (session) ids.add(session);
  else {
    if (existsSync(root)) for (const name of readdirSync(root))
      if (name.endsWith('.json') && uuid.test(name.slice(0, -5))) ids.add(name.slice(0, -5));
    legacy(directory, rows => {
      for (const field of ['pending', 'isolated'])
        for (const row of rows(field)) if (uuid.test(row.session)) ids.add(row.session);
    });
  }
  const pending = new Map(), isolated = new Map();
  for (const id of [...ids].sort()) {
    const state = readSession(directory, id);
    for (const row of Object.values(state.pending)) pending.set(JSON.stringify(row), row);
    for (const row of Object.values(state.isolated)) isolated.set(JSON.stringify(row), row);
  }
  return { pending: [...pending.values()], isolated: [...isolated.values()] };
}

export const pending = (session, directory) => recovery(session, directory).pending;
export const isolated = (session, directory) => recovery(session, directory).isolated;

// The capture writer owns the session until the scan finishes. Record a
// pending pointer before network I/O, without logging messages or credentials.
export function startCapture(state, save, cfg, binding, id, channels, paths, history) {
  const created = !state.target;
  state.target = pinTarget(state, cfg, binding);
  function reconcile(key, positions) {
    const row = state.pending[key];
    if (row && (row.step === null || positions.has([binding.session_id, row.step, row.fragment].join(':'))))
      delete state.pending[key];
  }
  const markers = paths.map(path => channels.map(channel => {
    const source = digest(path);
    const normal = channel + ':' + source;
    const key = history ? channel + ':import:' + source : normal;
    const row = state.pending[key] ??= { session: id, channel, step: null, fragment: null, trace_id: null };
    let recorded = false;
    return {
      position(event, err) {
        row.step = event?.step ?? null;
        row.fragment = event?.fragment ?? null;
        row.trace_id = err?.trace_id ?? null;
        // Even a v1 server without batching needs just one durable pointer
        // before the first request. Later progress is saved at checkpoints.
        if (!recorded || err) save();
        recorded = true;
      },
      complete(positions) {
        delete state.pending[key];
        if (history) reconcile(normal, positions);
      },
    };
  }));
  save();
  return {
    markers, reconcile,
    reject(err) {
      if (created && err.bindingRejected) delete state.target;
    },
  };
}

function pinTarget(state, cfg, binding) {
  const target = digest(cfg.panel, cfg.service, binding);
  if (state.target && state.target !== target) throw Error('BINDING_CONFLICT: restore the original profile');
  return target;
}

export async function authorize(state, save, cfg, binding, retry = false) {
  const target = pinTarget(state, cfg, binding);
  if (!cfg.key) throw Error('Missing TDAI_USER_KEY');
  const response = await post(cfg, binding, 'binding/resolve', {}, retry);
  if (Object.entries(binding).some(([key, value]) => response[key] != null && response[key] !== value))
    throw Error('BINDING_CONFLICT: unexpected binding response');
  const actor = response.user_id ? digest('user', response.user_id) : digest('key', cfg.key);
  if (state.actor && state.actor !== actor && state.actor !== digest('key', cfg.key))
    throw Error('ACCOUNT_CHANGED: restore the original account');
  cfg.userId = response.user_id;
  cfg.batch = response.capabilities.includes('capture/batch');
  const proof = cfg.userId && digest('read', binding.session_id, cfg.userId, cfg.key);
  Object.assign(state, { target, actor, user_id: cfg.userId, proof });
  save();
}

export async function checkSession(cfg, binding, { resume = false } = {}) {
  const id = binding.session_id.slice(4);
  if (resume) {
    const state = readSession(cfg.directory, id);
    pinTarget(state, cfg, binding);
    if (state.user_id && state.actor === digest('user', state.user_id) &&
        state.proof === digest('read', binding.session_id, state.user_id, cfg.key)) {
      cfg.userId = state.user_id;
      cfg.turnDigest = state.turn_digest;
      return true;
    }
  }
  await withSession(cfg, id, (state, save) => authorize(state, save, cfg, binding));
  return false;
}

export async function shouldInject(cfg, binding, startup, text) {
  const hash = digest(text);
  if (!startup && cfg.turnDigest === hash) return false;
  const column = startup ? 'startup_digest' : 'turn_digest';
  try {
    return await withSession(cfg, binding.session_id.slice(4), (state, save) => {
      pinTarget(state, cfg, binding);
      if (state[column] === hash) return false;
      state[column] = hash;
      save();
      return true;
    }, 0);
  } catch (err) {
    if (err.message === 'SESSION_BUSY') return true; // Never stall a warm turn behind capture.
    throw err;
  }
}
