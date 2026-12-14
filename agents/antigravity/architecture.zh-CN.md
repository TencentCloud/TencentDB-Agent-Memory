# Google Antigravity 接入 TencentDB Agent Memory 技术架构

**状态**　2026-12-14，原生插件 0.2.0 的合入候选实现，目标分支 `feat/server_team`。本文描述当前协议和边界。最终包哈希、宿主版本、实测与待验证项见[验收记录](acceptance.zh-CN.md)。

Antigravity 继续通过自己的模型连接完成推理。插件在宿主提供的生命周期事件中召回记忆、采集对话，并通过 MCP 提供按需检索。团队部署复用 MemoryPanel 的用户鉴权入口，由服务端访问 MemoryCore 和 MemoryKnowledge。用户最终能在面板找到插件、选择身份、带着已配装的资产开始工作，也能把安装前的历史导入同一套记忆。

## 1. 最终交付与参考实现

| 仓库先例 | 已有做法 | Antigravity 采用的设计 |
|---|---|---|
| [Claude Code](../claude-code/README.md)、[CodeBuddy](../codebuddy/README.md)、[Codex](../codex/README.md)、[WorkBuddy](../workbuddy/README.md) | 通过模型代理完成会话初始化、身份绑定和上下文注入，按客户端区分主对话与辅助请求 | 保留 Team、Agent、可选 Task 的绑定语义。使用宿主事件区分用户输入、模型调用和工具结果，安装时无需替换模型地址 |
| [dsh](../dsh/README.md)、[OpenCode](../opencode/README.md) | 分版本处理协议，并对标题、压缩等辅助流量单独分类 | 给 transcript 解析器配真实版本样本。未识别的记录类型进入诊断，不写入记忆 |
| [Pi](../../MemoryCore/pi-plugin/index.ts) | 用宿主提供的会话 ID 关联同一对话 | 使用 Hook 的 `conversationId`，在服务端会话键中加入来源命名空间，区分恢复会话与新建会话 |
| [OpenClaw](../../MemoryCore/openclaw-plugin/index.ts)、[Hermes](../../MemoryCore/hermes-plugin/memory/memory_tencentdb/__init__.py) | 在构建提示词前召回、回合结束后采集，并公开显式检索工具 | 复用“自动召回、自动采集、主动查询”三项能力。Antigravity 通过独立 Hook 进程和 stdio MCP 运行，状态须跨进程持久化 |
| [资产导入器](../asset-import.ts)、[Panel 使用指南](../../MemoryPanel/web/src/pages/GuidePage/index.tsx) | 按来源扫描历史、分别导入记忆和 Skill，面板提供接入说明 | 增加原生插件安装卡、历史来源、两种语言的操作指南和与在线采集共用的导入标识 |

合并范围覆盖本地 Antigravity App、独立 IDE 和 `agy` CLI，覆盖 Chat Memory、Skill、Wiki、CodeGraph 四类资产，以及安装、升级、卸载、诊断和历史迁移。托管 Remote Agent 的文件系统和网络边界不同，单列为兼容范围之外。模型代理特有的上下游改写、模型计费、限流分组和模型全量请求归档沿用其现有适用范围。原生来源 `antigravity` 用于导入和诊断。[Proxy 支持清单](../../MemoryProxy/src/supported-agents.ts) 和 [Core 上游清单](../../MemoryCore/src/metadata/default-supported-agents.ts) 继续只登记实际支持的模型转发协议。

## 2. 组件与部署

```mermaid
flowchart LR
    U["Antigravity App / IDE / CLI"] -->|模型调用| G["宿主的模型服务"]
    U -->|生命周期事件| H["本地 Hook"]
    U -->|stdio 工具调用| M["本地 MCP"]
    I["历史导入命令"] --> N["会话解析与增量读取"]
    H --> N
    H --> B["Panel 原生接入 API"]
    N --> B
    M --> B
    B -->|身份、资产、读写、提交回执| C["MemoryCore"]
    B -->|授权后的 Wiki / CodeGraph 工具| K["MemoryKnowledge"]
```

