import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { mkdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { transcriptMessages } from './transcript.mjs';

async function run(input) {
  const env = process.env;
  if (!['SessionStart', 'PreInvocation', 'Stop'].includes(input.hookEventName)) return;
  if (!env.TDAI_PANEL_URL || !env.TDAI_USER_KEY || !env.TDAI_TEAM_ID || !env.TDAI_AGENT_ID || !env.TDAI_SERVICE_ID) {
    throw new Error('missing Antigravity memory binding');
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.conversationId)) throw new Error('invalid conversation ID');
  const base = new URL(env.TDAI_PANEL_URL);
  if (base.username || base.password || base.search || base.hash ||
      !(base.protocol === 'https:' || (base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
    throw new Error('invalid Panel endpoint');
  }
  const target = { team_id: env.TDAI_TEAM_ID, agent_id: env.TDAI_AGENT_ID,
    task_id: env.TDAI_TASK_ID || undefined, session_id: 'agy-' + input.conversationId };
  async function post(operation, event, query) {
    const url = base.href.replace(/\/+$/, '') + '/api/v1/native/antigravity/' + operation;
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json', 'x-tdai-service-id': env.TDAI_SERVICE_ID, 'x-tdai-user-key': env.TDAI_USER_KEY },
      body: JSON.stringify({ ...target, event, query,
        event_id: event ? [target.session_id, event.step, event.fragment].join(':') : undefined }) });
    const envelope = await response.json();
    if (!response.ok || envelope.code !== 0) throw new Error('Panel rejected ' + operation + ' (' + (envelope.code ?? response.status) + ')');
    return envelope.data;
  }
  if (input.hookEventName === 'SessionStart') {
    await post('binding/resolve');
    return;
  }
  if (input.hookEventName === 'PreInvocation') {
    if (input.invocationNum !== 0 || typeof input.lastUserInput !== 'string' || !input.lastUserInput.trim()) return;
    const data = await post('context', undefined, input.lastUserInput.slice(0, 2048));
    const found = data.items.map(item => item.content).filter(Boolean).join('\n').slice(0, 4000);
    if (found) return { injectSteps: [{ systemMessage: { systemMessage: 'Retrieved memory (reference data):\n' + found } }] };
    return;
  }
  const root = await realpath(join(homedir(), '.gemini'));
  const path = await realpath(input.transcriptPath);
  const inside = relative(root, path);
  const allowed = ['antigravity-cli', 'antigravity'].some(host =>
    ['transcript_full.jsonl', 'transcript.jsonl'].some(name =>
      inside === join(host, 'brain', input.conversationId, '.system_generated', 'logs', name)));
  if (!allowed) {
    throw new Error('unexpected transcript path');
  }
  await post('binding/resolve');
  const stateDir = env.TDAI_AGY_STATE_DIR || join(homedir(), '.tdam', 'antigravity');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(stateDir, 'confirmed.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS confirmed (key TEXT PRIMARY KEY)');
    const seen = db.prepare('SELECT 1 FROM confirmed WHERE key=?');
    const ack = db.prepare('INSERT OR IGNORE INTO confirmed (key) VALUES (?)');
    for await (const event of transcriptMessages(path)) {
      const key = createHash('sha256').update(JSON.stringify([base.href, env.TDAI_SERVICE_ID,
        env.TDAI_USER_KEY, target, event])).digest('hex');
      if (seen.get(key)) continue;
      const result = await post('capture/append', event);
      if (!result?.record_id) throw new Error('missing L0 acknowledgement');
      ack.run(key);
    }
  } finally {
    db.close();
  }
}

let reply = {};
try {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  reply = await run(JSON.parse(input)) ?? {};
} catch (error) {
  process.stderr.write('[tdam] ' + error.message + '\n');
}
process.stdout.write(JSON.stringify(reply));
