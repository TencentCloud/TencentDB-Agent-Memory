#!/usr/bin/env bash
# Regression tests for dsh v0.2+ support in agents/setup-proxy.sh
# and agents/skills/setup-proxy/setup-proxy.sh.
#
# Runs completely offline inside isolated temporary $HOME directories.
# Usage: bash agents/tests/setup-proxy-dsh.test.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPTS=(
  "${REPO_ROOT}/agents/setup-proxy.sh"
  "${REPO_ROOT}/agents/skills/setup-proxy/setup-proxy.sh"
)

PASS=0
FAIL=0
SKIP=0

pass() { echo "  PASS: $*"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL: $*" >&2; FAIL=$((FAIL + 1)); }
skip() { echo "  SKIPPED: $*"; SKIP=$((SKIP + 1)); }

assert_file_exists() {
  if [[ -f "$1" ]]; then pass "file exists: $2"; else fail "missing file: $2 ($1)"; fi
}

assert_file_absent() {
  if [[ ! -f "$1" ]]; then pass "file absent: $2"; else fail "unexpected file exists: $2 ($1)"; fi
}

assert_contains() {
  if grep -Fq "$2" "$1"; then pass "$3"; else fail "$3 (expected '$2' in $1)"; fi
}

assert_not_contains() {
  if ! grep -Fq "$2" "$1"; then pass "$3"; else fail "$3 (unexpected '$2' in $1)"; fi
}

assert_equals_file() {
  if diff -u "$1" "$2" >/dev/null 2>&1; then
    pass "$3"
  else
    fail "$3 (file content changed unexpectedly)"
  fi
}

# Prepare a temporary stub bin dir if jq is missing (dsh path does not invoke jq, only check_jq)
STUB_DIR="$(mktemp -d)"
trap 'rm -rf "$STUB_DIR"' EXIT
if ! command -v jq >/dev/null 2>&1; then
  cat > "${STUB_DIR}/jq" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x "${STUB_DIR}/jq"
fi

# Convert MSYS/Git-Bash paths (/d/...) for Windows node; pass through on Linux/macOS
to_node_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s' "$1"
  fi
}

# Detect a real YAML parser for semantic assertions (js-yaml via node, or python3 PyYAML).
# Never silently skip: emit explicit SKIPPED if no parser is available.
YAML_PARSER="none"
JS_YAML_PATH=""
if command -v node >/dev/null 2>&1 && [[ -d "${REPO_ROOT}/MemoryProxy/node_modules/js-yaml" ]]; then
  YAML_PARSER="node-js-yaml"
  JS_YAML_PATH="$(to_node_path "${REPO_ROOT}/MemoryProxy/node_modules/js-yaml")"
elif command -v node >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' >/dev/null 2>&1; then
  YAML_PARSER="python-yaml"
fi

# Parse YAML file to JSON using available parser so assertions verify real parsed semantics.
yaml_to_json() {
  local file="$1"
  case "$YAML_PARSER" in
    node-js-yaml)
      node -e '
        const fs = require("fs");
        const yaml = require(process.argv[1]);
        const data = yaml.load(fs.readFileSync(process.argv[2], "utf8"));
        process.stdout.write(JSON.stringify(data));
      ' "$JS_YAML_PATH" "$(to_node_path "$file")"
      ;;
    python-yaml)
      python3 -c '
import json, sys, yaml
class StrictLoader(yaml.SafeLoader): pass
def no_dups(loader, node, deep=False):
    m = {}
    for kn, vn in node.value:
        k = loader.construct_object(kn, deep=deep)
        if k in m: raise ValueError("duplicate key")
        m[k] = loader.construct_object(vn, deep=deep)
    return m
StrictLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, no_dups)
with open(sys.argv[1], "r", encoding="utf-8") as f:
    print(json.dumps(yaml.load(f, Loader=StrictLoader)))
' "$file"
      ;;
    *)
      return 2
      ;;
  esac
}

# Semantic validation for cordis.patch.yml:
#   assert_patch_semantics <file> <expected_url> <expected_model> <expected_plugin_ids_csv> <label>
assert_patch_semantics() {
  local file="$1" exp_url="$2" exp_model="$3" exp_ids="$4" label="$5"
  if [[ "$YAML_PARSER" == "none" ]]; then
    skip "YAML semantic check ($label): no js-yaml/PyYAML available"
    return 0
  fi
  local json
  if ! json="$(yaml_to_json "$file" 2>/dev/null)"; then
    fail "invalid YAML ($label)"
    return 0
  fi
  if EXP_URL="$exp_url" EXP_MODEL="$exp_model" EXP_IDS="$exp_ids" DOC_JSON="$json" node -e '
    const doc = JSON.parse(process.env.DOC_JSON);
    if (!Array.isArray(doc)) process.exit(10);
    const llmItems = doc.filter((x) => x && x.id === "llm-deepseek");
    const defItems = doc.filter((x) => x && x.id === "agent-default-model");
    if (llmItems.length !== 1 || defItems.length !== 1) process.exit(11);
    const llm = llmItems[0], def = defItems[0];
    if (llm.name !== "@deepseek-ai/dsh-llm-deepseek-api-key") process.exit(12);
    if (llm.config?.apiKeyEnv !== "PROXY_USER_KEY") process.exit(13);
    if (llm.config?.baseURL !== process.env.EXP_URL) process.exit(14);
    if (llm.config?.models?.[0]?.id !== process.env.EXP_MODEL) process.exit(15);
    if (def.name !== "@deepseek-ai/dsh-agent-default-model") process.exit(16);
    if (def.config?.provider !== "deepseek-official") process.exit(17);
    if (def.config?.model !== process.env.EXP_MODEL) process.exit(18);
    const expectedIds = process.env.EXP_IDS.split(",").filter(Boolean);
    for (const id of expectedIds) {
      if (!doc.some((x) => x && x.id === id)) process.exit(19);
    }
  ' 2>/dev/null; then
    pass "semantic YAML valid: $label"
  else
    fail "semantic YAML mismatch: $label"
  fi
}

