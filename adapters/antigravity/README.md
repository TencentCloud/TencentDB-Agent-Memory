# TencentDB Agent Memory — Google Antigravity Plugin (Proxy-Free)

Official native plugin for **Google Antigravity** (**App 2.0**, **Antigravity IDE**, and **`agy` CLI**) across **Windows, macOS, and Linux**.

Because Google Antigravity uses Google-managed model channels and cannot route primary dialogue traffic through a custom `BASE_URL` proxy, this plugin connects directly to **MemoryCore (`:8420`)** and **MemoryKnowledge (`:8424`)** using Antigravity's native **Lifecycle Hooks** and **MCP (Stdio)** — with **zero external runtime dependencies** (Node.js ≥ 22 built-ins only).

## Architecture

```text
Google Antigravity (App 2.0 / IDE / agy CLI)
 ├── Lifecycle Hooks (hooks.json)
 │    ├── SessionStart  ──► MemoryCore :8420  (L3 persona + L2 index + Skills + Bound Knowledge)
 │    ├── PreInvocation ──► MemoryCore :8420  (L1 atomic recall + query-matched Skills, per-turn dedup)
 │    └── Stop          ──► transcript.jsonl  ──► incremental checkpoint/dedup ──► POST /v3/conversation/add (L0)
 │
 └── MCP Server (mcp_config.json, Stdio JSON-RPC 2.0)
      ├── Chat Memory (L0-L3) & Skills ──► MemoryCore :8420 (/v3/conversation/*, /v3/atomic/*, /v3/scenario/*, /v3/core/*, /v3/skill/*)
      └── Wiki & CodeGraph             ──► MemoryKnowledge :8424 (/v3/tools/list, /v3/tools/call)
```

## Features

- **Zero model proxy required**: Works natively with Google Antigravity App 2.0, Antigravity IDE, and `agy` CLI.
- **All 4 memory assets**: Chat Memory (`L0`–`L3`), Team Skills, LLM-Wiki (`wiki-*`), and CodeGraph (`cg-*`).
- **Agent Loadout & Team Permissions**: Supports `user_key` (`sk-mem-...`) authentication and automatically resolves your default Team / Agent / Task binding via `/v3/meta/auth/verify` + `/v3/meta/user-session-default/get`, plus bound Wiki/CodeGraph assets via `/v3/meta/agent-fixed-asset/list-with-detail`.
- **Incremental & idempotent L0 capture**: Parses native Antigravity `transcript.jsonl` incrementally using per-conversation `(step_index, fragment_index)` checkpoints and position-aware SHA-256 deduplication; persists progress after each acknowledged 100-message batch and reconciles uncertain acknowledgments via `/v3/conversation/query`; strips internal metadata tags and injected memory blocks cleanly.
- **Fail-open safety**: Hooks never block or crash Antigravity if the Memory Hub backend is offline or slow.
- **Cross-platform**: Pure Node.js ESM (`>= 22.16.0`), works identically on Windows, macOS, and Linux.

## Quick Start

### 1. Prerequisites

- Node.js ≥ 22.16.0
- Running TencentDB Agent Memory stack (`MemoryCore` on `:8420` and `MemoryKnowledge` on `:8424`)
- Your business user `user_key` (`sk-mem-...`) from the Memory Hub panel (`http://localhost:8125`), with a default Team & Agent configured (or explicit `teamId` / `agentId` / `userId`).

### 2. Install the Plugin

**Global install** (applies to all workspaces in Antigravity App 2.0 / IDE / CLI):

```bash
cd adapters/antigravity
node ./src/install.mjs --scope global \
  --core-url http://127.0.0.1:8420 \
  --knowledge-url http://127.0.0.1:8424 \
  --user-key sk-mem-your-user-key
```

**Workspace install** (team-shared under `<project>/.agents/plugins/tencentdb-agent-memory`):

```bash
node ./src/install.mjs --scope workspace --workspace /path/to/your-project \
  --core-url http://127.0.0.1:8420 \
  --knowledge-url http://127.0.0.1:8424
```

*(For workspace installs checked into Git, keep secrets out of `config.json` and pass `TDAI_USER_KEY` via environment variables.)*

### 3. Verify Installation

```bash
node ./src/install.mjs --doctor
```

Antigravity automatically discovers plugins in `~/.gemini/config/plugins/` and `<workspace>/.agents/plugins/`. You can also verify the live connection inside Antigravity by asking it to run the `memory_status` MCP tool.

## Configuration Reference

Settings are loaded in order (highest priority first):

