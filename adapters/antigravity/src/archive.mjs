import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { open, readFile, realpath, readdir } from 'node:fs/promises';
import { post, requestFailure, stateDir, target, uuid, withRetries } from './client.mjs';
import { authorize, digest, readSession, startCapture, withSession } from './state.mjs';
import { restoreSource } from './legacy.mjs';
import { createHash } from 'node:crypto';
import { transcriptFrames } from './transcript.mjs';

const changedBoundary = 'CAPTURE_BOUNDARY_CHANGED: review the log before explicit import';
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
  if (!hosts.some(h => names.some(n => path === join(root, h, 'brain', id, '.system_generated', 'logs', n))))
    throw Error('Unexpected transcript path');
  return path;
}

// The host appends JSONL, but can also rotate, truncate or replace it. Check the
// file identity and samples at both ends of the confirmed prefix before seeking.
async function witness(file, offset) {
  const hash = createHash('sha256');
  const bytes = Buffer.alloc(Math.min(offset, 4096));
  for (const pos of offset > 4096 ? [0, offset - 4096] : [0]) {
    const read = await file.read(bytes, 0, bytes.length, pos);
    if (read.bytesRead !== bytes.length) throw Error('LOG_CHANGED');
    hash.update(bytes);
  }
  return hash.digest('hex');
}

async function matches(file, size, boundary) {
  return boundary && boundary.size <= size && boundary.witness === await witness(file, boundary.size);
}

// The only time we enumerate old logs for online capture is a change in
// consent. Compare byte ranges, not timestamps: a batch or a UTF-8 line
// straddling either boundary must never be sent automatically.
export async function capturePolicy(previous, next) {
  const policy = previous.capturePolicy ?? {};
  const changed = [];
  for (const name of ['capture', 'skill']) {
    const rule = policy[name] ??= { gaps: {} };
    if (!!previous[name] !== next[name]) changed.push(name);
    if (!next[name] && (previous[name] || !rule.pause)) rule.pause = {};
  }
  if (!changed.length) return policy;
  for (const { id, path } of await logs(undefined, true)) {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      if (!size) continue;
      const key = digest(path);
      const anchor = { size, witness: await witness(file, size) };
      for (const name of changed) {
        const rule = policy[name];
        if (!next[name]) {
          // Keep pre-pause failures eligible for retry.
          (rule.pause[id] ??= {})[key] = anchor;
          continue;
        }
        // A replaced log has no verifiable public prefix.
        const cut = rule.pause?.[id]?.[key];
        const start = await matches(file, size, cut) ? cut.size : 0;
        if (start === size) continue;
        const sources = rule.gaps[id] ??= {};
        const ranges = start ? sources[key]?.ranges ?? [] : [];
        addRange(ranges, start, size);
        sources[key] = { ranges, anchor };
      }
    } finally {
      await file.close();
    }
  }
  for (const name of changed) if (next[name]) delete policy[name].pause;
  return policy;
}

async function exclusions(file, stat, policy, id, path, channel, offset) {
  const rule = policy?.[channel === 'chat' ? 'capture' : 'skill'];
  if (!rule) return [];
  const key = digest(path);
  const pause = rule.pause?.[id]?.[key];
  if (pause && !await matches(file, stat.size, pause)) throw Error(changedBoundary);
  const blocked = rule.pause ? [[pause?.size ?? 0, Infinity]] : [];
  const sources = rule.gaps?.[id];
  const limit = sources?.[key];
  // Stop can seek past a verified boundary. Full sync must recheck it,
  // including when another host has a copy with different byte offsets.
  if (!sources || (limit && offset >= limit.anchor.size)) return blocked;
  if (!await matches(file, stat.size, limit?.anchor)) throw Error(changedBoundary);
  return [...limit.ranges, ...blocked];
}

