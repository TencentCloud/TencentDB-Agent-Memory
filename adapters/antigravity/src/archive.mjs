import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { open, readFile, realpath, readdir } from 'node:fs/promises';
import { post, requestFailure, stateDir, target, uuid, withRetries } from './client.mjs';
import { authorize, digest, readSession, startCapture, withSession } from './state.mjs';
import { restoreSource } from './legacy.mjs';
import { createHash } from 'node:crypto';
import { transcriptFrames } from './transcript.mjs';

const hosts = ['antigravity-cli', 'antigravity', 'antigravity-ide'];
const names = ['transcript_full.jsonl', 'transcript.jsonl'];

export async function logs(wanted, allCopies = false) {
  const found = [];
  for (const host of hosts) {
    const root = join(homedir(), '.gemini', host, 'brain');
    let sessions;
    try {
      sessions = await readdir(root);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const id of sessions.filter((id) => uuid.test(id) && (!wanted || wanted.includes(id)))) {
      for (const name of names) {
        const path = join(root, id, '.system_generated', 'logs', name);
        try {
          found.push({ id, path: await verifiedPath(id, path) });
          if (!allCopies) break;
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
      }
    }
  }
  return found;
}
export async function verifiedPath(id, file) {
  if (!uuid.test(id)) throw Error('Invalid conversation ID');
  if (typeof file !== 'string' || !isAbsolute(file)) throw Error('Invalid transcript path');
  const root = await realpath(join(homedir(), '.gemini'));
  const path = await realpath(file);
  if (
    !hosts.some((h) => names.some((n) => path === join(root, h, 'brain', id, '.system_generated', 'logs', n)))
  )
    throw Error('Unexpected transcript path');
  return path;
}

// The host appends JSONL, but can also rotate, truncate or replace it. Check the
// file identity and samples at both ends of the confirmed prefix before seeking.
async function witness(file, offset) {
  const hash = createHash('sha256');
  for (const pos of new Set([0, Math.max(0, offset - 4096)])) {
    const bytes = Buffer.alloc(Math.min(offset, 4096));
    const read = await file.read(bytes, 0, bytes.length, pos);
    if (read.bytesRead !== bytes.length) throw Error('LOG_CHANGED');
    hash.update(bytes);
  }
  return hash.digest('hex');
}

// The only time we enumerate old logs for online capture is a change in
// consent. Compare byte ranges, not timestamps: a batch or a UTF-8 line
// straddling either boundary must never be sent automatically.
export async function capturePolicy(previous, next) {
  const policy = previous.capturePolicy ?? {};
  const channels = ['capture', 'skill'];
  for (const name of channels) {
    if (!previous[name] && !next[name]) policy[name] ??= { gaps: {}, pause: {} };
    else policy[name] ??= { gaps: {} };
  }
  const changed = channels.filter((name) => !!previous[name] !== next[name]);
  if (!changed.length) return policy;
  const snapshot = {};
  for (const { id, path } of await logs(undefined, true)) {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      if (size) {
        const sources = snapshot[id] ??= {};
        const key = digest(path);
        sources[key] = { size, witness: await witness(file, size) };
        // A rewritten file may contain a different (previously private) prefix.
        for (const name of changed) {
          const cut = policy[name]?.pause?.[id]?.[key];
          if (cut && (cut.size > size || cut.witness !== await witness(file, cut.size)))
            delete policy[name].pause[id][key];
        }
      }
    } finally {
      await file.close();
    }
  }
  for (const name of changed) {
    const rule = policy[name];
    if (!next[name]) {
      // Preserve everything that was already eligible, including failed sends.
      rule.pause = snapshot;
      continue;
    }
    for (const [id, sources] of Object.entries(snapshot)) {
      for (const [key, end] of Object.entries(sources)) {
        const before = rule.pause?.[id]?.[key];
        const start = before && before.size <= end.size ? before.size : 0;
        if (start === end.size) continue;
        const limits = rule.gaps[id] ??= {};
        const prior = limits[key] ??= { ranges: [] };
        if (!start) prior.ranges = [];
        prior.ranges.push([start, end.size]);
        prior.anchor = end;
      }
    }
    delete rule.pause;
  }
  return policy;
}

