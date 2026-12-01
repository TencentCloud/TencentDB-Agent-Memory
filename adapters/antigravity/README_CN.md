# TencentDB Agent Memory — Google Antigravity 官方插件（免模型代理）

适用于 **Google Antigravity**（**App 2.0**、**Antigravity IDE** 与 **`agy` CLI**）的原生插件，跨平台支持 **Windows、macOS 和 Linux**。

由于 Google Antigravity 走 Google 托管的模型通道，无法通过修改 `BASE_URL` 将主对话流量转发至 Memory Proxy，本插件直接通过 Antigravity 原生 **Lifecycle Hooks** 与 **MCP（Stdio）** 直连 **MemoryCore（`:8420`）** 和 **MemoryKnowledge（`:8424`）**，且**零外部运行时依赖**（仅使用 Node.js ≥ 22 内置模块）。

## 工作架构

```text
Google Antigravity (App 2.0 / IDE / agy CLI)
 ├── Lifecycle Hooks (hooks.json)
 │    ├── SessionStart  ──► MemoryCore :8420  (注入 L3 画像 + L2 场景索引 + Skills 列表 + 绑定知识库)
 │    ├── PreInvocation ──► MemoryCore :8420  (按轮次去重检索 L1 记忆与匹配 Skill 并注入上下文)
 │    └── Stop          ──► transcript.jsonl  ──► 增量 checkpoint/去重 ──► POST /v3/conversation/add (写入 L0)
 │
 └── MCP Server (mcp_config.json, Stdio JSON-RPC 2.0)
      ├── Chat Memory (L0-L3) & Skills ──► MemoryCore :8420 (/v3/conversation/*, /v3/atomic/*, /v3/scenario/*, /v3/core/*, /v3/skill/*)
      └── Wiki & CodeGraph             ──► MemoryKnowledge :8424 (/v3/tools/list, /v3/tools/call)
```

## 核心能力

- **免模型代理**：无需劫持模型流量，原生覆盖 Antigravity App 2.0、Antigravity IDE 与 `agy` CLI。
- **四大记忆资产全打通**：支持 Chat Memory（`L0`–`L3`）、团队 Skills、LLM-Wiki（`wiki-*`）与 CodeGraph（`cg-*`）。
- **团队权限与 Agent Loadout 对齐**：支持 `user_key`（`sk-mem-...`）鉴权，自动通过 `/v3/meta/auth/verify` + `/v3/meta/user-session-default/get` 解析你在 Memory Hub 配置的默认 Team / Agent / Task，并通过 `/v3/meta/agent-fixed-asset/list-with-detail` 优先发现绑定给当前 Agent 的 Wiki 与 CodeGraph 资源。
- **增量去重 L0 沉淀**：在 `Stop` 钩子中增量读取 `transcript.jsonl`，按 `(step_index, fragment_index)` 持久化游标与位置感知 SHA-256 去重（保留不同步骤的合法重复消息）；每完成一个 100 条批次即落盘进度，并对超时/网络中断等不确定确认通过 `/v3/conversation/query` 对账；自动剥离 Antigravity 元数据标签与插件自身注入的记忆块。
- **Fail-Open 安全兜底**：服务端离线或超时时钩子自动降级返回 `{}`，绝不阻塞或中断 Antigravity 对话。
- **纯 Node.js 跨平台**：不依赖 bash 脚本，Windows / macOS / Linux 行为完全一致。

## 快速上手

### 1. 环境准备

- Node.js ≥ 22.16.0
- 已启动 TencentDB Agent Memory 服务端（`MemoryCore` 监听 `:8420`，`MemoryKnowledge` 监听 `:8424`）
- 在 Memory Hub 面板（`http://localhost:8125`）获取业务用户的 `user_key`（`sk-mem-...`）并设置默认 Team / Agent（或显式指定 `teamId` / `agentId` / `userId`）。

### 2. 一键安装插件

**全局安装**（安装至 `~/.gemini/config/plugins/tencentdb-agent-memory`，对所有工作区生效）：

```bash
cd adapters/antigravity
node ./src/install.mjs --scope global \
  --core-url http://127.0.0.1:8420 \
  --knowledge-url http://127.0.0.1:8424 \
  --user-key sk-mem-your-user-key
```

**项目级安装**（安装至 `<项目根目录>/.agents/plugins/tencentdb-agent-memory`）：

```bash
node ./src/install.mjs --scope workspace --workspace /path/to/your-project \
  --core-url http://127.0.0.1:8420 \
  --knowledge-url http://127.0.0.1:8424
```

> 若将项目级插件提交至 Git，请勿在 `config.json` 中明文写入 `userKey`，改用环境变量 `TDAI_USER_KEY` 传入。

### 3. 运行连通性自检

```bash
node ./src/install.mjs --doctor
```

安装完成后，Antigravity 会自动加载插件。你也可以直接在 Antigravity 对话中调用 `memory_status` 工具确认连接状态与绑定的团队资产。

## 配置优先级与参数说明

配置按以下优先级从高到低合并：

