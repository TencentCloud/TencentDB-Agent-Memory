#!/usr/bin/env bash
# 远程部署脚本：把本仓库部署到目标主机（默认在本机通过 ssh 操作，
# 也可在目标机上用 local 模式直接运行）。
#
# 用法：
#   bash deploy/remote.sh                  预演（dry-run）：只读预检 + 打印将执行的命令
#   bash deploy/remote.sh --yes            实际部署
#   bash deploy/remote.sh --check          只读健康检查
#   bash deploy/remote.sh --rollback       预演回滚
#   bash deploy/remote.sh --rollback --yes 实际回滚
#
# 配置：默认读取 ~/.config/tdai/remote.env（可用 DEPLOY_CONF 指定路径），
# 需要 DEPLOY_SSH / DEPLOY_DIR；也可直接用同名环境变量覆盖文件值。
# 可选 DEPLOY_URL：设置后部署完成时从本机 curl 该地址做一次外部健康检查。
# 字段说明见 deploy/remote.env.example 与 deploy/README.md。
#
# 脚本全程不使用 sudo，只操作 tdai-memory-core / tdai-memory-hub / tdai-proxy
# 三个容器，不动目标机上的其他服务。

set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="${DEPLOY_CONF:-$HOME/.config/tdai/remote.env}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

if [[ -t 1 ]]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YLW=$'\033[33m'; C_BLU=$'\033[34m'; C_RST=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YLW=""; C_BLU=""; C_RST=""
fi

step() { printf '\n%s==> %s%s\n' "$C_BLU" "$*" "$C_RST"; }
note() { printf '    %s\n' "$*"; }
die() { printf '%s错误: %s%s\n' "$C_RED" "$*" "$C_RST" >&2; exit 1; }

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

# 打印并执行；dry-run 时只打印。
run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '%s[dry-run] %s%s\n' "$C_YLW" "$*" "$C_RST"
  else
    printf '%s+ %s%s\n' "$C_YLW" "$*" "$C_RST"
    "$@"
  fi
}

# 在目标机仓库根目录执行命令（写操作，受 dry-run 控制）。
server_exec() {
  local cmd="cd '$REMOTE_DIR' && $1"
  if [[ "$MODE" == ssh ]]; then
    run ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "$cmd"
  else
    run bash -c "$cmd"
  fi
}

# 只读命令，始终真正执行（预检、采集状态用）。
server_read() {
  local cmd="cd '$REMOTE_DIR' && $1"
  if [[ "$MODE" == ssh ]]; then
    ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "$cmd"
  else
    bash -c "$cmd"
  fi
}

load_config() {
  local env_ssh="${DEPLOY_SSH-}" env_dir="${DEPLOY_DIR-}"
  local env_mode="${DEPLOY_MODE-}" env_tag="${DEPLOY_TAG-}"
  local env_url="${DEPLOY_URL-}"
  if [[ -f "$CONFIG" ]]; then
    set -a
    # shellcheck disable=SC1090
    . "$CONFIG"
    set +a
  fi
  # 环境变量优先于配置文件
  if [[ -n "$env_ssh" ]]; then DEPLOY_SSH="$env_ssh"; fi
  if [[ -n "$env_dir" ]]; then DEPLOY_DIR="$env_dir"; fi
  if [[ -n "$env_mode" ]]; then DEPLOY_MODE="$env_mode"; fi
  if [[ -n "$env_tag" ]]; then DEPLOY_TAG="$env_tag"; fi
  if [[ -n "$env_url" ]]; then DEPLOY_URL="$env_url"; fi
}