async function exclusions(file, stat, policy, id, path, channel, offset) {
  const rule = policy?.[channel === 'chat' ? 'capture' : 'skill'];
  const sources = rule?.gaps?.[id];
  const key = digest(path);
  const pause = rule?.pause?.[id]?.[key];
  const blocked = rule?.pause ? [[pause?.size ?? 0, Infinity]] : [];
  if (pause && (pause.size > stat.size || pause.witness !== await witness(file, pause.size)))
    throw Error('CAPTURE_BOUNDARY_CHANGED: review the log before explicit import');
  if (!sources) return blocked;
  const limit = sources[key];
  // A verified checkpoint beyond this boundary (e.g. after explicit import)
  // cannot replay the excluded prefix. A full sync must still check it.
  if (limit && offset >= limit.anchor.size) return blocked;
  // Never assume that a shorter replacement or a new host copy has the
  // same byte boundaries. Keep the marker for deliberate, explicit import.
  if (!limit || limit.anchor.size > stat.size ||
      limit.anchor.witness !== await witness(file, limit.anchor.size))
    throw Error('CAPTURE_BOUNDARY_CHANGED: review the log before explicit import');
  return [...limit.ranges, ...blocked];
}

// Older, environment-only installs have no setup command to mark transitions.
function environmentSkillGaps(state, source, identity, size, enabled, retry) {
  const row = state.observations[source];
  if (retry) {
    if (!row) return [];
    if (row.identity !== identity || row.size > size)
      throw Error('CAPTURE_BOUNDARY_CHANGED: review the log before explicit import');
    return row.gaps;
  }
  const same = row?.identity === identity && row.size <= size;
  const gaps = same ? row.gaps : [];
  const from = same ? row.size : 0;
  if (!enabled && from < size) addRange(gaps, from, size);
  state.observations[source] = { identity, size, gaps };
  return gaps;
}

function addRange(ranges, start, end) {
  if (ranges.at(-1)?.[1] === start) ranges.at(-1)[1] = end;
  else ranges.push([start, end]);
}

