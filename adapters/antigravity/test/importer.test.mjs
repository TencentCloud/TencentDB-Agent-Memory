import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ADAPTERS, resolveSource } from '../../../agents/asset-import.ts';
import { DEFAULT_SUPPORTED_AGENTS, isSupportedAgent } from '../../../MemoryProxy/src/supported-agents.ts';
import { DEFAULT_SUPPORTED_AGENTS_FALLBACK } from '../../../MemoryCore/src/metadata/default-supported-agents.ts';

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'tdam-import-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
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

test('native imports use the registry and a copied entry can load a trusted extracted plugin', (t) => {
  const home = sandbox(t);
  // Exercise /var-style aliases on all runners, including Windows junctions.
  const folder = join(home, 'real');
  const alias = join(home, 'alias');
  mkdirSync(folder);
  symlinkSync(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const entry = join(alias, 'asset-import.ts');
  const plugin = join(alias, 'tdam package');
  cpSync(new URL('../../../agents/asset-import.ts', import.meta.url), entry);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const run = (...args) => spawnSync(process.execPath, [entry, '--source', 'antigravity', '--dry-run', ...args],
    { env, cwd: home, encoding: 'utf8' });
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--plugin-dir/);
  assert.doesNotMatch(missing.stderr, /Cannot find module/);
  mkdirSync(join(plugin, 'src'), { recursive: true });
  const src = new URL('../src/', import.meta.url);
  cpSync(new URL('../plugin.json', import.meta.url), join(plugin, 'plugin.json'));
  for (const file of readdirSync(src)) cpSync(new URL(file, src), join(plugin, 'src', file));
  const cli = spawnSync(process.execPath, [join(plugin, 'src/manage.mjs'), 'import', '--all', '--dry-run'],
    { env, cwd: home, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).dry_run, true);
  const result = run('--plugin-dir', plugin);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).summary.scanned, 0);
  assert.equal(ADAPTERS.antigravity.kind, 'antigravity');
  assert.equal(typeof ADAPTERS.antigravity.importAssets, 'function');
});

test('CLI overrides and env files stay local to the native import, including on failure', (t) => {
  const home = sandbox(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home, TDAI_TEAM_ID: 'prior-team',
    TDAI_AGENT_ID: 'prior-agent', TDAI_USER_KEY: 'prior-key', PANEL_URL: 'http://localhost:8123' };
  for (const key of ['TDAI_PANEL_URL', 'TDAI_SERVICE_ID', 'TDAI_AGY_STATE_DIR']) delete env[key];
  const config = join(home, 'import.env');
  writeFileSync(config, 'TDAI_SERVICE_ID=one\nTDAI_AGY_STATE_DIR=' + join(home, 'state'));
  const probe = join(home, 'probe.mjs');
  writeFileSync(probe, `
    const snapshot = () => JSON.stringify(Object.entries(process.env)
      .filter(([key]) => key.startsWith('TDAI_')).sort());
    const before = snapshot();
    process.on('exit', () => {
      if (before !== snapshot()) process.stderr.write('ENV_CHANGED');
    });
  `);
  const entry = fileURLToPath(new URL('../../../agents/asset-import.ts', import.meta.url));
  for (const fail of [false, true]) {
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(probe).href, entry, '--source', 'antigravity',
      '--env-file', config, '--team-id', 'team', '--agent-id', 'agent', '--user-key', 'override-key',
      '--dry-run', ...(fail ? ['--sessions', 'invalid'] : [])], { env, cwd: home, encoding: 'utf8' });
    assert.doesNotMatch(r.stderr + r.stdout, /ENV_CHANGED|prior-key|override-key/);
    assert.equal(r.status, fail ? 1 : 0, r.stderr);
    if (!fail) assert.deepEqual(JSON.parse(r.stdout).target, {
      panel: env.PANEL_URL, service: 'one', team: 'team', agent: 'agent',
    });
  }
});