**插件**负责理解宿主格式、生成简短的注入内容、调用工具、保存本地读取进度。它只持有业务用户凭据。**Panel 后端**复用现有身份解析和资产权限逻辑，向插件提供窄接口。**Core**继续负责数据隔离、记忆写入与异步提炼，并在元数据后端保存事件去重记录。**Knowledge**负责执行知识工具。部署复用已有服务，模型流量不会经过 Panel。只有 Core 的部署若要使用这套团队接入，需要同时启用 Panel API。仅使用 Chat Memory 和 Skill 时可不部署 Knowledge。

选择 Panel 作为入口有现成依据。仓库的导入器已用 `X-Tdai-Service-Id` 和 `X-Tdai-User-Key` 访问 Panel。Panel 的 Chat Memory 写入路由校验 Agent 归属。Core SDK 的网关 Bearer 属于另一层凭据。由 Panel 转调可以沿用同一套团队权限，同时避免向每个插件安装下发实例密钥。[导入客户端](../asset-import.ts) · [Panel 读写授权](../../MemoryPanel/src/panel/http/routes/chat-memory.ts) · [Core 网关凭据](../../sdk/memory-core/typescript/src/v3/http.ts)

## 3. 身份、配置和资产权限

1. **配置一个接入档案。** 安装工具在用户私有目录保存受信任的 Panel 地址、实例 ID、目标、采集开关及采集边界。工作区档案以规范化路径的摘要命名。插件从环境读取密钥，项目目录中的配置不能指定 Panel 凭据或关闭 TLS 校验。远程服务使用 HTTPS，本机开发可使用 loopback HTTP。
2. **开始会话时解析目标。** `setup` 固定 Panel、实例、Team、本人拥有的 Agent 和可选 Task。Hook 和 MCP 以实际安装目录选择同一份档案。用户级安装忽略遗留的项目配置。工作区 Hook 必须在宿主提供的路径中找到安装项目的真实路径，缺失或不匹配时跳过。工作区没有配置时不会回退到用户级档案。环境变量可以覆盖目标字段，已保存的 Skill 开关优先。当前插件要求显式指定目标，尚未接入服务端会话默认值。Core 每次检查账号、成员、团队、Agent 和可选任务，缺少配置时 Hook 降级，管理命令提供诊断。
3. **固定会话绑定。** Core 元数据以“实例＋用户＋来源＋原始会话 ID”为唯一键，原子创建到 Team／Agent／Task 的映射。Panel、在线 Hook 和历史导入都读取同一映射。实际发给 Core 的 `session_id` 使用稳定编码，例如 `agy-<uuid>`。恢复会话复用原绑定。更换档案默认值只影响新会话。续签只刷新访问权限。已有会话被显式指向另一目标时返回 `409 BINDING_CONFLICT`。用户换账号、权限被撤销或旧目标失效时停止该绑定的读写。待提交记录始终保留原绑定。
4. **分别判定读和写。** 写入采用现有 Panel 的所有者校验，服务端解析真实用户及源 Agent 的 owner。读取本 Agent 及已配装、当前用户可见的共享资产，按来源 Agent 的真实数据分区查询。工具入参中的资产 ID 只是选择条件，服务端每次调用均执行授权。绑定解除后拒绝后续读取。注入时将来源随结果一同返回。[固定资产召回](../../MemoryProxy/src/injection/injectors/tdai-fixed-asset.ts) · [可见知识资产发现](../../MemoryProxy/src/knowledge/core-client.ts)

stdio MCP 的工具请求没有可靠的宿主会话 ID。每个 MCP 服务绑定一个明确的接入档案，工具默认只读。多工作区目标不唯一时，配置为独立的命名档案，或让用户显式选择已授权目标。禁止根据磁盘上的“最近活跃会话”推断身份。需要会话归属的采集、重试和强制提炼通过管理命令传入明确会话。

## 4. 宿主事件与对话边界

