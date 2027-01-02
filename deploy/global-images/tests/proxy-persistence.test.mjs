import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const launchers = fileURLToPath(new URL('../', import.meta.url));

const dockerCaptureStub = [
  '#!/usr/bin/env bash',
  'if [[ "$1" == run ]]; then',
  '  printf "%s\\n" "$@" > "$CAPTURE_PATH"',
  '  exit 42',
  'fi',
  'if [[ "$1" == volume && "$2" == inspect ]]; then',
  '  exit 0',
  'fi',
  'if [[ "$1" == volume && "$2" == rm ]]; then',
  '  printf "%s\\n" "$3" >> "$CAPTURE_PATH"',
  '  exit 0',
  'fi',
  'exit 0',
].join('\n');

function runScript(t, script, envOverrides = {}, args = [], expectedStatus = 42) {
  const dir = mkdtempSync(join(tmpdir(), 'global-images-proxy-persist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env');
  const capturePath = join(dir, 'docker-capture');
  const common = {
    MEMORY_CORE_IMAGE: 'memory-core:test',
    MEMORY_HUB_IMAGE: 'memory-hub:test',
    PROXY_IMAGE: 'proxy:test',
    MEMORY_CORE_PORT: '8420',
    PANEL_PORT: '8125',
    KNOWLEDGE_PORT: '8424',
    PROXY_PORT: '8096',
    MEMORY_CORE_VOLUME: 'core-vol',
    PANEL_VOLUME: 'panel-vol',
    MEMORY_LLM_BASE_URL: 'https://llm.test/v1',
    MEMORY_LLM_API_KEY: 'test-key',
    MEMORY_LLM_MODEL: 'test-model',
    PROXY_UPSTREAM_URL: 'https://llm.test/v1',
    PROXY_UPSTREAM_API_KEY: 'test-key',
    PROXY_UPSTREAM_MODEL: 'test-model',
    KNOWLEDGE_PUBLIC_BASE_URL: 'http://knowledge:8424/v3',
    PROXY_CONFIG_DIR: join(dir, 'proxy-cfg'),
    MEMORY_CORE_CONFIG_DIR: join(dir, 'core-cfg'),
    MEMORY_CORE_ADMIN_KEY_FILE: join(dir, 'admin-key'),
  };
  const envContents = Object.entries({ ...common, ...envOverrides })
    .map(([key, value]) => key + "='" + value.replaceAll("'", "'\\''") + "'")
    .join('\n');
  writeFileSync(envFile, envContents);
  writeFileSync(join(dir, 'docker'), dockerCaptureStub, { mode: 0o755 });
  const result = spawnSync('bash', [join(launchers, script), ...args], {
    encoding: 'utf8',
    env: {
      PATH: dir + ':' + process.env.PATH,
      ENV_FILE: envFile,
      CAPTURE_PATH: capturePath,
    },
  });
  assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
  let captured = '';
  try {
    captured = readFileSync(capturePath, 'utf8');
  } catch {
    captured = '';
  }
  return { dir, captured, stdout: result.stdout, stderr: result.stderr };
}

test('start-proxy.sh mounts a persistent state volume, keeps read-only config bind, and sets PROXY_DATA_DIR by default', (t) => {
  const { dir, captured } = runScript(t, 'start-proxy.sh');
  const lines = captured.split('\n');
  assert.ok(
    lines.includes('tdai-proxy-data:/data/tdai-memory-proxy'),
    `expected default proxy state volume mount, got:\n${captured}`,
  );
  assert.ok(
    lines.includes(`${join(dir, 'proxy-cfg', 'config.yaml')}:/data/config.yaml:ro`),
    `expected read-only config.yaml bind mount, got:\n${captured}`,
  );
  assert.ok(
    lines.includes('PROXY_DATA_DIR=/data/tdai-memory-proxy/proxy-state'),
    `expected PROXY_DATA_DIR env pointing into persistent volume, got:\n${captured}`,
  );
});

test('start-proxy.sh honors custom PROXY_VOLUME from .env', (t) => {
  const { captured } = runScript(t, 'start-proxy.sh', {
    PROXY_VOLUME: 'custom-proxy-vol',
  });
  const lines = captured.split('\n');
  assert.ok(
    lines.includes('custom-proxy-vol:/data/tdai-memory-proxy'),
    `expected custom proxy volume mount, got:\n${captured}`,
  );
});

test('stop-all.sh preserves PROXY_VOLUME normally and removes it on --purge', (t) => {
  const keep = runScript(t, 'stop-all.sh', { PROXY_VOLUME: 'custom-proxy-vol' }, [], 0);
  assert.equal(keep.captured, '', 'normal stop must not remove volumes');

  const purge = runScript(t, 'stop-all.sh', { PROXY_VOLUME: 'custom-proxy-vol' }, ['--purge'], 0);
  const removed = purge.captured.trim().split('\n');
  assert.ok(
    removed.includes('custom-proxy-vol'),
    `expected --purge to remove PROXY_VOLUME, got: ${removed.join(', ')}`,
  );
});