1. 环境变量（`TDAI_*`）
2. `TDAI_CONFIG_PATH` 指定的配置文件
3. 工作区覆盖文件 `.agents/tencentdb-agent-memory.json`（*仅限非敏感白名单：`teamId`、`agentId`、`taskId`、`hookTimeoutMs`、`mcpTimeoutMs`、`recallLimit`、`skillCharBudget`、`skillCapture`、`disabled`；禁止覆盖服务地址与凭据*）
4. `${PLUGIN_DATA}/config.json`
5. 插件根目录 `config.json`
6. 全局配置 `~/.gemini/config/plugins/tencentdb-agent-memory/config.json`

**信任边界保护**：
- 工作区 `.agents/tencentdb-agent-memory.json` 无法修改 `memoryCoreUrl` / `knowledgeUrl` 或覆盖 `userKey`、`bearerToken`、`knowledgeToken`、`serviceId`、`userId`，防止打开不可信仓库时将用户凭据外泄至第三方地址。
- 配置文件中的凭据与服务来源（origin）绑定：若高优先级配置将服务地址切换至不同来源，低优先级文件中的凭据会被自动丢弃而不会跨源转发。
- `MemoryKnowledge` 不会回落复用 MemoryCore 的 `bearerToken`，`GET /health` 不携带鉴权头，且客户端拒绝跟随 HTTP 3xx 重定向。

| 配置项 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `memoryCoreUrl` | `TDAI_MEMORY_CORE_URL` | `http://127.0.0.1:8420` | MemoryCore 网关地址 |
| `knowledgeUrl` | `TDAI_KNOWLEDGE_URL` | `http://127.0.0.1:8424` | MemoryKnowledge 服务地址 |
| `serviceId` | `TDAI_SERVICE_ID` | `default` | `x-tdai-service-id` 实例/空间标识 |
| `userKey` | `TDAI_USER_KEY` / `TDAI_MEMORY_KEY` | `""` | 用户密钥（`sk-mem-...`），通过 `x-tdai-user-key` 发送 |
| `bearerToken` | `TDAI_BEARER_TOKEN` / `KERNEL_AUTH_TOKEN` | `""` | 可选的 MemoryCore Layer-1 Bearer 令牌 |
| `knowledgeToken` | `TDAI_KNOWLEDGE_TOKEN` / `KNOWLEDGE_SERVICE_KEY` | `""` | 可选的 MemoryKnowledge Bearer 令牌 |
| `teamId` | `TDAI_TEAM_ID` | `""` | 显式 Team ID（配置了 `userKey` 默认绑定时可留空） |
| `agentId` | `TDAI_AGENT_ID` | `""` | 显式 Agent ID（配置了 `userKey` 默认绑定时可留空） |
| `userId` | `TDAI_USER_ID` | `""` | 显式 User ID（配置了 `userKey` 默认绑定时可留空） |
| `taskId` | `TDAI_TASK_ID` | `default` | Task ID（默认 `default`） |
| `recallLimit` | `TDAI_RECALL_LIMIT` | `5` | 每轮 `PreInvocation` 最多召回的 L1 条数 |
| `skillCharBudget` | `TDAI_SKILL_CHAR_BUDGET` | `4000` | `/v3/skill/listing` 字符预算 |
| `skillCapture` | `TDAI_SKILL_CAPTURE` | `false` | 是否在 `Stop` 钩子同步推送至 `/v3/skill/conversation/add` |
| `disabled` | `TDAI_DISABLED` | `false` | 临时禁用钩子而不卸载插件 |

## 暴露的 MCP 工具清单

| 工具名 | 所属层 / 服务 | 功能说明 |
| :--- | :--- | :--- |
| `memory_status` | Core + Knowledge | 检查 `:8420` / `:8424` 健康状态与当前解析出的 Team / Agent / User / Task |
| `memory_search` | L1（`:8420`） | 检索 L1 原子记忆（`/v3/atomic/search`） |
| `memory_conversations_search` | L0（`:8420`） | 检索 L0 原始对话记录（`/v3/conversation/search`） |
| `memory_add_conversation` | L0（`:8420`） | 手动写入对话或重要结论至 L0（`/v3/conversation/add`） |
| `memory_scenarios_list` | L2（`:8420`） | 列出 L2 场景记忆目录（`/v3/scenario/ls`） |
| `memory_scenario_read` | L2（`:8420`） | 读取指定 L2 场景文档全文（`/v3/scenario/read`） |
| `memory_core_read` | L3（`:8420`） | 读取 L3 核心画像记忆（`/v3/core/read`） |
| `skill_search` | Skills（`:8420`） | 检索团队/Agent 技能（`/v3/skill/search`） |
| `skill_get` | Skills（`:8420`） | 按 `skill_id` 或 `skill_name` 加载 `SKILL.md` 全文 |
| `knowledge_list` | Knowledge（`:8420`） | 发现绑定及团队可见的 `wiki-*` 与 `cg-*` 资源 |
| `knowledge_tools_list` | Knowledge（`:8424`） | 桥接 `/v3/tools/list`，列出指定 Wiki 或 CodeGraph 支持的只读工具 |
| `knowledge_tool_call` | Knowledge（`:8424`） | 桥接 `/v3/tools/call`（如 Wiki `search`/`read_page`、CodeGraph `explore`/`callers`/`callees`/`impact` 等） |

## 运行测试

```bash
cd adapters/antigravity
npm test
```

## 卸载插件

```bash
node ./src/install.mjs --uninstall --scope global
```