| 事件 | 插件输入与动作 | 输出和异常行为 |
|---|---|---|
| `SessionStart` | 解析绑定，并行加载当前 Agent 及最多两个获授权的共享来源的 L3 画像和 L2 场景目录 | 共享内容以资产 ID 标注来源。另附最多 12 个资产名。某个共享来源失败不影响已经完成的自身读取 |
| `PreInvocation` | 仅在 `invocationNum === 0` 且 `lastUserInput` 非空时查询 L1、匹配 Skill | 这是模型调用起点的启发式判断。宿主未保证调用序号等于用户轮次。归档独立按 transcript 步骤去重。共享 L1 按来源分配注入长度，缺少结果时仍可用 MCP 显式查询 |
| `Stop` | 校验 `transcriptPath` 后按字节增量读取完整 JSONL。`fullyIdle === false` 或 `continuationActive === true` 时保留待处理标记 | Chat 与 Skill 共读一次文件，分别确认。末尾半行和未完工具组等待下次 Stop 或显式同步。Hook 不触发对话续跑 |
| MCP 工具调用 | 按宿主权限设置接收显式检索请求，并在 Panel 侧复核资产权限 | 返回封顶、带来源的结果或可读错误。工具错误不干预宿主的模型调用 |

**绑定恢复。** 首次启动失败或本地没有绑定时，下一次有效的 `PreInvocation` 先执行 `binding/resolve`，关闭写入的用户不必等待 Stop。已有凭据证明的请求直接查询上下文。仅当这类请求得到明确的 `404 BINDING_NOT_FOUND`，才允许重新绑定并重查一次。整个过程沿用本轮的截止时间。身份变化、403 和目标冲突均不会触发这项恢复。