// Older, environment-only installs have no setup command to mark transitions.
function environmentSkillGaps(state, source, identity, size, enabled, retry) {
  const row = state.observations[source];
  const same = row?.identity === identity && row.size <= size;
  if (retry && row && !same) throw Error(changedBoundary);
  const gaps = same ? row.gaps : [];
  if (retry) return gaps;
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
      stream.cursor = { source, offset, prefix, next: valid ? last.nextFragment ?? 0 : 0,
        legacyPrefix: valid ? last.legacyPrefix : undefined, gaps, excluded, skipped: retry ? [] : [...excluded] };
      // A partial UTF-8 line still needs the frame overlap check below.
      const end = gaps.find(([a]) => a === 0)?.[1];
      if (retry || !Number.isFinite(end) || end <= offset) continue;
      const byte = Buffer.alloc(1);
      await file.read(byte, 0, 1, end - 1);
      if (byte[0] === 10) {
        addRange(stream.cursor.skipped, offset, end);
        stream.cursor.offset = end;
      }
    }
    const start = Math.min(...streams.map(s => s.cursor.offset));
    async function checkpoint() {
      if (!persist || unavailable) return;
      for (const stream of streams) {
        const { cursor } = stream;
        // A queue can span many rows, and one row can span many requests.
        // Resume from the first unacknowledged fragment, including after a 100-event Stop.
        const first = stream.queue[0] ?? stream.paused;
        const offset = Math.min(cursor.offset, first?.start ?? Infinity);
        const nextFragment = first?.start === offset ? first.event.fragment :
          offset === cursor.prefix ? cursor.next : 0;
        // An interrupted rescan of an unchanged prefix must not rewind Stop.
        if (offset < cursor.prefix) continue;
        state.cursors[cursor.source] = { identity, offset, nextFragment, witness: await witness(file, offset),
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
        const overlaps = ([begin, end]) => frame.start < end && frame.end > begin;
        for (const stream of streams) {
          const { cursor, channel } = stream;
          if (frame.end <= cursor.offset || (stream.blocked && !retry)) continue;
          const key = cursor.source + ':' + frame.start;
          const isolated = state?.isolated[key];
          const covered = !isolated && frame.end <= cursor.prefix && !cursor.excluded.some(overlaps);
          if (cursor.gaps.some(overlaps)) {
            if (!stream.blocked) {
              if (!covered) addRange(cursor.skipped, frame.start, frame.end);
              cursor.offset = frame.end;
            }
            continue;
          }
          if (frame.issue && (!frame.toolOnly || channel === 'skill')) {
            const issue = { channel, offset: frame.start, step: frame.step, message: frame.issue };
            errors.push({ id, ...issue });
            cursor.issues = true;
            if (persist) state.isolated[key] = { session: id, ...issue, step: frame.step ?? null };
          }
          // Legacy offsets cover eligible rows only. Explicit import also opts into gaps.
          const migrated = !history && !isolated && frame.end <= cursor.legacyPrefix;
          for (const event of frame.events ?? []) {
            if (event.role === 'tool_pair' && channel === 'chat') continue;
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
    for (const stream of streams) {
      const { source, issues } = stream.cursor;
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
    const progress = channels.map(channel => ({ channel, positions: new Map(), complete: true }));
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
      const message = err.name === 'TimeoutError' ? 'STOP_TIMEOUT' : err.code || err.message;
      errors.push({ id, channel: stream.channel, step: event?.step, fragment: event?.fragment, message, trace_id: err.trace_id });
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
            if (receipt?.event_id !== queue[0].event_id || receipt.channel !== channel ||
                typeof receipt.duplicate !== 'boolean' || !(channel === 'chat' ? receipt.record_id : receipt.result))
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
      const streams = progress.map(({ channel, positions }, i) => ({
        channel, positions, marker: attempt?.markers[index][i], queue: [], bytes: 0,
      }));
      try {
        await scanFile(path, streams, { id, cfg, state, persist, retry, history, binding, errors, send, flush, unavailable });
      } catch (err) {
        for (const stream of streams) fail(stream, err);
      }
      for (const [i, stream] of streams.entries()) {
        if (unavailable) fail(stream, unavailable);
        if (stream.blocked || stream.incomplete || background) progress[i].complete = false;
        else stream.marker?.complete(stream.positions);
      }
    }
    // A v1/v2 marker has no source. Only a complete explicit scan can retire it.
    if (retry && attempt) for (const { channel, complete, positions } of progress)
      if (complete) attempt.reconcile(channel + ':', positions);
    persist?.();
    return { counts, errors, incomplete: progress.some(p => !p.complete) };
  }
}
