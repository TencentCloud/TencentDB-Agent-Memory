# Antigravity 接入 Agent Memory

> 协议：**OpenAI Chat Completions**｜Session Init：**Header 预选（无交互 Form）**｜`agent-source`: `antigravity`

## 前置条件

- 已部署 MemoryProxy（默认 `:8096`），并在 MemoryPanel 创建 User / Team / Agent / Task，取得 `user_key`
- 客户端版本提供企业自建 LLM Gateway 配置面（`AGY_LLM_GATEWAY_*`），`WIRE_PROTOCOL=openai`
- 上游模型名已登记在 `creditPricing.models[].modelName`，否则计费按 `unknown_model` 落 `usage_raw`

## 配置

用向导（会写一份可 source 的 env 文件并自动备份）：

```bash
bash agents/setup-proxy.sh --agent antigravity \
  --proxy-host http://<proxy-host>:8096 \
  --user-key <user_key> --model <model_id> \
  --team-id <team> --agent-id <agent> --task-id <task|no-task> --conv-id <conv>
source ~/.config/agy-gateway/memory-proxy.env
```

或手工设置：

```bash
export AGY_LLM_GATEWAY_URL="http://<proxy-host>:8096/antigravity/default/v1"
export AGY_LLM_GATEWAY_API_KEY="<user_key>"
export AGY_LLM_GATEWAY_WIRE_PROTOCOL="openai"
export AGY_LLM_GATEWAY_MODELS="<model_id_1>,<model_id_2>"
export AGY_LLM_GATEWAY_TIER_PRO="<model_id_1>"
export AGY_LLM_GATEWAY_TIER_FLASH_LITE="<model_id_2>"
```

请求头（由网关或客户端注入，Proxy 侧 `headerAutoSelect` 读取）：

```text
x-team-id: <team>
x-agent-id: <agent>
x-task-id: <task|no-task>
x-conversation-id: <conv>
```

## 适配实现

| 点 | 位置 | 说明 |
|---|---|---|
| 事实源 | `MemoryProxy/src/supported-agents.ts`、`MemoryCore/tdai-gateway.standalone.yaml` | `openai-chat` 协议 |
| 两个适配点 | `MemoryProxy/src/agent-adapters/antigravity.ts` | `classifyRequest` 主/辅助分流；`extractUserText` 走 `extractUserQueryText` |
| 策略 | `MemoryProxy/src/pipeline/strategies/agent/antigravity.ts` | `supportsSessionForm=false`、`bypassOnPresetFail=true`、`full` stage gates |
| 路由 | `MemoryProxy/src/server.ts` | 带/不带 `/v1` 的 chat/completions、aux、cost-guard/analyse marker |
| 契约 | `session/preset.ts` 的 `HEADER_ONLY_AGENTS` | header 缺失时 bypass，绝不弹 form |
| 会话键 | `session/session-key.ts` | `x-antigravity-conversation-id` 参与 fallback |

## 验证

```bash
curl -s http://<proxy-host>:8096/antigravity/default/v1/models \
  -H "Authorization: Bearer <user_key>"

curl -s -X POST http://<proxy-host>:8096/antigravity/default/v1/chat/completions \
  -H "Authorization: Bearer <user_key>" -H "Content-Type: application/json" \
  -H "x-team-id: <team>" -H "x-agent-id: <agent>" -H "x-task-id: no-task" \
  -d '{"model":"<model_id>","messages":[{"role":"user","content":"ping"}],"stream":false}'
```

单测：`cd MemoryProxy && npm test`（`src/__tests__/agent-adapters-gateway-clients.test.ts`）。

**首次请求必须带 `x-team-id` / `x-agent-id` / `x-task-id`**：这两个 agent 没有交互式 form UI，header 缺失时 session-init 走 `no-preset-headers` bypass，记忆注入与归档不生效。`setup-proxy.sh` 生成的 env 里提供可 source 的 `TDAI_HEADER_TEAM_ID` / `TDAI_HEADER_AGENT_ID` / `TDAI_HEADER_TASK_ID` / `TDAI_HEADER_CONVERSATION_ID`，由网关或客户端注入同名 header（见 SKILL.md Step 6/8）。

## 已知限制

- **模型清单上限 32**：`AGY_LLM_GATEWAY_MODELS` 是纯逗号列表；走网关 discovery 超限时整批丢弃。
- **未知模型家族**：`glm-*` / `deepseek-*` 等 id 会被 LS 当未知家族压缩上下文预算；需别名成 `gemini-` / `claude-` / `gpt-` 前缀，再由别名代理还原成真实 id。
- **辅助请求分类保守**：正式抓包 fixtures 落库前，只按显式 `x-antigravity-request-kind` / `x-agy-request-purpose` 或短请求的 title/summarization system marker 判 `auxiliary`；其余恒 `main`。这两个辅助 header 是**网关侧可选注入**（非客户端原生字段）：无抓包证据时不猜 body shape/path，compaction / title 请求落 `main` 只会多走 `tryHistoryScan` / L0 / skill trigger，属降级不属错误，等抓包 fixtures 落库再收紧判据。
- 无本地资产扫盘实现（`asset-import.ts` 的 `--source` 尚未覆盖）；资产导入请用面板或通用流程。