# Semantic validation for .credentials.yaml:
#   assert_creds_semantics <file> <expected_proxy_key> <extra_kv_pair_or_empty> <label>
assert_creds_semantics() {
  local file="$1" exp_key="$2" extra_kv="$3" label="$4"
  if [[ "$YAML_PARSER" == "none" ]]; then
    skip "YAML semantic check ($label): no js-yaml/PyYAML available"
    return 0
  fi
  local json
  if ! json="$(yaml_to_json "$file" 2>/dev/null)"; then
    fail "invalid YAML ($label)"
    return 0
  fi
  if EXP_KEY="$exp_key" EXTRA_KV="$extra_kv" DOC_JSON="$json" node -e '
    const doc = JSON.parse(process.env.DOC_JSON);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) process.exit(10);
    if (doc.version !== 1) process.exit(11);
    if (!doc.refs || typeof doc.refs !== "object" || Array.isArray(doc.refs)) process.exit(12);
    if (doc.refs.PROXY_USER_KEY !== process.env.EXP_KEY) process.exit(13);
    if (process.env.EXTRA_KV) {
      const idx = process.env.EXTRA_KV.indexOf("=");
      const k = process.env.EXTRA_KV.slice(0, idx);
      const v = process.env.EXTRA_KV.slice(idx + 1);
      if (doc.refs[k] !== v) process.exit(14);
    }
  ' 2>/dev/null; then
    pass "semantic YAML valid: $label"
  else
    fail "semantic YAML mismatch: $label"
  fi
}

echo "YAML parser detected: ${YAML_PARSER}"

for SCRIPT in "${SCRIPTS[@]}"; do
  REL_SCRIPT="${SCRIPT#"${REPO_ROOT}/"}"
  echo ""
  echo "=== Testing ${REL_SCRIPT} ==="

  # 1) Syntax check
  if bash -n "$SCRIPT"; then
    pass "bash -n syntax check"
  else
    fail "bash -n syntax check"
    continue
  fi

  # 2) Fresh v0.2 install (default path → ~/.dsh/profiles/web/cordis.patch.yml + ~/.dsh/.credentials.yaml)
  TMP_HOME="$(mktemp -d)"
  OUT_LOG="${TMP_HOME}/out.log"
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-fresh-12345" \
    --model "deepseek-v4-pro" > "$OUT_LOG"

  PATCH_WEB="${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"

  assert_file_exists "$PATCH_WEB" "profiles/web/cordis.patch.yml created"
  assert_file_exists "$CREDS" ".dsh/.credentials.yaml created at dsh root"
  assert_file_absent "${TMP_HOME}/.dsh/profiles/web/.credentials.yaml" "no credentials inside profiles/web"
  assert_file_absent "${TMP_HOME}/.dsh/settings.yaml" "legacy settings.yaml not created"
  assert_contains "$OUT_LOG" "共享" "warns about shared .credentials.yaml across profiles"
  assert_patch_semantics "$PATCH_WEB" "http://127.0.0.1:8096/dsh/default" "deepseek-v4-pro" "llm-deepseek,agent-default-model" "fresh web patch"
  assert_creds_semantics "$CREDS" "sk-mem-fresh-12345" "" "fresh creds"
  rm -rf "$TMP_HOME"

  # 3) Desktop profile merge + preserve unrelated entries + 4-space indent refs + double-quote/backslash key
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/desktop"
  PATCH_DESK="${TMP_HOME}/.dsh/profiles/desktop/cordis.patch.yml"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"

  cat > "$PATCH_DESK" <<'EOF'
# Existing desktop profile comments
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-account
    model: deepseek-flash
- id: ui-settings-account
  name: "@deepseek-ai/dsh-client-ui-settings-account"
  config:
    version: 1
    step: done
- id: llm-pi-ai
  config:
    providers:
      other-provider:
        baseURL: https://api.deepseek.com/v1
        models:
        - name: DeepSeek Flash
          id: deepseek-flash
