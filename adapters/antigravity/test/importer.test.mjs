import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fixture, localEnv, reply, sandbox, src, transcript } from './panel-fixture.mjs';
import { promisify } from 'node:util';
import { cpSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ADAPTERS, resolveSource } from '../../../agents/asset-import.ts';
import { DEFAULT_SUPPORTED_AGENTS, isSupportedAgent } from '../../../MemoryProxy/src/supported-agents.ts';
import { DEFAULT_SUPPORTED_AGENTS_FALLBACK } from '../../../MemoryCore/src/metadata/default-supported-agents.ts';

const entry = fileURLToPath(new URL('../../../agents/asset-import.ts', import.meta.url));
const sample = new URL('./fixtures/desktop-multitool/transcript-1.jsonl', import.meta.url);
const execute = promisify(execFile);

async function runJSON(env, args, cwd = env.HOME) {
  const result = await execute(process.execPath, args, { env, cwd, windowsHide: true }).catch(error => error);
  assert.doesNotMatch(result.stderr + result.stdout, /ENV_CHANGED|prior-key|override-key|private-key|do not echo/);
  if (result instanceof Error) throw result;
  return JSON.parse(result.stdout);
}

function markProject(project) {
  const marker = join(project, '.agents/plugins/tdam');
  mkdirSync(marker, { recursive: true });
  writeFileSync(join(marker, '.tdam-install'), 'tdam\n');
}

test('all nine model proxy sources match Core, native capture stays separate', () => {
  const names = ['claude-code', 'codebuddy', 'codex', 'workbuddy', 'dsh', 'opencode', 'pi', 'hermes', 'openclaw'];
  assert.deepEqual(DEFAULT_SUPPORTED_AGENTS, DEFAULT_SUPPORTED_AGENTS_FALLBACK);
  assert.deepEqual(DEFAULT_SUPPORTED_AGENTS.map((s) => s.agent_source), names);
  assert.ok(names.every(isSupportedAgent));
  assert.equal(isSupportedAgent('antigravity'), false);
});

test('the seven existing history adapters keep explicit selection and JSONL overrides', (t) => {
  const root = sandbox(t);
  const file = join(root, 'conversation.jsonl');
  writeFileSync(file, '{"role":"user","content":"retained"}\n{"role":"assistant","content":"done"}\n');
  const sources = ['claude-code', 'codebuddy', 'codex', 'workbuddy', 'dsh', 'hermes', 'openclaw'];
  for (const kind of sources) {
    assert.equal(resolveSource(kind, root), kind);
    const sessions = ADAPTERS[kind].scanSessionsOverride(kind, file);
    assert.deepEqual(sessions.map((s) => s.messages.map((m) => m.content)), [['retained', 'done']], kind);
  }
});

test('native imports use the registry and a copied entry can load a trusted extracted plugin', async t => {
  const home = sandbox(t);
  // Exercise /var-style aliases on all runners, including Windows junctions.
  const folder = join(home, 'real');
  const alias = join(home, 'alias');
  mkdirSync(folder);
  symlinkSync(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const copied = join(alias, 'asset-import.ts');
  const plugin = join(alias, 'tdam package');
  cpSync(entry, copied);
  const env = localEnv(home);
  const run = (...args) => runJSON(env, [copied, '--source', 'antigravity', '--dry-run', ...args]);
  await assert.rejects(run(), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /--plugin-dir/);
    assert.doesNotMatch(error.stderr, /Cannot find module/);
    return true;
  });
  // Recursive cp through a Windows junction can fail when applying directory permissions.
  mkdirSync(join(plugin, 'src'), { recursive: true });
  for (const file of readdirSync(src)) cpSync(join(src, file), join(plugin, 'src', file));
  cpSync(new URL('../plugin.json', import.meta.url), join(plugin, 'plugin.json'));
  const cli = await runJSON(env, [join(plugin, 'src/manage.mjs'), 'import', '--all', '--dry-run']);
  assert.equal(cli.dry_run, true);
  assert.equal((await run('--plugin-dir', plugin)).summary.scanned, 0);
  assert.equal(ADAPTERS.antigravity.kind, 'antigravity');
  assert.equal(typeof ADAPTERS.antigravity.importAssets, 'function');
});