async function scanFile(path, streams, { id, cfg, state, persist, retry, history, binding, errors, send, flush, unavailable }) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    const identity = digest(stat.dev, stat.ino, stat.birthtimeMs);
    const progress = {};
    let envGaps = [];
    if (state && !history && !cfg.capturePolicy && (!retry || streams.some(s => s.channel === 'skill'))) {
      const key = digest(path, cfg.panel, cfg.service, binding);
      if (!state.observations[key]) restoreSource(cfg.directory ?? stateDir, state, null, key);
      envGaps = environmentSkillGaps(state, key, identity, stat.size, cfg.skill, retry);
      if (!retry) persist();
    }
    const cursors = [];
    for (const stream of streams) {
      const source = digest('jsonl-1', path, cfg?.panel, cfg?.service, binding, stream.channel);
      if (persist && !state.cursors[source]) restoreSource(cfg.directory ?? stateDir, state, source);
      const last = persist && state.cursors[source];
      const valid = last && last.identity === identity && last.size <= stat.size &&
        last.offset <= stat.size && (last.size < stat.size || last.modified === stat.mtimeMs) &&
        last.witness === await witness(file, last.offset);
      const prefix = valid ? last.offset : 0;
      // Explicit scans count all eligible events, including previously skipped
      // ranges. Stop seeks directly to the first unfinished frame.
      const offset = retry ? 0 : prefix;
      const gaps = history || !cfg ? [] : await exclusions(file, stat, cfg.capturePolicy, id, path, stream.channel, offset);
      if (stream.channel === 'skill') gaps.push(...envGaps);
      const excluded = valid ? last.excluded ?? [] : [];
      cursors.push({ stream, source, offset, prefix, next: valid ? last.nextFragment ?? 0 : 0,
        legacyPrefix: valid ? last.legacyPrefix : undefined,
        gaps, excluded, skipped: retry ? [] : [...excluded], issues: false });
    }
    // A whole disabled prefix can be skipped without parsing it. A cut
    // through a UTF-8 line still needs the frame overlap check below.
    if (!retry) for (const cursor of cursors) {
      const end = cursor.gaps.find(([a]) => a === 0)?.[1];
      if (!Number.isFinite(end) || end <= cursor.offset) continue;
      const last = Buffer.alloc(1);
      await file.read(last, 0, 1, end - 1);
      if (last[0] === 10) {
        addRange(cursor.skipped, cursor.offset, end);
        cursor.offset = end;
      }
    }
    const start = Math.min(...cursors.map(c => c.offset));
    async function checkpoint() {
      if (!persist || unavailable) return;
      for (const cursor of cursors) {
        const { stream, source } = cursor;
        // A queue can span many rows, and one row can span many requests.
        // Resume from the first unacknowledged fragment, including after a 100-event Stop.
        const first = stream.queue[0] ?? stream.paused;
        const offset = Math.min(cursor.offset, first?.start ?? Infinity);
        const nextFragment = first?.start === offset ? first.event.fragment :
          offset === cursor.prefix ? cursor.next : 0;
        // An interrupted rescan of an unchanged prefix must not rewind Stop.
        if (offset < cursor.prefix) continue;
        state.cursors[source] = { identity, offset, nextFragment, witness: await witness(file, offset),
          size: stat.size, modified: stat.mtimeMs, legacyPrefix: retry ? undefined : cursor.legacyPrefix,
          excluded: cursor.skipped.filter(([a]) => a < offset).map(([a, b]) => [a, Math.min(b, offset)]) };
      }
      persist();
    }
    let frames = 0;
    try {
      const records = transcriptFrames(path, progress, { file, start, end: stat.size, signal: cfg?.signal });
      for await (const frame of records) {
        cfg?.signal?.throwIfAborted();
        for (const cursor of cursors) {
          const { stream, source } = cursor;
          if (frame.end <= cursor.offset || (stream.blocked && !retry)) continue;
          const overlaps = ([begin, end]) => frame.start < end && frame.end > begin;
          const covered = frame.end <= cursor.prefix && !cursor.excluded.some(overlaps) &&
            !state?.isolated[source + ':' + frame.start];
          if (cursor.gaps.some(overlaps)) {
            if (!stream.blocked) {
              if (!covered) addRange(cursor.skipped, frame.start, frame.end);
              cursor.offset = frame.end;
            }
            continue;
          }
          if (frame.issue && (!frame.toolOnly || stream.channel === 'skill')) {
            const issue = { session: id, channel: stream.channel, offset: frame.start,
              step: frame.step ?? null, message: frame.issue };
            errors.push({ id, channel: stream.channel, offset: frame.start, step: frame.step, message: frame.issue });
            cursor.issues = true;
            if (persist) state.isolated[source + ':' + frame.start] = issue;
          }
          for (const event of frame.events ?? []) {
            if (event.role === 'tool_pair' && stream.channel === 'chat') continue;
            // Old offsets certified the eligible prefix but did not distinguish
            // consent gaps. Sync just rechecked those gaps. Import opts into them.
            const migrated = !history && frame.end <= cursor.legacyPrefix && !state?.isolated[source + ':' + frame.start];
            const done = covered || migrated || (frame.start === cursor.prefix && event.fragment < cursor.next);
            await send(stream, event, done, frame.start);
          }
          if (!stream.blocked) cursor.offset = frame.end;
        }
        if (!retry && streams.every(s => s.blocked)) break;
        if (++frames % 512 === 0) await checkpoint();
      }
      for (const stream of streams) await flush(stream);
    } finally {
      await checkpoint();
    }
    for (const { stream, source, issues } of cursors) {
      if (progress.incomplete) stream.incomplete = true;
      if (persist && !start && !issues && !stream.blocked && !progress.incomplete) {
        for (const key of Object.keys(state.isolated))
          if (key.startsWith(source + ':')) delete state.isolated[key];
      }
    }
  } finally {
    await file.close();
  }
}