EOF

  # 4-space indented refs: (P1-03)
  printf 'version: 1\nrefs:\n    OTHER_KEY: keep-4-space\n' > "$CREDS"

  # Credential containing double quote, backslash, dollar sign, tab, and C0 control char (0x1b)
  SPECIAL_KEY=$'sk-mem-"quoted"\\$HOME\t\033end'

  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "mem-team1" \
    --user-key "$SPECIAL_KEY" \
    --model "deepseek-v4-pro" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null

  assert_not_contains "$PATCH_DESK" "provider: deepseek-account" "replaces old agent-default-model"
  assert_patch_semantics "$PATCH_DESK" "http://127.0.0.1:8096/dsh/mem-team1" "deepseek-v4-pro" "ui-settings-account,llm-pi-ai,llm-deepseek,agent-default-model" "merged desktop patch"
  assert_creds_semantics "$CREDS" "$SPECIAL_KEY" "OTHER_KEY=keep-4-space" "4-space refs + quoted/backslash key"

  # Re-run updating quoted key to verify idempotency and 4-space replacement
  SPECIAL_KEY_2='sk-mem-"updated"\\next'
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "mem-team1" \
    --user-key "$SPECIAL_KEY_2" \
    --model "deepseek-v4-chat" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null

  assert_patch_semantics "$PATCH_DESK" "http://127.0.0.1:8096/dsh/mem-team1" "deepseek-v4-chat" "ui-settings-account,llm-pi-ai,llm-deepseek,agent-default-model" "idempotent desktop patch"
  assert_creds_semantics "$CREDS" "$SPECIAL_KEY_2" "OTHER_KEY=keep-4-space" "idempotent 4-space refs update"
  rm -rf "$TMP_HOME"

  # 4) P1-01 Fail-closed: flow-style inline refs: {OTHER_KEY: keep} must NOT lose credentials
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  PATCH_WEB="${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"
  ORIG_CREDS="${TMP_HOME}/orig-creds.yaml"
  printf 'version: 1\nrefs: {OTHER_KEY: keep}\n' > "$CREDS"
  cp "$CREDS" "$ORIG_CREDS"

  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-fail-closed" \
    --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "flow-style refs: {OTHER_KEY: keep} should fail closed (exited 0)"
  else
    pass "flow-style refs: {OTHER_KEY: keep} fails closed (non-zero)"
  fi
  assert_equals_file "$ORIG_CREDS" "$CREDS" "original .credentials.yaml preserved byte-for-byte"
  assert_file_absent "$PATCH_WEB" "cordis.patch.yml not written when credentials fail closed"
  rm -rf "$TMP_HOME"

  # 5) P1-03 Fail-closed: flow-style non-empty array in cordis.patch.yml must NOT be corrupted
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  PATCH_WEB="${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"
  ORIG_PATCH="${TMP_HOME}/orig-patch.yml"
  printf '[{id: ui-settings, config: {enabled: true}}]\n' > "$PATCH_WEB"
  cp "$PATCH_WEB" "$ORIG_PATCH"

  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-fail-closed" \
    --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "flow-style array cordis.patch.yml should fail closed (exited 0)"
  else
    pass "flow-style array cordis.patch.yml fails closed (non-zero)"
  fi
  assert_equals_file "$ORIG_PATCH" "$PATCH_WEB" "original cordis.patch.yml preserved byte-for-byte"
  assert_file_absent "$CREDS" ".credentials.yaml not written when patch fails closed"
  rm -rf "$TMP_HOME"

  # 6) Empty YAML array [] and empty refs: {} + legacy v0.1 flat credentials migration
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  PATCH_WEB="${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"
  printf '[]\n' > "$PATCH_WEB"
  printf 'version: 1\nrefs: {}\n' > "$CREDS"

  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-empty-1" \
    --model "deepseek-v4-pro" >/dev/null

  assert_patch_semantics "$PATCH_WEB" "http://127.0.0.1:8096/dsh/default" "deepseek-v4-pro" "llm-deepseek,agent-default-model" "patch from []"
  assert_creds_semantics "$CREDS" "sk-mem-empty-1" "" "creds from refs: {}"

  printf 'PROXY_USER_KEY: old-flat-key\nLEGACY_OTHER: keep-me\n' > "$CREDS"
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-migrated" \
    --model "deepseek-v4-pro" >/dev/null

  assert_creds_semantics "$CREDS" "sk-mem-migrated" "LEGACY_OTHER=keep-me" "migrated legacy flat creds"
  rm -rf "$TMP_HOME"

  # 7) P1-02 + P1-04 + P2-2: Web is [] (or another provider with /dsh/ URL), Desktop has real llm-deepseek
  #    AND agent-default-model has model BEFORE provider → must NOT exit 1, must pick Desktop llm-deepseek,
  #    must default write target to Desktop profile!
  TMP_HOME="$(mktemp -d)"
  MOCK_BIN="$(mktemp -d)"
  PROBE_LOG="${TMP_HOME}/curl.log"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web" "${TMP_HOME}/.dsh/profiles/desktop"
  printf '[]\n' > "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  cat > "${TMP_HOME}/.dsh/profiles/desktop/cordis.patch.yml" <<'EOF'