test('native preview, upload and replay share CLI overrides without changing the environment, even on failure', async t => {
  const { id, env: server, faults } = await fixture(t);
  const home = server.HOME;
  cpSync(sample, transcript(home, 'antigravity-ide', id));
  const calls = [];
  faults.before = (_, body, res, req) => {
    calls.push([body.team_id, body.agent_id, body.task_id, req.headers['x-tdai-user-key']]);
  };
  const env = {
    ...localEnv(home), PANEL_URL: server.TDAI_PANEL_URL, TDAI_TASK_ID: 'task',
    TDAI_TEAM_ID: 'prior-team', TDAI_AGENT_ID: 'prior-agent', TDAI_USER_KEY: 'prior-key',
  };
  const config = join(home, 'import.env');
  const state = join(home, 'import state');
  writeFileSync(config, 'TDAI_SERVICE_ID=instance\nTDAI_AGY_STATE_DIR=' + state);
  const probe = join(home, 'probe.mjs');
  writeFileSync(probe, `
    const snapshot = () => JSON.stringify(Object.entries(process.env)
      .filter(([key]) => key.startsWith('TDAI_') || key === 'PANEL_URL').sort());
    const before = snapshot();
    process.on('exit', () => {
      if (before !== snapshot()) process.stderr.write('ENV_CHANGED');
    });
  `);
  const run = (session, ...args) => runJSON(env, [
    '--import', pathToFileURL(probe).href, entry, '--source', 'antigravity', '--env-file', config,
    '--team-id', 'team', '--agent-id', 'agent', '--user-key', 'override-key',
    '--sessions', session, '--extract', 'memory', ...args,
  ]);
  await assert.rejects(run('invalid', '--dry-run'), { code: 1 });
  assert.deepEqual((await run(id, '--dry-run')).target, {
    panel: env.PANEL_URL, service: 'instance', team: 'team', agent: 'agent', task: 'task',
  });
  assert.equal(calls.length, 0);
  assert.equal(existsSync(state), false);
  assert.equal((await run(id)).summary.confirmed, 2);
  assert.equal(existsSync(join(state, 'sessions', id + '.json')), true);
  assert.equal((await run(id)).summary.skipped, 2);
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.deepEqual(call, ['team', 'agent', 'task', 'override-key']);
});

test('Antigravity history and installation leave auto detection to the existing adapters', async t => {
  const home = sandbox(t);
  cpSync(sample, transcript(home, 'antigravity-ide', randomUUID()));
  markProject(join(home, 'codex'));
  markProject(join(home, 'mixed'));
  mkdirSync(join(home, 'mixed', '.openclaw'));
  mkdirSync(join(home, 'mixed', 'child', '.claude'), { recursive: true });
  mkdirSync(join(home, 'mixed', 'bare'));
  // Use an isolated home even for detectors that read os.homedir() directly.
  const sources = await runJSON(localEnv(home), ['--input-type=module', '--eval', `
    import { resolveSource } from ${JSON.stringify(pathToFileURL(entry).href)};
    const auto = (path, env = {}) => resolveSource('auto', path, env);
    console.log(JSON.stringify({
      historyOnly: auto('.'),
      codex: auto('codex'),
      mixed: auto('mixed', { CODEX_HOME: 'codex' }),
      child: auto('mixed/child'),
      environment: auto('mixed/bare', { CODEBUDDY_HOME: 'buddy' }),
      explicit: resolveSource('antigravity', 'mixed'),
    }));
  `]);
  assert.deepEqual(sources, {
    historyOnly: 'openclaw', codex: 'codex', mixed: 'openclaw', child: 'claude-code',
    environment: 'codebuddy', explicit: 'antigravity',
  });
});

test('explicit preview detects IDE-only history, deduplicates three roots and reports invalid files', async t => {
  const home = sandbox(t);
  const state = join(home, 'state');
  const env = { ...localEnv(home), TDAI_AGY_STATE_DIR: state };
  const run = (...args) => runJSON(env, [entry, '--source', 'antigravity', '--dry-run', ...args]);
  const id = randomUUID();
  cpSync(sample, transcript(home, 'antigravity-ide', id));
  assert.equal((await run('--extract', 'memory')).summary.scanned, 2);
  for (const app of ['antigravity', 'antigravity-cli']) cpSync(sample, transcript(home, app, id));
  const preview = await run('--extract', 'both');
  assert.deepEqual(preview.sessions, [{ id, chat: 2, skill: 4, confirmed: 0, skipped: 0 }]);
  assert.equal(preview.summary.scanned, 6);
  const broken = randomUUID();
  writeFileSync(transcript(home, 'antigravity', broken), '{"secret":"do not echo"\n');
  await assert.rejects(run('--extract', 'memory'), error => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.summary.errors, 1);
    assert.equal(report.summary.scanned, 2);
    assert.equal(report.errors[0].id, broken);
    return true;
  });
  assert.equal(existsSync(state), false);
  assert.equal(existsSync(join(home, '.asset-import-state.json')), false);
});