resolve_target() {
  MODE="${DEPLOY_MODE:-}"
  if [[ -z "$MODE" ]]; then
    if [[ "$(uname -s)" == "Darwin" ]]; then MODE=ssh; else MODE=local; fi
  fi
  case "$MODE" in
    ssh|local) ;;
    *) die "DEPLOY_MODE 只能是 ssh 或 local（当前: ${MODE}）" ;;
  esac

  SSH_TARGET="${DEPLOY_SSH:-}"
  if [[ "$MODE" == local ]]; then
    REMOTE_DIR="${DEPLOY_DIR:-$ROOT}"
  else
    REMOTE_DIR="${DEPLOY_DIR:-}"
    local missing=""
    if [[ -z "$SSH_TARGET" ]]; then missing="DEPLOY_SSH"; fi
    if [[ -z "$REMOTE_DIR" ]]; then missing="${missing:+$missing, }DEPLOY_DIR"; fi
    if [[ -n "$missing" ]]; then
      die "缺少配置项: ${missing}。参考 deploy/remote.env.example 填写 ${CONFIG}，说明见 deploy/README.md"
    fi
    [[ "$SSH_TARGET" =~ ^[A-Za-z0-9_.@:-]+$ ]] || die "DEPLOY_SSH 含不支持的字符（仅支持 user@host 形式）"
    [[ "$SSH_TARGET" != -* ]] || die "DEPLOY_SSH 不能以 - 开头"
  fi

  REMOTE_DIR="${REMOTE_DIR%/}"
  [[ "$REMOTE_DIR" == /* ]] || die "DEPLOY_DIR 必须是绝对路径"
  [[ "$REMOTE_DIR" =~ ^[A-Za-z0-9_./-]+$ ]] || die "DEPLOY_DIR 含不支持的字符（不支持空格、引号等）"

  DEPLOY_URL="${DEPLOY_URL:-}"
  if [[ -n "$DEPLOY_URL" ]]; then
    [[ "$DEPLOY_URL" =~ ^https?://[^[:space:]]+$ ]] || die "DEPLOY_URL 必须是 http(s) 地址（当前: ${DEPLOY_URL}）"
  fi
}

preflight_common() {
  step "预检"
  if [[ "$MODE" == ssh ]]; then
    ssh "${SSH_OPTS[@]}" "$SSH_TARGET" true >/dev/null 2>&1 \
      || die "无法 ssh 连接目标机（检查 DEPLOY_SSH 与免密登录）"
    note "ssh 连接正常"
  fi
  server_read "git rev-parse --git-dir" >/dev/null 2>&1 \
    || die "目标目录不是 git 仓库（检查 DEPLOY_DIR）"
  server_read "test -f deploy/global-images/.env" >/dev/null 2>&1 \
    || die "目标机缺少 deploy/global-images/.env"
  server_read "docker version --format '{{.Server.Version}}'" >/dev/null 2>&1 \
    || die "目标机 docker 不可用"
  note "目标机仓库与 docker 正常"
}

# 读取三个镜像的当前完整名（repo:tag）。
load_images() {
  local raw
  raw="$(server_read "cd deploy/global-images && set -a && . ./.env && set +a && printf '%s|%s|%s\n' \"\$MEMORY_CORE_IMAGE\" \"\$MEMORY_HUB_IMAGE\" \"\$PROXY_IMAGE\"")"
  IFS='|' read -r CORE_IMAGE HUB_IMAGE PROXY_IMAGE <<< "$raw"
  [[ -n "$CORE_IMAGE" ]] || die "目标机 .env 未设置 MEMORY_CORE_IMAGE"
  [[ -n "$HUB_IMAGE" ]] || die "目标机 .env 未设置 MEMORY_HUB_IMAGE"
  [[ -n "$PROXY_IMAGE" ]] || die "目标机 .env 未设置 PROXY_IMAGE"
  CORE_REPO="${CORE_IMAGE%:*}"
  HUB_REPO="${HUB_IMAGE%:*}"
  PROXY_REPO="${PROXY_IMAGE%:*}"
}

# 读取目标机上的部署记录，决定本次需要重建哪些镜像。
plan_builds() {
  BUILD_CORE=0; BUILD_HUB=0; BUILD_PROXY=0
  local raw state_commit="" state_tag="" diff_base build_all=0 changed f
  raw="$(server_read "cat deploy/global-images/.deploy-state 2>/dev/null" || true)"
  if [[ -n "$raw" ]]; then
    state_commit="$(printf '%s\n' "$raw" | sed -n 's/^DEPLOY_COMMIT=//p' | head -n 1)"
    state_tag="$(printf '%s\n' "$raw" | sed -n 's/^DEPLOY_TAG=//p' | head -n 1)"
  fi
  STATE_TAG="$state_tag"

  diff_base="$REMOTE_HEAD"
  if [[ "$state_commit" =~ ^[0-9a-f]{7,40}$ ]] \
    && git -C "$ROOT" cat-file -e "$state_commit^{commit}" 2>/dev/null \
    && git -C "$ROOT" merge-base --is-ancestor "$state_commit" "$REF"; then
    diff_base="$state_commit"
  else
    build_all=1
  fi

  if (( build_all )); then
    BUILD_CORE=1; BUILD_HUB=1; BUILD_PROXY=1
    note "没有可用的部署记录，本次重建全部镜像"
    return 0
  fi

  changed="$(git -C "$ROOT" diff --name-only "$diff_base" "$REF")"
  if [[ -z "$changed" ]]; then
    note "自上次部署（${diff_base:0:8}）以来没有代码变更"
    return 0
  fi
  while IFS= read -r f; do
    case "$f" in
      MemoryCore/*) BUILD_CORE=1 ;;
      MemoryPanel/*|MemoryKnowledge/*|deploy/panel-knowledge-combined/*) BUILD_HUB=1 ;;
      MemoryProxy/*) BUILD_PROXY=1 ;;
    esac
  done <<< "$changed"
}

preflight_deploy() {
  preflight_common

  step "本地与目标机仓库检查"
  git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1 || die "本机不是 git 仓库: $ROOT"
  if [[ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]]; then
    die "本机有未提交的已跟踪改动，先提交再部署"
  fi
  REF="$(git -C "$ROOT" rev-parse HEAD)"
  note "本地 HEAD: ${REF:0:8}"

  local dirty
  dirty="$(server_read "git status --porcelain --untracked-files=no")" || die "读取目标机 git 状态失败"
  if [[ -n "$dirty" ]]; then
    die "目标机仓库有未提交的已跟踪改动，先处理再部署"
  fi
  REMOTE_HEAD="$(server_read "git rev-parse HEAD")"
  note "目标机 HEAD: ${REMOTE_HEAD:0:8}"

  git -C "$ROOT" cat-file -e "$REMOTE_HEAD^{commit}" 2>/dev/null \
    || die "本机缺少目标机当前提交 ${REMOTE_HEAD:0:8}，请先 fetch 对应分支"
  git -C "$ROOT" merge-base --is-ancestor "$REMOTE_HEAD" "$REF" \
    || die "目标机 HEAD 不是本机 HEAD 的祖先，无法快进合并；请先同步分支"
}

# 目标机上的健康检查脚本。端口从目标机 .env 读取，不在此处硬编码。
HEALTH_SCRIPT='
cd "$1" || exit 1
set -a
. ./.env
set +a
if [ -z "${PANEL_PORT:-}" ] || [ -z "${PROXY_PORT:-}" ]; then
  printf "error=missing-ports\n"
  exit 0
fi
state() {
  docker inspect -f "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}" "$1" 2>/dev/null || echo missing
}
code() {
  curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$1" 2>/dev/null
}
status() {
  curl -s --max-time 5 "$1" 2>/dev/null | sed -n "s/.*\"status\":\"\([a-z]*\)\".*/\1/p"
}
printf "core=%s\nhub=%s\npanel=%s\nproxy_code=%s\nproxy_status=%s\n" \
  "$(state tdai-memory-core)" \
  "$(state tdai-memory-hub)" \
  "$(code "http://127.0.0.1:${PANEL_PORT}/")" \
  "$(code "http://127.0.0.1:${PROXY_PORT}/health")" \
  "$(status "http://127.0.0.1:${PROXY_PORT}/health")"
'

remote_health_raw() {
  local env_dir="$REMOTE_DIR/deploy/global-images"
  if [[ "$MODE" == ssh ]]; then
    ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "bash -s -- '$env_dir'" <<< "$HEALTH_SCRIPT"
  else
    bash -s -- "$env_dir" <<< "$HEALTH_SCRIPT"
  fi
}

refresh_health() {
  local raw line
  raw="$(remote_health_raw 2>/dev/null || true)"
  HEALTH_CORE=""; HEALTH_HUB=""; HEALTH_PANEL=""; HEALTH_PROXY_CODE=""; HEALTH_PROXY_STATUS=""
  while IFS= read -r line; do
    case "$line" in
      core=*) HEALTH_CORE="${line#core=}" ;;
      hub=*) HEALTH_HUB="${line#hub=}" ;;
      panel=*) HEALTH_PANEL="${line#panel=}" ;;
      proxy_code=*) HEALTH_PROXY_CODE="${line#proxy_code=}" ;;
      proxy_status=*) HEALTH_PROXY_STATUS="${line#proxy_status=}" ;;
    esac
  done <<< "$raw"
}