- id: llm-pi-ai
  config:
    providers:
      decoy:
        baseURL: http://decoy.invalid:9999/dsh/wrong-space
        model: decoy-model
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    model: "deepseek-v4-real"
    provider: deepseek-official
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    apiKeyEnv: PROXY_USER_KEY
    baseURL: http://127.0.0.1:8096/dsh/mem-desk-real
    models:
      - id: "deepseek-v4-real"
EOF
  cat > "${TMP_HOME}/.dsh/.credentials.yaml" <<'EOF'
version: 1
refs:
  PROXY_USER_KEY: "sk-mem-desk-scan"
EOF
  cat > "${MOCK_BIN}/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${PROBE_LOG}"
printf '200'
EOF
  chmod +x "${MOCK_BIN}/curl"

  # Interactive answers: use scanned (y), keep model (enter), use default path (y -> desktop!), skip import (n)
  printf 'y\n\ny\nn\n' | HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" \
    bash "$SCRIPT" --agent dsh >/dev/null

  assert_contains "$PROBE_LOG" "http://127.0.0.1:8096/dsh/mem-desk-real/v1/messages" "skips web [] + decoy llm-pi-ai and probes real llm-deepseek URL"
  assert_contains "$PROBE_LOG" "anthropic-version: 2023-06-01" "sends anthropic-version header"
  assert_contains "$PROBE_LOG" '"model":"deepseek-v4-real"' "extracts model even when placed before provider"
  assert_contains "$PROBE_LOG" "Authorization: Bearer sk-mem-desk-scan" "extracts PROXY_USER_KEY from refs"
  # Verify Desktop profile was updated (P2-2) and Web [] was NOT overwritten
  assert_patch_semantics "${TMP_HOME}/.dsh/profiles/desktop/cordis.patch.yml" "http://127.0.0.1:8096/dsh/mem-desk-real" "deepseek-v4-real" "llm-pi-ai,llm-deepseek,agent-default-model" "defaults write back to scanned desktop profile"
  assert_contains "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml" "[]" "web profile untouched when desktop profile scanned"
  rm -rf "$TMP_HOME" "$MOCK_BIN"

  # 8) P1-02 + P2-1: Web uses another non-dsh provider + Desktop has dsh config but creds has refs: {} (missing key)
  #    → must NOT exit 1, must prompt for missing User Key instead of writing empty PROXY_USER_KEY!
  TMP_HOME="$(mktemp -d)"
  MOCK_BIN="$(mktemp -d)"
  PROBE_LOG="${TMP_HOME}/curl.log"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web" "${TMP_HOME}/.dsh/profiles/desktop"
  cat > "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml" <<'EOF'
- id: llm-pi-ai
  config:
    providers:
      other:
        baseURL: https://api.deepseek.com/v1
EOF
  cat > "${TMP_HOME}/.dsh/profiles/desktop/cordis.patch.yml" <<'EOF'
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    apiKeyEnv: PROXY_USER_KEY
    baseURL: http://127.0.0.1:8096/dsh/mem-nokey
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-official
    model: deepseek-v4-pro
EOF
  printf 'version: 1\nrefs: {}\n' > "${TMP_HOME}/.dsh/.credentials.yaml"
  cat > "${MOCK_BIN}/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${PROBE_LOG}"
printf '200'
EOF
  chmod +x "${MOCK_BIN}/curl"

  # Interactive answers: use scanned (y), enter missing key ("sk-mem-prompted"), keep model (enter), default path (y), skip import (n)
  printf 'y\nsk-mem-prompted\n\ny\nn\n' | HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" \
    bash "$SCRIPT" --agent dsh >/dev/null

  assert_contains "$PROBE_LOG" "Authorization: Bearer sk-mem-prompted" "prompts and probes with newly entered key when refs: {}"
  assert_creds_semantics "${TMP_HOME}/.dsh/.credentials.yaml" "sk-mem-prompted" "" "writes non-empty prompted key (never blank)"
  rm -rf "$TMP_HOME" "$MOCK_BIN"

  # 9) Real dsh 0.2.1-rc.5 Desktop .credentials.yaml with `records:` section:
  #    (a) records + no refs yet, (b) records + empty refs: {}, (c) records + existing block refs
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/desktop"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"

  # (a) version: 1 + records (no refs section yet)
  cat > "$CREDS" <<'EOF'
version: 1
records:
  client-connection/browser-session:
    kind: session
    payload:
      version: 1
      secret: keep-session-secret
  deepseek-account-platform/device:
    kind: device
    payload:
      id: dev-123
EOF
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-rec-a" \
    --model "deepseek-v4-pro" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null
  assert_contains "$CREDS" "secret: keep-session-secret" "records preserved when refs absent"
  assert_contains "$CREDS" "id: dev-123" "device record preserved when refs absent"
  assert_creds_semantics "$CREDS" "sk-mem-rec-a" "" "records + appended refs"

  # (b) version: 1 + records + refs: {}
  cat > "$CREDS" <<'EOF'
version: 1
records:
  deepseek-account-platform/device:
    kind: device
    payload:
      id: dev-456