test('native session writes and replays use the same scoped target and state as the preview', async (t) => {
  const home = sandbox(t);
  const id = randomUUID();
  const logs = join(home, '.gemini', 'antigravity-ide', 'brain', id, '.system_generated/logs');
  mkdirSync(logs, { recursive: true });
  cpSync(new URL('./fixtures/desktop-multitool/transcript-1.jsonl', import.meta.url),
    join(logs, 'transcript_full.jsonl'));
  const calls = [];
  const panel = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push([body.team_id, body.agent_id, body.task_id, req.headers['x-tdai-user-key']]);
    const data = req.url.endsWith('/binding/resolve')
      ? { ...body, user_id: 'alice', protocol_version: 1, capabilities: ['capture/append'] }
      : { event_id: body.event_id, channel: body.channel, duplicate: false, record_id: body.event_id };
    res.end(JSON.stringify({ code: 0, data }));
  });
  panel.listen(0, '127.0.0.1');
  await once(panel, 'listening');
  t.after(() => panel.close());
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, TDAI_TEAM_ID: 'prior-team', TDAI_AGENT_ID: 'prior-agent',
    TDAI_PANEL_URL: 'http://127.0.0.1:' + panel.address().port, TDAI_USER_KEY: 'prior-key',
    TDAI_SERVICE_ID: 'instance', TDAI_TASK_ID: 'task',
  };
  delete env.TDAI_AGY_STATE_DIR;
  const config = join(home, 'import.env');
  const state = join(home, 'import state');
  writeFileSync(config, 'TDAI_AGY_STATE_DIR=' + state);
  const entry = fileURLToPath(new URL('../../../agents/asset-import.ts', import.meta.url));
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [entry, '--source', 'antigravity',
      '--env-file', config, '--team-id', 'team', '--agent-id', 'agent', '--user-key', 'test-override',
      '--sessions', id, '--extract', 'memory', ...args], { env, cwd: home, windowsHide: true });
    assert.doesNotMatch(stdout, /test-override|prior-key/);
    return JSON.parse(stdout);
  };
  const preview = await run('--dry-run');
  assert.deepEqual(preview.target, {
    panel: env.TDAI_PANEL_URL, service: 'instance', team: 'team', agent: 'agent', task: 'task',
  });
  assert.equal(calls.length, 0);
  assert.equal(existsSync(state), false);
  assert.equal((await run()).summary.confirmed, 2);
  assert.equal(existsSync(join(state, 'sessions', id + '.json')), true);
  assert.equal((await run()).summary.skipped, 2);
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.deepEqual(call, ['team', 'agent', 'task', 'test-override']);
});

test('preview distinguishes .agents from native history, detects IDE-only history, deduplicates three roots and reports invalid files', (t) => {
  const home = sandbox(t);
  const state = join(home, 'state');
  const env = { ...process.env, HOME: home, USERPROFILE: home, TDAI_AGY_STATE_DIR: state };
  for (const key of Object.keys(env)) if (key.startsWith('TDAI_') && key !== 'TDAI_AGY_STATE_DIR') delete env[key];
  delete env.PANEL_URL;
  const entry = fileURLToPath(new URL('../../../agents/asset-import.ts', import.meta.url));
  function run(...args) {
    return spawnSync(process.execPath, [entry, '--dry-run', ...args], { cwd: home, env, encoding: 'utf8' });
  }
  mkdirSync(join(home, '.agents'));
  assert.equal(resolveSource('auto', home), 'codex');
  assert.equal(resolveSource('antigravity', home), 'antigravity');
  const id = randomUUID();
  function transcript(host, session) {
    const dir = join(home, '.gemini', host, 'brain', session, '.system_generated/logs');
    mkdirSync(dir, { recursive: true });
    return join(dir, 'transcript_full.jsonl');
  }
  const sample = new URL('./fixtures/desktop-multitool/transcript-1.jsonl', import.meta.url);
  cpSync(sample, transcript('antigravity-ide', id));
  assert.notEqual(run().status, 0, '.agents must not silently switch a Codex workspace');
  const marker = join(home, '.agents/plugins/tdam');
  mkdirSync(marker, { recursive: true });
  writeFileSync(join(marker, '.tdam-install'), 'tdam\n');
  const onlyIde = run('--extract', 'memory');
  assert.equal(onlyIde.status, 0, onlyIde.stderr);
  assert.equal(JSON.parse(onlyIde.stdout).summary.scanned, 2);
  for (const app of ['antigravity', 'antigravity-cli']) cpSync(sample, transcript(app, id));
  const r = run('--extract', 'both');
  assert.equal(r.status, 0, r.stderr);
  const preview = JSON.parse(r.stdout);
  assert.deepEqual(preview.sessions, [{ id, chat: 2, skill: 4, confirmed: 0, skipped: 0 }]);
  assert.equal(preview.summary.scanned, 6);
  const broken = randomUUID();
  writeFileSync(transcript('antigravity', broken), '{"secret":"do not echo"\n');
  const bad = run('--source', 'antigravity', '--extract', 'memory');
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stdout + bad.stderr, /do not echo/);
  const report = JSON.parse(bad.stdout);
  assert.equal(report.summary.errors, 1);
  assert.equal(report.summary.scanned, 2);
  assert.equal(report.errors[0].id, broken);
  const dir = join(home, 'skills', 'map');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: map\n---\nInstructions');
  const standalone = run('--source', 'antigravity', '--skills-dir', join(home, 'skills'));
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.deepEqual(JSON.parse(standalone.stdout).sessions, []);
  assert.deepEqual(JSON.parse(standalone.stdout).skills, [{ name: 'map', resources: 0, status: 'preview' }]);
  assert.equal(existsSync(state), false);
  assert.equal(existsSync(join(home, '.asset-import-state.json')), false);
});

