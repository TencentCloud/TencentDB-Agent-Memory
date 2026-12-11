import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, cp, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const src = fileURLToPath(new URL('../src/', import.meta.url));
test('stdio discovery works before configuration and tool failures stay in the protocol', () => {
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'kb_read', arguments: {} } },
  ];
  const run = spawnSync(process.execPath, [join(src, 'mcp.mjs')], {
    encoding: 'utf8',
    input: requests.map((msg) => JSON.stringify({ jsonrpc: '2.0', ...msg })).join('\n') + '\n',
  });
  assert.equal(run.status, 0, run.stderr);
  const [hello, list, failed] = run.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(hello.result.protocolVersion, '2025-03-26');
  assert.equal(list.result.tools.length, 9);
  for (const tool of list.result.tools) assert.ok(('mcp__tdam_mem__' + tool.name).length <= 64);
  assert.equal(failed.result.isError, true);
});
test('history preview reads the verified log without credentials, network or a cursor', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tdam-preview-'));
  try {
    const id = randomUUID();
    const dir = join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    await cp(
      new URL('./fixtures/desktop-stop/transcript.jsonl', import.meta.url),
      join(dir, 'transcript_full.jsonl'),
    );
    const state = join(home, 'state');
    const res = spawnSync(
      process.execPath,
      [join(src, 'manage.mjs'), 'import', '--session', id, '--dry-run', '--extract', 'both'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          TDAI_USER_KEY: '',
          TDAI_AGY_STATE_DIR: state,
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).sessions, [
      { id, chat: 4, skill: 4, confirmed: 0, skipped: 0 },
    ]);
    await assert.rejects(access(state), { code: 'ENOENT' });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
