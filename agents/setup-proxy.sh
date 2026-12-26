#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# agents/setup-proxy.sh — One-shot interactive proxy configuration for AI agents
#
# Supports: Claude Code | CodeBuddy | Codex | WorkBuddy | dsh | Hermes | OpenClaw
#
# Usage:
#   bash agents/setup-proxy.sh            # interactive
#   bash agents/setup-proxy.sh --agent claude-code --quick   # skip confirmations
# ──────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# ─── Colors & Helpers ─────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'
CYAN='\033[0;36m'; BOLD='\033[1m'; DIM='\033[2m'; RESET='\033[0m'

info()    { echo -e "${BLUE}ℹ${RESET}  $*"; }
success() { echo -e "${GREEN}✔${RESET}  $*"; }
warn()    { echo -e "${YELLOW}⚠${RESET}  $*"; }
error()   { echo -e "${RED}✖${RESET}  $*" >&2; }
header()  { echo -e "\n${BOLD}${CYAN}═══ $* ═══${RESET}\n"; }
prompt_input() {
  local varname="$1" prompt="$2" default="${3:-}"
  if [[ -n "$default" ]]; then
    echo -en "${BOLD}?${RESET} ${prompt} ${DIM}[${default}]${RESET}: "
    read -r val
    eval "$varname=\"\${val:-$default}\""
  else
    echo -en "${BOLD}?${RESET} ${prompt}: "
    read -r val
    eval "$varname=\"\$val\""
  fi
}

# numbered list selector, sets SELECTED_IDX (0-based) and SELECTED_VAL
select_one() {
  local prompt="$1"; shift
  local options=("$@")
  echo -e "${BOLD}?${RESET} ${prompt}"
  for i in "${!options[@]}"; do
    echo -e "  ${CYAN}$((i+1))${RESET}) ${options[$i]}"
  done
  while true; do
    echo -en "  ${DIM}Enter number [1-${#options[@]}]${RESET}: "
    read -r num
    if [[ "$num" =~ ^[0-9]+$ ]] && (( num >= 1 && num <= ${#options[@]} )); then
      SELECTED_IDX=$((num - 1))
      SELECTED_VAL="${options[$SELECTED_IDX]}"
      return 0
    fi
    echo -e "  ${RED}Invalid choice, try again${RESET}"
  done
}

confirm() {
  local prompt="$1" default="${2:-y}"
  local hint="[Y/n]"
  [[ "$default" == "n" ]] && hint="[y/N]"
  echo -en "${BOLD}?${RESET} ${prompt} ${DIM}${hint}${RESET}: "
  read -r ans
  ans="${ans:-$default}"
  # 不用 ${ans,,}：那是 bash 4+ 语法，macOS 自带 bash 3.2 会报 bad substitution。
  # 改用 tr 转小写，等价且兼容所有 bash。
  ans="$(printf '%s' "$ans" | tr '[:upper:]' '[:lower:]')"
  [[ "$ans" == "y" || "$ans" == "yes" ]]
}

backup_file() {
  local filepath="$1"
  if [[ -f "$filepath" ]]; then
    local bak="${filepath}.bak.$(date +%Y%m%d_%H%M%S)"
    cp "$filepath" "$bak"
    info "Backed up: ${DIM}${bak}${RESET}"
  fi
}

ensure_dir() {
  local dir
  dir="$(dirname "$1")"
  [[ -d "$dir" ]] || mkdir -p "$dir"
}

check_jq() {
  if ! command -v jq &>/dev/null; then
    error "jq is required but not found. Install: apt install jq / brew install jq"
    exit 1
  fi
}

# ─── Constants ────────────────────────────────────────────────────────────────
AGENTS=("claude-code" "codebuddy" "codex" "workbuddy" "dsh" "hermes" "openclaw")
AGENT_LABELS=(
  "Claude Code       — Anthropic Messages, ~/.claude/settings.json"
  "CodeBuddy         — OpenAI Chat, ~/.codebuddy/models.json"
  "Codex             — OpenAI Responses, ~/.codex/config.toml"
  "WorkBuddy         — OpenAI Responses/Chat, ~/.workbuddy/models.json"
  "dsh (DeepSeek)    — Anthropic Messages (v0.2+), ~/.dsh/profiles/web/cordis.patch.yml + .credentials.yaml"
  "Hermes            — OpenAI Chat + Header预选, ~/.hermes/config.yaml"
  "OpenClaw          — OpenAI Chat + Header预选, ~/.openclaw/openclaw.json"
)

DEFAULT_CONFIG_PATHS=(
  "~/.claude/settings.json"
  "~/.codebuddy/models.json"
  "~/.codex/config.toml"
  "~/.workbuddy/models.json"
  "~/.dsh/profiles/web/cordis.patch.yml"
  "~/.hermes/config.yaml"
  "~/.openclaw/openclaw.json"
)

# Expand ~ to $HOME for actual file operations
expand_path() { echo "${1/#\~/$HOME}"; }

# Derive dsh root dir from a profile patch path (~/.dsh/profiles/<profile>/cordis.patch.yml → ~/.dsh),
# falling back to dirname for flat/custom layouts.
dsh_root_from_config() {
  local cfg="$1"
  local profile_dir profiles_dir
  profile_dir="$(dirname "$cfg")"
  profiles_dir="$(dirname "$profile_dir")"
  if [[ "$(basename "$profiles_dir")" == "profiles" ]]; then
    dirname "$profiles_dir"
  else
    echo "$profile_dir"
  fi
}

yaml_quote() {
  # POSIX awk char-by-char emitter: avoids bash 3.2 ${var//\"/...} quoting quirks
  # and escapes all C0 control characters (0x01-0x1f), backslashes, and quotes.
  YAML_S="$1" awk '
    BEGIN {
      for (k = 1; k < 32; k++) ctrl[sprintf("%c", k)] = sprintf("\\u%04x", k)
      ctrl["\b"] = "\\b"; ctrl["\t"] = "\\t"; ctrl["\n"] = "\\n"
      ctrl["\f"] = "\\f"; ctrl["\r"] = "\\r"
      s = ENVIRON["YAML_S"]; n = length(s); out = "\""
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (c == "\\") out = out "\\\\"
        else if (c == "\"") out = out "\\\""
        else if (c in ctrl) out = out ctrl[c]
        else out = out c
      }
      printf "%s\"", out
    }
  '
}

# Shared POSIX awk YAML scalar unquoter (decodes escapes matching yaml_quote,
# returns empty on unsupported escapes so Step 0 prompts instead of corrupting)
_YAML_UNQUOTE_AWK='
  function hexval(h,   k, c, d, v) {
    v = 0
    for (k = 1; k <= length(h); k++) {
      c = substr(h, k, 1)
      d = index("0123456789abcdef", tolower(c))
      if (d == 0) return -1
      v = v * 16 + (d - 1)
    }
    return v
  }
  function unquote(v,   out, i, ch, n, esc, hv) {
    sub(/\r$/, "", v); sub(/^[[:space:]]+/, "", v)
    if (substr(v, 1, 1) == "\"") {
      out = ""; n = length(v)
      for (i = 2; i <= n; i++) {
        ch = substr(v, i, 1)
        if (ch == "\\" && i < n) {
          i++; esc = substr(v, i, 1)
          if (esc == "\\" || esc == "\"" || esc == "/") out = out esc
          else if (esc == "b") out = out "\b"
          else if (esc == "t") out = out "\t"
          else if (esc == "n") out = out "\n"
          else if (esc == "f") out = out "\f"
          else if (esc == "r") out = out "\r"
          else if (esc == "u" && i + 4 <= n) {
            hv = hexval(substr(v, i + 1, 4))
            if (hv >= 1 && hv <= 127) { out = out sprintf("%c", hv); i += 4 }
            else return ""
          } else if (esc == "x" && i + 2 <= n) {
            hv = hexval(substr(v, i + 1, 2))
            if (hv >= 1 && hv <= 127) { out = out sprintf("%c", hv); i += 2 }
            else return ""
          } else return ""
        } else if (ch == "\"") return out
        else out = out ch
      }
      return out
    }
    if (substr(v, 1, 1) == "'\''") {
      out = ""; n = length(v)
      for (i = 2; i <= n; i++) {
        ch = substr(v, i, 1)
        if (ch == "'\''" && substr(v, i + 1, 1) == "'\''") { i++; out = out "'\''" }
        else if (ch == "'\''") return out
        else out = out ch
      }
      return out
    }
    sub(/[[:space:]]+#.*$/, "", v); sub(/[[:space:]]+$/, "", v)
    return v
  }
'

# Validate generated YAML via available parser (repo js-yaml / python3 PyYAML / ruby),
# reading from stdin so POSIX paths work identically with native Windows runtimes.
# Returns: 0 = valid, 1 = invalid, 2 = no parser available.
validate_yaml_file() {
  local file="$1" expected_kind="$2" expected_key="${3:-}"
  if command -v node >/dev/null 2>&1 && [[ -n "${BASH_SOURCE[0]:-}" ]]; then
    local script_dir js_yaml_dir=""
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    for cand in \
      "${script_dir}/../MemoryProxy/node_modules/js-yaml" \
      "${script_dir}/../../../MemoryProxy/node_modules/js-yaml"; do
      if [[ -d "$cand" ]]; then js_yaml_dir="$cand"; break; fi
    done
    if [[ -n "$js_yaml_dir" ]]; then
      if command -v cygpath >/dev/null 2>&1; then js_yaml_dir="$(cygpath -m "$js_yaml_dir")"; fi
      YAML_MOD="$js_yaml_dir" YAML_KIND="$expected_kind" YAML_EXPECT_KEY="$expected_key" node -e '
        const fs = require("fs"), yaml = require(process.env.YAML_MOD);
        const data = yaml.load(fs.readFileSync(0, "utf8"));
        const k = process.env.YAML_KIND;
        if (k === "array" && !Array.isArray(data)) process.exit(1);
        if (k === "object" && (!data || typeof data !== "object" || Array.isArray(data))) process.exit(1);
        const ek = process.env.YAML_EXPECT_KEY || "";
        if (ek && (!data.refs || data.refs.PROXY_USER_KEY !== ek)) process.exit(1);
      ' < "$file" >/dev/null 2>&1
      return $?
    fi
  fi
  if command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' >/dev/null 2>&1; then
    YAML_KIND="$expected_kind" YAML_EXPECT_KEY="$expected_key" python3 -c '
import os, sys, yaml
class StrictLoader(yaml.SafeLoader): pass
def no_dups(loader, node, deep=False):
    m = {}
    for kn, vn in node.value:
        k = loader.construct_object(kn, deep=deep)
        if k in m: raise ValueError("duplicate key")
        m[k] = loader.construct_object(vn, deep=deep)
    return m
StrictLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, no_dups)
data = yaml.load(sys.stdin.read(), Loader=StrictLoader)
k = os.environ["YAML_KIND"]
if (k == "array" and not isinstance(data, list)) or (k == "object" and not isinstance(data, dict)):
    sys.exit(1)
ek = os.environ.get("YAML_EXPECT_KEY", "")
if ek and (not isinstance(data.get("refs"), dict) or data["refs"].get("PROXY_USER_KEY") != ek):
    sys.exit(1)
' < "$file" >/dev/null 2>&1
    return $?
  fi
  if command -v ruby >/dev/null 2>&1; then
    YAML_KIND="$expected_kind" YAML_EXPECT_KEY="$expected_key" ruby -ryaml -e '
      data = YAML.safe_load(STDIN.read)
      k = ENV["YAML_KIND"]
      exit 1 if (k == "array" && !data.is_a?(Array)) || (k == "object" && !data.is_a?(Hash))
      ek = ENV["YAML_EXPECT_KEY"].to_s
      exit 1 if !ek.empty? && (!data["refs"].is_a?(Hash) || data["refs"]["PROXY_USER_KEY"] != ek)
    ' < "$file" >/dev/null 2>&1
    return $?
  fi
  return 2
}

# For agents that need header preselect
HEADER_AGENTS=("hermes" "openclaw")

# ─── Parse args ───────────────────────────────────────────────────────────────
ARG_AGENT="" ; ARG_QUICK=false ; ARG_NONINTERACTIVE=false
ARG_PROXY="" ; ARG_INSTANCE="" ; ARG_KEY="" ; ARG_MODEL=""
ARG_TEAM_ID="" ; ARG_AGENT_ID="" ; ARG_TASK_ID="" ; ARG_CONV_ID=""
ARG_CONFIG_PATH=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --agent)          ARG_AGENT="$2"; shift 2 ;;
    --quick)          ARG_QUICK=true; shift ;;
    --non-interactive) ARG_NONINTERACTIVE=true; shift ;;
    --proxy-host)     ARG_PROXY="$2"; shift 2 ;;
    --instance-id)    ARG_INSTANCE="$2"; shift 2 ;;
    --user-key)       ARG_KEY="$2"; shift 2 ;;
    --model)          ARG_MODEL="$2"; shift 2 ;;
    --team-id)        ARG_TEAM_ID="$2"; shift 2 ;;
    --agent-id)       ARG_AGENT_ID="$2"; shift 2 ;;
    --task-id)        ARG_TASK_ID="$2"; shift 2 ;;
    --conv-id)        ARG_CONV_ID="$2"; shift 2 ;;
    --config-path)    ARG_CONFIG_PATH="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [OPTIONS]"
      echo ""
      echo "Interactive mode (default):"
      echo "  --agent <name>     Pre-select agent"
      echo "  --quick            Skip confirmations"
      echo ""
      echo "Non-interactive mode (all params required):"
      echo "  --non-interactive  Skip all prompts, use flags below"
      echo "  --proxy-host URL   Proxy address (e.g. http://127.0.0.1:8096)"
      echo "  --instance-id ID   Memory instance ID (default: default)"
      echo "  --user-key KEY     User API key"
      echo "  --model MODEL      Upstream model ID"
      echo "  --agent <name>     Agent to configure"
      echo "  --config-path PATH Override config file path"
      echo ""
      echo "  For Hermes/OpenClaw (header preselect):"
      echo "  --team-id ID       Team ID"
      echo "  --agent-id ID      Agent ID (the memory agent, not the client)"
      echo "  --task-id ID       Task ID (or 'no-task')"
      echo "  --conv-id ID       Conversation ID"
      echo ""
      echo "Agents: claude-code|codebuddy|codex|workbuddy|dsh|hermes|openclaw"
      exit 0 ;;
    *) error "Unknown arg: $1"; exit 1 ;;
  esac
