import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export const stateDir = process.env.TDAI_AGY_STATE_DIR || join(homedir(), '.tdam', 'antigravity');
export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function profilePath(workspace) {
  const key = workspace ? createHash('sha256').update(resolve(workspace)).digest('hex') : 'default';
  return join(stateDir, 'profiles', key + '.json');
}
export async function profile(workspace) {
  let saved = {};
  for (const file of new Set([profilePath(workspace), profilePath()])) {
    try {
      saved = JSON.parse(await readFile(file, 'utf8'));
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  const env = process.env;
  const cfg = {
    panel: env.TDAI_PANEL_URL || saved.panel,
    key: env.TDAI_USER_KEY,
    service: env.TDAI_SERVICE_ID || saved.service,
    team: env.TDAI_TEAM_ID || saved.team,
    agent: env.TDAI_AGENT_ID || saved.agent,
    task: env.TDAI_TASK_ID || saved.task,
    recall: saved.recall ?? true,
    capture: saved.capture ?? true,
    skill: env.TDAI_AGY_CAPTURE_SKILL === 'true' || saved.skill === true,
  };
  if (!cfg.panel || !cfg.key || !cfg.service || !cfg.team || !cfg.agent)
    throw Error('Missing Panel profile or TDAI_USER_KEY');
  const url = new URL(cfg.panel);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('Invalid Panel endpoint');
  cfg.panel = url.href.replace(/\/+$/, '');
  return cfg;
}
export function target(cfg, id) {
  if (!uuid.test(id)) throw Error('Invalid conversation ID');
  return { session_id: 'agy-' + id, team_id: cfg.team, agent_id: cfg.agent, task_id: cfg.task };
}
export async function post(cfg, binding, action, fields = {}, retry = false) {
  for (let attempt = 0; ; attempt++) {
    let wait = 500 * (attempt + 1);
    try {
      const response = await fetch(cfg.panel + '/api/v1/native/antigravity/' + action, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(
          action === 'skill/flush' ? 30000 : retry ? 15000 : action === 'assets/query' ? 12000 : 4500,
        ),
        headers: {
          'content-type': 'application/json',
          'x-tdai-user-key': cfg.key,
          'x-tdai-service-id': cfg.service,
        },
        body: JSON.stringify({ ...fields, ...binding }),
      });
      const envelope = await response.json();
      if (response.ok && envelope.code === 0) return envelope.data;
      const err = Error(action + ' ' + envelope.code + ' ' + envelope.message);
      err.permanent = !(envelope.data?.retryable || response.status >= 500);
      wait = Math.min(61000, Math.max(wait, Number(envelope.data?.retry_after_ms) || 0));
      throw err;
    } catch (err) {
      if (!retry || err.permanent || attempt >= 3) throw err;
      await sleep(wait);
    }
  }
}
export async function assets(cfg, binding) {
  const rows = [];
  for (let offset = 0; ; offset += 100) {
    const page = await post(cfg, binding, 'assets/query', { operation: 'assets.list', limit: 100, offset });
    rows.push(...page.items);
    if (offset + 100 >= page.total) return rows;
  }
}
export function matchingSkills(rows, query) {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(Boolean);
  return rows
    .filter((x) => x.asset_type === 'skill')
    .map((item) => {
      const text = (item.name + ' ' + (item.description || '')).toLowerCase();
      return { item, score: words.filter((word) => text.includes(word)).length };
    })
    .filter((hit) => !words.length || hit.score)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((hit) => hit.item);
}
