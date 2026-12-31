import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const launchers = fileURLToPath(new URL('../', import.meta.url));
const lib = fileURLToPath(new URL('../_lib.sh', import.meta.url));

function writeStub(dir, name, contents) {
  const path = join(dir, name);
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
  return path;
}

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'global-images-gitbash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const windowsStubs = {
  uname: '#!/usr/bin/env bash\necho "MINGW64_NT-10.0-22631"\n',
  cygpath: [
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-w" ]]; then',
    '  p="${2#/c/}"',
    '  printf "C:\\\\%s\\n" "${p//\\//\\\\}"',
    'else',
    '  printf "%s\\n" "${2:-}"',
    'fi',
  ].join('\n') + '\n',
  ipconfig: '#!/usr/bin/env bash\necho "Windows IP Configuration"\necho "Usage: ipconfig [/all] ..."\n',
  route: [
    '#!/usr/bin/env bash',
    'cat <<\'ROUTE\'',
    'Network Destination        Netmask          Gateway       Interface  Metric',
    '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.55     35',
    '          0.0.0.0          0.0.0.0      10.0.0.1        10.0.0.9        5',
    'ROUTE',
  ].join('\n') + '\n',
};

const dockerStub = [
  '#!/usr/bin/env bash',
  '[[ "$1" == run ]] || exit 0',
  'printf "MSYS_NO_PATHCONV=%s\\nMSYS2_ARG_CONV_EXCL=%s\\n" "${MSYS_NO_PATHCONV:-}" "${MSYS2_ARG_CONV_EXCL:-}" > "$CAPTURE_PATH"',
  'printf "%s\\n" "$@" >> "$CAPTURE_PATH"',
  'exit 42',
].join('\n') + '\n';

function baseEnv() {
  return {
    MEMORY_CORE_IMAGE: 'memory-core:test',
    MEMORY_HUB_IMAGE: 'memory-hub:test',
    PROXY_IMAGE: 'proxy:test',
    MEMORY_CORE_PORT: '8420',
    PANEL_PORT: '8125',
    KNOWLEDGE_PORT: '8424',
    PROXY_PORT: '8096',
    MEMORY_CORE_VOLUME: 'core',
    PANEL_VOLUME: 'knowledge',
    MEMORY_LLM_BASE_URL: 'https://llm.test/v1',
    MEMORY_LLM_API_KEY: 'test-key',
    MEMORY_LLM_MODEL: 'test-model',
    PROXY_UPSTREAM_URL: 'https://llm.test/v1',
    PROXY_UPSTREAM_API_KEY: 'test-key',
    PROXY_UPSTREAM_MODEL: 'test-model',
    KNOWLEDGE_PUBLIC_BASE_URL: 'http://knowledge:8424/v3',
    KNOWLEDGE_SERVICE_KEY: 'test-service-key',
  };
}

function launch(t, launcher, settings = {}) {
  const dir = makeDir(t);
  for (const [name, contents] of Object.entries(windowsStubs)) writeStub(dir, name, contents);
  writeStub(dir, 'docker', dockerStub);
  const capturePath = join(dir, 'capture');
  const env = {
    ...baseEnv(),
    MEMORY_CORE_CONFIG_DIR: join(dir, 'core-config'),
    PROXY_CONFIG_DIR: join(dir, 'proxy-config'),
    ...settings,
  };
  const envFile = join(dir, '.env');
  writeFileSync(
    envFile,
    Object.entries(env)
      .map(([key, value]) => key + "='" + String(value).replaceAll("'", "'\\''") + "'")
      .join('\n'),
  );
  const result = spawnSync('bash', [join(launchers, launcher)], {
    encoding: 'utf8',
    env: { PATH: dir + ':' + process.env.PATH, ENV_FILE: envFile, CAPTURE_PATH: capturePath },
  });
  assert.equal(result.status, 42, result.stdout + result.stderr);
  return { dir, capture: readFileSync(capturePath, 'utf8') };
}

test('helpers resolve curl from PATH and disable MSYS path conversion for docker', (t) => {
  const dir = makeDir(t);
  writeStub(dir, 'docker', '#!/usr/bin/env bash\nexit 0\n');
  writeStub(dir, 'curl', '#!/usr/bin/env bash\nexit 0\n');
  for (const [name, contents] of Object.entries(windowsStubs)) writeStub(dir, name, contents);
  const result = spawnSync(
    'bash',
    [
      '-c',
      'source "$1"; printf "CURL=%s\\n" "$CURL"; host_path /c/Users/me/config.yaml; ' +
        'no_pathconv env | grep -E "^(MSYS_NO_PATHCONV|MSYS2_ARG_CONV_EXCL)="',
      'bash',
      lib,
    ],
    {
      encoding: 'utf8',
      env: { PATH: dir + ':' + process.env.PATH },
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp('^CURL=' + join(dir, 'curl').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'm'));
  assert.match(result.stdout, /^C:\\Users\\me\\config\.yaml$/m);
  assert.match(result.stdout, /^MSYS_NO_PATHCONV=1$/m);
  assert.match(result.stdout, /^MSYS2_ARG_CONV_EXCL=\*$/m);
});

test('core and proxy pass container paths and Windows bind sources to docker', (t) => {
  const core = launch(t, 'start-memory-core.sh');
  assert.match(core.capture, /^MSYS_NO_PATHCONV=1$/m);
  assert.match(core.capture, /^MSYS2_ARG_CONV_EXCL=\*$/m);
  assert.match(core.capture, /^core:\/data\/tdai-memory$/m);
  assert.match(core.capture, /^TDAI_DATA_DIR=\/data\/tdai-memory$/m);
  assert.ok(core.capture.includes('C:\\'), core.capture);
  assert.ok(core.capture.includes('\\core-config\\tdai-gateway.yaml:/data/config/tdai-gateway.yaml:ro'), core.capture);

  const proxy = launch(t, 'start-proxy.sh');
  assert.match(proxy.capture, /^MSYS_NO_PATHCONV=1$/m);
  assert.ok(proxy.capture.includes('\\proxy-config\\config.yaml:/data/config.yaml:ro'), proxy.capture);
});

test('hub ignores Windows ipconfig help text and picks the default-route IPv4', (t) => {
  const hub = launch(t, 'start-memory-hub.sh');
  assert.match(hub.capture, /^REMOTE_INSTANCE_PROXY_URL=http:\/\/10\.0\.0\.9:8096$/m);
});
