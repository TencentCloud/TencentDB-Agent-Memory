# TDAI 全局镜像本地部署

全局三件套镜像的本地拉起脚本 —— `memory-core` + `memory-hub` + `proxy`，可各自独立运行，也能一条命令全部启动。

## 组件与端口

| 组件 | 容器名 | 镜像（Docker Hub 公开） | 宿主机端口 | 用途 |
|---|---|---|---|---|
| **memory-core** | `tdai-memory-core` | [`agentmemory/memory-core`](https://hub.docker.com/r/agentmemory/memory-core) | `8420` | 内核 gateway，记忆读写、鉴权、skill/RAG 数据面 |
| **memory-hub**  | `tdai-memory-hub`  | [`agentmemory/memory-hub`](https://hub.docker.com/r/agentmemory/memory-hub)   | `8125` / `8424` | 管理面板 (Panel) + 知识服务 (Knowledge) 合并镜像 |
| **proxy**       | `tdai-proxy`       | [`agentmemory/memory-proxy`](https://hub.docker.com/r/agentmemory/memory-proxy) | `8096` | LLM 请求转发代理，coding agent 的 API 入口 |

> 三个镜像都发布在 Docker Hub 的 [`agentmemory`](https://hub.docker.com/u/agentmemory) 命名空间下，
> 多架构（`linux/amd64` + `linux/arm64`），公开可拉、无需登录。想固定版本时把 `.env` 里的 tag 从
> `:latest` 换成具体版本即可，例如 `:1.0.0-beta.1`。
>
> 腾讯内部同事也可以覆盖到内网私仓 `mirrors.tencent.com/memory-team-control/` —— 见 `.env.example` 里
> 注释掉的备选块。

## 环境要求

- macOS / Linux，或 Windows 10/11（原生 PowerShell 入口见下文）
- Docker（Windows 使用 Docker Desktop 的 **Linux containers** 模式）
- macOS / Linux 使用 `bash` 4+（macOS 自带 3.2 也能跑）；Windows 使用 PowerShell 5.1 或 7+

## 快速开始

```bash
cd TencentDB-Agent-Memory/deploy/global-images

# 一条命令：自动复制 .env → 交互式填 LLM → 自动校验通路 → 拉起三件套
./start-all.sh
```

`start-all.sh` 现在是**交互式**的，运行时会：

1. `.env` 不存在时，自动从 `.env.example` 复制一份（无需手动 `cp`）
2. 引导你填写两组 LLM（**回车 = 保留当前默认值**）：
   - `memory 组`：`BASE_URL` / `API_KEY` / `MODEL`（协议默认 `openai`）
   - `proxy 组`：先问「是否复用 memory 组配置」，复用则跳过
3. 填完**立即检查 LLM 通路是否通**，不通会提示重新输入，直到通过
4. 把填写值**写回 `.env`** 持久化（下次启动默认复用）
5. 通过后一键拉起三件套

> 想跳过交互、直接读 `.env` 也可以：手动 `cp .env.example .env` 并填好 LLM 后，
> 运行 `./start-all.sh` 一路回车确认即可（默认值就是 `.env` 里的值）。

### Windows 原生 PowerShell

安装并启动 Docker Desktop，等待引擎就绪，确认使用 Linux 容器，然后在 PowerShell 中执行：

```powershell
cd TencentDB-Agent-Memory\deploy\global-images
.\start-all.ps1
```

脚本会从 `.env.example` 创建 `.env`，交互式填写两组 LLM 配置、预检端口和通路，再依次启动
Core、Hub、Proxy。API Key 输入隐藏；生成的 admin key 保存到 `.admin-key`，重启复用。
不依赖 Git Bash、WSL、curl 或额外 PowerShell 模块，支持包含中文和空格的仓库路径。

如果执行策略阻止脚本运行，可只对本次进程使用：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\start-all.ps1
```

也可手动复制并填好 `.env`，使用非交互模式。以下命令均在 PowerShell 中运行：

```powershell
Copy-Item .env.example .env                 # 仅首次需要；之后编辑 .env
.\verify.ps1                              # 检查环境，不启动容器
.\verify.ps1 -SkipLlm                     # 跳过外部模型通路检查
.\start-all.ps1 -NonInteractive           # 使用已有 .env 配置
$env:PULL = '1'; .\start-all.ps1 -NonInteractive  # 更新镜像后启动
.\stop-all.ps1                            # 移除容器，保留数据卷和凭据
.\stop-all.ps1 -Purge                     # 彻底删除部署数据、凭据和生成的配置
```

`start-all.ps1` 也接受 `-SkipLlm`（仍检查 Docker、必填配置和端口）。OpenAI 通路检查只请求
`/models`；Anthropic 检查会发送 `max_tokens=1` 的最小消息。没有 `/models` 的兼容上游可使用
`-SkipLlm`，由实际请求验证模型能力。

`.env` 支持 `KEY=value`、单/双引号、行尾空白后的注释和 UTF-8/CRLF；配置按字面值读取，
不执行命令或展开环境变量。包含空格、`#` 等字符的值请加引号。脚本生成的配置为合法 YAML
的 JSON 表示，以保留引号、反斜杠及 API Key 中的特殊字符。

可单独运行 `start-memory-core.ps1`、`start-memory-hub.ps1`、`start-proxy.ps1`。
完整启动默认开启 Proxy 的 auth/sessionInit/tdai 流水线；单独启动 Proxy 时可加 `-FullStack`。
Windows 的 Panel 接入地址默认是 `localhost`；供其他机器访问时，在 `.env` 中设置
`MEMORY_HUB_PROXY_PUBLIC_URL=http://<宿主机局域网IP>:8096`。

Windows 脚本同样读取 `MEMORY_CORE_STORE_MODE=mongodb` 等已有 Mongo 配置；未填 endpoint 时启动
本地 Atlas 容器。Mongo 仍是试验特性，切换后端不会迁移数据。
也支持 `.env.example` 中的可选 L3/JEV 配置；默认 `current`，显式启用 `jev` 时检查必填项，
`TYPESAFE_API_KEY` 通过容器环境变量传入，生成的配置仅保存环境变量引用。

脚本回归测试不启动 Docker、不调用外部模型，分别用两个 PowerShell 版本运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tests\windows-deploy.tests.ps1
pwsh.exe -NoProfile -File .\tests\windows-deploy.tests.ps1
```

### MongoDB 存储后端（试验特性，可选）

默认存储仍是 **sqlite**（零依赖，数据落容器卷）。MongoDB 数据面是**试验特性**，
默认关闭，不建议作为生产默认后端。开启后走 L0/L1/profile/skill 文档 + mongot
原生 BM25 检索，元数据默认同步落 Mongo：

```bash
./start-all-mongo.sh    # 与 start-all.sh 流程完全一致；写入 MEMORY_CORE_STORE_MODE=mongodb 到 .env
```

- 脚本会把 `MEMORY_CORE_STORE_MODE=mongodb` 写入 `.env`，此后 `./start-all.sh`
  也会保持 MongoDB，不会静默回退到 sqlite。要回 sqlite：注释掉该行或改为
  `sqlite`，再跑 `./start-all.sh`；
- 未设 `MONGODB_ENDPOINT` 时，脚本会自动起一个本地 `mongodb-atlas-local` 容器
  （mongod + mongot 一体，**不是**云上 Atlas；数据卷 `mongo-local-*` 持久化，
  `stop-all.sh --purge` 一并清理）；
- 想用外部 Mongo（云 Atlas / 自建带 mongot 的副本集），在 `.env` 填
  `MONGODB_ENDPOINT` 即可；
- **切换存储后端不会迁移已有数据。** sqlite 在 `MEMORY_CORE_VOLUME` 卷，mongo
  在 `mongo-local-*` 卷（或外部实例），切换后原数据仍留在原后端。当前版本需
  自行备份并手工迁移；后续版本将提供官方迁移工具。L2/L3 文件两种模式都在
  `MEMORY_CORE_VOLUME` 卷。

### 干跑校验（可选）

`verify.sh` 仍可单独使用，只检查环境不启动容器：

```bash
./verify.sh              # 默认全检（含 LLM 通路预检）
./verify.sh --skip-llm   # 跳过 LLM 检查（离线环境）
```

## LLM 通路预检

`verify.sh` 默认会预检两组 LLM 通路（`--skip-llm` 关掉）：

- **OpenAI 兼容协议**：`GET {base}/models`，只验证 API key + URL，**不消耗任何 token**
- **Anthropic 协议**：`POST {base}/v1/messages` 发 `max_tokens=1` 的最小消息，消耗 ≤ 10 token
- **memory 组** 与 **proxy 组** 独立验；若两组配置完全相同，自动跳过重复检查
- **容器已运行时**，额外从容器内 exec 一次 curl，验证"容器 → LLM"的网络可达性（一些企业代理/DNS 隔离环境下宿主机可达但容器不可达）

失败例子：

```
[error] memory 组 API key 无效（HTTP 401）：https://api.deepseek.com/v1/models
{"error":{"message":"Authentication Fails, Your api key: ****abcd is invalid",...}}
```

—— API key 错、URL 错、模型名错都会在启动前拦下，不会等到 wiki ingest / chat 时才 401。

启动完成后：

- Panel UI：<http://localhost:8125/>
- Knowledge API：<http://localhost:8424/v3/>
- Knowledge Swagger：<http://localhost:8424/docs>
- Memory Gateway：<http://localhost:8420/>
- Proxy：<http://localhost:8096/>

## 两组独立参数

**这是脚本设计的核心** —— memory 组和 proxy 组的 LLM 完全独立，可以指向不同供应商 / 不同模型。

### memory 组（memory-core + memory-hub 使用）

内核记忆 embed/summarize、knowledge 的 wiki ingest / 总结走这组配置。

| 变量 | 说明 | 示例 |
|---|---|---|
| `MEMORY_LLM_BASE_URL` | OpenAI 兼容 base URL | `https://api.deepseek.com/v1` |
| `MEMORY_LLM_API_KEY` | 上述端点的 API Key | `sk-xxxxxxxx` |
| `MEMORY_LLM_MODEL` | 模型 ID | `deepseek-chat` |
| `MEMORY_LLM_PROTOCOL` | `openai` 或 `anthropic`，默认 `openai` | `openai` |

### proxy 组（proxy 使用）

proxy 接到用户请求后转发到这组端点。

| 变量 | 说明 | 示例 |
|---|---|---|
| `PROXY_UPSTREAM_URL` | 转发目标 base URL | `https://api.deepseek.com/v1` |
| `PROXY_UPSTREAM_API_KEY` | 转发用 API Key | `sk-xxxxxxxx` |
| `PROXY_UPSTREAM_MODEL` | 面向用户的模型 ID | `deepseek-chat` |

> 两组可以填相同值（都指向同一个 LLM），也可以完全不同：例如 memory 组用便宜模型做 embedding，proxy 组用强模型做主对话。

参数缺失时脚本会**在启动前一次性列出所有缺失项**并 `exit 1`，不会跑到一半才失败。

## 记忆提示词模式（chat / code）

memory-core 通过 `MEMORY_PROMPT_MODE` 切换 L1/L2/L3 pipeline 的提示词族：

| 模式 | `.env` 值 | 抽取内容 | L3 产物 | 适用场景 |
|---|---|---|---|---|
| **code**（默认） | `MEMORY_PROMPT_MODE=code` | 项目事实 / 任务 / 决策 / SOP / 禁忌 | Team Operating Doctrine | coding agent、团队协作、工程项目 |
| chat | `MEMORY_PROMPT_MODE=chat` | persona / episodic / instruction | persona.md（个人画像） | 个人助手、闲聊、教学 |

> **注意**：`code` 模式下纯闲聊可能抽出 0 条记忆（LLM 认为没有可沉淀的工程内容）。如果 L1 一直没产出，先检查 `MEMORY_PROMPT_MODE` 是否与实际对话场景匹配。

## 内部凭据（生产环境必看）

三件套之间用 `MEMORY_CORE_GATEWAY_API_KEY` 互相认证，首次启动还会通过
`init-admin` 建一个 `system_admin` 账户。为了**零配置本地体验**，脚本默认值是：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `MEMORY_CORE_GATEWAY_API_KEY` | `local` | memory-hub / proxy → memory-core 的 Bearer |
| `MEMORY_CORE_ADMIN_USERNAME` | `admin` | 初始化的 system_admin 用户名 |
| `MEMORY_CORE_ADMIN_USER_KEY` | `admin` | 该 admin 用户的登录 key |
| `KNOWLEDGE_SERVICE_KEY` | **自动生成随机值** | Panel ↔ Knowledge 服务间 Bearer（写/管理端点强制） |

> `KNOWLEDGE_SERVICE_KEY` 不留固定默认值：首次启动时脚本自动生成 `ks-svc-*` 随机串
> 并写回 `.env`（重启复用不漂移），同一个值注入 memory-hub 容器两次——
> `KNOWLEDGE_SERVICE_KEY`（Knowledge 校验侧）+ `KNOWLEDGE_AUTH_TOKEN`（Panel 调用侧）。
> 如需自行分发（多机/外部编排），在 `.env` 显式设置即可，脚本尊重既有值。

> 这三个默认值只适合个人本地跑通流程。**生产/联调/公网暴露前必须替换成随机长串**，
> 否则任何拿到端口的人都能拿到 system_admin 权限。
>
> 在 `.env` 里取消对应三行的注释并覆盖即可（`_lib.sh` 会 `require_vars`
> 校验其他必填项，但这三个变量因为有默认兜底，脚本会在启动时打 `[warn]` 提醒你换）。

## 独立使用每个组件

三个脚本可以单独执行，方便调试或只需要部分能力时：

```bash
./start-memory-core.sh       # 只跑内核 gateway（8420）
./start-memory-hub.sh   # 只跑面板 + 知识（8125 + 8424）；需要 MEMORY_LLM_* 参数
./start-proxy.sh        # 只跑 proxy（8096）；需要 PROXY_UPSTREAM_* 参数
```

依赖关系：

- **memory-core**：无外部依赖，可以独立起
- **memory-hub**：能独立启动（LLM_MODE=custom 直连 LLM），但内部 knowledge 调 memory-core 做 RAG 时会失败 → 建议 memory-core 先起
- **proxy**：能独立启动（cost-guard 不可用时自动降级 passthrough，直接转发），但 auth / tdai memory / skill 注入需要 memory-core 才有效

任意组件缺失时脚本会 `warn` 提醒但不阻塞。

## 数据持久化

- `tdai-memory-core-data`（named volume）→ memory-core 的 SQLite / 记忆数据
- `tdai-panel-data`（named volume）→ memory-hub 里 knowledge 的 SQLite / git clone / wiki 文件

`docker volume rm` 之前数据一直保留。改名可在 `.env` 里改 `MEMORY_CORE_VOLUME` / `PANEL_VOLUME`。

## 停止 / 清理

```bash
./stop-all.sh            # 停容器，保留 volume（下次启动数据还在）
./stop-all.sh --purge    # 停容器 + 删 volume + 删网络（彻底清理）
```

## 查看日志

```bash
docker logs -f tdai-memory-core
docker logs -f tdai-memory-hub
docker logs -f tdai-proxy
```

memory-hub 内部有两个进程（panel + knowledge），日志分别在容器内 `/data/knowledge/logs/panel.log` 和 `.../knowledge.log`。

## 端口冲突

如果 `8125` / `8420` / `8424` / `8096` 与本地已有服务冲突，直接在 `.env` 改：

```bash
MEMORY_CORE_PORT=18420
PANEL_PORT=18125
KNOWLEDGE_PORT=18424
PROXY_PORT=18096
# knowledge 对外可达地址要跟着 KNOWLEDGE_PORT 走
KNOWLEDGE_PUBLIC_BASE_URL=http://host.docker.internal:18424/v3
```

## 使用 proxy 作为 coding agent 的 API base

以 Claude Code 为例：

```bash
export ANTHROPIC_BASE_URL=http://localhost:8096
export ANTHROPIC_API_KEY=any-string-if-auth-disabled
# 使用 openai 协议的客户端类似：OPENAI_BASE_URL=http://localhost:8096/v1
```

Panel UI "客户端接入地址" 卡片会自动拼上宿主机的 LAN IP + `PROXY_PORT`（例如
`http://192.168.1.100:8096/codebuddy/default`），别人的电脑复制过去就能直接连过来。
由 `MEMORY_HUB_PROXY_PUBLIC_URL`（未设时脚本用 `hostname -I` / macOS `ipconfig getifaddr en0`
自动探测，探不到才回落 `localhost`）注入到 memory-hub 里的 `metadata-instances.json.proxy_endpoint`。
Panel 后端 → Kernel 的转发不受此变量影响（始终走 `REMOTE_INSTANCE_URL` → memory-core:8420）。
自动探测的地址不对时（多网卡 / 公网域名 / 反代前置），在 `.env` 显式设
`MEMORY_HUB_PROXY_PUBLIC_URL=http://<真值>:8096`。想让 UI 卡片走老行为（回落到
gateway_endpoint）就把 `MEMORY_HUB_PROXY_PUBLIC_URL` 显式设为空字符串。

`proxy` 默认关闭 `auth` / `sessionInit` / `costGuard`（这些依赖内部服务），只做纯转发 + `tdai-memory` 上下文注入（injector 名称，非容器名）。要开启完整流水线，需要另行配置 —— 参见 `context_proxy/config.example.yaml`。

## 数据分析

在 `.env` 中设置 `ANALYTICS_CLICKHOUSE_ENABLED=true`、ClickHouse 连接参数与
`PANEL_FEATURE_ANALYTICS_ENABLED=true`，然后重新运行 `./start-all.sh`。
容器网络、认证探针与入口条件见[安装手册](../../INSTALL_CN.md#可选能力数据分析与可观测性默认关闭)。

## 常见问题

**Q: `./start-all.sh` 卡在 wait_healthy？**
镜像可能还在拉取。用 `docker pull <IMAGE>` 手动预拉一次再跑脚本。

**Q: memory-hub 起来但 Panel 打不开？**

检查 `.env` 里 `KNOWLEDGE_PUBLIC_BASE_URL` 是不是含 `/v3` —— 缺 `/v3` panel 会报错。

**Q: proxy 转发返回 401？**
`PROXY_UPSTREAM_API_KEY` 无效或 `PROXY_UPSTREAM_URL` 不匹配。用 `docker logs tdai-proxy` 看错误。

**Q: 如何在容器外访问宿主机上其它服务（Ollama、Langfuse 等）？**
脚本已默认 `--add-host=host.docker.internal:host-gateway`。容器内用 `http://host.docker.internal:<port>` 即可。
