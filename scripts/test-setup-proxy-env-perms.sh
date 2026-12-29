#!/usr/bin/env bash
# 回归：write_gateway_env 只收紧脚本自己新建的目录，不改已有目录权限（PR #2316 review）
# 用法：bash scripts/test-setup-proxy-env-perms.sh [repo-root]
set -euo pipefail

repo_root="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# 只提取被测函数，不执行向导主体；两份镜像脚本逐份验收
sed -n '/^backup_file() {/,/^}/p; /^write_gateway_env() {/,/^}/p' \
  "$repo_root/agents/setup-proxy.sh" > "$tmp/funcs-main.sh"
sed -n '/^backup_file() {/,/^}/p; /^write_gateway_env() {/,/^}/p' \
  "$repo_root/agents/skills/setup-proxy/setup-proxy.sh" > "$tmp/funcs-mirror.sh"

cat > "$tmp/case.sh" <<'CASE'
#!/usr/bin/env bash
set -euo pipefail
funcs="$1"; root="$2"
info() { :; }
success() { :; }
warn() { :; }
PROXY_HOST="http://127.0.0.1:8096"
CHOSEN_AGENT="antigravity"
INSTANCE_ID="inst-1"
USER_KEY="key-1"
MODEL_ID="model-1"
TEAM_ID="team-1"
AGENT_ID="agent-1"
TASK_ID="task-1"
CONVERSATION_ID="conv-1"
source "$funcs"
mode() { stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1"; }
symmode() { stat -f '%Sp' "$1" 2>/dev/null || stat -c '%A' "$1"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# 已有目录 755：不能被改成 700
mkdir -p "$root/existing"; chmod 755 "$root/existing"
write_gateway_env "$root/existing/memory-proxy.env" >/dev/null
[[ "$(mode "$root/existing")" == "755" ]] || fail "已有目录 755 被改成了 $(mode "$root/existing")"

# 已有目录带 sticky 位 1777：不能被清掉
mkdir -p "$root/sticky"; chmod 1777 "$root/sticky"
write_gateway_env "$root/sticky/x.env" >/dev/null
[[ "$(symmode "$root/sticky")" == *t ]] || fail "已有目录 sticky 位被清掉：$(symmode "$root/sticky")"

# 脚本自己新建的目录仍收紧到 700，env 文件保持 600
newdir="$root/new/nested"
write_gateway_env "$newdir/memory-proxy.env" >/dev/null
[[ "$(mode "$newdir")" == "700" ]] || fail "新建目录应为 700，实际 $(mode "$newdir")"
[[ "$(mode "$newdir/memory-proxy.env")" == "600" ]] || fail "env 文件应为 600"
CASE

for label in main mirror; do
  d="$tmp/$label"; mkdir -p "$d"
  bash "$tmp/case.sh" "$tmp/funcs-$label.sh" "$d"
  echo "PASS: $label — 已有目录 755 / sticky 1777 不变，新建目录 700，env 600"
done
