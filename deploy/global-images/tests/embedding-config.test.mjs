import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const launchers = fileURLToPath(new URL('../', import.meta.url));

const dockerStub = [
  '#!/usr/bin/env bash',
  '[[ "$1" == run ]] || exit 0',
  'exit 42',
].join('\n');

function launchCore(t, overrides = {}, expectedStatus = 42) {
  const dir = mkdtempSync(join(tmpdir(), 'global-images-embedding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env');
  const common = {
    MEMORY_CORE_IMAGE: 'memory-core:test',
    MEMORY_CORE_PORT: '8420',
    MEMORY_CORE_VOLUME: 'core-vol',
    MEMORY_LLM_BASE_URL: 'https://llm.test/v1',
    MEMORY_LLM_API_KEY: 'test-llm-key',
    MEMORY_LLM_MODEL: 'test-model',
    MEMORY_CORE_CONFIG_DIR: dir,
  };
  const envContents = Object.entries({ ...common, ...overrides })
    .map(([key, value]) => key + "='" + value.replaceAll("'", "'\\''") + "'")
    .join('\n');
  writeFileSync(envFile, envContents);
  writeFileSync(join(dir, 'docker'), dockerStub, { mode: 0o755 });
  const result = spawnSync('bash', [join(launchers, 'start-memory-core.sh')], {
    encoding: 'utf8',
    env: { PATH: dir + ':' + process.env.PATH, ENV_FILE: envFile },
  });
  assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
  if (expectedStatus !== 42) return { stdout: result.stdout, stderr: result.stderr };
  return {
    yaml: readFileSync(join(dir, 'tdai-gateway.yaml'), 'utf8'),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

test('start-memory-core.sh keeps embedding provider=none by default', (t) => {
  const { yaml } = launchCore(t);
  assert.match(yaml, /^  embedding:\n    provider: none$/m);
});

test('start-memory-core.sh renders remote embedding config when MEMORY_EMBEDDING_* vars are set', (t) => {
  const { yaml } = launchCore(t, {
    MEMORY_EMBEDDING_PROVIDER: 'openai',
    MEMORY_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
    MEMORY_EMBEDDING_API_KEY: 'sk-embed-"quoted"\\key',
    MEMORY_EMBEDDING_MODEL: 'text-embedding-3-small',
    MEMORY_EMBEDDING_DIMENSIONS: '1536',
  });
  const block = yaml.split('\n  embedding:\n')[1].split('\n\n# ── Skill')[0];
  assert.match(block, /^    provider: "openai"$/m);
  assert.match(block, /^    baseUrl: "https:\/\/embed\.example\.com\/v1"$/m);
  assert.match(block, /^    model: "text-embedding-3-small"$/m);
  assert.match(block, /^    dimensions: 1536$/m);
  const keyLine = block.split('\n').find((l) => l.startsWith('    apiKey: '));
  assert.equal(JSON.parse(keyLine.slice('    apiKey: '.length)), 'sk-embed-"quoted"\\key');
});

test('start-memory-core.sh fails fast on incomplete or invalid embedding config', (t) => {
  const missingFields = launchCore(
    t,
    {
      MEMORY_EMBEDDING_PROVIDER: 'openai',
      MEMORY_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
    },
    1,
  );
  assert.match(missingFields.stderr, /MEMORY_EMBEDDING_API_KEY/);

  const partialWithoutProvider = launchCore(
    t,
    {
      MEMORY_EMBEDDING_MODEL: 'text-embedding-3-small',
    },
    1,
  );
  assert.match(partialWithoutProvider.stderr, /MEMORY_EMBEDDING_PROVIDER/);

  const invalidDims = launchCore(
    t,
    {
      MEMORY_EMBEDDING_PROVIDER: 'openai',
      MEMORY_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
      MEMORY_EMBEDDING_API_KEY: 'sk-embed-test',
      MEMORY_EMBEDDING_MODEL: 'text-embedding-3-small',
      MEMORY_EMBEDDING_DIMENSIONS: 'abc',
    },
    1,
  );
  assert.match(invalidDims.stderr, /MEMORY_EMBEDDING_DIMENSIONS/);

  const disallowedLocal = launchCore(
    t,
    {
      MEMORY_EMBEDDING_PROVIDER: 'local',
    },
    1,
  );
  assert.match(disallowedLocal.stderr, /local/);
});
