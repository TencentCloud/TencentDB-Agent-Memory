# Zcode 接入 Memory Proxy

Zcode 客户端以 **OpenAI Chat Completions** 协议接入 Memory Proxy，路径与 CodeBuddy / OpenCode 同族。

## Base URL 配置

```
http://<proxy-host>:8096/zcode/<spaceId>/v1
```

OpenAI SDK 会自动在 base URL 后拼接 `/chat/completions`，最终请求落到 `/zcode/<spaceId>/v1/chat/completions`。**不要把完整 endpoint 配成 base URL**，否则会变成 `.../v1/chat/completions/chat/completions`，白名单匹配不到。若客户端的 base URL 不带 `/v1`，也可配成 `http://<proxy-host>:8096/zcode/<spaceId>`（代理同时注册了两条路径）。

模型 ID 与代理的 `PROXY_UPSTREAM_MODEL` 保持一致，认证头用业务用户的 `sk-mem-...` key。

## 身份预选（必需）

Zcode 属 header-only 客户端：`body.tools` 只有 `bash` 等基础工具，不含 `ask_followup_question`。Proxy **不会**向 Zcode 下发交互式表单（伪造的 tool_call 会被当未知工具报错）。因此每次请求必须携带以下头完成团队/专家/任务身份预选：

- `x-team-id`
- `x-agent-id`
- `x-task-id`（可选；缺失时按 broad recall 注册）

未带这些头时，session-init 会 bypass，**记忆不会注入**。这些头的值必须在当前 user key 可见的团队/专家列表里，否则视为 mismatch 同样 bypass。可用 `/expert use`、`/expert status` 等 Hub 能力事先确认 ID。

## 当前适配状态

- **请求分类**：全部按主对话处理（`classifyRequest` 恒返 `main`）。
- **用户输入提取**：兼容裸字符串、`<user_query>` wrapper 与 text block 数组。
- **会话标识**：沿用通用请求头优先级（`x-conversation-id` / `x-session-id` / `session-id` / `x-chat-id` / `x-thread-id` 等），未命中则退化为按 keyId 的稳定 fallback。

## 待抓包验证（尚未验证，勿视为已确认）

当前没有 Zcode 真实请求样本，以下两点是**假设**，需在接入环境抓一组真实请求/响应（含首轮、续轮、可能的 title/compact 请求）后复核：

1. **会话 ID**：确认 Zcode 究竟用哪个 header（或 body 字段）标识会话。若不是通用头，需在 `MemoryProxy/src/session/session-key.ts::SESSION_HEADER_PRIORITY` 补上，否则不同请求会退化到 keyId 而串会话。验证方法：同一会话连续发两条请求，检查 proxy 日志里的 `sessionKey=` 是否一致且不是 fallback 值。
2. **辅助请求**：确认是否会发 title-gen / compact / memgen 等 auxiliary 请求。若有，需在 `MemoryProxy/src/agent-adapters/zcode.ts::classifyRequest` 补分类判据，否则这些请求会误触发 session-init / L0 写入 / skill 抽取。验证方法：grep 请求日志里的 `[request-classify] agent=zcode`，看是否存在非主对话端点或 title prompt 特征。

抓包时给 Node 客户端加 `NODE_OPTIONS='--use-env-proxy'` 才会走 `HTTPS_PROXY`（undici 默认忽略）。
