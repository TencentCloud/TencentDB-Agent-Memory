import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdir, realpath, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { post, stateDir, target, uuid } from './client.mjs';
import { captureEvents } from './transcript.mjs';

export async function logs(wanted) {
  const found = [];
  for (const host of ['antigravity-cli', 'antigravity']) {
    const root = join(homedir(), '.gemini', host, 'brain');
    let names;
    try {
      names = await readdir(root);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const id of names.filter((id) => uuid.test(id) && (!wanted || wanted.includes(id)))) {
      for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const path = join(root, id, '.system_generated', 'logs', name);
        try {
          await verifiedPath(id, path);
          found.push({ id, path });
          break;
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
  const root = await realpath(join(homedir(), '.gemini'));
  const path = await realpath(file);
  if (
    !['antigravity', 'antigravity-cli'].some((h) =>
      ['transcript_full.jsonl', 'transcript.jsonl'].some(
        (n) => path === join(root, h, 'brain', id, '.system_generated', 'logs', n),
      ),
    )
  )
    throw Error('Unexpected transcript path');
  return path;
}
export async function archive(cfg, id, file, mode, { dry = false, retry = false } = {}) {
  const path = await verifiedPath(id, file);
  const counts = { chat: 0, skill: 0, confirmed: 0, skipped: 0 };
  const binding = cfg && target(cfg, id);
  let db;
  try {
    if (!dry) {
      await post(cfg, binding, 'binding/resolve', {}, retry);
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      db = new DatabaseSync(join(stateDir, 'confirmed.sqlite'));
      db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS confirmed (key TEXT PRIMARY KEY)');
    }
    const seen = db?.prepare('SELECT 1 FROM confirmed WHERE key=?');
    const ack = db?.prepare('INSERT OR IGNORE INTO confirmed(key) VALUES (?)');
    async function send(channel, event) {
      counts[channel]++;
      if (dry) return;
      const key = createHash('sha256')
        .update(JSON.stringify([cfg.panel, cfg.service, cfg.key, binding, channel, event]))
        .digest('hex');
      if (seen.get(key)) {
        counts.skipped++;
        return;
      }
      const event_id = [binding.session_id, event.step, event.fragment].join(':');
      const receipt = await post(cfg, binding, 'capture/append', { event, event_id, channel }, retry);
      if (
        receipt.event_id !== event_id ||
        receipt.channel !== channel ||
        !(channel === 'chat' ? receipt.record_id : receipt.result)
      )
        throw Error('Unconfirmed ' + channel + ' receipt');
      ack.run(key);
      counts.confirmed++;
    }
    const channels = mode === 'both' ? ['chat', 'skill'] : [mode === 'memory' ? 'chat' : 'skill'];
    for (const channel of channels) {
      for await (const event of captureEvents(path)) {
        if (event.role === 'tool_pair' && channel === 'chat') continue;
        await send(channel, event);
      }
    }
    return counts;
  } finally {
    db?.close();
  }
}