test('explicit standalone Skills verify ownership and use skill/create without uploading sessions', async (t) => {
  const { env, log, faults, requests } = await fixture(t);
  cpSync(sample, log);
  const root = join(env.HOME, 'skills');
  const dir = join(root, 'test-skill');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: test-skill\n---\nInstructions');
  const run = flag => runJSON(env, [entry, '--source', 'antigravity', '--skills-dir', root, flag]);
  const preview = await run('--dry-run');
  assert.equal(existsSync(env.TDAI_AGY_STATE_DIR), false);
  assert.deepEqual(preview.sessions, []);
  assert.deepEqual(preview.skills, [{ name: 'test-skill', resources: 0, status: 'preview' }]);
  assert.equal(requests.length, 0);

  mkdirSync(join(dir, 'references'));
  writeFileSync(join(dir, 'references', 'guide.md'), 'test reference');
  const verify = '/api/v1/meta/auth/verify', get = '/api/v1/meta/agent/get', create = '/api/v1/skill/create';
  faults.before = (action, _, res) => {
    if (action === verify) return reply(res, { code: 0, data: { user: { user_id: 'alice' } } });
    if (action === get) return reply(res, { code: 0, data: { owner_user_id: 'alice', team_id: 'team' } });
    if (action === create) return reply(res, { code: requests.length === 3 ? 0 : 42201 });
    return reply(res, { code: 400 }, 400);
  };
  for (const status of ['created', 'skipped']) {
    const result = await run('--yes');
    assert.deepEqual(result.sessions, []);
    assert.equal(result.skills[0].status, status);
    assert.deepEqual(requests.slice(-3).map(r => r.action), [verify, get, create]);
  }
  assert.equal(requests.length, 6);
  assert.equal(requests[2].data.agent_id, 'agent');
  assert.equal(requests[2].data.resources[0].path, 'references/guide.md');
});

test('project discovery selects its own profile; only explicit Skill import uploads tool material', async (t) => {
  const { id, requests, env: server } = await fixture(t);
  const home = server.HOME;
  const project = join(home, 'project');
  markProject(project);
  cpSync(sample, transcript(home, 'antigravity-ide', id));
  const env = { ...localEnv(home), TDAI_USER_KEY: 'local' };
  const manage = join(src, 'manage.mjs');
  const run = (...args) => runJSON(env, args, project);
  const setup = (agent, ...args) => run(manage, 'setup', '--panel', server.TDAI_PANEL_URL,
    '--service', 'instance', '--team', 'team', '--agent', agent, ...args);
  await setup('global');
  const submit = (...args) => run(entry, '--source', 'antigravity', '--sessions', id, ...args);
  await assert.rejects(submit(), /Missing Panel profile/);
  await setup('project', '--workspace', project);
  const child = join(project, 'packages/sub');
  mkdirSync(child, { recursive: true });
  assert.equal((await submit('--dry-run', '--workspace', child)).target.agent, 'project');
  env.TDAI_AGENT_ID = 'unexpected';
  assert.equal((await submit('--dry-run')).target.agent, 'unexpected');
  await assert.rejects(submit(), /TARGET_MISMATCH/);
  delete env.TDAI_AGENT_ID;
  const preview = await submit('--dry-run');
  assert.equal(preview.target.agent, 'project');
  assert.equal(preview.summary.scanned, 2);
  assert.equal(requests.length, 0);
  assert.equal((await submit()).summary.confirmed, 2);
  assert.ok(requests.every(({ data }) => !data.channel || data.channel === 'chat'));
  assert.equal((await submit('--extract', 'skill')).summary.confirmed, 4);
  assert.equal(requests.filter(({ data }) => data.event?.role === 'tool_pair').length, 2);
  assert.ok(requests.every(({ data }) => data.agent_id === 'project'));
});
