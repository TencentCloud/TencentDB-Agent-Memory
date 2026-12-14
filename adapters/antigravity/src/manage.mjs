import { parseArgs } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile, lstat, realpath } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { panelEndpoint, policyPath, profile, profilePath, post, readBudgets, readTarget, target, uuid } from './client.mjs';
import { logs, archive, capturePolicy } from './archive.mjs';
import { checkRuntime, checkSession, isolated, pending } from './state.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = [
  'src',
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'README_CN.md',
  'README.md',
  'logo.svg',
];
async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}
async function install(command, dest, workspace) {
  const present = await exists(dest);
  if (command === 'install' && present) throw Error('tdam already installed; use upgrade');
  if (command !== 'install' && !present) throw Error('No managed installation');
  if (present && ((await lstat(dest)).isSymbolicLink() || !(await exists(join(dest, '.tdam-install')))))
    throw Error('Unmanaged plugin directory');
  if (command === 'uninstall') {
    const unsynced = pending();
    await rm(dest, { recursive: true });
    return { removed: dest, pending: unsynced };
  }
  if (workspace && (await exists(join(homedir(), '.gemini', 'config', 'plugins', 'tdam'))))
    throw Error('A user installation is already active');
  await mkdir(dirname(dest), { recursive: true });
  const temp = await mkdtemp(join(dirname(dest), '.tdam-install-'));
  const previous = temp + '-previous';
  try {
    for (const name of bundle) await cp(join(root, name), join(temp, name), { recursive: true });
    const check = spawnSync('agy', ['plugin', 'validate', temp, '--strict'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (check.status !== 0)
      throw Error(check.error?.message || check.stderr || check.stdout || 'Plugin validation failed');
    await writeFile(join(temp, '.tdam-install'), 'tdam\n');
    if (present) await rename(dest, previous);
    try {
      await rename(temp, dest);
    } catch (err) {
      if (present) await rename(previous, dest);
      throw err;
    }
    if (present) await rm(previous, { recursive: true });
    return { installed: dest, version: JSON.parse(await readFile(join(dest, 'plugin.json'))).version };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
// The unified importer resolves one profile for both session and standalone Skill uploads.
export async function importHistory(cfg, { session, all, extract, dry = false, sync = false }) {
  checkRuntime();
  if (!!session === !!all) throw Error('Select --session UUID or --all');
  const wanted = session?.split(',');
  if (wanted?.some((id) => !uuid.test(id))) throw Error('Invalid conversation ID');
  const mode = extract || 'memory';
  if (!['memory', 'skill', 'both'].includes(mode)) throw Error('Invalid --extract');
  const files = await logs(wanted);
  const sessions = [];
  const errors = [];
  const groups = Map.groupBy(files, (file) => file.id);
  for (const id of new Set(wanted || groups.keys())) {
    const group = groups.get(id);
    if (!group) {
      errors.push({ id, message: 'Requested session log not found' });
      continue;
    }
    try {
      const paths = group.map((file) => file.path);
      const result = await archive(cfg, id, paths, mode, { dry, retry: true, history: !sync });
      sessions.push({ id, ...result.counts, ...(result.incomplete && !result.errors.length ? { incomplete: true } : {}) });
      errors.push(...result.errors);
    } catch (err) {
      errors.push({ id, message: err.code || err.message });
    }
  }
  const summary = { scanned: 0, confirmed: 0, skipped: 0, pending: 0, errors: errors.length };
  for (const row of sessions) {
    summary.scanned += row.chat + row.skill;
    summary.confirmed += row.confirmed;
    summary.skipped += row.skipped;
    if (row.incomplete) summary.incomplete = (summary.incomplete ?? 0) + 1;
  }
  if (!dry) summary.pending = summary.scanned - summary.confirmed - summary.skipped;
  const target = cfg && { panel: cfg.panel, service: cfg.service, team: cfg.team, agent: cfg.agent, task: cfg.task };
  return { dry_run: dry, target, sessions, summary, errors };
}

function importTargetError(cfg, expected) {
  const keys = ['panel', 'service', 'team', 'agent', 'task'];
  if (!keys.some((key) => expected[key] !== undefined)) {
    if (cfg?.overrides.length && !expected['dry-run'])
      return 'TARGET_MISMATCH: environment overrides saved profile. Check --dry-run and confirm --panel --service --team --agent [--task]';
    return;
  }
  if (!expected.panel || !expected.service || !expected.team || !expected.agent)
    throw Error('Expected target requires --panel --service --team --agent [--task]');
  if (!cfg || keys.some((key) => cfg[key] !== (key === 'panel' ? panelEndpoint(expected.panel) : expected[key])))
    return 'TARGET_MISMATCH: check saved profile and TDAI_* environment variables before importing';
}

export async function manage(argv) {
  checkRuntime();
  const [command, ...args] = argv;
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: { type: 'string' },
      session: { type: 'string' },
      all: { type: 'boolean' },
      extract: { type: 'string' },
      'dry-run': { type: 'boolean' },
      panel: { type: 'string' },
      service: { type: 'string' },
      team: { type: 'string' },
      agent: { type: 'string' },
      task: { type: 'string' },
      skill: { type: 'boolean' },
      'startup-timeout-ms': { type: 'string' },
      'turn-timeout-ms': { type: 'string' },
      'no-recall': { type: 'boolean' },
      'no-capture': { type: 'boolean' },
    },
  });
  const workspace = v.workspace && (await realpath(v.workspace));
  const dest = workspace
    ? join(workspace, '.agents', 'plugins', 'tdam')
    : join(homedir(), '.gemini', 'config', 'plugins', 'tdam');
  if (['install', 'upgrade', 'uninstall'].includes(command)) return install(command, dest, workspace);
  if (command === 'setup') {
    const config = {
      panel: v.panel || process.env.TDAI_PANEL_URL,
      service: v.service || process.env.TDAI_SERVICE_ID,
      team: v.team || process.env.TDAI_TEAM_ID,
      agent: v.agent || process.env.TDAI_AGENT_ID,
      task: v.task || (!(v.panel && v.service && v.team && v.agent) ? process.env.TDAI_TASK_ID : undefined),
      ...readBudgets(v['startup-timeout-ms'], v['turn-timeout-ms']),
      recall: !v['no-recall'],
      capture: !v['no-capture'],
      skill: !!v.skill,
    };
    if (!config.panel || !config.service || !config.team || !config.agent)
      throw Error('setup requires panel, service, team and agent');
    config.panel = panelEndpoint(config.panel);
    const file = profilePath(workspace);
    await mkdir(dirname(file), { mode: 0o700, recursive: true });
    const previous = await readFile(file, 'utf8').then(JSON.parse).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return {};
    });
    // Keep log boundaries off the recall path. Publish a new immutable revision
    // first, then atomically switch profiles. Inline policies migrate on setup.
    const old = previous.policyId && policyPath(file, previous.policyId);
    if (old) previous.capturePolicy = JSON.parse(await readFile(old, 'utf8'));
    config.policyId = randomUUID();
    const policy = await capturePolicy(previous, config);
    await writeFile(policyPath(file, config.policyId), JSON.stringify(policy), { mode: 0o600, flag: 'wx' });
    const staged = file + '.' + randomUUID();
    await writeFile(staged, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    await rename(staged, file);
    if (old) await rm(old, { force: true });
    return { profile: file, recall: config.recall, capture: config.capture, skill: config.skill };
  }
  if (['import', 'sync'].includes(command)) {
    const dry = !!v['dry-run'];
    const cfg = await profile(workspace, { local: dry }).catch((err) => {
      if (dry && err.message === 'Missing Panel profile or TDAI_USER_KEY') return null;
      throw err;
    });
    const mismatch = importTargetError(cfg, v);
    if (mismatch && !dry) throw Error(mismatch);
    const result = await importHistory(cfg, { ...v, dry, sync: command === 'sync' });
    if (mismatch) {
      result.errors.push({ message: mismatch });
      result.summary.errors++;
    }
    return result;
  }
  const cfg = await profile(workspace, { local: command === 'status' || command === 'doctor' });
  if (command === 'status')
    return {
      installed: await exists(dest),
      service: cfg.service,
      team: cfg.team,
      agent: cfg.agent,
      task: cfg.task,
      startupTimeoutMs: cfg.startupTimeoutMs,
      turnTimeoutMs: cfg.turnTimeoutMs,
      recall: cfg.recall,
      capture: cfg.capture,
      skill: cfg.skill,
      pending: pending(v.session, cfg.directory),
      isolated: isolated(v.session, cfg.directory),
    };
  if (command === 'doctor') {
    const validation = spawnSync('agy', ['plugin', 'validate', dest, '--strict'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const report = { pending: pending(v.session, cfg.directory), isolated: isolated(v.session, cfg.directory) };
    try {
      if (validation.status !== 0) throw Error('Installed plugin validation failed');
      report.version = JSON.parse(await readFile(join(dest, 'plugin.json'))).version;
      if (!cfg.key) throw Error('Missing TDAI_USER_KEY');
      const ref = v.session ? target(cfg, v.session) : readTarget(cfg);
      const binding = await post(cfg, ref, 'binding/check');
      return { ...report, protocol: binding.protocol_version, capabilities: binding.capabilities };
    } catch (err) {
      return { ...report, errors: [{ message: err.code || err.message, trace_id: err.trace_id }] };
    }
  }
  if (command === 'flush') {
    const ref = target(cfg, v.session);
    await checkSession(cfg, ref);
    return post(cfg, ref, 'skill/flush');
  }
  throw Error('Expected install, upgrade, uninstall, setup, status, doctor, import, sync or flush');
}
const entry = process.argv[1];
const self = fileURLToPath(import.meta.url);
if (entry && (resolve(entry) === self || (existsSync(entry) && realpathSync(entry) === self))) {
  manage(process.argv.slice(2))
    .then((result) => {
      if (result.errors?.length) process.exitCode = 1;
      console.log(JSON.stringify(result));
    })
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
