# Cursor 接入 Agent Memory

> 协议：**OpenAI Chat Completions**｜Session Init：**Header 预选（无交互 Form）**｜`agent-source`: `cursor`

## 前置条件

- 已部署 MemoryProxy（默认 `:8096`），并在 MemoryPanel 创建 User / Team / Agent / Task，取得 `user_key`
- 客户端启用 **localMode / 兼容 LLM Gateway** 通道，由 `CURSOR_LOCAL_AGENT_BASE_URL` 指定网关地址；该通道为客户端直连，不经过服务端代发
- 该通道在客户端升级后需重新确认开启状态（本地安装副本的配置可能被覆盖）
- Settings 中的 "Override OpenAI Base URL" 走服务端代发，对私有地址会拒绝，与本通道无关
- 上游模型名已登记在 `creditPricing.models[].modelName`

## 配置

```bash
bash agents/setup-proxy.sh --agent cursor \
  --proxy-host http://<proxy-host>:8096 \
  --user-key <user_key> --model <model_id> \
  --team-id <team> --agent-id <agent> --task-id <task|no-task> --conv-id <conv>
source ~/.cursor/memory-proxy.env
```

或手工设置：

```bash
export CURSOR_LOCAL_AGENT_BASE_URL="http://<proxy-host>:8096/cursor/default/v1"
export CURSOR_LOCAL_AGENT_API_KEY="<user_key>"
```

请求头（由网关或客户端注入）：`x-team-id` / `x-agent-id` / `x-task-id` / `x-conversation-id`。
模型下拉取自网关 `GET /v1/models` 返回的清单；如需精简，请在自有网关侧按 provider 分组或白名单过滤，Proxy 不提供专用环境变量。

## 适配实现

| 点 | 位置 | 说明 |
|---|---|---|
| 事实源 | `MemoryProxy/src/supported-agents.ts`、`MemoryCore/tdai-gateway.standalone.yaml` | `openai-chat` 协议 |
| 两个适配点 | `MemoryProxy/src/agent-adapters/cursor.ts` | `classifyRequest` 主/辅助分流；`extractUserText` 走 `extractUserQueryText` |
| 策略 | `MemoryProxy/src/pipeline/strategies/agent/cursor.ts` | `supportsSessionForm=false`、`bypassOnPresetFail=true`、`full` stage gates |
| 路由 | `MemoryProxy/src/server.ts` | 带/不带 `/v1` 的 chat/completions、aux、cost-guard/analyse marker |
| 契约 | `session/preset.ts` 的 `HEADER_ONLY_AGENTS` | header 缺失时 bypass，绝不弹 form |
| 会话键 | `session/session-key.ts` | `x-cursor-conversation-id` / `x-cursor-session-id` 参与 fallback |

## 验证

```bash
curl -s http://<proxy-host>:8096/cursor/default/v1/models -H "Authorization: Bearer <user_key>"

curl -s -X POST http://<proxy-host>:8096/cursor/default/v1/chat/completions \
  -H "Authorization: Bearer <user_key>" -H "Content-Type: application/json" \
  -H "x-team-id: <team>" -H "x-agent-id: <agent>" -H "x-task-id: no-task" \
  -d '{"model":"<model_id>","messages":[{"role":"user","content":"ping"}],"stream":false}'
```

在 Agent 面板发一句话后看网关日志：出现 `chat model=... ua=cursor ... -> 200` 即请求真的打到本地网关。
单测：`cd MemoryProxy && npm test`。

**首次请求必须带 `x-team-id` / `x-agent-id` / `x-task-id`**：身份走 header 预选，`setup-proxy.sh` 生成的 env 里提供可 source 的 `TDAI_HEADER_*` 变量，由网关或客户端注入同名 header（见 SKILL.md Step 6/8）；缺失时 session bypass，记忆注入与归档不生效。

## 已知限制

- **无交互 Form**：客户端不识别 Proxy 伪造的 `ask_followup_question` / `ask_user_question` tool_call，因此身份必须走 header 预选；缺失时 session bypass，记忆注入与归档不生效。
- **辅助请求分类保守**：只按 `x-cursor-request-purpose` / `x-cursor-request-kind` 或短请求 title/summarization system marker 判 `auxiliary`；其余恒 `main`。这两个辅助 header 是**网关侧可选注入**（非客户端原生字段）：无抓包证据时不猜 body shape/path，compaction / title 请求落 `main` 只会多走 `tryHistoryScan` / L0 / skill trigger，属降级不属错误，等正式抓包 fixtures 落库再收紧。
- 会话标识需客户端自行生成管理；`x-conversation-id` 每次新对话更换。
- 无本地资产扫盘实现（`asset-import.ts` 的 `--source` 尚未覆盖）；资产导入请用面板或通用流程。