export async function archive(cfg, id, files, mode, { dry = false, retry = false, background = false, history = false } = {}) {
  const paths = await Promise.all([files].flat().map((file) => verifiedPath(id, file)));
  const counts = { chat: 0, skill: 0, confirmed: 0, skipped: 0 };
  const errors = [];
  const channels = mode === 'both' ? ['chat', 'skill'] : [mode === 'memory' ? 'chat' : 'skill'];
  if (!history && cfg?.policyFile && !cfg.capturePolicy) {
    const policy = JSON.parse(await readFile(cfg.policyFile, 'utf8'));
    if (!policy?.capture?.gaps || !policy?.skill?.gaps)
      throw Error('Invalid capture boundaries');
    cfg.capturePolicy = policy;
  }
  if (dry) {
    const state = !history && cfg && !cfg.capturePolicy ? readSession(cfg.directory, id) : null;
    return run(state);
  }
  return withSession(cfg, id, run);

  async function run(state, persist) {
    const binding = cfg && target(cfg, id);
    const attempt = persist && startCapture(state, persist, cfg, binding, id, channels, paths, history);
    const positions = channels.map(() => new Map());
    const complete = channels.map(() => true);
    let unavailable;
    if (persist) {
      try {
        await authorize(state, persist, cfg, binding, retry);
      } catch (err) {
        attempt.reject(err);
        unavailable = err;
      }
    }
    let budget = retry ? Infinity : 100;
    function fail(stream, err, event) {
      if (stream.blocked) return;
      stream.blocked = true;
      stream.marker?.position(event, err);
      errors.push({
        id,
        channel: stream.channel,
        step: event?.step,
        fragment: event?.fragment,
        message: err.name === 'TimeoutError' ? 'STOP_TIMEOUT' : err.code || err.message,
        trace_id: err.trace_id,
      });
    }
    async function flush(stream) {
      const { queue, channel, marker } = stream;
      if (stream.blocked || !queue.length) return;
      try {
        await withRetries(cfg, retry, async () => {
          const { event, event_id } = queue[0];
          marker.position(event);
          const batch = queue.length > 1;
          const payload = batch ? { channel, events: queue.map(item => item.event) } : { channel, event, event_id };
          const data = await post(cfg, binding, 'capture/append', payload);
          const results = batch ? data?.results : [{ code: 0, data }];
          if (!Array.isArray(results) || results.length > queue.length)
            throw Error('Invalid capture batch receipt');
          for (const result of results) {
            if (result?.code !== 0) throw requestFailure(cfg, 'capture/append', result);
            const receipt = result.data;
            if (
              receipt?.event_id !== queue[0].event_id ||
              receipt.channel !== channel ||
              typeof receipt.duplicate !== 'boolean' ||
              !(channel === 'chat' ? receipt.record_id : receipt.result)
            )
              throw Object.assign(Error('Unconfirmed ' + channel + ' receipt'), { permanent: true });
            queue.shift();
            if (receipt.duplicate) counts.skipped++;
            else counts.confirmed++;
          }
          if (queue.length) throw Error('Incomplete capture batch receipt');
        });
        stream.bytes = 0;
      } catch (err) {
        fail(stream, err, queue[0]?.event);
      }
    }
    async function send(stream, event, done, start) {
      const key = digest(event);
      const { channel, positions, marker } = stream;
      const event_id = ['agy-' + id, event.step, event.fragment].join(':');
      if (positions.has(event_id)) {
        if (positions.get(event_id) !== key) fail(stream, Error('EVENT_CONFLICT'), event);
        return;
      }
      positions.set(event_id, key);
      counts[channel]++;
      if (dry) return;
      if (done) {
        counts.skipped++;
        return;
      }
      if (stream.blocked) return;
      if (unavailable) return fail(stream, unavailable, event);
      if (!budget) {
        await flush(stream);
        if (stream.blocked) return;
        stream.paused = { start, event };
        marker.position(event);
        stream.blocked = true;
        return;
      }
      const bytes = cfg.batch ? Buffer.byteLength(JSON.stringify(event)) + 1 : 0;
      if (stream.bytes + bytes + 1 > 256 * 1024) await flush(stream);
      if (stream.blocked) return;
      budget--;
      stream.queue.push({ start, event, event_id });
      stream.bytes += bytes;
      if (!cfg.batch || stream.queue.length >= 100) await flush(stream);
    }
    for (const [index, path] of paths.entries()) {
      const streams = channels.map((channel, i) => ({
        channel, marker: attempt?.markers[index]?.[i], positions: positions[i], queue: [], bytes: 0,
      }));
      try {
        await scanFile(path, streams, { id, cfg, state, persist, retry, history, binding, errors, send, flush, unavailable });
      } catch (err) {
        for (const stream of streams) fail(stream, err);
      }
      for (const [i, stream] of streams.entries()) {
        if (unavailable) fail(stream, unavailable);
        if (stream.blocked || stream.incomplete || background) complete[i] = false;
        else stream.marker?.complete(stream.positions);
      }
    }
    // v1/v2 markers have no source. Only reconcile them after a complete,
    // successful explicit scan which found their pending event.
    if (retry && persist) {
      for (const [i, channel] of channels.entries()) {
        if (!complete[i]) continue;
        const old = state.pending[channel + ':'];
        if (old && (old.step === null || positions[i].has(['agy-' + id, old.step, old.fragment].join(':'))))
          delete state.pending[channel + ':'];
      }
    }
    persist?.();
    return { counts, errors, incomplete: complete.some((ok) => !ok) };
  }
}