refs: {}
EOF
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-rec-b" \
    --model "deepseek-v4-pro" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null
  assert_contains "$CREDS" "id: dev-456" "records preserved when refs: {}"
  assert_creds_semantics "$CREDS" "sk-mem-rec-b" "" "records + expanded refs: {}"

  # (c) version: 1 + records + existing block refs
  cat > "$CREDS" <<'EOF'
version: 1
records:
  deepseek-account-platform/device:
    kind: device
    payload:
      id: dev-789
refs:
  CC_SWITCH_KEY: keep-cc-switch
EOF
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-rec-c" \
    --model "deepseek-v4-pro" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null
  assert_contains "$CREDS" "id: dev-789" "records preserved when block refs present"
  assert_creds_semantics "$CREDS" "sk-mem-rec-c" "CC_SWITCH_KEY=keep-cc-switch" "records + merged block refs"

  # (d) bare refs: {} without version: 1 → adds version: 1 cleanly
  printf 'refs: {}\n' > "$CREDS"
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-rec-d" \
    --model "deepseek-v4-pro" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null
  assert_creds_semantics "$CREDS" "sk-mem-rec-d" "" "bare refs: {} gets version: 1"

  # (e) block-scalar PROXY_USER_KEY: | and |- fail closed without leaving orphaned lines
  for _bs in "|" "|-"; do
    cat > "$CREDS" <<EOF
version: 1
refs:
  PROXY_USER_KEY: ${_bs}
    multiline-old-key
  OTHER_KEY: keep
EOF
    ORIG_CREDS="${TMP_HOME}/orig-block-scalar.yaml"
    cp "$CREDS" "$ORIG_CREDS"
    if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
      --non-interactive \
      --agent dsh \
      --proxy-host "http://127.0.0.1:8096" \
      --instance-id "default" \
      --user-key "sk-mem-rec-e" \
      --model "deepseek-v4-pro" \
      --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null 2>&1; then
      fail "block-scalar PROXY_USER_KEY: ${_bs} should fail closed"
    else
      pass "block-scalar PROXY_USER_KEY: ${_bs} fails closed (non-zero)"
    fi
    assert_equals_file "$ORIG_CREDS" "$CREDS" "block-scalar (${_bs}) .credentials.yaml preserved byte-for-byte"
  done
  rm -rf "$TMP_HOME"

  # 10) Round 2 P1-01: inline records: {} and records: {dev: {kind: device}} stay top-level (never migrated into refs:)
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/desktop"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"

  printf 'version: 1\nrecords: {}\n' > "$CREDS"
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-r2-rec-empty" \
    --model "deepseek-v4-pro" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null
  assert_creds_semantics "$CREDS" "sk-mem-r2-rec-empty" "" "records: {} keeps valid refs"
  if [[ "$YAML_PARSER" != "none" ]]; then
    if DOC_JSON="$(yaml_to_json "$CREDS")" node -e '
      const d = JSON.parse(process.env.DOC_JSON);
      if (!d.records || typeof d.records !== "object" || Object.keys(d.records).length !== 0) process.exit(1);
      if ("records" in d.refs) process.exit(2);
    '; then
      pass "records: {} stays top-level (not nested under refs)"
    else
      fail "records: {} was corrupted or moved under refs"
    fi
  fi

  printf 'version: 1\nrecords: {dev: {kind: device}}\n' > "$CREDS"
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-r2-rec-inline" \
    --model "deepseek-v4-pro" \
    --config-path "~/.dsh/profiles/desktop/cordis.patch.yml" >/dev/null
  assert_creds_semantics "$CREDS" "sk-mem-r2-rec-inline" "" "inline records keeps valid refs"
  if [[ "$YAML_PARSER" != "none" ]]; then
    if DOC_JSON="$(yaml_to_json "$CREDS")" node -e '
      const d = JSON.parse(process.env.DOC_JSON);
      if (d.records?.dev?.kind !== "device") process.exit(1);
      if ("records" in d.refs) process.exit(2);
    '; then
      pass "inline records stays top-level (not nested under refs)"
    else
      fail "inline records was corrupted or moved under refs"
    fi
  fi
  rm -rf "$TMP_HOME"

  # 11) Round 2 P1-02: quoted key names ("PROXY_USER_KEY" / 'PROXY_USER_KEY') must NOT create duplicate YAML keys,
  #     and quoted top-level "refs": must fail closed without creating duplicate refs
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"

  printf 'version: 1\nrefs:\n  "PROXY_USER_KEY": "fake-old-dq"\n  OTHER_KEY: keep\n' > "$CREDS"
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-r2-dq" \
    --model "deepseek-v4-pro" >/dev/null
  assert_creds_semantics "$CREDS" "sk-mem-r2-dq" "OTHER_KEY=keep" "replaces double-quoted PROXY_USER_KEY without duplicate key"

  printf "version: 1\nrefs:\n  'PROXY_USER_KEY': 'fake-old-sq'\n  OTHER_KEY: keep\n" > "$CREDS"
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-r2-sq" \
    --model "deepseek-v4-pro" >/dev/null
  assert_creds_semantics "$CREDS" "sk-mem-r2-sq" "OTHER_KEY=keep" "replaces single-quoted PROXY_USER_KEY without duplicate key"

  printf 'version: 1\n"refs":\n  OTHER_KEY: keep\n' > "$CREDS"
  ORIG_CREDS="${TMP_HOME}/orig-quoted-refs.yaml"
  cp "$CREDS" "$ORIG_CREDS"
  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-r2-qrefs" \
    --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail 'quoted top-level "refs": should fail closed'
  else
    pass 'quoted top-level "refs": fails closed (non-zero)'
  fi
  assert_equals_file "$ORIG_CREDS" "$CREDS" 'quoted top-level "refs": preserved byte-for-byte'
  rm -rf "$TMP_HOME"

  # 12) Round 2 P2-01: Dual-file rollback when committing .credentials.yaml fails
  TMP_HOME="$(mktemp -d)"
  MOCK_BIN="$(mktemp -d)"
  REAL_MV="$(command -v mv)"
  cat > "${MOCK_BIN}/mv" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
  case "\$arg" in
    *.credentials.yaml) exit 1 ;;
  esac