done

# ─── Non-interactive fast path ────────────────────────────────────────────────
if $ARG_NONINTERACTIVE; then
  # Validate required params
  [[ -z "$ARG_PROXY" ]] && { error "--proxy-host is required in non-interactive mode"; exit 1; }
  [[ -z "$ARG_KEY" ]] && { error "--user-key is required in non-interactive mode"; exit 1; }
  [[ -z "$ARG_AGENT" ]] && { error "--agent is required in non-interactive mode"; exit 1; }
  [[ -z "$ARG_MODEL" ]] && { error "--model is required in non-interactive mode"; exit 1; }

  PROXY_HOST="${ARG_PROXY%/}"
  INSTANCE_ID="${ARG_INSTANCE:-default}"
  USER_KEY="$ARG_KEY"
  MODEL_ID="$ARG_MODEL"

  # Resolve agent index
  AGENT_FOUND=false
  for i in "${!AGENTS[@]}"; do
    if [[ "${AGENTS[$i]}" == "$ARG_AGENT" ]]; then
      SELECTED_IDX=$i; AGENT_FOUND=true; break
    fi
  done
  $AGENT_FOUND || { error "Unknown agent: $ARG_AGENT"; exit 1; }

  CHOSEN_AGENT="$ARG_AGENT"
  CHOSEN_CONFIG_PATH="${DEFAULT_CONFIG_PATHS[$SELECTED_IDX]}"
  TEAM_ID="$ARG_TEAM_ID"
  AGENT_ID="$ARG_AGENT_ID"
  TASK_ID="$ARG_TASK_ID"
  CONVERSATION_ID="${ARG_CONV_ID:-conv-$(date +%Y%m%d)-$(head -c 4 /dev/urandom | xxd -p)}"

  # Config path
  if [[ -n "$ARG_CONFIG_PATH" ]]; then
    CONFIG_DISPLAY="$ARG_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$ARG_CONFIG_PATH")"
  else
    CONFIG_DISPLAY="$CHOSEN_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$CHOSEN_CONFIG_PATH")"
  fi

  # dsh dual-file (v0.2+ profile patch + shared .credentials.yaml under ~/.dsh)
  if [[ "$CHOSEN_AGENT" == "dsh" ]]; then
    DSH_SETTINGS_PATH="$CONFIG_PATH"
    DSH_ROOT_DIR="$(dsh_root_from_config "$CONFIG_PATH")"
    DSH_CREDENTIALS_PATH="${DSH_ROOT_DIR}/.credentials.yaml"
    DSH_DISPLAY_SETTINGS="$CONFIG_DISPLAY"
    DSH_DISPLAY_CREDENTIALS="$(dsh_root_from_config "$CONFIG_DISPLAY")/.credentials.yaml"
  fi

  USE_SCANNED=false
  CONFIG_DISPLAY="${CONFIG_DISPLAY:-$CHOSEN_CONFIG_PATH}"

  check_jq
  info "Non-interactive mode: configuring ${CHOSEN_AGENT}..."
fi

# ─── Main Flow ────────────────────────────────────────────────────────────────
if ! $ARG_NONINTERACTIVE; then

echo -e "${BOLD}${CYAN}"
echo "  ╔══════════════════════════════════════════════════════════╗"
echo "  ║   Memory Proxy — Agent Configuration Wizard             ║"
echo "  ╚══════════════════════════════════════════════════════════╝"
echo -e "${RESET}"

check_jq

# ━━━ Step 0: Scan existing agent configs for proxy settings ━━━━━━━━━━━━━━━━━━
header "扫描现有配置"

SCAN_PROXY="" ; SCAN_KEY="" ; SCAN_MODEL="" ; SCAN_INSTANCE=""
SCAN_FOUND=false
SCAN_SOURCES=()