health_ok() {
  [[ "$HEALTH_CORE" == healthy && "$HEALTH_HUB" == healthy \
    && "$HEALTH_PANEL" == 200 && "$HEALTH_PROXY_CODE" == 200 \
    && "$HEALTH_PROXY_STATUS" == ok ]]
}

print_health() {
  note "core    ${HEALTH_CORE:-unknown}"
  note "hub     ${HEALTH_HUB:-unknown}"
  note "panel   HTTP ${HEALTH_PANEL:-000}"
  note "proxy   HTTP ${HEALTH_PROXY_CODE:-000} status=${HEALTH_PROXY_STATUS:-unknown}"
}

wait_health() {
  local attempts="${1:-60}" i=1
  while (( i <= attempts )); do
    refresh_health
    if health_ok; then return 0; fi
    sleep 2
    i=$((i + 1))
  done
  return 1
}

health_gate() {
  if wait_health 60; then
    print_health
    return 0
  fi
  print_health
  note "健康检查未通过"
  return 1
}

print_state() {
  local raw commit tag at
  raw="$(server_read "cat deploy/global-images/.deploy-state 2>/dev/null" || true)"
  if [[ -z "$raw" ]]; then
    note "无（尚未用本脚本成功部署过）"
    return 0
  fi
  commit="$(printf '%s\n' "$raw" | sed -n 's/^DEPLOY_COMMIT=//p' | head -n 1)"
  tag="$(printf '%s\n' "$raw" | sed -n 's/^DEPLOY_TAG=//p' | head -n 1)"
  at="$(printf '%s\n' "$raw" | sed -n 's/^DEPLOYED_AT=//p' | head -n 1)"
  note "提交 ${commit:0:8}  镜像 tag ${tag:-unknown}  时间 ${at:-unknown}"
}