done
exec "${REAL_MV}" "\$@"
EOF
  chmod +x "${MOCK_BIN}/mv"

  # (a) Existing cordis.patch.yml must be rolled back byte-for-byte
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  PATCH_WEB="${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"
  ORIG_PATCH="${TMP_HOME}/orig-rollback-patch.yml"
  ORIG_CREDS="${TMP_HOME}/orig-rollback-creds.yaml"
  printf -- '- id: ui-settings\n  config:\n    keep: true\n' > "$PATCH_WEB"
  printf 'version: 1\nrefs:\n  PROXY_USER_KEY: "old-before-fail"\n' > "$CREDS"
  cp "$PATCH_WEB" "$ORIG_PATCH"
  cp "$CREDS" "$ORIG_CREDS"

  if HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-r2-rollback" \
    --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "second mv failure should exit non-zero"
  else
    pass "second mv failure exits non-zero"
  fi
  assert_equals_file "$ORIG_PATCH" "$PATCH_WEB" "cordis.patch.yml rolled back byte-for-byte after credentials commit failure"
  assert_equals_file "$ORIG_CREDS" "$CREDS" ".credentials.yaml untouched after commit failure"

  # (b) Fresh install (no prior cordis.patch.yml) removes newly written patch on credentials commit failure
  rm -f "$PATCH_WEB" "$PATCH_WEB".bak.*
  if HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive \
    --agent dsh \
    --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" \
    --user-key "sk-mem-r2-rollback-fresh" \
    --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "fresh install second mv failure should exit non-zero"
  else
    pass "fresh install second mv failure exits non-zero"
  fi
  assert_file_absent "$PATCH_WEB" "fresh cordis.patch.yml removed on rollback"
  rm -rf "$TMP_HOME" "$MOCK_BIN"

  # 13) Round 2 P2-02: Trailing inline # comments after quoted credentials
  TMP_HOME="$(mktemp -d)"
  MOCK_BIN="$(mktemp -d)"
  PROBE_LOG="${TMP_HOME}/curl.log"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  cat > "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml" <<'EOF'
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    apiKeyEnv: PROXY_USER_KEY
    baseURL: "http://127.0.0.1:8096/dsh/mem-comment" # inline url comment
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-official
    model: "deepseek-v4-pro" # inline model comment
EOF
  cat > "${TMP_HOME}/.dsh/.credentials.yaml" <<'EOF'
version: 1
refs:
  PROXY_USER_KEY: "demo-token" # local proxy
EOF
  cat > "${MOCK_BIN}/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${PROBE_LOG}"
printf '200'
EOF
  chmod +x "${MOCK_BIN}/curl"

  printf 'y\n\ny\nn\n' | HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" \
    bash "$SCRIPT" --agent dsh >/dev/null

  assert_contains "$PROBE_LOG" "http://127.0.0.1:8096/dsh/mem-comment/v1/messages" "strips inline comment after double-quoted baseURL"
  assert_contains "$PROBE_LOG" "Authorization: Bearer demo-token" "strips inline comment after double-quoted credential"
  assert_creds_semantics "${TMP_HOME}/.dsh/.credentials.yaml" "demo-token" "" "rewrites exact credential without comment or stray quotes"

  # Also verify single-quoted credential with escaped quote and inline comment
  cat > "${TMP_HOME}/.dsh/.credentials.yaml" <<'EOF'
version: 1
refs:
  PROXY_USER_KEY: 'demo''s-key' # single quoted comment
EOF
  printf 'y\n\ny\nn\n' | HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" \
    bash "$SCRIPT" --agent dsh >/dev/null
  assert_contains "$PROBE_LOG" "Authorization: Bearer demo's-key" "handles single-quoted credential with '' escape and inline comment"
  assert_creds_semantics "${TMP_HOME}/.dsh/.credentials.yaml" "demo's-key" "" "rewrites exact single-quoted credential"
  rm -rf "$TMP_HOME" "$MOCK_BIN"

  # 14) Round 2 P2-03: Field ordering in cordis.patch.yml (config BEFORE id, nested id: llm-deepseek, nested extra.baseURL)
  TMP_HOME="$(mktemp -d)"
  MOCK_BIN="$(mktemp -d)"
  PROBE_LOG="${TMP_HOME}/curl.log"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  PATCH_WEB="${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  cat > "$PATCH_WEB" <<'EOF'
