import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFile, realpath } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export const stateDir = process.env.TDAI_AGY_STATE_DIR || join(homedir(), '.tdam', 'antigravity');
export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function profilePath(workspace, directory = stateDir) {
  const key = workspace ? createHash('sha256').update(resolve(workspace)).digest('hex') : 'default';
  return join(directory, 'profiles', key + '.json');
}
// Keep the configured deadline below the command timeout in hooks.json.
export function readBudgets(startup = 3000, turn = 2000) {
  const validate = (value, max) => {
    const ms = Number(value);
    if (!Number.isSafeInteger(ms) || ms < 250 || ms > max) throw Error('Invalid recall timeout (ms)');
    return ms;
  };
  return { startupTimeoutMs: validate(startup, 7000), turnTimeoutMs: validate(turn, 4500) };
}

// Resolve the installed plugin once, identically for Hook and MCP. An old
// workspace profile survives uninstall for recovery, but is no longer active.
export function installedWorkspace() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const project = resolve(root, '../../..');
  return root === join(project, '.agents', 'plugins', 'tdam') ? project : undefined;
}

export async function hookWorkspace(paths) {
  // Resolve both sides before containment checks. Node can load the plugin
  // through a Windows short path while the host reports its long name.
  const installed = installedWorkspace();
  const workspace = installed && await realpath(installed);
  if (!workspace && (!Array.isArray(paths) || paths.length < 2)) return;
  if (!Array.isArray(paths) || !paths.length) throw Error('WORKSPACE_MISMATCH');
  let first;
  for (const path of paths) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw Error('WORKSPACE_MISMATCH');
    const dir = await realpath(path).catch(() => null);
    if (!dir || (first && !workspace && relative(first, dir))) throw Error('WORKSPACE_MISMATCH');
    first ??= dir;
    if (!workspace) continue;
    const child = relative(workspace, dir);
    if (isAbsolute(child) || child === '..' || child.startsWith('..' + sep))
      throw Error('WORKSPACE_MISMATCH');
    // A nested repository or another installation owns its own profile.
    for (let root = dir; relative(workspace, root); root = dirname(root)) {
      if (existsSync(join(root, '.git')) || existsSync(join(root, '.agents/plugins/tdam/.tdam-install')))
        throw Error('WORKSPACE_MISMATCH');
    }
  }
  return workspace;
}

