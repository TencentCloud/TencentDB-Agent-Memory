import { parseArgs } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile, lstat, realpath } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { profile, profilePath, post, target, uuid } from './client.mjs';
import { logs, archive } from './archive.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = ['src', 'plugin.json', 'hooks.json', 'mcp_config.json', 'README_CN.md', 'logo.svg'];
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
    await rm(dest, { recursive: true });
    return { removed: dest };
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
export async function manage(argv) {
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
      task: v.task || process.env.TDAI_TASK_ID,
      recall: !v['no-recall'],
      capture: !v['no-capture'],
      skill: !!v.skill,
    };
    if (!config.panel || !config.service || !config.team || !config.agent)
      throw Error('setup requires panel, service, team and agent');
    const url = new URL(config.panel);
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
    const file = profilePath(workspace);
    await mkdir(dirname(file), { mode: 0o700, recursive: true });
    const staged = file + '.' + randomUUID();
    await writeFile(staged, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    await rename(staged, file);
    return { profile: file, recall: config.recall, capture: config.capture, skill: config.skill };
  }
  const dry = !!v['dry-run'];
  if (['import', 'sync'].includes(command)) {
    if (!!v.session === !!v.all) throw Error('Select --session UUID or --all');
    const wanted = v.session?.split(',');
    if (wanted?.some((id) => !uuid.test(id))) throw Error('Invalid conversation ID');
    const mode = v.extract || 'memory';
    if (!['memory', 'skill', 'both'].includes(mode)) throw Error('Invalid --extract');
    const files = await logs(wanted);
    if (wanted?.some((id) => !files.some((f) => f.id === id)))
      throw Error('Requested session log not found');
    const cfg = dry ? null : await profile(workspace);
    const results = [];
    for (const { id, path } of files)
      results.push({ id, ...(await archive(cfg, id, path, mode, { dry, retry: true })) });
    return { dry_run: dry, sessions: results };
  }
  const cfg = await profile(workspace);
  if (command === 'status')
    return {
      installed: await exists(dest),
      service: cfg.service,
      team: cfg.team,
      agent: cfg.agent,
      recall: cfg.recall,
      capture: cfg.capture,
      skill: cfg.skill,
    };
  if (command === 'doctor') {
    const validation = spawnSync('agy', ['plugin', 'validate', dest, '--strict'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (validation.status !== 0) throw Error('Installed plugin validation failed');
    const binding = await post(cfg, target(cfg, v.session || randomUUID()), 'binding/resolve');
    return {
      version: JSON.parse(await readFile(join(dest, 'plugin.json'))).version,
      protocol: binding.protocol_version,
      capabilities: binding.capabilities,
    };
  }
  if (command === 'flush') return post(cfg, target(cfg, v.session), 'skill/flush');
  throw Error('Expected install, upgrade, uninstall, setup, status, doctor, import, sync or flush');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  manage(process.argv.slice(2))
    .then((result) => console.log(JSON.stringify(result)))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