**三种宿主路径。** 在 `~/.gemini/` 下，App、CLI、独立 IDE 分别使用 `antigravity/`、`antigravity-cli/`、`antigravity-ide/`。归档只接受绝对路径，解析真实路径后按 `brain/<conversationId>/.system_generated/logs/`、原会话 UUID 和文件名校验。自动发现、显式导入及同步均支持三个根目录，优先 `transcript_full.jsonl`，其次 `transcript.jsonl`。同会话跨根目录仍以同一套事件 ID 去重。[Google Hooks](https://antigravity.google/docs/hooks/) · [路径和进度实现](../../adapters/antigravity/src/archive.mjs)

**隔离未知输入。** 仅提取 `USER_EXPLICIT`、`DONE` 的 `USER_REQUEST` 标签内正文，兼容单行与多行，忽略标签外元数据。完整行无法解析、边界有歧义或步骤非法时，按来源文件、通道、字节位置记录固定原因。`status` 和 `doctor` 的 `isolated` 单独列出这些记录。它们不计入已成功提交的消息，后续合法记录可以继续提交。修复后运行 `sync --session UUID --extract both` 全量复核。未确认的写入仍会阻止相应通道前移。系统消息、思考内容、工具输出及带工具调用的规划文本不进入 Chat。启用 Skill 采集或显式导入 Skill 时，提交 `read_file`、`run_command`、`edit_file`、`write_file`、`grep_search` 的配对参数和结果。[日志解析器](../../adapters/antigravity/src/transcript.mjs)

## 5. 服务接口和四类资产

插件访问的公共前缀为 `/api/v1/native/antigravity`，当前共 **7 个 Panel POST 接口**。复用现有 `/api/v1` 请求头和响应封装，同时检查 HTTP 状态和业务码。服务端根据已校验的调用者和绑定生成内部隔离字段。插件协议包含版本号，服务端在绑定响应中返回兼容版本和可用资产能力。

| 新增操作 | 请求与返回要点 | 现有服务能力 |
|---|---|---|
| `POST /binding/check` | 目标和可选的宿主会话 ID → 已授权的用户、协议和能力 | doctor、MCP status 只读检查。指定会话时要求绑定已存在且匹配。无会话时不访问绑定表 |
| `POST /binding/resolve` | 显式目标和宿主会话 ID → 已授权的绑定、用户 ID、协议版本、能力 | Panel 校验用户凭据，Core 复核用户、Team、Agent、Task 并固定绑定。续传重新验证权限 |
| `POST /context` | `startup` 或 `turn`、问题、可选 `include_assets` 及正整数 `read_timeout_ms` | 保留自身 `profile`、`scenarios` 或 `items`。可选 `shared[]` 含 `asset_id`、`agent_id` 和同结构的记忆。`asset_page` 为目录首页，`null` 表示不可用。`context_unavailable` 和 `search_degraded` 区分整路不可用与搜索预算耗尽 |
| `POST /capture/append`、`POST /capture/status` | 绑定、通道、步骤和片段。追加请求携带事件 ID 与内容 | 首次成功 `duplicate: false`，已提交重放 `duplicate: true` 并返回原结果。状态接口将已提交结果对外标为 `confirmed` |
| `POST /assets/query` | 绑定、有限的操作名、资产或查询参数 → 授权结果和可继续读取的引用 | 对话检索、场景读取、Skill 列表／详情／文件。Wiki 和 CodeGraph 通过已绑定的 Knowledge 服务执行 `/v3/tools/list`、`/v3/tools/call` |
| `POST /skill/flush` | 管理命令携带绑定和会话 ID，显式请求归档已追加的 Skill 素材 | 校验 Agent 所有者写权限，调用 Core 的 `/v3/skill/conversation/force-archive` |

MCP 查询直接访问 `assets/query`，省略会话 ID。每次仍验证身份、目标和资产权限。会话原文列表 `conversation.query`、自动上下文、采集、状态查询和归档操作仍需会话 ID。Knowledge 不可用时，工具目录和读取返回 `503 KNOWLEDGE_UNAVAILABLE`。

绑定引用与实例和调用者关联。每次使用都复核当前授权，持有引用本身不构成授权。读接口返回 `data`、`trace_id` 和分资产状态，以便区分“没有命中”和“该服务暂不可用”。写接口按 `event_id` 返回通道、状态、可用的后端记录 ID 和失败原因。过期身份提示重新配置，权限拒绝停止相关通道，同一事件 ID 的内容发生变化时返回 `409 EVENT_CONFLICT`，调用方报告源日志位置并停止重试该项。HTTP 成功但业务码失败时保留未确认状态，不推进游标。

**Chat Memory** 按真实来源分区查询。Core 先读可见配装目录，首页不完整时按 `chat_memory` 类型分页发现，跳过自身，最多选两个共享资产。自动召回与显式查询均复核绑定及可见性，检查来源 Agent 仍有效且团队、所有者相符。本地 L0 和 L1 检索无论省略资产 ID 还是显式选择自身资产，都保留调用方 Task 过滤。自动召回和显式查询借入来源时均只使用来源的 Team、用户和 Agent。共享读取不能获得来源写权限。来源丢失或撤权时自动召回跳过该项，显式读取返回 `403 ASSET_NOT_BOUND`。L0 确认只说明原消息已写入，L1–L3 可见时间取决于后端提炼。[Core 路由](../../MemoryCore/src/gateway/v2-router.ts) · [来源授权](../../MemoryCore/src/gateway/antigravity.ts)

**Skill** 的目录和匹配结果可自动注入，正文与附件按需读取。管理员开启会话提炼后，单独提交业务相关、经过筛选的 `tool_call`／`tool_result`，通过同一个 `tool_call_id` 配对。附件仅允许读取已授权 Skill 内的资源路径。管理命令可显式触发该会话的 Skill 归档。提炼成功与否独立于 Chat Memory 的提交结果。[Skill 客户端](../../sdk/memory-core/typescript/src/v3/skill-client.ts)

**Wiki 和 CodeGraph** 先按当前调用者和 Agent 发现绑定，列出实际可用的知识工具。Wiki 支持搜索、读页面、浏览关联。CodeGraph 支持查符号、读源码、查调用方、被调用方和影响范围。服务端只接受登记过的只读工具及符合其 schema 的参数，Knowledge 地址来自受信任的服务配置。翻页过程中即使某页全部被可见性过滤，也应依返回的分页信息继续。Knowledge 暂不可用时，其余资产可独立使用。[知识工具路由](../../MemoryKnowledge/src/routes/tools.ts) · [仓库里的知识工具定义](../../MemoryKnowledge/src/mcp/tools.ts)

MCP 对外工具拟用短名 `status`、`mem_find`、`chat_find`、`scene_read`、`skill_find`、`skill_read`、`kb_list`、`kb_tools`、`kb_read`。最后一个只分派前述已授权的只读知识操作。插件名拟为 `tdam`，服务名拟为 `mem`。CI 对**宿主拼接后的工具全名**检查 64 字符上限，并在真机比对发现清单。关闭的能力在状态中给出原因。MCP 的 stdout 只传协议消息，诊断写 stderr。[Google MCP](https://antigravity.google/docs/mcp/) · [插件开发规范](https://antigravity.google/docs/build-plugins/)

## 6. 至少一次投递与幂等去重

在线 Stop、后台同步和历史导入按 **At-Least-Once（至少一次）** 投递。超时后，客户端用原事件 ID 和原内容重发 `POST /capture/append`。Core 在 SQLite 或 MongoDB 的元数据存储中维护一张去重表，Panel 只转发经过授权的请求。现有 Core 写入会为 L0 分配记录 ID。[L0 写入实现](../../MemoryCore/src/gateway/v2-router.ts)

**事件标识。** 同一绑定、通道和事件 ID 组成唯一键。绑定固定实例、用户、Team、Agent、可选 Task 与宿主会话。Chat Memory 的事件 ID 由来源、原始会话 ID、稳定步骤位置和片段序号派生。这样两轮相同的“继续”各自入库，同一位置被在线采集和历史导入同时读到也能去重。另存角色与正文的摘要，用于检测同一键下的内容冲突。

| 去重表中该键的情况 | Core 对本次 append 的处理 | 客户端动作 |
|---|---|---|
| 无记录 | 原子插入 `in_progress`、内容摘要和短期到期时间。插入成功者执行写入，成功后存下结果并标为 `committed` | 收到 `duplicate: false` 和结果后确认该项 |
| 同摘要，`in_progress` 未到期 | 返回可重试的 `IN_PROGRESS` 及建议等待时间 | 保留检查点，退避后重发同一项 |
| 同摘要，`in_progress` 已到期 | 原子更新已过期条目的到期时间；本轮只有一个请求取得重试机会 | 按首次提交处理 |
| 同摘要，`committed` | 返回 `duplicate: true` 和已保存的结果。L0 返回相同的 `record_id` | 确认该项并推进检查点 |
| 同键、不同摘要 | 在两种状态下均返回 `409 EVENT_CONFLICT`，保留原摘要和结果 | 报告冲突，不覆盖、不自动重发 |

短 TTL 只决定 `in_progress` 何时可以重试。SQLite 和 MongoDB 都在占用操作里判断到期时间，不依赖后台定时删除。TTL 应覆盖正常下游写入超时并留有余量。`committed` 保留在历史可重放期间，已有成功结果保持稳定。

**回执保留。** 新建状态记录写入毫秒创建和更新时间。旧行保留原值，无法从不可逆的绑定键判断旧记录是否来自 doctor，升级不会批量删除。默认保留已完成回执。只有确认历史重放期限后才在 Core 设置正整数 `TDAI_NATIVE_RECEIPT_RETENTION_DAYS`。它只为配置后新提交的回执设置到期时间。SQLite 在后续写入时按索引分批清理，每批最多 64 条。MongoDB 通过日期字段的 TTL 索引异步清理。会话绑定、写入中的租约和未设置到期时间的回执均保留。关闭配置不会撤销已写入的到期时间。清理后从另一设备重放旧日志可能重复入库。

**接受的重复窗口。** L0 写入与去重表提交是两次持久化。如果 L0 已写入，Core 在标记 `committed` 前崩溃，TTL 到期后重试可能多写一条 L0。旧写入执行时间超过 TTL、与新尝试重叠时也有同类风险。设计接受这类重复，由后续提炼消化。若只是成功响应在网络中丢失，而表中已是 `committed`，则直接返回原 ID。验收时分别模拟这两种故障。

**确认粒度。** 消息按 4096 个 Unicode 码点切片，单片不超过 8192 个 UTF-16 码元。Chat 和 Skill 以通道、会话、步骤及分片序号逐事件确认。一次工具配对在 Skill 内为一个事件，下游拆成共享 `tool_call_id` 的调用与结果。提炼素材接收与 Skill 生成分别报告。

**工具关联。** 调用有唯一 ID 时按 ID 关联结果，允许乱序完成及中间的系统、审批步骤。分片号使用调用的原始位置。无 ID 的旧日志要求整批工具均在上述范围内且步骤连续，允许可确认的系统和审批记录占位。无 ID 且同批包含不同工具时，结果还须带匹配的工具名。混合 ID、重复 ID、未知结果或不可靠的顺序均不猜测配对。没有正文的结果不补造。未列出的工具和混合规划文本不采集。已完成的旧会话如需补采，可运行 `sync --session UUID --extract skill` 复核原日志。

**采集开关。** `setup` 分开记录对话和 Skill 的采集范围。首次开启时排除已有日志。暂停时记录已存在内容的末尾，恢复时只排除暂停期间追加的字节。切换时枚举三种宿主日志，按会话、来源路径摘要和通道保存边界及前缀校验值。边界和开关随本地档案一起原子替换。普通 Stop 和 `sync` 以完整消息或整组工具调用为单位，跳过与禁用区间相交的内容。停用前已经产生的失败事件仍可恢复。来源替换或截断使边界无法验证时保留待处理标记并报告 `CAPTURE_BOUNDARY_CHANGED`。需要补采时先预演，再显式 `import`。

只用环境变量、未执行 `setup` 的旧安装无法得知两次 Hook 之间开关变化的准确时刻。SQLite 会记录已观察到的 Skill 关闭区间。需要精确划分范围时使用 `setup`，并在变更前结束正在运行的回合。

**客户端进度。** 用户私有 SQLite 保存 `confirmed` 去重索引、`pending` 重试位置、`offsets` 文件进度和 `isolated` 诊断。Stop 按绑定、文件和通道校验文件身份、长度、修改时间及已读前缀首尾最多各 4 KiB 的 SHA-256 摘要。校验失败从头核对已确认事件。抽样不能发现所有中段改写，显式 `sync` 和 `import` 会全量重扫。状态库不保存提示词、原始结果或密钥。

**多来源恢复。** 进度和待同步标记均按来源文件分别保存。相同会话的 App、CLI、独立 IDE 日志复用事件 ID，较短副本处理完毕仅清理自身的标记。版本 1 和 2 的旧标记没有来源信息。升级保留旧标记，显式全量核对成功且命中原位置后再清理。半行或未完成工具组在同步摘要中单列 `incomplete`，尚未形成可计数的完整事件。

读取从两个启用通道较早的有效偏移开始，逐通道跳过已确认的范围。只在完整消息的所有分片或整组工具结果已处理后推进字节偏移，半行和未完工具组保留。每 512 个完整单元及结束时检查进度，旧进程不能覆盖新尝试的进度。首次升级时分组核对旧回执，SQLite 读事务内不等待网络。Stop 每次最多提交 100 个新事件，插件内部等待 15 秒，宿主命令上限 20 秒。

### 6.1 同步召回的等待上限与性能目标

| 场景 | `setup` 选项 | 默认值与允许范围 | 宿主命令上限 | 本机回环 p95 目标 |
|---|---|---|---|---|
| 启动背景 | `--startup-timeout-ms` | 3000 ms，250–7000 ms | 8 秒 | 2 秒 |
| 逐轮召回 | `--turn-timeout-ms` | 2000 ms，250–4500 ms | 5 秒 | 1 秒 |

插件从进程启动计时，读取档案、必要的重新绑定和翻页共享一个截止时间。宿主调度和退出另计。请求 `context` 时为回程预留 200 ms，Core 启动与逐轮读取分别封顶 5000 和 3500 ms。自动目录读取含首页最多两页，后续临时失败保留已取回的部分。显式 MCP 查询仍可完整翻页。每次注入总长度上限 4000 个字符。

全文和客户端向量检索并行。相同请求的多个授权分区共用一次查询向量，提前结束搜索等待并保留已完成的分支。OpenAI 兼容的 HTTP Embedding 请求和重试等待响应取消信号。对无法取消的底层操作，迟到的向量不再启动下一步查询。原生混合搜索沿用存储自身能力。生产环境需按真实 HTTPS、鉴权和模型链路单独验证 p50、p95、超时和命中注入情况。[客户端](../../adapters/antigravity/src/hook.mjs) · [L1 检索](../../MemoryCore/src/core/tools/l1-candidate-recall.ts)

## 7. 历史导入与安装运维

**历史导入。** `agents/asset-import.ts` 在统一的 `ADAPTERS` 中注册 Antigravity，通过异步导入接口复用插件的会话解析和归档逻辑。完整仓库直接加载插件源码，单独复制脚本时可用 `--plugin-dir` 指定可信解压目录。导入配置按调用传入，预演与写入共用目标。沿用现有的交互式列举、目标选择、`--extract memory|skill|both` 和退出码约定。为该来源新增只读的 `--dry-run` 预演。用户指定的来源优先。自动发现通过宿主日志和当前目录的安装标志确定来源。识别到工作区插件后，预演和写入都选用该项目的档案。显式 `--workspace` 优先。Antigravity 的两个导入入口都默认 `memory`，只有明确选择 `--extract skill` 或 `--extract both` 才上传会话中的工具参数和结果。其余来源沿用原默认值。通用 `.agents/` 目录也可能属于 Codex。只扫描用户选择的目录及账户，展示会话数、Skill 数及目标。独立 Skill 文件走已有 `/api/v1/skill/create` 语义。会话历史复用插件解析器及新的带回执写入入口。通用导入器为 Antigravity 提供按通道的增量完成判定，保留其他来源的原行为。`--force` 可以重扫，不能令已确认的事件重复落库。必须覆盖“先导入 memory，稍后补 skill”和“历史导入与在线 Stop 同时处理同一段日志”。[现有资产导入实现](../asset-import.ts)

**打包与安装。** 交付可分发的插件目录和压缩包，根目录含 `plugin.json`、`hooks.json`、`mcp_config.json`、用户说明及图标，业务逻辑以可直接运行的 Node 产物随包交付。Hook 命令以插件根目录为工作目录。MCP 用独立参数传入插件脚本路径。安装器支持用户级和工作区级。项目安装会检查同名用户插件，全局安装无法枚举所有项目。切换范围前先卸载原插件。首次启用时展示采集范围、选择绑定，分别控制召回、对话采集和含工具内容的 Skill 提炼。只读使用者可只启用查询。

**管理入口。** 安装包提供 `setup`、`status`、`import`、`sync`、`doctor`、`uninstall`，并提供显式的 Skill 强制归档入口。`sync` 重新核对允许采集的内容，对未确认位置重发 append。两类进程按约定共用用户私有状态目录，路径独立于插件版本和工作区。本地 SQLite 升级到 `user_version=3` 并启用 WAL。建表只发生在迁移事务中。PreInvocation 命中当前身份时使用只读连接。迁移和密钥变化后重新核验身份时可能打开写连接。旧客户端拒绝打开版本 3，回退时请恢复升级前备份并复核其后产生的待同步项。卸载前报告待同步项，默认保留可恢复状态，清理凭据和本地状态由用户明确选择。面板的原生插件卡片展示 Panel URL、实例和安装方式，不生成模型 `baseURL`。服务端先于客户端升级。旧 Panel 或回执能力缺失时提示版本要求，避免悄悄切换为无去重写入。[Google 插件安装与验证](https://antigravity.google/docs/build-plugins/) · [Panel 指南入口](../../MemoryPanel/web/src/pages/GuidePage/index.tsx)

## 8. 分层交付与升级顺序

| 交付顺序 | 文件与交付物 | 独立验收 |
|---|---|---|
| 1 · 服务端（Core + Panel） | `MemoryCore/src/gateway/`、`MemoryCore/src/metadata/` 和 `MemoryPanel/src/panel/http/`。交付固定会话绑定、两态去重表、七个 Panel 接口及协议契约 | 直接调用 HTTP 接口，在 SQLite、MongoDB 上验证迁移、权限、并发占用、TTL 重试、冲突和重复返回原 ID。已有客户端可继续使用原有接口 |
| 2 · 插件与导入 | `adapters/antigravity/`、`agents/asset-import.ts`。交付 Hook、MCP、解析器、管理命令、打包脚本、脱敏样本与历史导入。线上和离线共用绑定与事件 ID | 对接已部署的服务端，通过命令行完成安装、宿主加载、召回、采集和导入。验证 Stop 与导入同时上报、相同文字的不同轮次及分通道补导 |
| 3 · 前端与文档 | `MemoryPanel/web/src/pages/GuidePage/`、前端翻译、`agents/antigravity/` 使用指南、根目录双语 README／INSTALL、`agents/README.md`、CHANGELOG。面板使用插件提供的安装包和命令 | 在已部署服务端、已发布插件安装包的环境，从空配置按面板指引完成安装、绑定、对话归档和历史导入 |

三个独立 Draft PR 均以同一个上游提交为基线，每个 PR 只有一个带 DCO 签名的提交。先合入服务端，再合入插件和历史导入，最后合入前端、构建配方和文档。前端构建需要插件目录中的版本和打包脚本。先部署 Core 存储和网关，再部署 Panel 后端。客户端通过绑定响应确认协议能力后启用采集。最后发布前端接入入口。回滚按相反顺序进行，保留已提交的去重记录，供客户端恢复后重放。

## 9. 合并验收

| 场景 | 必须能观察到的结果 |
|---|---|
| 宿主加载 | 对最终分发包运行 `agy plugin validate --strict`。在 App、独立 IDE、CLI 记录实测版本、系统、实际发现的工具、Hook 输入样本及加载结果。Windows 验证含空格和中文的路径。macOS、Linux 验证安装、执行和升级 |
| 跨会话记忆 | 在会话 A 告知一条唯一的项目约定，中间触发多次工具调用。Core 只保存正确原始消息。等提炼完成，会话 B 在同一绑定中能召回，另一私有 Agent 不能读取。L0 写入与 L1 提炼分别取证 |
| 回合及内容清洗 | 连续两轮输入相同文字、同轮多次调用、取消、工具回声、后台任务、恢复和日志末尾半行分别测试。注入的旧记忆和思考过程不进入 L0。未知版本可诊断且不会污染资产 |
| 四类资产与权限 | 检索 L0/L1、读取 L2/L3、加载已绑定 Skill 和附件、完成一次 Wiki 页面读取和一次 CodeGraph 调用关系查询。覆盖借入可读不可写、解除绑定后拒绝旧引用、跨实例与伪造 ID 拒绝 |
| 提交故障 | 并发 Stop 与导入竞争时只有一个有效占用；已提交后丢响应，重发得到 duplicate 和原 ID；写入前崩溃，TTL 后可补写；L0 落库后、提交去重记录前崩溃，验证可恢复并如实记录重复数。同键不同内容返回冲突。两种存储运行同一契约，Skill 失败不影响已确认 L0 |
| 离线导入 | 安装前会话、在线已采集会话、三个来源目录包含同一会话、先 memory 后 skill、异常文件。报告扫描／新增／跳过／待确认计数与实际数据一致。`--dry-run` 既不写远端，也不推进本地检查点 |
| 六项 P0 回归 | 独立 IDE 目录单独发现、迟到向量保留全文命中、异常输入后续归档、工具乱序按 ID 关联、2.4 万条历史双通道增量重放、共享 L1/L2/L3 注入与撤权。详见[本轮验收](acceptance.zh-CN.md) |
| 本轮六项回归 | 切换安装范围后停止使用旧档案，关停区间不补传，自身资产保留 Task，项目导入默认只上传对话，短副本无法消除其他来源的待同步标记，启动失败后只读会话可以恢复召回 |
| 运维与回归 | 首次配置、凭据轮换、禁用采集、离线再连接、升级回滚与卸载均实测。Hook 超时不阻断宿主。现有九种代理来源、历史导入和面板上游选择保持测试通过 |

最终包哈希、实际运行过的宿主和测试边界以[验收记录](acceptance.zh-CN.md)为准。[仓库贡献要求](../../CONTRIBUTING_CN.md) · [Google Hooks](https://antigravity.google/docs/hooks/) · [Google 插件校验](https://antigravity.google/docs/build-plugins/)