export async function profile(workspace, { local = false, env = process.env } = {}) {
  // Match setup's canonical path even when the host uses a junction or symlink.
  if (workspace) {
    try {
      workspace = await realpath(workspace);
    } catch (error) {
      // A replay can refer to a workspace that is no longer on disk.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const directory = env.TDAI_AGY_STATE_DIR || stateDir;
  let saved = {};
  const file = profilePath(workspace, directory);
  try {
    saved = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const cfg = {
    directory,
    capturePolicy: saved.capturePolicy,
    policyFile: saved.policyId && policyPath(file, saved.policyId),
    panel: env.TDAI_PANEL_URL || saved.panel,
    key: env.TDAI_USER_KEY,
    service: env.TDAI_SERVICE_ID || saved.service,
    team: env.TDAI_TEAM_ID || saved.team,
    agent: env.TDAI_AGENT_ID || saved.agent,
    task: env.TDAI_TASK_ID || saved.task,
    ...readBudgets(saved.startupTimeoutMs, saved.turnTimeoutMs),
    recall: saved.recall ?? true,
    capture: saved.capture ?? true,
    skill: saved.skill ?? (env.TDAI_AGY_CAPTURE_SKILL === 'true'),
  };
  if (!cfg.panel || (!local && !cfg.key) || !cfg.service || !cfg.team || !cfg.agent)
    throw Error('Missing Panel profile or TDAI_USER_KEY');
  cfg.panel = panelEndpoint(cfg.panel);
  if (saved.panel) saved.panel = panelEndpoint(saved.panel);
  cfg.overrides = saved.panel
    ? ['panel', 'service', 'team', 'agent', 'task'].filter((name) => cfg[name] !== saved[name])
    : [];
  return cfg;
}

export function policyPath(file, id) {
  if (!uuid.test(id)) throw Error('Invalid capture policy ID');
  return file + '.' + id + '.policy';
}

export function panelEndpoint(value) {
  const url = new URL(value);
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
  return url.href.replace(/\/+$/, '');
}
export function readTarget(cfg) {
  return { team_id: cfg.team, agent_id: cfg.agent, task_id: cfg.task };
}
export function target(cfg, id) {
  if (!uuid.test(id)) throw Error('Invalid conversation ID');
  return { session_id: 'agy-' + id, ...readTarget(cfg) };
}
const upgrade = 'Upgrade Core and Panel to Antigravity protocol 1 with capture/append';
function failure(message, permanent = true, envelope) {
  const err = Error(message);
  err.permanent = permanent;
  const trace = envelope?.trace_id || envelope?.request_id;
  if (typeof trace === 'string' && /^[\w-]{1,80}$/.test(trace)) err.trace_id = trace;
  return err;
}
export function requestFailure(cfg, action, envelope, status = 502) {
  const code = Number(envelope?.code) || status;
  // Never reflect server-provided prose, HTML, credentials or request bodies in diagnostics.
  const reason =
    /^[A-Z][A-Z_]{1,63}$/.test(envelope?.message) && !envelope.message.includes(cfg.key)
      ? ' ' + envelope.message
      : '';
  const transient = envelope?.data?.retryable ?? (code === 408 || (code >= 500 && code < 600));
  const err = failure(action + ' ' + code + reason, transient !== true, envelope);
  if (code === 404 && envelope?.message === 'BINDING_NOT_FOUND') err.bindingMissing = true;
  if (action === 'binding/resolve' && err.permanent) {
    err.bindingRejected = [400, 401, 403, 422].includes(code) ||
      (code === 409 && envelope?.message === 'BINDING_CONFLICT');
  }
  err.retryAfter = Math.min(61000, Number(envelope?.data?.retry_after_ms) || 0);
  return err;
}

export async function withRetries(cfg, retry, request) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (err) {
      if (!retry || err.permanent || cfg.signal?.aborted || attempt >= 3) {
        // Node may include the original header value in errors for malformed credentials.
        if (err.name === 'TimeoutError') throw Error('Panel request timed out');
        if (err instanceof TypeError) throw Error('Panel request failed');
        throw err;
      }
      await sleep(Math.max(500 * (attempt + 1), err.retryAfter || 0), undefined, { signal: cfg.signal });
    }
  }
}

export async function post(cfg, binding, action, fields = {}, retry = false) {
  return withRetries(cfg, retry, async () => {
    const timeout = AbortSignal.timeout(
      action === 'skill/flush'
        ? 28000
        : retry || action === 'capture/append'
          ? 15000
          : action === 'assets/query'
            ? 12000
            : action === 'context'
              ? 7000
              : 4500,
    );
    const response = await fetch(cfg.panel + '/api/v1/native/antigravity/' + action, {
      method: 'POST',
      redirect: 'error',
      signal: cfg.signal ? AbortSignal.any([cfg.signal, timeout]) : timeout,
      headers: {
        'content-type': 'application/json',
        'x-tdai-user-key': cfg.key,
        'x-tdai-service-id': cfg.service,
      },
      body: JSON.stringify({ ...fields, ...binding, user_id: cfg.userId }),
    });
    const resolve = action === 'binding/resolve' || action === 'binding/check';
    // A pre-native Panel may return its HTML application or a plain 404.
    const envelope = await response.json().catch((err) => {
      if (err.name !== 'SyntaxError') throw err;
      return null;
    });
    const code = Number(envelope?.code) || response.status;
    if (
      resolve &&
      envelope?.message !== 'BINDING_NOT_FOUND' &&
      ([404, 405, 426].includes(code) || (!envelope && response.ok))
    )
      throw failure(upgrade, true, envelope);
    if (response.ok && envelope?.code === 0) {
      const data = envelope.data;
      if (
        resolve &&
        (data?.protocol_version !== 1 ||
          !Array.isArray(data.capabilities) ||
          !data.capabilities.includes('capture/append'))
      )
        throw failure(upgrade, true, envelope);
      return data;
    }
    throw requestFailure(cfg, action, envelope, response.status);
  });
}
export async function assets(cfg, binding, firstPage, maxItems = Infinity, maxPages = Infinity) {
  const rows = [];
  for (let offset = 0; ; offset += 100) {
    let page = firstPage;
    if (offset || page === undefined) {
      try {
        page = await post(cfg, binding, 'assets/query', { operation: 'assets.list', limit: 100, offset });
      } catch (err) {
        // Only a bounded Hook read may keep earlier pages on a transient failure.
        if (maxPages === Infinity || err.permanent) throw err;
        return rows;
      }
    }
    rows.push(...page.items);
    if (rows.length >= maxItems || offset + 100 >= page.total || offset + 100 >= maxPages * 100) return rows;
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