1. Environment variables (`TDAI_*`)
2. Explicit file via `TDAI_CONFIG_PATH`
3. Workspace override `.agents/tencentdb-agent-memory.json` *(non-sensitive allowlist only: `teamId`, `agentId`, `taskId`, `hookTimeoutMs`, `mcpTimeoutMs`, `recallLimit`, `skillCharBudget`, `skillCapture`, `disabled`; cannot override service URLs or credentials)*
4. `${PLUGIN_DATA}/config.json`
5. Plugin `config.json`
6. Global `~/.gemini/config/plugins/tencentdb-agent-memory/config.json`

**Trust boundary guarantees**:
- Workspace `.agents/tencentdb-agent-memory.json` files cannot redirect `memoryCoreUrl` / `knowledgeUrl` or inject/exfiltrate `userKey`, `bearerToken`, `knowledgeToken`, `serviceId`, or `userId`.
- File-sourced credentials are origin-bound and are dropped rather than forwarded cross-origin if a higher-precedence layer changes the service URL origin.
- `MemoryKnowledge` never falls back to MemoryCore's `bearerToken` (`knowledgeToken` is isolated), `GET /health` omits auth headers, and HTTP 3xx redirects are refused.

| Config Key | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `memoryCoreUrl` | `TDAI_MEMORY_CORE_URL` | `http://127.0.0.1:8420` | MemoryCore HTTP gateway URL |
| `knowledgeUrl` | `TDAI_KNOWLEDGE_URL` | `http://127.0.0.1:8424` | MemoryKnowledge HTTP service URL |
| `serviceId` | `TDAI_SERVICE_ID` | `default` | `x-tdai-service-id` tenant/space header |
| `userKey` | `TDAI_USER_KEY` / `TDAI_MEMORY_KEY` | `""` | User API key (`sk-mem-...`) for `x-tdai-user-key` |
| `bearerToken` | `TDAI_BEARER_TOKEN` / `KERNEL_AUTH_TOKEN` | `""` | Optional Layer-1 Bearer token for MemoryCore |
| `knowledgeToken` | `TDAI_KNOWLEDGE_TOKEN` / `KNOWLEDGE_SERVICE_KEY` | `""` | Optional Bearer token for MemoryKnowledge |
| `teamId` | `TDAI_TEAM_ID` | `""` | Explicit Team ID (optional when resolved via `userKey`) |
| `agentId` | `TDAI_AGENT_ID` | `""` | Explicit Agent ID (optional when resolved via `userKey`) |
| `userId` | `TDAI_USER_ID` | `""` | Explicit User ID (optional when resolved via `userKey`) |
| `taskId` | `TDAI_TASK_ID` | `default` | Task ID (`default` for unbound task) |
| `recallLimit` | `TDAI_RECALL_LIMIT` | `5` | Max L1 memories injected per turn |
| `skillCharBudget` | `TDAI_SKILL_CHAR_BUDGET` | `4000` | Character budget for `/v3/skill/listing` |
| `skillCapture` | `TDAI_SKILL_CAPTURE` | `false` | Also forward turns to `/v3/skill/conversation/add` |
| `disabled` | `TDAI_DISABLED` | `false` | Temporarily disable hooks without uninstalling |

## Exposed MCP Tools

| Tool | Layer / Service | Description |
| :--- | :--- | :--- |
| `memory_status` | Core + Knowledge | Health checks and resolved Team / Agent / User / Task identity |
| `memory_search` | L1 (`:8420`) | Search atomic memories (`/v3/atomic/search`) |
| `memory_conversations_search` | L0 (`:8420`) | Search raw conversation logs (`/v3/conversation/search`) |
| `memory_add_conversation` | L0 (`:8420`) | Persist conversation messages (`/v3/conversation/add`) |
| `memory_scenarios_list` | L2 (`:8420`) | List scenario files (`/v3/scenario/ls`) |
| `memory_scenario_read` | L2 (`:8420`) | Read scenario markdown (`/v3/scenario/read`) |
| `memory_core_read` | L3 (`:8420`) | Read core persona memory (`/v3/core/read`) |
| `skill_search` | Skills (`:8420`) | Search team/agent skills (`/v3/skill/search`) |
| `skill_get` | Skills (`:8420`) | Load full `SKILL.md` by ID or name (`/v3/skill/get`, `/v3/skill/get-by-name`) |
| `knowledge_list` | Knowledge (`:8420`) | Discover bound & team-level `wiki-*` / `cg-*` resources |
| `knowledge_tools_list` | Knowledge (`:8424`) | Bridge `/v3/tools/list` for a specific Wiki or CodeGraph |
| `knowledge_tool_call` | Knowledge (`:8424`) | Bridge `/v3/tools/call` (Wiki `search`/`read_page`, CodeGraph `explore`/`callers`/`callees`/`impact`, etc.) |

## Running Tests

```bash
cd adapters/antigravity
npm test
```

## Uninstall

```bash
node ./src/install.mjs --uninstall --scope global
```