test('explicit standalone Skills verify ownership and use skill/create without uploading sessions', async (t) => {
  const home = sandbox(t);
  const root = join(home, 'skills');
  mkdirSync(join(root, 'test-skill', 'references'), { recursive: true });
  writeFileSync(join(root, 'test-skill', 'SKILL.md'), '# Test skill');
  writeFileSync(join(root, 'test-skill', 'references', 'guide.md'), 'test reference');
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const bytes of req) text += bytes;
    const data = JSON.parse(text);
    calls.push({ url: req.url, data });
    if (req.url === '/api/v1/meta/auth/verify')
      return res.end(JSON.stringify({ code: 0, data: { user: { user_id: 'alice' } } }));
    if (req.url === '/api/v1/meta/agent/get')
      return res.end(JSON.stringify({ code: 0, data: { owner_user_id: 'alice', team_id: 'team' } }));
    if (req.url === '/api/v1/skill/create')
      return res.end(JSON.stringify({ code: calls.length === 3 ? 0 : 42201 }));
    res.writeHead(400).end(JSON.stringify({ code: 400 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, TDAI_AGY_STATE_DIR: join(home, 'state'),
    TDAI_USER_KEY: 'test-key', TDAI_SERVICE_ID: 'service', TDAI_TEAM_ID: 'team', TDAI_AGENT_ID: 'agent',
    TDAI_PANEL_URL: 'http://127.0.0.1:' + server.address().port,
  };
  const entry = fileURLToPath(new URL('../../../agents/asset-import.ts', import.meta.url));
  for (const expected of ['created', 'skipped']) {
    const { stdout } = await promisify(execFile)(process.execPath,
      [entry, '--source', 'antigravity', '--skills-dir', root, '--yes'], { env, cwd: home, windowsHide: true });
    const result = JSON.parse(stdout);
    assert.deepEqual(result.sessions, []);
    assert.equal(result.skills[0].status, expected);
  }
  assert.equal(calls.length, 6);
  assert.equal(calls[2].data.agent_id, 'agent');
  assert.equal(calls[2].data.resources[0].path, 'references/guide.md');
});

test('project discovery selects its own profile; only explicit Skill import uploads tool material', async (t) => {
  const home = sandbox(t);
  const project = join(home, 'project');
  const marker = join(project, '.agents/plugins/tdam');
  mkdirSync(marker, { recursive: true });
  writeFileSync(join(marker, '.tdam-install'), 'tdam\n');
  const id = randomUUID();
  const dir = join(home, '.gemini/antigravity-ide/brain', id, '.system_generated/logs');
  mkdirSync(dir, { recursive: true });
  cpSync(new URL('./fixtures/desktop-multitool/transcript-1.jsonl', import.meta.url),
    join(dir, 'transcript_full.jsonl'));
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    calls.push(input);
    const data = req.url.endsWith('/binding/resolve')
      ? { ...input, user_id: 'owner', protocol_version: 1, capabilities: ['capture/append'] }
      : { channel: input.channel, event_id: input.event_id, record_id: 'chat', result: { ok: true }, duplicate: false };
    res.end(JSON.stringify({ code: 0, data }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (key.startsWith('TDAI_') || key === 'PANEL_URL') delete env[key];
  env.TDAI_USER_KEY = 'local';
  const entry = fileURLToPath(new URL('../../../agents/asset-import.ts', import.meta.url));
  const manage = fileURLToPath(new URL('../src/manage.mjs', import.meta.url));
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, args,
    { env, cwd: project, windowsHide: true })).stdout);
  const setup = (agent, ...args) => run(manage, 'setup', '--panel', 'http://127.0.0.1:' + server.address().port,
    '--service', 'instance', '--team', 'team', '--agent', agent, ...args);
  await setup('global');
  const submit = (...args) => run(entry, '--sessions', id, ...args);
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
  assert.equal(calls.length, 0);
  assert.equal((await submit()).summary.confirmed, 2);
  assert.ok(calls.every(c => !c.channel || c.channel === 'chat'));
  assert.equal((await submit('--source', 'antigravity', '--extract', 'skill')).summary.confirmed, 4);
  assert.equal(calls.filter(c => c.event?.role === 'tool_pair').length, 2);
  assert.ok(calls.every(c => c.agent_id === 'project'));
});