do_check() {
  preflight_common
  load_images

  step "服务状态"
  refresh_health
  print_health

  step "镜像版本"
  note "core  $CORE_IMAGE"
  note "hub   $HUB_IMAGE"
  note "proxy $PROXY_IMAGE"

  step "部署记录"
  print_state

  if health_ok; then
    printf '\n%s结果: OK%s\n' "$C_GRN" "$C_RST"
  else
    printf '\n%s结果: 失败%s\n' "$C_RED" "$C_RST"
    exit 1
  fi
}

do_deploy() {
  preflight_deploy
  load_images
  plan_builds

  if [[ -n "${DEPLOY_TAG:-}" ]]; then
    TAG="$DEPLOY_TAG"
    [[ "$TAG" =~ ^[A-Za-z0-9_.-]+$ ]] || die "DEPLOY_TAG 只能包含字母、数字、_ . -"
  else
    TAG="int$(date +%Y%m%d-%H%M%S)-$(git -C "$ROOT" rev-parse --short=8 "$REF")"
  fi

  step "部署计划"
  note "提交 ${REF:0:8} -> 镜像 tag $TAG"
  if (( BUILD_CORE )); then note "core   重建"; else note "core   无需重建"; fi
  if (( BUILD_HUB )); then note "hub    重建"; else note "hub    无需重建"; fi
  if (( BUILD_PROXY )); then note "proxy  重建"; else note "proxy  无需重建"; fi

  step "1/5 同步源码"
  if [[ "$REMOTE_HEAD" == "$REF" ]]; then
    note "目标机已是最新提交，跳过同步"
  elif [[ "$MODE" == local ]]; then
    note "local 模式：脚本就在目标机上，跳过同步"
  else
    BUNDLE="/tmp/tdai-deploy-$$-$(date +%s).bundle"
    run git -C "$ROOT" bundle create "$BUNDLE" "$REMOTE_HEAD..$REF"
    run scp -q -o BatchMode=yes -o ConnectTimeout=10 "$BUNDLE" "$SSH_TARGET:/tmp/$(basename "$BUNDLE")"
    server_exec "git fetch /tmp/$(basename "$BUNDLE") HEAD && git merge --ff-only FETCH_HEAD && rm -f /tmp/$(basename "$BUNDLE")"
  fi

  step "2/5 构建镜像"
  BUILT_ANY=0
  if (( BUILD_CORE )); then
    server_exec "cd MemoryCore && docker build -t '$CORE_REPO:$TAG' ."
    BUILT_ANY=1
  fi
  if (( BUILD_HUB )); then
    server_exec "cd deploy/panel-knowledge-combined && IMAGE_NAME='$HUB_REPO' IMAGE_TAG='$TAG' ./build.sh"
    BUILT_ANY=1
  fi
  if (( BUILD_PROXY )); then
    server_exec "cd MemoryProxy && docker build -t '$PROXY_REPO:$TAG' ."
    BUILT_ANY=1
  fi
  if (( BUILT_ANY == 0 )); then
    note "没有需要重建的镜像"
  fi

  step "3/5 更新镜像配置"
  BACKUP=""
  if (( BUILT_ANY )); then
    BACKUP=".env.bak.deploy-$(date +%Y%m%d-%H%M%S)"
    server_exec "cd deploy/global-images && cp -p .env '$BACKUP'"
    if (( BUILD_CORE )); then
      server_exec "cd deploy/global-images && . ./_lib.sh && set_env_value MEMORY_CORE_IMAGE '$CORE_REPO:$TAG' .env"
    fi
    if (( BUILD_HUB )); then
      server_exec "cd deploy/global-images && . ./_lib.sh && set_env_value MEMORY_HUB_IMAGE '$HUB_REPO:$TAG' .env"
    fi
    if (( BUILD_PROXY )); then
      server_exec "cd deploy/global-images && . ./_lib.sh && set_env_value PROXY_IMAGE '$PROXY_REPO:$TAG' .env"
    fi
    note "已备份原配置: $BACKUP"
  else
    note "镜像未变化，不修改 .env"
  fi

  step "4/5 重启服务"
  if (( BUILT_ANY )); then
    if (( BUILD_CORE )); then
      server_exec "cd deploy/global-images && PULL=0 ./start-memory-core.sh"
    fi
    if (( BUILD_HUB )); then
      server_exec "cd deploy/global-images && PULL=0 ./start-memory-hub.sh"
    fi
    if (( BUILD_PROXY )); then
      server_exec "cd deploy/global-images && PULL=0 ./start-proxy.sh"
    fi
  else
    note "无需重启"
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    step "5/5 健康检查"
    note "dry-run 不执行健康检查；确认上述命令后加 --yes 部署"
    return 0
  fi

  step "5/5 健康检查"
  if ! health_gate; then
    if (( BUILT_ANY )); then
      note "可回滚到上一版本: bash deploy/remote.sh --rollback --yes"
    fi
    exit 1
  fi

  local state_tag="$STATE_TAG"
  if (( BUILT_ANY )); then state_tag="$TAG"; fi
  server_exec "printf 'DEPLOY_COMMIT=%s\nDEPLOY_TAG=%s\nDEPLOYED_AT=%s\n' '$REF' '$state_tag' '$(date -u +%Y-%m-%dT%H:%M:%SZ)' > deploy/global-images/.deploy-state"

  if [[ -n "$DEPLOY_URL" ]]; then
    step "外部健康检查"
    if curl -fsS -o /dev/null --max-time 10 "$DEPLOY_URL"; then
      note "外部地址正常: $DEPLOY_URL"
    else
      die "外部健康检查失败: $DEPLOY_URL"
    fi
  fi

  printf '\n%s部署完成: %s%s\n' "$C_GRN" "${REF:0:8}" "$C_RST"
}

