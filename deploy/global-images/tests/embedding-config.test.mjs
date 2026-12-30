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
  'while (( $# )); do',
  '  if [[ "$1" == -e ]]; then',
  '    shift',
  '    if [[ "$1" == *=* ]]; then',
  '      printf "%s\\n" "$1"',
  '    elif value=$(printenv "$1"); then',
  '      printf "%s=%s\\n" "$1" "$value"',
  '    fi',
  '  fi',
  '  shift',
  'done > "$CAPTURE_PATH"',
  'exit 42',
].join('\n');

function launchCore(t, overrides = {}, expectedStatus = 42) {
  const dir = mkdtempSync(join(tmpdir(), 'global-images-embedding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env');
  const capturePath = join(dir, 'docker-env');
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
    env: {
      PATH: dir + ':' + process.env.PATH,
      ENV_FILE: envFile,
      CAPTURE_PATH: capturePath,
    },
  });
  assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
  if (expectedStatus !== 42) return { stdout: result.stdout, stderr: result.stderr };
  return {
    yaml: readFileSync(join(dir, 'tdai-gateway.yaml'), 'utf8'),
    dockerEnv: readFileSync(capturePath, 'utf8'),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

test('start-memory-core.sh keeps embedding provider=none by default and passes no secret env', (t) => {
  const { yaml, dockerEnv } = launchCore(t);
  assert.match(yaml, /^  embedding:\n    provider: none$/m);
  assert.doesNotMatch(dockerEnv, /^TDAI_EMBEDDING_API_KEY=/m);
});

test('start-memory-core.sh renders remote embedding config and keeps apiKey off disk via env var', (t) => {
  const secretKey = 'sk-embed-"quoted"\\${RAW_VAR}';
  const { yaml, dockerEnv } = launchCore(t, {
    MEMORY_EMBEDDING_PROVIDER: 'openai',
    MEMORY_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
    MEMORY_EMBEDDING_API_KEY: secretKey,
    MEMORY_EMBEDDING_MODEL: 'text-embedding-3-small',
    MEMORY_EMBEDDING_DIMENSIONS: '1536',
  });
  const block = yaml.split('\n  embedding:\n')[1].split('\n\n# ── Skill')[0];
  assert.match(block, /^    provider: "openai"$/m);
  assert.match(block, /^    baseUrl: "https:\/\/embed\.example\.com\/v1"$/m);
  assert.match(block, /^    apiKey: "\$\{TDAI_EMBEDDING_API_KEY\}"$/m);
  assert.match(block, /^    model: "text-embedding-3-small"$/m);
  assert.match(block, /^    dimensions: 1536$/m);
  assert.ok(!yaml.includes(secretKey), 'embedding API key must not be written verbatim to YAML');
  assert.ok(
    dockerEnv.includes(`TDAI_EMBEDDING_API_KEY=${secretKey}\n`),
    `expected TDAI_EMBEDDING_API_KEY env arg, got:\n${dockerEnv}`,
  );
});

test('start-memory-core.sh supports qclaw provider with proxyUrl and escapes special YAML chars', (t) => {
  const modelWithControls = 'embed\tline1\nline2\f\x1f"q"\\b';
  const { yaml, dockerEnv } = launchCore(t, {
    MEMORY_EMBEDDING_PROVIDER: 'qclaw',
    MEMORY_EMBEDDING_BASE_URL: 'https://embed.qclaw.test/v1',
    MEMORY_EMBEDDING_API_KEY: 'sk-qclaw-secret',
    MEMORY_EMBEDDING_MODEL: modelWithControls,
    MEMORY_EMBEDDING_DIMENSIONS: '1024',
    MEMORY_EMBEDDING_PROXY_URL: 'http://127.0.0.1:9000/proxy',
  });
  const block = yaml.split('\n  embedding:\n')[1].split('\n\n# ── Skill')[0];
  assert.match(block, /^    provider: "qclaw"$/m);
  assert.match(block, /^    proxyUrl: "http:\/\/127\.0\.0\.1:9000\/proxy"$/m);
  assert.match(block, /^    apiKey: "\$\{TDAI_EMBEDDING_API_KEY\}"$/m);
  assert.ok(dockerEnv.includes('TDAI_EMBEDDING_API_KEY=sk-qclaw-secret\n'));

  const modelLine = block.split('\n').find((l) => l.startsWith('    model: '));
  assert.ok(modelLine, 'expected model line in YAML');
  assert.equal(JSON.parse(modelLine.slice('    model: '.length)), modelWithControls);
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

  const qclawMissingProxy = launchCore(
    t,
    {
      MEMORY_EMBEDDING_PROVIDER: 'qclaw',
      MEMORY_EMBEDDING_BASE_URL: 'https://embed.qclaw.test/v1',
      MEMORY_EMBEDDING_API_KEY: 'sk-qclaw-secret',
      MEMORY_EMBEDDING_MODEL: 'embed-model',
      MEMORY_EMBEDDING_DIMENSIONS: '1024',
    },
    1,
  );
  assert.match(qclawMissingProxy.stderr, /MEMORY_EMBEDDING_PROXY_URL/);

  const partialWithoutProvider = launchCore(
    t,
    {
      MEMORY_EMBEDDING_MODEL: 'text-embedding-3-small',
    },
    1,
  );
  assert.match(partialWithoutProvider.stderr, /MEMORY_EMBEDDING_PROVIDER/);

  const proxyOnlyWithoutProvider = launchCore(
    t,
    {
      MEMORY_EMBEDDING_PROXY_URL: 'http://127.0.0.1:9000/proxy',
    },
    1,
  );
  assert.match(proxyOnlyWithoutProvider.stderr, /MEMORY_EMBEDDING_PROVIDER/);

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
