#!/usr/bin/env bash
# 单独拉起 memory-hub（panel + knowledge 合并镜像，端口 8125 + 8424）。
#
# 依赖：memory 需要先起来（memory-hub 里 knowledge 调 memory 做 embed/RAG）。
# 如果 memory 容器不存在，此脚本会打 warn 但仍继续（LLM_MODE=proxy 时 memory-hub
# 自身可以启动，只是 knowledge 首次调 memory 时会失败）。
#
# 用法：
#   ./start-memory-hub.sh
#
# 需要以下 LLM 参数（写在 .env）：
#   MEMORY_LLM_BASE_URL / MEMORY_LLM_API_KEY / MEMORY_LLM_MODEL

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_lib.sh
source "$SCRIPT_DIR/_lib.sh"

load_env
require_vars \
  MEMORY_HUB_IMAGE PANEL_PORT KNOWLEDGE_PORT PANEL_VOLUME \
  MEMORY_LLM_BASE_URL MEMORY_LLM_API_KEY MEMORY_LLM_MODEL \
  KNOWLEDGE_PUBLIC_BASE_URL
check_analytics_clickhouse

# 与 memory-core 保持一致的 gateway 内部凭据（默认 local，仅本地体验）
MEMORY_CORE_GATEWAY_API_KEY="${MEMORY_CORE_GATEWAY_API_KEY:-local}"

# 确保 Panel ↔ Knowledge 服务间鉴权 key 存在（首次自动生成并回写 .env）
ensure_knowledge_service_key