- config:
    models:
      - id: llm-deepseek
  id: custom-plugin
- name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    apiKeyEnv: PROXY_USER_KEY
    baseURL: http://127.0.0.1:8096/dsh/mem-order
    extra:
      baseURL: http://decoy.invalid:9999/dsh/nested-wrong
  id: llm-deepseek
- config:
    model: deepseek-v4-order
    provider: deepseek-official
  id: agent-default-model
EOF
  cat > "${TMP_HOME}/.dsh/.credentials.yaml" <<'EOF'
version: 1
refs:
  PROXY_USER_KEY: "sk-mem-order"
EOF
  cat > "${MOCK_BIN}/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${PROBE_LOG}"
printf '200'
EOF
  chmod +x "${MOCK_BIN}/curl"

  printf 'y\n\ny\nn\n' | HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" \
    bash "$SCRIPT" --agent dsh >/dev/null

  assert_contains "$PROBE_LOG" "http://127.0.0.1:8096/dsh/mem-order/v1/messages" "scans llm-deepseek even when config precedes id (and ignores nested extra.baseURL)"
  assert_contains "$PROBE_LOG" '"model":"deepseek-v4-order"' "scans agent-default-model even when config precedes id"
  assert_patch_semantics "$PATCH_WEB" "http://127.0.0.1:8096/dsh/mem-order" "deepseek-v4-order" "custom-plugin,llm-deepseek,agent-default-model" "preserves custom-plugin with nested id and avoids duplicate llm-deepseek/agent-default-model"
  rm -rf "$TMP_HOME" "$MOCK_BIN"

  # 15) Round 3 fail-closed edge cases:
  #     (a) multi-document --- in cordis.patch.yml
  #     (b) flow-style sequence item `- {id: llm-deepseek, ...}` in cordis.patch.yml
  #     (c) unknown credential schema version: 2
  #     (d) multiline quoted PROXY_USER_KEY inside refs:
  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web"
  PATCH_WEB="${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  CREDS="${TMP_HOME}/.dsh/.credentials.yaml"

  # (a) multi-doc ---
  printf -- '- id: ui-settings\n  config:\n    a: 1\n---\n- id: other\n' > "$PATCH_WEB"
  ORIG_PATCH="${TMP_HOME}/orig-multidoc.yml"
  cp "$PATCH_WEB" "$ORIG_PATCH"
  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive --agent dsh --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" --user-key "sk-r3-a" --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "multi-doc --- cordis.patch.yml should fail closed"
  else
    pass "multi-doc --- cordis.patch.yml fails closed (non-zero)"
  fi
  assert_equals_file "$ORIG_PATCH" "$PATCH_WEB" "multi-doc cordis.patch.yml preserved byte-for-byte"

  # (b) flow-style sequence item `- {id: llm-deepseek}`
  printf -- '- {id: llm-deepseek, config: {baseURL: "http://127.0.0.1:8096/dsh/old"}}\n' > "$PATCH_WEB"
  ORIG_PATCH="${TMP_HOME}/orig-flow-item.yml"
  cp "$PATCH_WEB" "$ORIG_PATCH"
  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive --agent dsh --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" --user-key "sk-r3-b" --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "flow-style sequence item cordis.patch.yml should fail closed"
  else
    pass "flow-style sequence item cordis.patch.yml fails closed (non-zero)"
  fi
  assert_equals_file "$ORIG_PATCH" "$PATCH_WEB" "flow-style sequence item preserved byte-for-byte"

  # (c) unknown version: 2
  rm -f "$PATCH_WEB"
  printf 'version: 2\nrefs:\n  PROXY_USER_KEY: "old-v2"\n' > "$CREDS"
  ORIG_CREDS="${TMP_HOME}/orig-v2.yaml"
  cp "$CREDS" "$ORIG_CREDS"
  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive --agent dsh --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" --user-key "sk-r3-c" --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "unknown credentials version: 2 should fail closed"
  else
    pass "unknown credentials version: 2 fails closed (non-zero)"
  fi
  assert_equals_file "$ORIG_CREDS" "$CREDS" "version: 2 .credentials.yaml preserved byte-for-byte"

  # (d) multiline quoted PROXY_USER_KEY inside refs:
  printf 'version: 1\nrefs:\n  PROXY_USER_KEY: "line1\n  line2"\n  OTHER_KEY: keep\n' > "$CREDS"
  ORIG_CREDS="${TMP_HOME}/orig-multiline.yaml"
  cp "$CREDS" "$ORIG_CREDS"
  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive --agent dsh --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" --user-key "sk-r3-d" --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "multiline quoted PROXY_USER_KEY should fail closed"
  else
    pass "multiline quoted PROXY_USER_KEY fails closed (non-zero)"
  fi
  assert_equals_file "$ORIG_CREDS" "$CREDS" "multiline .credentials.yaml preserved byte-for-byte"
  rm -rf "$TMP_HOME"

  # 16) Legacy v0.1 ~/.dsh/settings.yaml + flat .credentials.yaml interactive scan & upgrade to v0.2+
  TMP_HOME="$(mktemp -d)"
  MOCK_BIN="$(mktemp -d)"
  PROBE_LOG="${TMP_HOME}/curl.log"
  mkdir -p "${TMP_HOME}/.dsh"
  cat > "${TMP_HOME}/.dsh/settings.yaml" <<'EOF'