# --- Scan Claude Code (~/.claude/settings.json) ---
_cc_path="$(expand_path "~/.claude/settings.json")"
if [[ -f "$_cc_path" && -s "$_cc_path" ]]; then
  _cc_url=$(jq -r '.env.ANTHROPIC_BASE_URL // empty' "$_cc_path" 2>/dev/null)
  if [[ "$_cc_url" == *"/claude-code/"* ]]; then
    SCAN_PROXY=$(echo "$_cc_url" | sed -E 's|(/claude-code/.*)$||')
    SCAN_INSTANCE=$(echo "$_cc_url" | sed -E 's|.*/claude-code/([^/]+).*|\1|')
    SCAN_KEY=$(jq -r '.env.ANTHROPIC_AUTH_TOKEN // empty' "$_cc_path" 2>/dev/null)
    SCAN_MODEL=$(jq -r '.env.ANTHROPIC_MODEL // empty' "$_cc_path" 2>/dev/null)
    [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("claude-code → $_cc_path")
  fi
fi

# --- Scan CodeBuddy (~/.codebuddy/models.json) ---
if ! $SCAN_FOUND; then
  _cb_path="$(expand_path "~/.codebuddy/models.json")"
  if [[ -f "$_cb_path" && -s "$_cb_path" ]]; then
    _cb_url=$(jq -r '.models[]? | select(.url and (.url | contains("/codebuddy/"))) | .url' "$_cb_path" 2>/dev/null | head -1)
    if [[ -n "$_cb_url" ]]; then
      SCAN_PROXY=$(echo "$_cb_url" | sed -E 's|(/codebuddy/.*)$||')
      SCAN_INSTANCE=$(echo "$_cb_url" | sed -E 's|.*/codebuddy/([^/]+).*|\1|')
      SCAN_KEY=$(jq -r '.models[]? | select(.url and (.url | contains("/codebuddy/"))) | .apiKey' "$_cb_path" 2>/dev/null | head -1)
      SCAN_MODEL=$(jq -r '.models[]? | select(.url and (.url | contains("/codebuddy/"))) | .id' "$_cb_path" 2>/dev/null | head -1)
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("codebuddy → $_cb_path")
    fi
  fi
fi

# --- Scan WorkBuddy (~/.workbuddy/models.json) ---
if ! $SCAN_FOUND; then
  _wb_path="$(expand_path "~/.workbuddy/models.json")"
  if [[ -f "$_wb_path" && -s "$_wb_path" ]]; then
    _wb_url=$(jq -r '.[]? | select(.url and (.url | contains("/workbuddy/"))) | .url' "$_wb_path" 2>/dev/null | head -1)
    if [[ -n "$_wb_url" ]]; then
      SCAN_PROXY=$(echo "$_wb_url" | sed -E 's|(/workbuddy/.*)$||')
      SCAN_INSTANCE=$(echo "$_wb_url" | sed -E 's|.*/workbuddy/([^/]+).*|\1|')
      SCAN_KEY=$(jq -r '.[]? | select(.url and (.url | contains("/workbuddy/"))) | .apiKey' "$_wb_path" 2>/dev/null | head -1)
      SCAN_MODEL=$(jq -r '.[]? | select(.url and (.url | contains("/workbuddy/"))) | .id' "$_wb_path" 2>/dev/null | head -1)
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("workbuddy → $_wb_path")
    fi
  fi
fi

# --- Scan Codex (~/.codex/config.toml) ---
if ! $SCAN_FOUND; then
  _codex_path="$(expand_path "~/.codex/config.toml")"
  if [[ -f "$_codex_path" && -s "$_codex_path" ]]; then
    _codex_url=$(grep -E '^\s*base_url\s*=' "$_codex_path" 2>/dev/null | head -1 | sed -E 's/.*=\s*"(.*)"/\1/')
    if [[ "$_codex_url" == *"/codex/"* ]]; then
      SCAN_PROXY=$(echo "$_codex_url" | sed -E 's|(/codex/.*)$||')
      SCAN_INSTANCE=$(echo "$_codex_url" | sed -E 's|.*/codex/([^/]+).*|\1|')
      SCAN_KEY=$(grep -E '^\s*experimental_bearer_token\s*=' "$_codex_path" 2>/dev/null | head -1 | sed -E 's/.*=\s*"(.*)"/\1/')
      SCAN_MODEL=$(grep -E '^\s*model\s*=' "$_codex_path" 2>/dev/null | head -1 | sed -E 's/.*=\s*"(.*)"/\1/')
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("codex → $_codex_path")
    fi
  fi
fi

# --- Scan dsh (v0.2+ profiles/*/cordis.patch.yml, fallback legacy settings.yaml) ---
SCAN_DSH_CONFIG=""
if ! $SCAN_FOUND; then
  _dsh_cred="$(expand_path "~/.dsh/.credentials.yaml")"
  for _dsh_candidate in \
    "~/.dsh/profiles/web/cordis.patch.yml" \
    "~/.dsh/profiles/desktop/cordis.patch.yml" \
    "~/.dsh/settings.yaml"; do
    _dsh_path="$(expand_path "$_dsh_candidate")"
    if [[ -f "$_dsh_path" && -s "$_dsh_path" ]]; then
      if [[ ! -r "$_dsh_path" ]]; then
        warn "无法读取现有 dsh 配置: ${_dsh_path} (跳过扫描)"
        continue
      fi
      _dsh_url="" ; _dsh_model=""
      _dsh_is_legacy=0
      [[ "$_dsh_candidate" == *"settings.yaml" ]] && _dsh_is_legacy=1
      _dsh_scan_out=$(awk -v legacy="$_dsh_is_legacy" "${_YAML_UNQUOTE_AWK}"'
        function flush_item() {
          if (!in_item) return
          if (item_id == "llm-deepseek" || item_name == "@deepseek-ai/dsh-llm-deepseek-api-key") {
            if (item_url ~ /\/dsh\//) found_url = item_url
            if (item_model_fb != "" && fallback_model == "") fallback_model = item_model_fb
          }
          if (item_id == "agent-default-model" || item_name == "@deepseek-ai/dsh-agent-default-model") {
            if (item_provider == "deepseek-official" && item_model != "") found_model = item_model
          }
          in_item = 0; item_indent = 0; in_cfg = 0; cfg_child_indent = 0; in_models = 0; models_indent = 0
          item_id = ""; item_name = ""; item_url = ""; item_provider = ""; item_model = ""; item_model_fb = ""
        }
        {
          sub(/\r$/, "")
          if (legacy) {
            if ($0 ~ /^llm-deepseek:[[:space:]]*(#.*)?$/) { in_llm = 1; next }
            if (in_llm && $0 ~ /^[^[:space:]#]/) in_llm = 0
            if (in_llm && $0 ~ /^[[:space:]]+baseURL:[[:space:]]*/) {
              v = $0; sub(/^[[:space:]]+baseURL:[[:space:]]*/, "", v); found_url = unquote(v)
            } else if (in_llm && $0 ~ /^[[:space:]]+model:[[:space:]]*/) {
              v = $0; sub(/^[[:space:]]+model:[[:space:]]*/, "", v); found_model = unquote(v)
            }
            next
          }
          if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
          if ($0 ~ /^-([[:space:]]|$)/) {
            flush_item()
            in_item = 1
            if (match($0, /^-[[:space:]]+/)) {
              item_indent = RLENGTH
              rest = substr($0, RLENGTH + 1)
              if (rest ~ /^(id|"id"|'\''id'\''):[[:space:]]*/) { sub(/^(id|"id"|'\''id'\''):[[:space:]]*/, "", rest); item_id = unquote(rest) }
              else if (rest ~ /^(name|"name"|'\''name'\''):[[:space:]]*/) { sub(/^(name|"name"|'\''name'\''):[[:space:]]*/, "", rest); item_name = unquote(rest) }
              else if (rest ~ /^config:[[:space:]]*(#.*)?$/) { in_cfg = 1; cfg_child_indent = 0 }
            }
            next
          }
          if (!in_item) next
          if (!match($0, /^[[:space:]]+/)) { flush_item(); next }
          ind = RLENGTH
          if (item_indent == 0) item_indent = ind
          rest = substr($0, ind + 1)
          if (ind == item_indent) {
            in_cfg = 0; cfg_child_indent = 0; in_models = 0
            if (rest ~ /^(id|"id"|'\''id'\''):[[:space:]]*/) { sub(/^(id|"id"|'\''id'\''):[[:space:]]*/, "", rest); item_id = unquote(rest) }
            else if (rest ~ /^(name|"name"|'\''name'\''):[[:space:]]*/) { sub(/^(name|"name"|'\''name'\''):[[:space:]]*/, "", rest); item_name = unquote(rest) }
            else if (rest ~ /^config:[[:space:]]*(#.*)?$/) { in_cfg = 1; cfg_child_indent = 0 }
            next
          }
          if (!in_cfg) next
          if (cfg_child_indent == 0) cfg_child_indent = ind
          if (in_models) {
            if (ind <= models_indent && rest !~ /^-/) in_models = 0
            else if (item_model_fb == "" && rest ~ /^(-[[:space:]]+)?id:[[:space:]]*/) {
              sub(/^(-[[:space:]]+)?id:[[:space:]]*/, "", rest); item_model_fb = unquote(rest); next
            } else next
          }
          if (ind != cfg_child_indent) next
          if (rest ~ /^models:[[:space:]]*(#.*)?$/) { in_models = 1; models_indent = ind; next }
          if (rest ~ /^baseURL:[[:space:]]*/) { sub(/^baseURL:[[:space:]]*/, "", rest); item_url = unquote(rest) }
          else if (rest ~ /^provider:[[:space:]]*/) { sub(/^provider:[[:space:]]*/, "", rest); item_provider = unquote(rest) }
          else if (rest ~ /^model:[[:space:]]*/) { sub(/^model:[[:space:]]*/, "", rest); item_model = unquote(rest) }
        }
        END {
          if (!legacy) flush_item()
          if (found_url ~ /\/dsh\//) {
            printf "URL=%s\nMODEL=%s\n", found_url, (found_model != "" ? found_model : fallback_model)
          }
        }
      ' "$_dsh_path")

      while IFS='=' read -r _k _v; do
        case "$_k" in
          URL)   _dsh_url="$_v" ;;
          MODEL) _dsh_model="$_v" ;;
        esac
      done <<< "$_dsh_scan_out"

      if [[ "$_dsh_url" == *"/dsh/"* ]]; then
        SCAN_PROXY=$(echo "$_dsh_url" | sed -E 's|(/dsh/.*)$||')
        SCAN_INSTANCE=$(echo "$_dsh_url" | sed -E 's|.*/dsh/([^/]+).*|\1|')
        SCAN_MODEL="$_dsh_model"
        if [[ -f "$_dsh_cred" && -r "$_dsh_cred" ]]; then
          SCAN_KEY=$(awk "${_YAML_UNQUOTE_AWK}"'
            {
              sub(/\r$/, "")
              if ($0 ~ /^refs:[[:space:]]*(#.*)?$/) { in_refs = 1; has_refs = 1; next }
              if (in_refs && $0 ~ /^[^[:space:]#]/) in_refs = 0
              if (in_refs && $0 ~ /^[[:space:]]+(PROXY_USER_KEY|"PROXY_USER_KEY"|'\''PROXY_USER_KEY'\'')[[:space:]]*:/) {
                v = $0; sub(/^[[:space:]]+(PROXY_USER_KEY|"PROXY_USER_KEY"|'\''PROXY_USER_KEY'\'')[[:space:]]*:/, "", v)
                ref_key = unquote(v)
              }
              if (!has_refs && $0 ~ /^(PROXY_USER_KEY|"PROXY_USER_KEY"|'\''PROXY_USER_KEY'\'')[[:space:]]*:/) {
                v = $0; sub(/^(PROXY_USER_KEY|"PROXY_USER_KEY"|'\''PROXY_USER_KEY'\'')[[:space:]]*:/, "", v)
                flat_key = unquote(v)
              }
            }
            END {
              if (ref_key != "") print ref_key
              else if (!has_refs && flat_key != "") print flat_key
            }
          ' "$_dsh_cred")
        fi
        if [[ -n "$SCAN_PROXY" ]]; then
          SCAN_FOUND=true
          SCAN_SOURCES+=("dsh → $_dsh_path")
          [[ "$_dsh_candidate" != *"settings.yaml" ]] && SCAN_DSH_CONFIG="$_dsh_candidate"
          break
        fi
      fi
    fi
  done
fi

# --- Scan Hermes (~/.hermes/config.yaml) ---
if ! $SCAN_FOUND; then
  _hermes_path="$(expand_path "~/.hermes/config.yaml")"
  if [[ -f "$_hermes_path" && -s "$_hermes_path" ]]; then
    _hermes_url=$(grep -E '^\s*base_url:' "$_hermes_path" 2>/dev/null | head -1 | sed -E 's/.*base_url:\s*//')
    if [[ "$_hermes_url" == *"/hermes/"* ]]; then
      SCAN_PROXY=$(echo "$_hermes_url" | sed -E 's|(/hermes/.*)$||')
      SCAN_INSTANCE=$(echo "$_hermes_url" | sed -E 's|.*/hermes/([^/]+).*|\1|')
      SCAN_KEY=$(grep -E '^\s*api_key:' "$_hermes_path" 2>/dev/null | head -1 | sed -E 's/.*api_key:\s*//')
      SCAN_MODEL=$(grep -E '^\s*default:' "$_hermes_path" 2>/dev/null | head -1 | sed -E 's/.*default:\s*//')
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("hermes → $_hermes_path")
    fi
  fi
fi

# --- Scan OpenClaw (~/.openclaw/openclaw.json) ---
if ! $SCAN_FOUND; then
  _oc_path="$(expand_path "~/.openclaw/openclaw.json")"
  if [[ -f "$_oc_path" && -s "$_oc_path" ]]; then
    _oc_url=$(jq -r '.models.providers[]? | select(.baseUrl and (.baseUrl | contains("/openclaw/"))) | .baseUrl' "$_oc_path" 2>/dev/null | head -1)
    if [[ -n "$_oc_url" ]]; then
      SCAN_PROXY=$(echo "$_oc_url" | sed -E 's|(/openclaw/.*)$||')
      SCAN_INSTANCE=$(echo "$_oc_url" | sed -E 's|.*/openclaw/([^/]+).*|\1|')
      SCAN_KEY=$(jq -r '.models.providers[]? | select(.baseUrl and (.baseUrl | contains("/openclaw/"))) | .apiKey' "$_oc_path" 2>/dev/null | head -1)
      SCAN_MODEL=$(jq -r '.models.providers[]? | select(.baseUrl and (.baseUrl | contains("/openclaw/"))) | .models[0].id' "$_oc_path" 2>/dev/null | head -1)
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("openclaw → $_oc_path")
    fi
  fi
fi

# --- Show scan results and let user confirm or override ---
USE_SCANNED=false
if $SCAN_FOUND; then
  success "检测到现有 Proxy 配置:"
  echo ""
  echo -e "  来源:      ${DIM}${SCAN_SOURCES[*]}${RESET}"
  echo -e "  Proxy:     ${BOLD}${SCAN_PROXY}${RESET}"
  echo -e "  Instance:  ${BOLD}${SCAN_INSTANCE}${RESET}"
  if [[ ${#SCAN_KEY} -gt 8 ]]; then
    echo -e "  User Key:  ${BOLD}${SCAN_KEY:0:4}...${SCAN_KEY: -4}${RESET}"
  elif [[ -n "$SCAN_KEY" ]]; then
    echo -e "  User Key:  ${BOLD}***${RESET}"
  fi
  echo -e "  Model:     ${BOLD}${SCAN_MODEL}${RESET}"
  echo ""
  if confirm "使用上述配置? (选 n 则手动输入)" "y"; then
    USE_SCANNED=true
    PROXY_HOST="$SCAN_PROXY"
    INSTANCE_ID="${SCAN_INSTANCE:-default}"
    USER_KEY="$SCAN_KEY"
    MODEL_ID="$SCAN_MODEL"
    success "已采用现有配置"
    if [[ -z "$USER_KEY" ]]; then
      warn "扫描到的配置未包含有效 User Key，请手动输入"
      while true; do
        prompt_input USER_KEY "User Key"
        if [[ -n "$USER_KEY" ]]; then
          break
        fi
        warn "Key 不能为空，请重新输入"
      done
    fi
  fi
else
  info "未检测到现有 Proxy 配置，将引导手动输入"
fi

# ━━━ Step 1: Proxy address + Instance ID ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
if ! $USE_SCANNED; then
  header "Step 1: Proxy Address"

  prompt_input PROXY_HOST "Proxy 地址 (含协议和端口)" "http://127.0.0.1:8096"
  # Strip trailing slash
  PROXY_HOST="${PROXY_HOST%/}"

  prompt_input INSTANCE_ID "Memory 实例 ID (本地部署一般是 default)" "default"

  success "Proxy: ${PROXY_HOST}, Instance: ${INSTANCE_ID}"

  # ━━━ Step 2: User Key ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  header "Step 2: User API Key"

  info "这是团队记忆下发的 API Key，从面板 → API Key 页获取"
  while true; do
    prompt_input USER_KEY "User Key"
    if [[ -n "$USER_KEY" ]]; then
      break
    fi
    warn "Key 不能为空，请重新输入"
  done
  # 只显示首尾，中间脱敏
  if [[ ${#USER_KEY} -gt 8 ]]; then
    success "User Key: ${USER_KEY:0:4}...${USER_KEY: -4}"
  else
    success "User Key: ***"
  fi
fi

# ━━━ Select Agent ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
header "选择要配置的 Agent"

if [[ -n "$ARG_AGENT" ]]; then
  # Validate pre-selected agent
  AGENT_FOUND=false
  for i in "${!AGENTS[@]}"; do
    if [[ "${AGENTS[$i]}" == "$ARG_AGENT" ]]; then
      SELECTED_IDX=$i
      SELECTED_VAL="${AGENT_LABELS[$i]}"
      AGENT_FOUND=true
      break
    fi
  done
  if ! $AGENT_FOUND; then
    error "Unknown agent: $ARG_AGENT"
    error "Available: ${AGENTS[*]}"
    exit 1
  fi
  info "Pre-selected: ${AGENTS[$SELECTED_IDX]}"
else
  select_one "本次要配置哪个 Agent?" "${AGENT_LABELS[@]}"
fi

CHOSEN_AGENT="${AGENTS[$SELECTED_IDX]}"
CHOSEN_CONFIG_PATH="${DEFAULT_CONFIG_PATHS[$SELECTED_IDX]}"
success "选择: ${CHOSEN_AGENT}"

# ━━━ Model ID ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
if $USE_SCANNED && [[ -n "$MODEL_ID" ]]; then
  header "模型配置"
  info "使用扫描到的模型: ${BOLD}${MODEL_ID}${RESET}"
  info "如需更换，输入新模型 ID；直接回车保持不变"
  prompt_input MODEL_ID "模型 ID" "$MODEL_ID"
else
  header "模型配置"
  info "输入上游模型 ID (Proxy 的 upstream 必须支持此模型)"
  info "例: claude-sonnet-4-20250514, claude-opus-4.7, gpt-5.5, deepseek-r1"

  case "$CHOSEN_AGENT" in
    claude-code) DEFAULT_MODEL="claude-sonnet-4-20250514" ;;
    codex)       DEFAULT_MODEL="claude-opus-4.7" ;;
    dsh)         DEFAULT_MODEL="deepseek-v4-pro" ;;
    *)           DEFAULT_MODEL="claude-sonnet-4-20250514" ;;
  esac

  prompt_input MODEL_ID "模型 ID" "$DEFAULT_MODEL"
fi
success "模型: ${MODEL_ID}"

# ━━━ Health Probe (使用真实 agent + model) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
header "Proxy 健康探测"

# Build probe URL based on chosen agent's actual protocol path
PROBE_EXTRA_HEADERS=()
case "$CHOSEN_AGENT" in
  claude-code)
    PROBE_URL="${PROXY_HOST}/claude-code/${INSTANCE_ID}/v1/messages"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    PROBE_EXTRA_HEADERS=(-H "anthropic-version: 2023-06-01")
    ;;
  codex)
    PROBE_URL="${PROXY_HOST}/codex/${INSTANCE_ID}/v1/responses"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"input\":[{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"ping\"}]}],\"stream\":false}"
    ;;
  workbuddy)
    # WorkBuddy 双协议 (Desktop=Responses, Web=Chat)，探测用 Chat 更通用
    PROBE_URL="${PROXY_HOST}/workbuddy/${INSTANCE_ID}/v1/chat/completions"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    ;;
  dsh)
    # dsh v0.2+ 走 Anthropic Messages 协议，硬编码 ${baseURL}/v1/messages + anthropic-version
    PROBE_URL="${PROXY_HOST}/dsh/${INSTANCE_ID}/v1/messages"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    PROBE_EXTRA_HEADERS=(-H "anthropic-version: 2023-06-01")
    ;;
  *)
    # codebuddy / hermes / openclaw → OpenAI Chat
    PROBE_URL="${PROXY_HOST}/${CHOSEN_AGENT}/${INSTANCE_ID}/v1/chat/completions"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    ;;
esac

info "探测 URL: ${PROBE_URL}"
info "探测 Model: ${MODEL_ID}"

PROBE_RESPONSE_FILE=$(mktemp)
HTTP_CODE=$(curl -s -w "%{http_code}" \
  --connect-timeout 5 -m 10 \
  -X POST "$PROBE_URL" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${USER_KEY}" \
  ${PROBE_EXTRA_HEADERS[@]+"${PROBE_EXTRA_HEADERS[@]}"} \
  -d "$PROBE_BODY" \
  -o "$PROBE_RESPONSE_FILE" 2>/dev/null || echo "000")

if [[ "$HTTP_CODE" == "000" ]]; then
  error "无法连接到 Proxy (${PROXY_HOST})，请检查地址和端口是否正确"
  error "确认 proxy 服务已启动: docker ps | grep proxy"
  rm -f "$PROBE_RESPONSE_FILE"
  exit 1
elif [[ "$HTTP_CODE" =~ ^2 ]]; then
  success "Proxy 连通正常，请求成功 (HTTP ${HTTP_CODE})"
elif [[ "$HTTP_CODE" =~ ^4 ]]; then
  # 4xx = proxy alive, show response for transparency
  success "Proxy 连通正常 (HTTP ${HTTP_CODE})"
  PROBE_RESP=$(cat "$PROBE_RESPONSE_FILE" 2>/dev/null)
  if [[ -n "$PROBE_RESP" ]]; then
    info "响应内容 (供参考):"
    echo -e "  ${DIM}$(echo "$PROBE_RESP" | head -c 500)${RESET}"
  fi
else
  warn "Proxy 返回 HTTP ${HTTP_CODE}，服务可能有问题"
  PROBE_RESP=$(cat "$PROBE_RESPONSE_FILE" 2>/dev/null)
  if [[ -n "$PROBE_RESP" ]]; then
    error "响应内容:"
    echo -e "  ${RED}$(echo "$PROBE_RESP" | head -c 500)${RESET}"
  fi
  if ! confirm "是否继续配置?" "y"; then
    rm -f "$PROBE_RESPONSE_FILE"
    exit 1
  fi
fi
rm -f "$PROBE_RESPONSE_FILE"

# ━━━ Header Preselect (Hermes/OpenClaw only) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TEAM_ID="" ; AGENT_ID="" ; TASK_ID="" ; CONVERSATION_ID=""

needs_header_preselect() {
  for ha in "${HEADER_AGENTS[@]}"; do
    [[ "$ha" == "$1" ]] && return 0
  done
  return 1
}

if needs_header_preselect "$CHOSEN_AGENT"; then
  header "Header 预选配置 (${CHOSEN_AGENT})"
  info "${CHOSEN_AGENT} 不支持交互式 Form，需要在配置文件中预填 team/agent/task ID"
  echo ""

  # Ask if user wants to provide Panel address for auto-discovery
  USE_PANEL_API=false
  if confirm "是否提供面板后端地址以自动拉取 Team/Agent/Task 列表?" "y"; then
    prompt_input PANEL_URL "面板后端地址 (Panel API)" "http://127.0.0.1:8125"
    PANEL_URL="${PANEL_URL%/}"

    # Verify panel connectivity
    PANEL_HTTP=$(curl -s -o /dev/null -w "%{http_code}" \
      --connect-timeout 5 -m 10 \
      "${PANEL_URL}/health" 2>/dev/null || echo "000")

    if [[ "$PANEL_HTTP" == "000" || "$PANEL_HTTP" =~ ^5 ]]; then
      warn "面板后端不可达 (HTTP ${PANEL_HTTP})，将改为手动输入"
    else
      success "面板后端连通正常"
      USE_PANEL_API=true
    fi
  fi

  if $USE_PANEL_API; then
    # ── Resolve user_id from user_key (needed to filter agents by owner) ──
    RESOLVED_USER_ID=""
    VERIFY_JSON=$(curl -s --connect-timeout 5 -m 10 \
      -X POST "${PANEL_URL}/api/v1/meta/auth/verify" \
      -H "Content-Type: application/json" \
      -H "x-tdai-service-id: ${INSTANCE_ID}" \
      -d "{\"user_key\":\"${USER_KEY}\"}" 2>/dev/null || echo '{}')
    RESOLVED_USER_ID=$(echo "$VERIFY_JSON" | jq -r '.data.user.user_id // empty' 2>/dev/null)
    if [[ -n "$RESOLVED_USER_ID" ]]; then
      info "用户: $(echo "$VERIFY_JSON" | jq -r '.data.user.username // empty') (${RESOLVED_USER_ID})"
    fi

    # ── Pick Team ──
    info "正在拉取 Team 列表..."
    TEAMS_JSON=$(curl -s --connect-timeout 5 -m 10 \
      -X POST "${PANEL_URL}/api/v1/meta/team/list" \
      -H "Content-Type: application/json" \
      -H "x-tdai-user-key: ${USER_KEY}" \
      -H "x-tdai-service-id: ${INSTANCE_ID}" \
      -d "{\"user_key\":\"${USER_KEY}\"}" 2>/dev/null || echo '{}')

    TEAM_COUNT=$(echo "$TEAMS_JSON" | jq -r '.data.items // .data // [] | length' 2>/dev/null || echo "0")

    if [[ "$TEAM_COUNT" -eq 0 ]]; then
      warn "未找到 Team（可能 Key 权限不足或未创建 Team），改为手动输入"
      USE_PANEL_API=false
    else
      # Build team options — Panel returns {data: {items: [...]}}
      TEAM_NAMES=()
      TEAM_IDS=()
      while IFS= read -r line; do
        TEAM_NAMES+=("$line")
      done < <(echo "$TEAMS_JSON" | jq -r '(.data.items // .data // [])[] | .name // .team_name // .id')
      while IFS= read -r line; do
        TEAM_IDS+=("$line")
      done < <(echo "$TEAMS_JSON" | jq -r '(.data.items // .data // [])[] | .team_id // .id')

      select_one "选择 Team:" "${TEAM_NAMES[@]}"
      TEAM_ID="${TEAM_IDS[$SELECTED_IDX]}"
      success "Team: ${TEAM_NAMES[$SELECTED_IDX]} (${TEAM_ID})"

      # ── Pick Agent ──
      info "正在拉取 Agent 列表..."
      _agent_body="{\"team_id\":\"${TEAM_ID}\",\"user_key\":\"${USER_KEY}\"}"
      if [[ -n "$RESOLVED_USER_ID" ]]; then
        _agent_body="{\"team_id\":\"${TEAM_ID}\",\"user_key\":\"${USER_KEY}\",\"owner_user_id\":\"${RESOLVED_USER_ID}\"}"
      fi
      AGENTS_JSON=$(curl -s --connect-timeout 5 -m 10 \
        -X POST "${PANEL_URL}/api/v1/meta/agent/list" \
        -H "Content-Type: application/json" \
        -H "x-tdai-user-key: ${USER_KEY}" \
        -H "x-tdai-service-id: ${INSTANCE_ID}" \
        -d "$_agent_body" 2>/dev/null || echo '{}')

      AGENT_COUNT=$(echo "$AGENTS_JSON" | jq -r '.data.items // .data // [] | length' 2>/dev/null || echo "0")

      if [[ "$AGENT_COUNT" -eq 0 ]]; then
        warn "该 Team 下未找到 Agent，请手动输入 agent_id"
        prompt_input AGENT_ID "Agent ID"
      else
        AGENT_NAMES=()
        AGENT_IDS_LIST=()
        while IFS= read -r line; do
          AGENT_NAMES+=("$line")
        done < <(echo "$AGENTS_JSON" | jq -r '(.data.items // .data // [])[] | .name // .agent_name // .id')
        while IFS= read -r line; do
          AGENT_IDS_LIST+=("$line")
        done < <(echo "$AGENTS_JSON" | jq -r '(.data.items // .data // [])[] | .agent_id // .id')

        select_one "选择 Agent:" "${AGENT_NAMES[@]}"
        AGENT_ID="${AGENT_IDS_LIST[$SELECTED_IDX]}"
        success "Agent: ${AGENT_NAMES[$SELECTED_IDX]} (${AGENT_ID})"
      fi

      # ── Pick Task ──
      info "正在拉取 Task 列表..."
      TASKS_JSON=$(curl -s --connect-timeout 5 -m 10 \
        -X POST "${PANEL_URL}/api/v1/meta/task/list" \
        -H "Content-Type: application/json" \
        -H "x-tdai-user-key: ${USER_KEY}" \
        -H "x-tdai-service-id: ${INSTANCE_ID}" \
        -d "{\"team_id\":\"${TEAM_ID}\",\"user_key\":\"${USER_KEY}\"}" 2>/dev/null || echo '{}')

      TASK_COUNT=$(echo "$TASKS_JSON" | jq -r '.data.items // .data // [] | length' 2>/dev/null || echo "0")

      if [[ "$TASK_COUNT" -eq 0 ]]; then
        warn "该 Team 下未找到 Task"
        if confirm "是否跳过 Task 绑定 (使用 'no-task')?" "y"; then
          TASK_ID="no-task"
        else
          prompt_input TASK_ID "Task ID"
        fi
      else
        TASK_NAMES=("本次不关联任务 (no-task)")
        TASK_IDS_LIST=("no-task")
        while IFS= read -r line; do
          TASK_NAMES+=("$line")
        done < <(echo "$TASKS_JSON" | jq -r '(.data.items // .data // [])[] | .name // .title // .id')
        while IFS= read -r line; do
          TASK_IDS_LIST+=("$line")
        done < <(echo "$TASKS_JSON" | jq -r '(.data.items // .data // [])[] | .task_id // .id')

        select_one "选择 Task (可选):" "${TASK_NAMES[@]}"
        TASK_ID="${TASK_IDS_LIST[$SELECTED_IDX]}"
        success "Task: ${TASK_NAMES[$SELECTED_IDX]} (${TASK_ID})"
      fi
    fi
  fi

  # Manual fallback
  if ! $USE_PANEL_API; then
    info "手动输入 Header 预选信息 (从面板对应页面获取 ID)"
    prompt_input TEAM_ID "x-team-id (团队 ID)"
    prompt_input AGENT_ID "x-agent-id (Agent ID)"
    prompt_input TASK_ID "x-task-id (Task ID, 无 Task 填 no-task)" "no-task"
  fi

  # conversation-id: auto-generate a default
  DEFAULT_CONV_ID="conv-$(date +%Y%m%d)-$(head -c 4 /dev/urandom | xxd -p)"
  prompt_input CONVERSATION_ID "x-conversation-id (会话标识，每次新对话需更换)" "$DEFAULT_CONV_ID"
  success "Header 预选完成"
else
  header "Header 预选配置"
  info "${CHOSEN_AGENT} 支持交互式 Form，无需预填 header (跳过)"
fi

# ━━━ Config File Path & Write ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
header "写入配置文件"

# dsh has two files (v0.2+ profile patch + shared credentials under ~/.dsh)
if [[ "$CHOSEN_AGENT" == "dsh" ]]; then
  if $USE_SCANNED && [[ -n "$SCAN_DSH_CONFIG" ]]; then
    DSH_DISPLAY_SETTINGS="$SCAN_DSH_CONFIG"
  else
    DSH_DISPLAY_SETTINGS="~/.dsh/profiles/web/cordis.patch.yml"
  fi
  DSH_DISPLAY_CREDENTIALS="$(dsh_root_from_config "$DSH_DISPLAY_SETTINGS")/.credentials.yaml"
  info "dsh (v0.2+) 需要配置两个文件:"
  echo -e "  1) ${BOLD}${DSH_DISPLAY_SETTINGS}${RESET}  ${DIM}(Web: ~/.dsh/profiles/web/cordis.patch.yml, 桌面版: ~/.dsh/profiles/desktop/cordis.patch.yml)${RESET}"
  echo -e "  2) ${BOLD}${DSH_DISPLAY_CREDENTIALS}${RESET}"
  warn "注意: ${DSH_DISPLAY_CREDENTIALS} 中的 refs.PROXY_USER_KEY 为 Web/桌面版所有 dsh profile 共享，更新会同时作用于所有使用 PROXY_USER_KEY 的 profile"
  if ! confirm "使用上述默认路径?" "y"; then
    prompt_input DSH_DISPLAY_SETTINGS "cordis.patch.yml 路径" "$DSH_DISPLAY_SETTINGS"
    DSH_DISPLAY_CREDENTIALS="$(dsh_root_from_config "$DSH_DISPLAY_SETTINGS")/.credentials.yaml"
    prompt_input DSH_DISPLAY_CREDENTIALS ".credentials.yaml 路径" "$DSH_DISPLAY_CREDENTIALS"
  fi
  DSH_SETTINGS_PATH="$(expand_path "$DSH_DISPLAY_SETTINGS")"
  DSH_ROOT_DIR="$(dsh_root_from_config "$DSH_SETTINGS_PATH")"
  DSH_CREDENTIALS_PATH="$(expand_path "$DSH_DISPLAY_CREDENTIALS")"
  CONFIG_PATH="$DSH_SETTINGS_PATH"
  CONFIG_DISPLAY="$DSH_DISPLAY_SETTINGS"
else
  info "配置文件默认路径: ${BOLD}${CHOSEN_CONFIG_PATH}${RESET}"
  if confirm "使用此路径?" "y"; then
    CONFIG_DISPLAY="$CHOSEN_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$CHOSEN_CONFIG_PATH")"
  else
    prompt_input CONFIG_DISPLAY "输入配置文件路径" "$CHOSEN_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$CONFIG_DISPLAY")"
  fi
fi

fi  # end if ! $ARG_NONINTERACTIVE

# ─── Write Functions ──────────────────────────────────────────────────────────

write_claude_code() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/claude-code/${INSTANCE_ID}"

  local write_fresh=false

  if [[ -f "$filepath" && -s "$filepath" ]]; then
    # File exists and is non-empty — try to merge
    local tmp
    tmp=$(mktemp)
    if jq --arg url "$base_url" \
          --arg key "$USER_KEY" \
          --arg model "$MODEL_ID" \
          '.env = (.env // {}) |
           .env.ANTHROPIC_BASE_URL = $url |
           .env.ANTHROPIC_AUTH_TOKEN = $key |
           .env.ANTHROPIC_MODEL = $model |
           .env.ANTHROPIC_DEFAULT_HAIKU_MODEL = $model |
           .env.ANTHROPIC_DEFAULT_SONNET_MODEL = $model |
           .env.ANTHROPIC_DEFAULT_OPUS_MODEL = $model |
           .env.CLAUDE_CODE_SUBAGENT_MODEL = $model' \
          "$filepath" > "$tmp" 2>/dev/null && [[ -s "$tmp" ]]; then
      mv "$tmp" "$filepath"
    else
      rm -f "$tmp"
      warn "现有 ${filepath} 不是合法 JSON，将覆盖写入"
      write_fresh=true
    fi
  else
    write_fresh=true
  fi

  if $write_fresh; then
    cat > "$filepath" <<EOF
{
  "env": {
    "ANTHROPIC_BASE_URL": "${base_url}",
    "ANTHROPIC_AUTH_TOKEN": "${USER_KEY}",
    "ANTHROPIC_MODEL": "${MODEL_ID}",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "${MODEL_ID}",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "${MODEL_ID}",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "${MODEL_ID}",
    "CLAUDE_CODE_SUBAGENT_MODEL": "${MODEL_ID}"
  }
}
EOF
  fi
  success "已写入 ${filepath}"
  echo ""
  info "启动方式:"
  echo -e "  ${GREEN}claude${RESET}   ${DIM}# 直接启动，会从 settings.json 读取 env${RESET}"
  echo -e "  ${DIM}或: claude --model ${MODEL_ID}${RESET}"
}

write_codebuddy() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/codebuddy/${INSTANCE_ID}"
  local new_entry
  new_entry=$(jq -n \
    --arg id "$MODEL_ID" \
    --arg url "$base_url" \
    --arg key "$USER_KEY" \
    '{
      id: $id,
      name: "proxy-memory-agent",
      vendor: "claude",
      apiKey: $key,
      maxInputTokens: 200000,
      url: $url,
      supportsToolCall: true,
      supportsImages: true
    }')

  if [[ -f "$filepath" ]]; then
    local tmp
    tmp=$(mktemp)
    # Remove existing entry with same id, then append
    jq --arg id "$MODEL_ID" --argjson entry "$new_entry" \
      '.models = ([(.models // [])[] | select(.id != $id)] + [$entry])' \
      "$filepath" > "$tmp"
    mv "$tmp" "$filepath"
  else
    jq -n --argjson entry "$new_entry" '{ models: [$entry] }' > "$filepath"
  fi
  success "已写入 ${filepath}"
  echo ""
  info "启动方式: 在 CodeBuddy 对话框中选择模型 ${BOLD}proxy-memory-agent${RESET}"
}

write_codex() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/codex/${INSTANCE_ID}"

  if [[ -f "$filepath" ]]; then
    # Patch existing config.toml: replace top-level proxy keys + [model_providers.team-proxy] section
    local tmp
    tmp=$(mktemp)

    # 1) Remove top-level keys we manage (model_provider, model, model_reasoning_effort, disable_response_storage)
    # 2) Remove existing [model_providers.team-proxy] section entirely (until next [section] or EOF)
    awk '
      # Skip top-level keys we will re-add
      /^model_provider[[:space:]]*=/ { next }
      /^model[[:space:]]*=/ { next }
      /^model_reasoning_effort[[:space:]]*=/ { next }
      /^disable_response_storage[[:space:]]*=/ { next }

      # Skip [model_providers.team-proxy] section
      /^\[model_providers\.team-proxy\]/ { in_section=1; next }
      in_section && /^\[/ { in_section=0 }
      in_section { next }

      { print }
    ' "$filepath" > "$tmp"

    # 2) Prepend our top-level keys (after any leading comments)
    {
      echo "# --- managed by setup-proxy.sh ---"
      echo "model_provider = \"team-proxy\""
      echo "model = \"${MODEL_ID}\""
      echo "model_reasoning_effort = \"high\""
      echo "disable_response_storage = true"
      echo "# --- end managed ---"
      echo ""
      cat "$tmp"
      echo ""
      echo "[model_providers.team-proxy]"
      echo "name       = \"TDAI team-proxy\""
      echo "wire_api   = \"responses\""
      echo "base_url   = \"${base_url}\""
      echo "experimental_bearer_token = \"${USER_KEY}\""
      echo ""
      echo "request_max_retries    = 2"
      echo "stream_max_retries     = 3"
      echo "stream_idle_timeout_ms = 120000"
    } > "${tmp}.final"
    mv "${tmp}.final" "$filepath"
    rm -f "$tmp"
  else
    # Fresh file
    cat > "$filepath" <<EOF
# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')
model_provider = "team-proxy"
model = "${MODEL_ID}"
model_reasoning_effort = "high"
disable_response_storage = true

[model_providers.team-proxy]
name       = "TDAI team-proxy"
wire_api   = "responses"
base_url   = "${base_url}"
experimental_bearer_token = "${USER_KEY}"

request_max_retries    = 2
stream_max_retries     = 3
stream_idle_timeout_ms = 120000
EOF
  fi

  success "已写入 ${filepath}"
  echo ""
  info "启动方式:"
  echo -e "  ${GREEN}codex${RESET}"
  warn "⚠️  首次对话前必须切到 Plan 模式 (Shift+Tab)，选完 Team→Agent→Task 后再切回 Agent 模式"
}

write_workbuddy() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/workbuddy/${INSTANCE_ID}"
  local new_entry
  new_entry=$(jq -n \
    --arg id "$MODEL_ID" \
    --arg url "$base_url" \
    --arg key "$USER_KEY" \
    '{
      id: $id,
      name: $id,
      vendor: "Custom",
      url: $url,
      apiKey: $key,
      supportsToolCall: true,
      supportsImages: false,
      supportsReasoning: false,
      useCustomProtocol: false
    }')

  if [[ -f "$filepath" ]]; then
    local tmp
    tmp=$(mktemp)
    # WorkBuddy models.json is a top-level array
    jq --arg id "$MODEL_ID" --argjson entry "$new_entry" \
      '[.[] | select(.id != $id)] + [$entry]' \
      "$filepath" > "$tmp"
    mv "$tmp" "$filepath"
  else
    jq -n --argjson entry "$new_entry" '[$entry]' > "$filepath"
  fi
  success "已写入 ${filepath}"
  echo ""
  info "启动方式: 在 WorkBuddy 自定义模型列表中选择 ${BOLD}${MODEL_ID}${RESET}"
}

write_dsh() {
  local patch_path="$1"
  local credentials_path="$DSH_CREDENTIALS_PATH"
  local dsh_dir="${DSH_ROOT_DIR:-$(dsh_root_from_config "$patch_path")}"

  if [[ -z "$USER_KEY" ]]; then
    error "User Key 不能为空，已中止写入以保护现有配置"
    return 1
  fi
  if [[ -d "$patch_path" || -d "$credentials_path" ]]; then
    error "目标配置路径不能是目录 (${patch_path} / ${credentials_path})，已中止写入"
    return 1
  fi

  local base_url="${PROXY_HOST}/dsh/${INSTANCE_ID}"
  local quoted_model quoted_key
  quoted_model="$(yaml_quote "$MODEL_ID")"
  quoted_key="$(yaml_quote "$USER_KEY")"

  local tmp_patch tmp_cred
  tmp_patch=$(mktemp)
  tmp_cred=$(mktemp)

  # 1) Stage cordis.patch.yml (dsh v0.2+ top-level block YAML sequence).
  #    Fail closed if an existing file uses a non-empty flow array ([...]) or non-sequence root
  #    so we never corrupt user configuration.
  local preserved_patch=""
  if [[ -f "$patch_path" && -s "$patch_path" ]]; then
    if ! awk '
      {
        sub(/\r$/, "")
        if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
        if ($0 ~ /^[[:space:]]*\[\][[:space:]]*(#.*)?$/) next
        if ($0 ~ /^-[[:space:]]*[{[]/) exit 1
        if (!seen_nonempty) {
          seen_nonempty = 1
          if ($0 !~ /^-([[:space:]]|$)/) exit 1
        } else if ($0 !~ /^[[:space:]]+/ && $0 !~ /^-([[:space:]]|$)/) {
          exit 1
        }
      }
    ' "$patch_path"; then
      rm -f "$tmp_patch" "$tmp_cred"
      error "现有 ${patch_path} 不是标准多行 YAML 数组（例如行内数组/对象、多文档 --- 或旧版非数组结构），为防止损坏配置已中止写入。请手动转换为多行 YAML 数组或备份后重试。"
      return 1
    fi

    preserved_patch=$(awk '
      function flush_item() {
        if (!in_item) return
        if (!drop_item) out = out buf
        buf = ""; in_item = 0; item_indent = 0; drop_item = 0
      }
      function is_managed(s) {
        return (s ~ /^(id|"id"|'\''id'\''):[[:space:]]*["'\'']?(llm-deepseek|agent-default-model)["'\'']?[[:space:]]*(#.*)?$/ ||
                s ~ /^(name|"name"|'\''name'\''):[[:space:]]*["'\'']?@deepseek-ai\/(dsh-llm-deepseek-api-key|dsh-agent-default-model)["'\'']?[[:space:]]*(#.*)?$/)
      }
      {
        sub(/\r$/, "")
        if ($0 ~ /^# Generated by setup-proxy\.sh/) next
        if (!in_item && $0 ~ /^[[:space:]]*\[\][[:space:]]*(#.*)?$/) next
        if ($0 ~ /^-([[:space:]]|$)/) {
          flush_item()
          in_item = 1; buf = $0 "\n"
          if (match($0, /^-[[:space:]]+/)) {
            item_indent = RLENGTH
            if (is_managed(substr($0, RLENGTH + 1))) drop_item = 1
          }
          next
        }
        if (in_item) {
          buf = buf $0 "\n"
          if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
          if (!match($0, /^[[:space:]]+/)) next
          if (item_indent == 0) item_indent = RLENGTH
          if (RLENGTH == item_indent && is_managed(substr($0, RLENGTH + 1))) drop_item = 1
        } else {
          out = out $0 "\n"
        }
      }
      END {
        flush_item()
        while (sub(/\n[ \t]*$/, "", out)) {}
        if (out ~ /[^[:space:]]/) print out
      }
    ' "$patch_path")
  fi

  {
    echo "# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')"
    if [[ -n "$preserved_patch" ]]; then
      printf '%s\n\n' "$preserved_patch"
    fi
    cat <<EOF
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    # dsh 从 .credentials.yaml 的 refs 段里读 proxy user_key
    apiKeyEnv: PROXY_USER_KEY
    # ⚠️ 尾巴不要加 /v1 —— dsh v0.2+ anthropic adapter 内部拼 \${baseURL}/v1/messages
    baseURL: ${base_url}
    reasoningEffort: high
    models:
      - id: ${quoted_model}
        name: ${quoted_model}
        contextWindow: 128000
        maxTokens: 8192

- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-official
    model: ${quoted_model}
    reasoningEffort: high
EOF
  } > "$tmp_patch"

  # 2) Stage .credentials.yaml (single-pass classify + transform; fail closed on unsupported YAML).
  if [[ -f "$credentials_path" && -s "$credentials_path" ]]; then
    if ! KEYVAL="$quoted_key" awk '
      BEGIN {
        keyval = ENVIRON["KEYVAL"]
        has_refs_block = 0; has_refs_empty = 0; has_refs_bad = 0
        has_version = 0; has_records = 0; has_indent = 0; has_flow_top = 0; has_unknown = 0
        in_refs = 0; ref_indent = ""
      }
      {
        sub(/\r$/, ""); lines[NR] = $0
        if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
        if ($0 ~ /^refs:[[:space:]]*(#.*)?$/) {
          if (has_refs_block || has_refs_empty) has_refs_bad = 1
          has_refs_block = 1; in_refs = 1; next
        }
        if (in_refs && $0 ~ /^[^[:space:]#]/) in_refs = 0
        if (in_refs) {
          if ($0 ~ /^[[:space:]]+(PROXY_USER_KEY|"PROXY_USER_KEY"|'\''PROXY_USER_KEY'\'')[[:space:]]*:[[:space:]]*([|>][+0-9-]*([[:space:]]+#.*)?|#.*)?$/) {
            has_refs_bad = 1; next
          }
          if ($0 !~ /^[[:space:]]+([A-Za-z0-9_.-]+|"[^"]+"|'\''[^'\'']+'\'')[[:space:]]*:/) {
            has_refs_bad = 1; next
          }
          match($0, /^[[:space:]]+/)
          cur_ind = substr($0, RSTART, RLENGTH)
          if (ref_indent == "") ref_indent = cur_ind
          else if (cur_ind != ref_indent) has_refs_bad = 1
          has_indent = 1; next
        }
        if ($0 ~ /^refs:[[:space:]]*\{[[:space:]]*\}[[:space:]]*(#.*)?$/) {
          if (has_refs_block || has_refs_empty) has_refs_bad = 1
          has_refs_empty = 1; next
        }
        if ($0 ~ /^(refs|"refs"|'\''refs'\'')[[:space:]]*:/) { has_refs_bad = 1; next }
        if ($0 ~ /^(version|"version"|'\''version'\'')[[:space:]]*:/) {
          if ($0 !~ /^(version|"version"|'\''version'\'')[[:space:]]*:[[:space:]]*1([[:space:]]+#.*)?[[:space:]]*$/) {
            has_refs_bad = 1
          }
          has_version = 1; next
        }
        if ($0 ~ /^(records|"records"|'\''records'\'')[[:space:]]*:/) { has_records = 1; next }
        if ($0 ~ /^[[:space:]]+/) { has_indent = 1; next }
        if ($0 ~ /^([A-Za-z0-9_.-]+|"[^"]+"|'\''[^'\'']+'\'')[[:space:]]*:[[:space:]]*[{[]/) { has_flow_top = 1; next }
        if ($0 ~ /^([A-Za-z0-9_.-]+|"[A-Za-z0-9_.-]+"|'\''[A-Za-z0-9_.-]+'\'')[[:space:]]*:/) next
        has_unknown = 1
      }
      END {
        if (has_refs_bad || has_unknown) exit 2
        if (has_refs_block) {
          if (ref_indent == "") ref_indent = "  "
          if (!has_version) print "version: 1"
          in_refs = 0; replaced = 0
          for (i = 1; i <= NR; i++) {
            line = lines[i]
            if (line ~ /^refs:[[:space:]]*(#.*)?$/) { print line; in_refs = 1; continue }
            if (in_refs) {
              if (line ~ /^[[:space:]]+(PROXY_USER_KEY|"PROXY_USER_KEY"|'\''PROXY_USER_KEY'\'')[[:space:]]*:/) {
                if (!replaced) {
                  match(line, /^[[:space:]]+/)
                  print substr(line, RSTART, RLENGTH) "PROXY_USER_KEY: " keyval
                  replaced = 1
                }
                continue
              }
              if (line ~ /^[^[:space:]#]/) {
                if (!replaced) { print ref_indent "PROXY_USER_KEY: " keyval; replaced = 1 }
                in_refs = 0
              }
            }
            print line
          }
          if (in_refs && !replaced) print ref_indent "PROXY_USER_KEY: " keyval
        } else if (has_refs_empty) {
          if (!has_version) print "version: 1"
          for (i = 1; i <= NR; i++) {
            if (lines[i] ~ /^refs:[[:space:]]*\{[[:space:]]*\}[[:space:]]*(#.*)?$/) {
              print "refs:\n  PROXY_USER_KEY: " keyval
            } else {
              print lines[i]
            }
          }
        } else if (has_version || has_records) {
          if (!has_version) print "version: 1"
          for (i = 1; i <= NR; i++) print lines[i]
          print "refs:\n  PROXY_USER_KEY: " keyval
        } else if (!has_indent && !has_flow_top) {
          print "version: 1\nrefs:\n  PROXY_USER_KEY: " keyval
          for (i = 1; i <= NR; i++) {
            if (lines[i] ~ /^[[:space:]]*#/ || lines[i] ~ /^[[:space:]]*$/) continue
            if (lines[i] ~ /^(PROXY_USER_KEY|"PROXY_USER_KEY"|'\''PROXY_USER_KEY'\'')[[:space:]]*:/) continue
            print "  " lines[i]
          }
        } else {
          exit 2
        }
      }
    ' "$credentials_path" > "$tmp_cred"; then
      rm -f "$tmp_patch" "$tmp_cred"
      error "现有 ${credentials_path} 使用了无法安全无损合并的 YAML 结构（例如行内对象 refs: {...} 或多行块标量）。为避免丢失已有凭据，已保留原文件未做任何修改。"
      return 1
    fi
  else
    printf 'version: 1\nrefs:\n  PROXY_USER_KEY: %s\n' "$quoted_key" > "$tmp_cred"
  fi

  # 3) Validate BOTH staged files before touching any target file
  local v_rc=0
  validate_yaml_file "$tmp_patch" "array" || v_rc=$?
  if [[ "$v_rc" -ne 0 && "$v_rc" -ne 2 ]]; then
    rm -f "$tmp_patch" "$tmp_cred"
    error "生成的 cordis.patch.yml 未通过 YAML 校验，已中止写入并保留原文件"
    return 1
  fi
  v_rc=0
  validate_yaml_file "$tmp_cred" "object" "$USER_KEY" || v_rc=$?
  if [[ "$v_rc" -ne 0 && "$v_rc" -ne 2 ]]; then
    rm -f "$tmp_patch" "$tmp_cred"
    error "生成的 .credentials.yaml 未通过 YAML 校验，已中止写入并保留原文件"
    return 1
  fi

  # 4) Back up and commit staged files; roll back patch_path if credentials commit fails
  ensure_dir "$patch_path"
  ensure_dir "$credentials_path"
  mkdir -p "$dsh_dir"

  local patch_existed=false patch_bak=""
  if [[ -f "$patch_path" ]]; then
    patch_existed=true
    patch_bak="${patch_path}.bak.$(date +%Y%m%d_%H%M%S)"
    cp -p "$patch_path" "$patch_bak"
    info "Backed up: ${DIM}${patch_bak}${RESET}"
  fi
  backup_file "$credentials_path"

  if ! mv "$tmp_patch" "$patch_path"; then
    rm -f "$tmp_patch" "$tmp_cred"
    error "写入 ${patch_path} 失败，原配置未改动"
    return 1
  fi
  if ! mv "$tmp_cred" "$credentials_path"; then
    rm -f "$tmp_cred"
    if $patch_existed && [[ -n "$patch_bak" && -f "$patch_bak" ]]; then
      cp -p "$patch_bak" "$patch_path" 2>/dev/null || true
    else
      rm -f "$patch_path" 2>/dev/null || true
    fi
    error "写入 ${credentials_path} 失败，已回滚 ${patch_path}"
    return 1
  fi

  # Set permissions (dsh hard-checks these)
  chmod 700 "$dsh_dir"
  chmod 600 "$credentials_path"

  success "已写入 ${patch_path}"
  success "已写入 ${credentials_path}"
  info "权限已设置: chmod 700 ${dsh_dir}, chmod 600 ${credentials_path}"
  warn "提示: ${credentials_path} (refs.PROXY_USER_KEY) 为 Web/桌面版所有 dsh profile 共享"
  echo ""
  info "启动方式 (dsh v0.2+):"
  echo -e "  ${GREEN}dsh web --no-open --port 3081 --host 127.0.0.1${RESET}   ${DIM}# Web UI 模式 (读取 profiles/web/cordis.patch.yml)${RESET}"
  echo -e "  ${DIM}# 桌面版可在「设置 → 模型 → DeepSeek (deepseek-official)」配置，或指定 --config-path ~/.dsh/profiles/desktop/cordis.patch.yml${RESET}"
}

write_hermes() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/hermes/${INSTANCE_ID}"

  cat > "$filepath" <<EOF
# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')
model:
  default: ${MODEL_ID}
  provider: custom
  base_url: ${base_url}
  api_key: ${USER_KEY}
  extra_headers:
    x-team-id: "${TEAM_ID}"
    x-agent-id: "${AGENT_ID}"
    x-task-id: "${TASK_ID}"
    x-conversation-id: "${CONVERSATION_ID}"
EOF

  success "已写入 ${filepath}"
  echo ""
  warn "⚠️  注意事项:"
  echo -e "  • x-conversation-id 标识当前会话，${BOLD}每次新对话需手动更换${RESET}"
  echo -e "  • x-task-id 当前版本必填，无 Task 可填 'no-task'"
  echo -e "  • 切换 Team/Agent/Task 需编辑配置文件"
}

write_openclaw() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/openclaw/${INSTANCE_ID}"

  local provider_block
  provider_block=$(jq -n \
    --arg url "$base_url" \
    --arg key "$USER_KEY" \
    --arg tid "$TEAM_ID" \
    --arg aid "$AGENT_ID" \
    --arg taskid "$TASK_ID" \
    --arg convid "$CONVERSATION_ID" \
    --arg model "$MODEL_ID" \
    '{
      baseUrl: $url,
      apiKey: $key,
      api: "openai-completions",
      headers: {
        "x-team-id": $tid,
        "x-agent-id": $aid,
        "x-task-id": $taskid,
        "x-conversation-id": $convid
      },
      request: { allowPrivateNetwork: true },
      models: [{
        id: $model,
        name: $model,
        reasoning: false,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 32000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }]
    }')

  if [[ -f "$filepath" ]]; then
    local tmp
    tmp=$(mktemp)
    # Merge provider into existing openclaw.json
    jq --argjson provider "$provider_block" \
      '.models = (.models // {}) |
       .models.mode = (.models.mode // "merge") |
       .models.providers = (.models.providers // {}) |
       .models.providers["memory-proxy"] = $provider' \
      "$filepath" > "$tmp"
    mv "$tmp" "$filepath"
  else
    jq -n --argjson provider "$provider_block" \
      '{ models: { mode: "merge", providers: { "memory-proxy": $provider } } }' \
      > "$filepath"
  fi
  success "已写入 ${filepath}"
  echo ""
  warn "⚠️  注意事项:"
  echo -e "  • x-conversation-id 标识当前会话，${BOLD}每次新对话需手动更换${RESET}"
  echo -e "  • x-task-id 当前版本必填，无 Task 可填 'no-task'"
  echo -e "  • 在 OpenClaw 中选择 provider 为 ${BOLD}memory-proxy${RESET}，模型选 ${BOLD}${MODEL_ID}${RESET}"
}

# ─── Execute Write ────────────────────────────────────────────────────────────
case "$CHOSEN_AGENT" in
  claude-code) write_claude_code "$CONFIG_PATH" ;;
  codebuddy)   write_codebuddy "$CONFIG_PATH" ;;
  codex)       write_codex "$CONFIG_PATH" ;;
  workbuddy)   write_workbuddy "$CONFIG_PATH" ;;
  dsh)         write_dsh "$CONFIG_PATH" ;;
  hermes)      write_hermes "$CONFIG_PATH" ;;
  openclaw)    write_openclaw "$CONFIG_PATH" ;;
esac

# ━━━ Summary ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
echo ""
echo -e "${BOLD}${GREEN}═══ 配置完成 ═══${RESET}"
echo ""
echo -e "  Agent:     ${BOLD}${CHOSEN_AGENT}${RESET}"
echo -e "  Proxy:     ${PROXY_HOST}"
echo -e "  Instance:  ${INSTANCE_ID}"
echo -e "  Model:     ${MODEL_ID}"
echo -e "  Config:    ${CONFIG_DISPLAY}"
if [[ "$CHOSEN_AGENT" == "dsh" ]]; then
  echo -e "  Creds:     ${DSH_DISPLAY_CREDENTIALS}"
fi
if [[ -n "$TEAM_ID" ]]; then
  echo -e "  Team ID:   ${TEAM_ID}"
  echo -e "  Agent ID:  ${AGENT_ID}"
  echo -e "  Task ID:   ${TASK_ID}"
  echo -e "  Conv ID:   ${CONVERSATION_ID}"
fi
echo ""
# Model switch reminder (per agent)
case "$CHOSEN_AGENT" in
  claude-code)
    warn "使用时直接运行 claude 即可，模型已通过 settings.json 指定为 ${MODEL_ID}"
    ;;
  codebuddy)
    warn "使用时需在 CodeBuddy 对话框中切换模型为 ${BOLD}proxy-memory-agent${RESET} (${MODEL_ID}) 才会走 Proxy"
    ;;
  codex)
    warn "使用时直接运行 codex 即可，config.toml 已指定 model = ${MODEL_ID}"
    ;;
  workbuddy)
    warn "使用时需在 WorkBuddy 模型选择器中切换到自定义模型 ${BOLD}${MODEL_ID}${RESET} 才会走 Proxy"
    ;;
  dsh)
    warn "使用时启动 dsh web 或桌面版即可，cordis.patch.yml 已指定 deepseek-official 模型 (${MODEL_ID})"
    ;;
  hermes|openclaw)
    warn "使用时确保客户端选择的模型/provider 指向 Proxy 配置（${MODEL_ID}）"
    ;;
esac
echo ""
info "首次使用时会弹出 Team→Agent→Task 选择 (${CHOSEN_AGENT} 支持交互式 Form 的情况下)"
info "再次运行此脚本可配置其他 Agent"

# ━━━ Optional: Asset Import ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
echo ""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ASSET_IMPORT_SCRIPT="${SCRIPT_DIR}/asset-import.ts"

if [[ -f "$ASSET_IMPORT_SCRIPT" ]] && ! $ARG_NONINTERACTIVE; then
  header "资产导入 (可选)"
  info "检测到资产导入脚本，可以将该 Agent 的本地 skill/对话历史导入到团队记忆中"
  info "冷启动 skill 抽取固定使用 ${BOLD}严格模式${RESET}(v1 五分类 + 四维打分 gate),"
  info "只捕获高价值 SOP,减少 Background/Preference 类低价值 skill 噪音;"
  info "实时抽取(日常代理调用)仍走宽松默认模式,行为不变。"
  echo ""
  if confirm "是否导入该 Agent 的本地资产 (skill + 对话) 到团队记忆?" "n"; then
    # Determine Panel URL for asset-import
    IMPORT_PANEL_URL="${PANEL_URL:-}"
    if [[ -z "$IMPORT_PANEL_URL" ]]; then
      prompt_input IMPORT_PANEL_URL "面板后端地址 (Panel API)" "http://127.0.0.1:8125"
    fi

    # Determine team-id and agent-id for asset-import (required params)
    IMPORT_TEAM_ID=""
    IMPORT_AGENT_ID=""

    if [[ -n "$TEAM_ID" && -n "$AGENT_ID" ]]; then
      # Hermes/OpenClaw path: already picked team/agent earlier
      info "检测到之前已选择的 Team/Agent:"
      echo -e "  Team ID:  ${BOLD}${TEAM_ID}${RESET}"
      echo -e "  Agent ID: ${BOLD}${AGENT_ID}${RESET}"
      if confirm "使用上述 Team/Agent 进行资产导入?" "y"; then
        IMPORT_TEAM_ID="$TEAM_ID"
        IMPORT_AGENT_ID="$AGENT_ID"
      fi
    fi

    if [[ -z "$IMPORT_TEAM_ID" ]]; then
      info "资产导入需要指定目标 Team 和 Agent"
      prompt_input IMPORT_TEAM_ID "Team ID (从面板获取)"
      prompt_input IMPORT_AGENT_ID "Agent ID (从面板获取)"
    fi

    # Check if tsx/npx is available
    RUNNER=""
    if command -v tsx &>/dev/null; then
      RUNNER="tsx"
    elif command -v npx &>/dev/null; then
      RUNNER="npx tsx"
    fi

    IMPORT_ARGS=(--source "$CHOSEN_AGENT" --team-id "$IMPORT_TEAM_ID" --agent-id "$IMPORT_AGENT_ID")

    if [[ -z "$RUNNER" ]]; then
      warn "未找到 tsx 或 npx，无法直接运行资产导入脚本"
      info "请手动运行:"
      echo -e "  ${GREEN}PANEL_URL=${IMPORT_PANEL_URL} TDAI_SERVICE_ID=${INSTANCE_ID} TDAI_USER_KEY=${USER_KEY} \\"
      echo -e "    tsx agents/asset-import.ts ${IMPORT_ARGS[*]}${RESET}"
    else
      info "启动资产导入 (source=${CHOSEN_AGENT}, team=${IMPORT_TEAM_ID})..."
      echo -e "${DIM}────────────────────────────────────────${RESET}"
      # Hand off to asset-import — it handles its own interactive flow from here
      PANEL_URL="$IMPORT_PANEL_URL" \
      TDAI_SERVICE_ID="$INSTANCE_ID" \
      TDAI_USER_KEY="$USER_KEY" \
        $RUNNER "$ASSET_IMPORT_SCRIPT" "${IMPORT_ARGS[@]}" || true
      echo -e "${DIM}────────────────────────────────────────${RESET}"
      success "资产导入流程结束"
    fi
  fi
fi
echo ""
