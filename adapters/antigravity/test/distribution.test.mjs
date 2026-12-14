// Exercise the actual Panel download. Node.js 22.16+, Python 3 and agy must be on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const zip = fileURLToPath(new URL(`../../../MemoryPanel/web/public/downloads/tdam-${version}.zip`, import.meta.url));
test('Panel ZIP installs, executes, upgrades, rolls back and preserves unsynced work', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tdam-安装 验收-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const home = join(root, '独立 用户');
  const project = join(root, '项目 with spaces');
  const pkg = join(root, '解压 plugin');
  for (const dir of [home, project, pkg]) mkdirSync(dir);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const name of Object.keys(env)) if (name.startsWith('TDAI_')) delete env[name];
  const run = (exe, args, { input, fail = false } = {}) => {
    const r = spawnSync(exe, args, { cwd: project, env, input, windowsHide: true, encoding: 'utf8', timeout: 30000 });
    assert.ifError(r.error);
    assert.equal(r.status, fail ? 1 : 0, r.stderr + r.stdout);
    return r;
  };
  console.log('ZIP sha256', createHash('sha256').update(readFileSync(zip)).digest('hex'),
    process.platform, process.version, 'agy', run('agy', ['--version']).stdout.trim());
  run('agy', ['plugin', 'validate', zip, '--strict']);
  run(process.env.PYTHON || 'python', ['-m', 'zipfile', '-e', zip, pkg]);
  const manager = (dir, ...args) => JSON.parse(run(process.execPath, [join(dir, 'src/manage.mjs'), ...args]).stdout);
  const cli = (...args) => manager(pkg, ...args);
  const ws = ['--workspace', project];
  const config = ['--panel', 'http://127.0.0.1:1', '--service', 'test', '--team', 'team', '--agent', 'agent'];
  const userDir = cli('install').installed;
  assert.ok(existsSync(join(userDir, 'README.md')));
  cli('setup', ...config);
  assert.match(run(process.execPath, [join(pkg, 'src/manage.mjs'), 'install', ...ws], { fail: true }).stderr, /user installation/i);
  cli('upgrade');
  cli('uninstall');
  const prior = process.env.TDAI_TEST_PREVIOUS_DIR;
  const dest = manager(prior || pkg, 'install', ...ws).installed;
  cli('setup', ...ws, ...config, '--no-capture', '--no-recall');
  assert.equal(cli('status', ...ws).capture, false);
  const id = randomUUID();
  const file = join(home, '.gemini/antigravity/brain', id, '.system_generated/logs/transcript_full.jsonl');
  mkdirSync(join(file, '..'), { recursive: true });
  cpSync(new URL('./fixtures/desktop/transcript.jsonl', import.meta.url), file);
  const alias = join(root, 'workspace alias');
  symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const stop = (workspace = project) => run(process.execPath, [join(dest, 'src/hook.mjs')], {
    input: JSON.stringify({ hookEventName: 'Stop', workspacePaths: [workspace], conversationId: id, transcriptPath: file }),
  });
  cli('upgrade', ...ws);
  assert.deepEqual(JSON.parse(stop().stdout), {});
  assert.deepEqual(JSON.parse(stop(alias).stdout), {});
  assert.deepEqual(cli('status', ...ws).pending, []);
  cli('setup', ...ws, ...config);
  assert.match(stop(home).stderr, /WORKSPACE_MISMATCH/);
  writeFileSync(file, JSON.stringify({ step_index: 999, type: 'USER_INPUT', status: 'DONE',
    source: 'USER_EXPLICIT', content: '<USER_REQUEST>eligible</USER_REQUEST>' }) + '\n', { flag: 'a' });
  env.TDAI_USER_KEY = 'offline-test';
  assert.deepEqual(JSON.parse(stop().stdout), {});
  const pending = cli('status', ...ws).pending;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].session, id);
  assert.equal(pending[0].channel, 'chat');
  const broken = join(root, 'invalid');
  run(process.env.PYTHON || 'python', ['-m', 'zipfile', '-e', zip, broken]);
  writeFileSync(join(broken, 'plugin.json'), '{}');
  run(process.execPath, [join(broken, 'src/manage.mjs'), 'upgrade', ...ws], { fail: true });
  assert.deepEqual(readFileSync(join(pkg, 'plugin.json')), readFileSync(join(dest, 'plugin.json')));
  if (prior) {
    manager(prior, 'upgrade', ...ws);
    assert.deepEqual(readFileSync(join(dest, 'src/manage.mjs')), readFileSync(join(prior, 'src/manage.mjs')));
    console.log('PASS downgrade to earlier distribution');
  }
  cli('upgrade', ...ws);
  assert.deepEqual(cli('uninstall', ...ws).pending, pending);
  assert.ok(!existsSync(dest));
  cli('install', ...ws);
  assert.deepEqual(cli('status', ...ws).pending, pending);
  assert.equal(cli('status', ...ws).agent, 'agent');
  const rpc = run(process.execPath, [join(dest, 'src/mcp.mjs')], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
  });
  const { tools } = JSON.parse(rpc.stdout).result;
  assert.equal(tools.length, 9);
  for (const { name } of tools) assert.ok(('mcp__tdam_mem__' + name).length <= 64);
  cli('uninstall', ...ws);
  // The previous project profile remains recoverable after uninstall. A
  // subsequent global installation must never reactivate it implicitly.
  cli('install');
  cli('setup', ...config.slice(0, -1), 'global', '--no-capture', '--no-recall');
  const fresh = randomUUID();
  const next = join(home, '.gemini/antigravity/brain', fresh, '.system_generated/logs/transcript_full.jsonl');
  mkdirSync(join(next, '..'), { recursive: true });
  cpSync(file, next);
  const event = { hookEventName: 'Stop', workspacePaths: [project], conversationId: fresh, transcriptPath: next };
  const disabled = run(process.execPath, [join(userDir, 'src/hook.mjs')], { input: JSON.stringify(event) });
  assert.doesNotMatch(disabled.stderr, /\[tdam\]/);
  assert.equal(cli('status').agent, 'global');
  assert.equal(cli('status').capture, false);
  assert.deepEqual(cli('status', '--session', fresh).pending, []);
  cli('uninstall');
});