llm-deepseek:
  apiKeyEnv: PROXY_USER_KEY
  baseURL: http://127.0.0.1:8096/dsh/mem-v1
  model: deepseek-v4-pro
EOF
  printf 'PROXY_USER_KEY: sk-mem-v1-legacy\nLEGACY_KEEP: yes\n' > "${TMP_HOME}/.dsh/.credentials.yaml"
  cat > "${MOCK_BIN}/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${PROBE_LOG}"
printf '200'
EOF
  chmod +x "${MOCK_BIN}/curl"

  printf 'y\n\ny\nn\n' | HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" \
    bash "$SCRIPT" --agent dsh >/dev/null

  assert_contains "$PROBE_LOG" "http://127.0.0.1:8096/dsh/mem-v1/v1/messages" "legacy settings.yaml scan upgrades probe to v0.2+ /v1/messages"
  assert_contains "$PROBE_LOG" "Authorization: Bearer sk-mem-v1-legacy" "legacy flat credentials scanned"
  assert_patch_semantics "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml" "http://127.0.0.1:8096/dsh/mem-v1" "deepseek-v4-pro" "llm-deepseek,agent-default-model" "legacy scan writes new v0.2+ profiles/web/cordis.patch.yml"
  assert_creds_semantics "${TMP_HOME}/.dsh/.credentials.yaml" "sk-mem-v1-legacy" "LEGACY_KEEP=yes" "legacy flat credentials migrated to v0.2+ refs"
  rm -rf "$TMP_HOME" "$MOCK_BIN"

  # 17) Round 3 P2-01 + P2-02:
  #     (a) Special-character credential write -> interactive scan -> rewrite preserves exact value
  #     (b) Directory at .credentials.yaml or cordis.patch.yml fails closed without writing inside it
  TMP_HOME="$(mktemp -d)"
  MOCK_BIN="$(mktemp -d)"
  cat > "${MOCK_BIN}/curl" <<'EOF'
#!/usr/bin/env bash
printf '200'
EOF
  chmod +x "${MOCK_BIN}/curl"

  ROUNDTRIP_KEY=$'demo\ttest\033"\\end'
  HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive --agent dsh --proxy-host "http://127.0.0.1:8096" \
    --instance-id "mem-rt" --user-key "$ROUNDTRIP_KEY" --model "deepseek-v4-pro" >/dev/null
  printf 'y\n\ny\nn\n' | HOME="$TMP_HOME" PATH="${MOCK_BIN}:${STUB_DIR}:${PATH}" \
    bash "$SCRIPT" --agent dsh >/dev/null
  assert_creds_semantics "${TMP_HOME}/.dsh/.credentials.yaml" "$ROUNDTRIP_KEY" "" "special-char credential survives write -> scan -> rewrite unchanged"
  rm -rf "$TMP_HOME" "$MOCK_BIN"

  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/.credentials.yaml"
  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive --agent dsh --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" --user-key "sk-dir-cred" --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "directory at .credentials.yaml should fail closed"
  else
    pass "directory at .credentials.yaml fails closed (non-zero)"
  fi
  assert_file_absent "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml" "cordis.patch.yml not written when .credentials.yaml is a directory"
  if [[ -z "$(ls -A "${TMP_HOME}/.dsh/.credentials.yaml")" ]]; then
    pass ".credentials.yaml directory kept clean (no temp file moved inside)"
  else
    fail ".credentials.yaml directory was polluted"
  fi
  rm -rf "$TMP_HOME"

  TMP_HOME="$(mktemp -d)"
  mkdir -p "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml"
  if HOME="$TMP_HOME" PATH="${STUB_DIR}:${PATH}" bash "$SCRIPT" \
    --non-interactive --agent dsh --proxy-host "http://127.0.0.1:8096" \
    --instance-id "default" --user-key "sk-dir-patch" --model "deepseek-v4-pro" >/dev/null 2>&1; then
    fail "directory at cordis.patch.yml should fail closed"
  else
    pass "directory at cordis.patch.yml fails closed (non-zero)"
  fi
  assert_file_absent "${TMP_HOME}/.dsh/.credentials.yaml" ".credentials.yaml not written when cordis.patch.yml is a directory"
  if [[ -z "$(ls -A "${TMP_HOME}/.dsh/profiles/web/cordis.patch.yml")" ]]; then
    pass "cordis.patch.yml directory kept clean (no temp file moved inside)"
  else
    fail "cordis.patch.yml directory was polluted"
  fi
  rm -rf "$TMP_HOME"
done

echo ""
echo "Summary: ${PASS} passed, ${FAIL} failed, ${SKIP} skipped"
[[ "$FAIL" -eq 0 ]]