do_rollback() {
  preflight_common

  step "查找回滚点"
  local baks bak env_lines line old_core="" old_hub="" old_proxy="" img missing=""
  baks="$(server_read "cd deploy/global-images && ls -1 .env.bak.deploy-* 2>/dev/null | grep -v '\\.applied$' | sort" || true)"
  [[ -n "$baks" ]] || die "没有可用的 .env 备份，无法自动回滚；请手动修改 deploy/global-images/.env 中的镜像 tag 后重启"
  bak="$(printf '%s\n' "$baks" | tail -n 1)"
  [[ "$bak" =~ ^\.env\.bak\.deploy-[0-9]{8}-[0-9]{6}$ ]] || die "回滚点文件名异常: $bak"

  env_lines="$(server_read "cd deploy/global-images && grep -E '^(MEMORY_CORE_IMAGE|MEMORY_HUB_IMAGE|PROXY_IMAGE)=' '$bak'" || true)"
  while IFS= read -r line; do
    case "$line" in
      MEMORY_CORE_IMAGE=*) old_core="${line#*=}" ;;
      MEMORY_HUB_IMAGE=*) old_hub="${line#*=}" ;;
      PROXY_IMAGE=*) old_proxy="${line#*=}" ;;
    esac
  done <<< "$env_lines"
  [[ -n "$old_core" && -n "$old_hub" && -n "$old_proxy" ]] || die "回滚点 $bak 缺少镜像配置"

  for img in "$old_core" "$old_hub" "$old_proxy"; do
    [[ "$img" =~ ^[A-Za-z0-9_./:@+-]+$ ]] || die "备份中的镜像名异常: $img"
    if [[ "$(server_read "docker image inspect '$img' >/dev/null 2>&1 && echo ok || echo missing")" != "ok" ]]; then
      missing="$missing $img"
    fi
  done
  if [[ -n "$missing" ]]; then
    die "以下回滚镜像在目标机不存在:$missing