# Panel UI "客户端接入地址"卡片显示的 base URL（供 CodeBuddy / ClaudeCode 拷贝使用）。
# 开源本地部署 core 和 proxy 分开跑，客户端要接的是 proxy，不是 core/gateway。
#
# 默认按下面顺序探测宿主机对外可达地址：
#   1) Linux 上 `hostname -I` 首个非 127 的 IPv4（LAN IP）
#   2) macOS 上常见网卡（en0 / en1）的 IPv4
#   3) Windows（Git Bash 等）上默认路由所在网卡的 IPv4
#   4) 以上都失败 → localhost（仅同机使用，跨机需要用户显式设 MEMORY_HUB_PROXY_PUBLIC_URL）
#
# 显式设了 MEMORY_HUB_PROXY_PUBLIC_URL 环境变量则完全按你给的值来。
# 显式设为空字符串则 Panel 前端回落到 gateway_endpoint（老行为）。
# Panel 后端 → Kernel 的转发地址始终走 REMOTE_INSTANCE_URL，不受此变量影响。
# 每一步的结果都要是合法 IPv4 才采纳：探测命令出错时可能把帮助文本打到 stdout，
# 直接拼进 URL 会让 memory-hub 启动即崩。
is_ipv4() {
  local ip="$1" octet
  local -a octets=()
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  IFS=. read -r -a octets <<< "$ip"
  for octet in "${octets[@]}"; do
    (( 10#$octet <= 255 )) || return 1
  done
}

detect_host_ip() {
  local ip=""
  # Linux
  if command -v hostname >/dev/null 2>&1; then
    ip=$(hostname -I 2>/dev/null | tr ' ' '\n' | awk '/^[0-9]+\./ && $0 !~ /^127\./ && $0 !~ /^169\.254\./' | head -n1 || true)
    is_ipv4 "$ip" && { echo "$ip"; return; }
  fi
  # macOS（限定 Darwin：Windows 也有同名的 ipconfig.exe，不认 getifaddr，会把帮助文本打到 stdout）
  if [[ "$(uname -s 2>/dev/null || true)" == "Darwin" ]] && command -v ipconfig >/dev/null 2>&1; then
    for iface in en0 en1 en2; do
      ip=$(ipconfig getifaddr "$iface" 2>/dev/null || true)
      is_ipv4 "$ip" && { echo "$ip"; return; }
    done
  fi
  # Windows：`route print -4` 里默认路由行（0.0.0.0 0.0.0.0 <网关> <接口 IP> <跃点数>）
  # 取跃点数最小的接口 IP。只看数字列，不受系统语言影响；没有默认网关的
  # vEthernet（WSL / Hyper-V）等虚拟网卡也自然被排除。
  if is_windows_shell && command -v route >/dev/null 2>&1; then
    ip=$(route print -4 2>/dev/null | tr -d '\r' \
      | awk '$1 == "0.0.0.0" && $2 == "0.0.0.0" && $4 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print $5, $4 }' \
      | sort -n | head -n1 | awk '{ print $2 }' || true)
    is_ipv4 "$ip" && { echo "$ip"; return; }
  fi
  # 兜底：ip route（Linux 无 hostname -I 时）
  if command -v ip >/dev/null 2>&1; then
    ip=$(ip -4 route get 1 2>/dev/null | awk '/src/ {for (i=1;i<=NF;i++) if ($i=="src") print $(i+1); exit}' || true)
    is_ipv4 "$ip" && { echo "$ip"; return; }
  fi
  echo "localhost"
}

if [[ -z "${MEMORY_HUB_PROXY_PUBLIC_URL+x}" ]]; then
  # 未设 → 用探测出的 IP + PROXY_PORT 拼默认值
  _host_ip=$(detect_host_ip)
  MEMORY_HUB_PROXY_PUBLIC_URL="http://${_host_ip}:${PROXY_PORT:-8096}"
  info "自动探测宿主机地址: MEMORY_HUB_PROXY_PUBLIC_URL=$MEMORY_HUB_PROXY_PUBLIC_URL"
  info "  (如需覆盖，在 .env 里显式设 MEMORY_HUB_PROXY_PUBLIC_URL=http://<your-ip>:${PROXY_PORT:-8096})"
fi

CONTAINER=tdai-memory-hub
NETWORK=tdai-memory-stack

if ! $DOCKER network inspect "$NETWORK" >/dev/null 2>&1; then
  info "创建 docker 网络 $NETWORK"
  $DOCKER network create "$NETWORK" >/dev/null
fi

# memory 未起来时给提醒，不阻塞
if ! $DOCKER ps --format '{{.Names}}' 2>/dev/null | grep -qx "tdai-memory-core"; then
  warn "memory-core 容器未运行。memory-hub 能启动，但 knowledge 调 memory 时会失败。"
  warn "建议先 ./start-memory-core.sh 再来这里，或直接 ./start-all.sh"
fi

pull_image "$MEMORY_HUB_IMAGE"
rm_container_if_exists "$CONTAINER"

# 内部 knowledge 通过 upstream memory 调 LLM 走 custom 模式，直接指向 MEMORY_LLM_*
# LLM_MODE=custom → 不走 memory 的 LLM proxy，而是 knowledge 直连用户提供的端点
info "启动 memory-hub (image=$MEMORY_HUB_IMAGE, panel=$PANEL_PORT knowledge=$KNOWLEDGE_PORT)"
no_pathconv $DOCKER run -d --name "$CONTAINER" \
  --network "$NETWORK" \
  --network-alias memory-hub \
  --add-host=host.docker.internal:host-gateway \
  -p "${PANEL_PORT}:8125" \
  -p "${KNOWLEDGE_PORT}:8424" \
  -v "${PANEL_VOLUME}:/data/knowledge" \
  -e PANEL_PORT=8125 \
  -e PANEL_FEATURE_ANALYTICS_ENABLED="${PANEL_FEATURE_ANALYTICS_ENABLED:-false}" \
  -e KNOWLEDGE_PORT=8424 \
  -e KNOWLEDGE_PUBLIC_BASE_URL="$KNOWLEDGE_PUBLIC_BASE_URL" \
  -e KNOWLEDGE_SERVICE_KEY="$KNOWLEDGE_SERVICE_KEY" \
  -e KNOWLEDGE_AUTH_TOKEN="$KNOWLEDGE_SERVICE_KEY" \
  -e KNOWLEDGE_CLICKHOUSE_ENABLED="${KNOWLEDGE_CLICKHOUSE_ENABLED:-${ANALYTICS_CLICKHOUSE_ENABLED:-false}}" \
  -e KNOWLEDGE_CLICKHOUSE_URL="${KNOWLEDGE_CLICKHOUSE_URL:-${ANALYTICS_CLICKHOUSE_ENDPOINT:-}}" \
  -e KNOWLEDGE_CLICKHOUSE_DATABASE="${KNOWLEDGE_CLICKHOUSE_DATABASE:-${ANALYTICS_CLICKHOUSE_DATABASE:-context_proxy}}" \
  -e KNOWLEDGE_CLICKHOUSE_USER="${KNOWLEDGE_CLICKHOUSE_USER:-${ANALYTICS_CLICKHOUSE_USERNAME:-default}}" \
  -e KNOWLEDGE_CLICKHOUSE_PASSWORD="${KNOWLEDGE_CLICKHOUSE_PASSWORD-${ANALYTICS_CLICKHOUSE_PASSWORD:-}}" \
  -e KNOWLEDGE_CLICKHOUSE_TABLE \
  -e KNOWLEDGE_CLICKHOUSE_FLUSH_INTERVAL_MS \
  -e KNOWLEDGE_CLICKHOUSE_FLUSH_THRESHOLD \
  -e KNOWLEDGE_CLICKHOUSE_TTL_DAYS \
  -e KNOWLEDGE_CLICKHOUSE_REQUEST_TIMEOUT_MS \
  -e REMOTE_INSTANCE_ID=default \
  -e REMOTE_INSTANCE_NAME=default \
  -e REMOTE_INSTANCE_URL="http://memory-core:8420" \
  -e REMOTE_INSTANCE_KEY="$MEMORY_CORE_GATEWAY_API_KEY" \
  -e REMOTE_INSTANCE_PROXY_URL="$MEMORY_HUB_PROXY_PUBLIC_URL" \
  -e LLM_MODE=custom \
  -e LLM_PROTOCOL="${MEMORY_LLM_PROTOCOL:-openai}" \
  -e LLM_API_KEY="$MEMORY_LLM_API_KEY" \
  -e LLM_BASE_URL="$MEMORY_LLM_BASE_URL" \
  -e LLM_MODEL="$MEMORY_LLM_MODEL" \
  -e KNOWLEDGE_LLM_BINDING_SYNC=0 \
  "$MEMORY_HUB_IMAGE" >/dev/null

wait_healthy "$CONTAINER" 120
ok "memory-hub 已启动"
ok "  Panel UI  → http://localhost:${PANEL_PORT}/"
ok "  KS Health → http://localhost:${KNOWLEDGE_PORT}/health"