请手动回滚：编辑目标机 deploy/global-images/.env 中的镜像 tag，再依次执行 PULL=0 ./start-memory-core.sh、start-memory-hub.sh、start-proxy.sh（见 deploy/README.md）"
  fi

  note "回滚点: $bak"
  note "core  -> $old_core"
  note "hub   -> $old_hub"
  note "proxy -> $old_proxy"

  step "恢复配置并重启"
  server_exec "cd deploy/global-images && cp -p '$bak' .env"
  server_exec "cd deploy/global-images && PULL=0 ./start-memory-core.sh"
  server_exec "cd deploy/global-images && PULL=0 ./start-memory-hub.sh"
  server_exec "cd deploy/global-images && PULL=0 ./start-proxy.sh"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    note "dry-run 不执行回滚；确认后加 --yes"
    return 0
  fi

  step "回滚后健康检查"
  if health_gate; then
    server_exec "cd deploy/global-images && mv '$bak' '$bak.applied' && rm -f .deploy-state"
    note "回滚完成；$bak 已标记为 .applied，下次回滚会继续往前一个版本"
  else
    die "回滚后健康检查仍失败；备份 $bak 仍保留，请手动排查"
  fi
}

# ---- 入口 ----

ACTION=deploy
DRY_RUN=1
while (( $# )); do
  case "$1" in
    --check) ACTION=check ;;
    --rollback) ACTION=rollback ;;
    --yes|-y) DRY_RUN=0 ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1（见 --help）" ;;
  esac
  shift
done
if [[ "$ACTION" == check ]]; then DRY_RUN=0; fi

load_config
resolve_target

BUNDLE=""
cleanup() {
  if [[ -n "$BUNDLE" && -f "$BUNDLE" ]]; then rm -f "$BUNDLE"; fi
}
trap cleanup EXIT

on_error() {
  local rc=$?
  printf '%s失败 (exit %s)；脚本已停止，未自动回滚。%s\n' "$C_RED" "$rc" "$C_RST" >&2
}
trap on_error ERR

case "$ACTION" in
  deploy) do_deploy ;;
  check) do_check ;;
  rollback) do_rollback ;;
esac