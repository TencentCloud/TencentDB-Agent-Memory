# Google Antigravity 接入 TencentDB Agent Memory 技术架构

**状态**　设计提案，面向目标分支 `feat/server_team`，按服务端、插件与导入、前端与文档三个 PR 顺序交付。仓库基线为 `3eb5b04`。文中标为“新增”的目录、接口和命令均为拟交付内容。设计依据为本仓库已接入的 Agent 和 Google 官方宿主契约。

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

1. **配置一个接入档案。** 安装工具保存受信任的 Panel 地址、实例 ID、业务凭据引用及工作区到档案的映射。凭据取自环境或用户私有配置。仓库内可提交功能开关和档案别名。网络地址、凭据、跳过 TLS 校验等设置没有项目级覆盖入口。远程服务使用 HTTPS，本机开发可使用 loopback HTTP。
2. **开始会话时解析目标。** 优先使用用户为该工作区显式选择的 Team／Agent／Task，否则取该用户的服务端会话默认值。解析后重新校验成员、Agent 归属和任务可访问性。无有效选择时，交互配置工具列出用户可用的目标。无交互 Hook 返回空注入并记录“待绑定”。沿用服务端“无任务”的语义。[会话默认与失效回退](../../MemoryProxy/src/session/user-default.ts)
3. **固定会话绑定。** Core 元数据以“实例＋用户＋来源＋原始会话 ID”为唯一键，原子创建到 Team／Agent／Task 的映射。Panel、在线 Hook 和历史导入都读取同一映射。实际发给 Core 的 `session_id` 使用稳定编码，例如 `agy-<uuid>`。恢复会话复用原绑定。更换档案默认值只影响新会话。续签只刷新访问权限。已有会话被显式指向另一目标时返回 `409 BINDING_CONFLICT`。用户换账号、权限被撤销或旧目标失效时停止该绑定的读写。待提交记录始终保留原绑定。
4. **分别判定读和写。** 写入采用现有 Panel 的所有者校验，服务端解析真实用户及源 Agent 的 owner。读取本 Agent 及已配装、当前用户可见的共享资产，按来源 Agent 的真实数据分区查询。工具入参中的资产 ID 只是选择条件，服务端每次调用均执行授权。绑定解除后拒绝后续读取。注入时将来源随结果一同返回。[固定资产召回](../../MemoryProxy/src/injection/injectors/tdai-fixed-asset.ts) · [可见知识资产发现](../../MemoryProxy/src/knowledge/core-client.ts)

stdio MCP 的工具请求没有可靠的宿主会话 ID。每个 MCP 服务绑定一个明确的接入档案，工具默认只读。多工作区目标不唯一时，配置为独立的命名档案，或让用户显式选择已授权目标。禁止根据磁盘上的“最近活跃会话”推断身份。需要会话归属的采集、重试和强制提炼通过管理命令传入明确会话。

## 4. 宿主事件与对话边界

| 事件 | 插件输入与动作 | 输出和异常行为 |
|---|---|---|
| `SessionStart` | 读取 `conversationId`、`workspacePaths`，解析绑定。加载 L3 画像、L2 场景索引和已授权资产的简短目录 | 用 `injectSteps[].systemMessage.systemMessage` 返回有长度预算的背景。密钥失效或服务超时时返回空结果 |
| `PreInvocation` | 用 `lastUserInput` 检索 L1 和相关 Skill。按用户输入在 transcript 中的位置标识本轮 | 同一用户输入触发多次模型调用时只注入一次。相同文字出现在两个输入位置时分别处理。无法确定位置时只在可识别的执行起点尝试一次。其余调用保守跳过，可用 MCP 手动检索 |
| `Stop` | 从事件给出的 `transcriptPath` 增量读取完整 JSONL 记录。结合 `fullyIdle`、`terminationReason`、`continuationActive` 区分收尾、后台任务、取消和续跑 | 完整用户输入及可确认的用户可见回复进入归档。取消或异常时只提交已确认且符合策略的记录。保留未刷盘的尾行，下次事件或显式同步时补读。插件不触发对话续跑 |
| MCP 工具调用 | 按宿主权限设置接收显式检索请求，并在 Panel 侧复核资产权限 | 返回封顶、带来源的结果或可读错误。工具错误不干预宿主的模型调用 |

Google 给出了会话 ID、模型调用序号和轨迹步数。没有承诺稳定的用户轮次 ID，也没有把 JSONL 的每个版本定义为固定消息协议。实现应把 **会话、用户输入位置、模型调用、日志片段** 分开建模。读取日志时采用宿主给出的绝对路径，校验会话及允许的日志根目录，拒绝越界路径。插件根据已验证的结构化类型挑出用户和助手可见内容，排除系统事件、推理过程、标题、压缩、插件注入及其工具回声。遇到未知结构、日志截断或轮转时保留诊断和旧检查点，重新定位已确认位置后恢复。子 Agent 或分叉使用各自的宿主身份。缺乏可靠标识时跳过归档。[Google Hooks](https://antigravity.google/docs/hooks/) · [Google MCP 权限](https://antigravity.google/docs/permissions/)

## 5. 服务接口和四类资产

插件访问的公共前缀拟为 `/api/v1/native/antigravity`，目标协议共 **5 个 Panel POST 接口**。复用现有 `/api/v1` 请求头和响应封装，同时检查 HTTP 状态和业务码。服务端根据已校验的调用者和绑定生成内部隔离字段。插件协议包含版本号，服务端在绑定响应中返回兼容版本和可用资产能力。

| 新增操作 | 请求与返回要点 | 现有服务能力 |
|---|---|---|
| `POST /binding/resolve` | 档案目标、可选宿主会话 ID → 已授权的绑定、权限、能力、有效期。后台续传必须重新认证 | Core 元数据的 `auth/verify`、`user-session-default/get`、Team／Agent／Task 查询，以及分页读取的 `agent-fixed-asset/list-with-detail` |
| `POST /context` | 绑定、`startup` 或 `turn`、可选问题 → 带来源和截断标记的画像、场景目录、相关记忆和 Skill | L3 `/v3/core/read`、L2 `/v3/scenario/ls`、L1 `/v3/atomic/search`、`/v3/skill/listing`。按实例、用户、团队及来源 Agent 筛选。L1 支持跨会话，按绑定语义决定是否加 Task 过滤 |
| `POST /capture/append` | 提交绑定、通道、事件 ID 和内容。首次成功返回 `duplicate: false` 和写入结果；同一事件重发返回 `duplicate: true` 和首次保存的结果，L0 包含原 `record_id` | Chat Memory 写 `/v3/conversation/add`，Skill 写 `/v3/skill/conversation/add`。Core 执行第 6 节的去重规则 |
| `POST /assets/query` | 绑定、有限的操作名、资产或查询参数 → 授权结果和可继续读取的引用 | 对话检索、场景读取、Skill 列表／详情／文件。Wiki 和 CodeGraph 通过已绑定的 Knowledge 服务执行 `/v3/tools/list`、`/v3/tools/call` |
| `POST /skill/flush` | 管理命令携带绑定和会话 ID，显式请求归档已追加的 Skill 素材 | 校验 Agent 所有者写权限，调用 Core 的 `/v3/skill/conversation/force-archive` |

绑定引用与实例和调用者关联。每次使用都复核当前授权，持有引用本身不构成授权。读接口返回 `data`、`trace_id` 和分资产状态，以便区分“没有命中”和“该服务暂不可用”。写接口按 `event_id` 返回通道、状态、可用的后端记录 ID 和失败原因。过期身份提示重新配置，权限拒绝停止相关通道，同一事件 ID 的内容发生变化时返回 `409 EVENT_CONFLICT`，调用方报告源日志位置并停止重试该项。HTTP 成功但业务码失败时保留未确认状态，不推进游标。

**Chat Memory** 在会话启动时提供 L3 和 L2 导航，每轮检索相关 L1，按需允许搜索 L0 及读取场景详情。写 L0 要求确定的 `session_id`。L2/L3 是 Team＋Agent 档案。L0 确认表示原始消息已落库。L1–L3 的可见时间取决于服务端提炼阈值、空闲触发和 worker 进度。[MemoryCore SDK](../../sdk/memory-core/typescript/README_CN.md) · [网关读写实现](../../MemoryCore/src/gateway/v2-router.ts)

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

**接受的重复窗口。** L0 写入与去重表提交是两次持久化。如果 L0 已写入，Core 在标记 `committed` 前崩溃，TTL 到期后重试可能多写一条 L0。旧写入执行时间超过 TTL、与新尝试重叠时也有同类风险。设计接受这类重复，由后续提炼消化。若只是成功响应在网络中丢失，而表中已是 `committed`，则直接返回原 ID。验收时分别模拟这两种故障。

**确认粒度。** Chat Memory 按消息或稳定分片确认，遵守 Core 每批 1–100 条、每条最多 8192 字符的限制，分片保留完整 Unicode 字符。Skill 按有序子事件列表派生批次 ID，以一次完整批次的追加结果确认，重复请求返回已保存的批次结果。Skill 素材追加成功与后续生成 Skill 分开报告。[Skill 写入与归档](../../MemoryCore/src/gateway/skill-handlers.ts)

**客户端进度。** 只在首次成功或收到 `duplicate: true` 后推进该通道连续成功位置的游标。超时、断线或批内部分成功时，下次 Stop、`sync` 或导入可从原位置重发。尾部半行留给下次读取。Stop 限制单次处理量，记忆服务不可用时宿主继续工作。`doctor` 展示会话、通道、失败位置及 trace ID，诊断默认不含正文或凭据。

启动背景与每轮召回的初始预算分别为 2 秒和 1 秒，每轮最多注入 4,000 个字符。预算覆盖整个 Hook，按来源边界截断，并在真机记录 p50、p95。

## 7. 历史导入与安装运维

**历史导入。** 在 `agents/asset-import.ts` 注册 `--source antigravity`，沿用现有的交互式列举、目标选择、`--extract memory|skill|both` 和退出码约定。为该来源新增只读的 `--dry-run` 预演。显式来源优先，自动发现采用宿主专属日志证据。通用 `.agents/` 目录也可能属于 Codex。只扫描用户选择的目录及账户，展示会话数、Skill 数及目标。独立 Skill 文件走已有 `/api/v1/skill/create` 语义。会话历史复用插件解析器及新的带回执写入入口。通用导入器为 Antigravity 提供按通道的增量完成判定，保留其他来源的原行为。`--force` 可以重扫，不能令已确认的事件重复落库。必须覆盖“先导入 memory，稍后补 skill”和“历史导入与在线 Stop 同时处理同一段日志”。[现有资产导入实现](../asset-import.ts)

**打包与安装。** 交付可分发的插件目录和压缩包，根目录含 `plugin.json`、`hooks.json`、`mcp_config.json`、用户说明及图标，业务逻辑以可直接运行的 Node 产物随包交付。Hook 命令以插件根目录为工作目录。MCP 用独立参数传入插件脚本路径。安装器支持用户级和工作区级，检测同名重复生效，合并已有配置并可回滚。首次启用时展示采集范围、选择绑定，分别控制召回、对话采集和含工具内容的 Skill 提炼。只读使用者可只启用查询。

**管理入口。** 安装包提供 `setup`、`status`、`sync`、`doctor`、`uninstall`，并提供显式的 Skill 强制归档入口。`sync` 对未确认位置直接重发 append。两类进程按约定共用用户私有状态目录，路径独立于插件版本和工作区。升级时迁移版本化状态，保留旧游标、档案和绑定，失败可回退。卸载前报告待同步项，默认保留可恢复状态，清理凭据和本地状态由用户明确选择。面板的原生插件卡片展示 Panel URL、实例和安装方式，不生成模型 `baseURL`。服务端先于客户端升级。旧 Panel 或回执能力缺失时提示版本要求，避免悄悄切换为无去重写入。[Google 插件安装与验证](https://antigravity.google/docs/build-plugins/) · [Panel 指南入口](../../MemoryPanel/web/src/pages/GuidePage/index.tsx)

## 8. 三个 PR 的交付与升级顺序

| 合并顺序 | 文件与交付物 | 独立验收 |
|---|---|---|
| PR 1 · 服务端（Core + Panel） | `MemoryCore/src/gateway/`、`MemoryCore/src/metadata/` 和 `MemoryPanel/src/panel/http/`。交付固定会话绑定、两态去重表、五个 Panel 接口及协议契约 | 直接调用 HTTP 接口，在 SQLite、MongoDB 上验证迁移、权限、并发占用、TTL 重试、冲突和重复返回原 ID。已有客户端可继续使用原有接口 |
| PR 2 · 插件与导入 | `adapters/antigravity/`、`agents/asset-import.ts`。交付 Hook、MCP、解析器、管理命令、打包脚本、脱敏样本与历史导入。线上和离线共用绑定与事件 ID | 对接已部署的 PR 1，通过命令行完成安装、宿主加载、召回、采集和导入。验证 Stop 与导入同时上报、相同文字的不同轮次及分通道补导 |
| PR 3 · 前端与文档 | `MemoryPanel/web/src/pages/GuidePage/`、前端翻译、`agents/antigravity/` 使用指南、根目录双语 README／INSTALL、`agents/README.md`、CHANGELOG。面板使用 PR 2 的安装包和命令 | 在已部署 PR 1、已发布 PR 2 安装包的环境，从空配置按面板指引完成安装、绑定、对话归档和历史导入 |

各 PR 自带本层的测试与 CI。先部署 Core 存储和网关，再部署 Panel 后端；客户端通过绑定响应确认协议能力后启用采集。最后发布前端接入入口。回滚按相反顺序进行，保留已提交的去重记录，供客户端恢复后重放。

## 9. 合并验收

| 场景 | 必须能观察到的结果 |
|---|---|
| 宿主加载 | 对最终分发包运行 `agy plugin validate --strict`。在 App、独立 IDE、CLI 记录实测版本、系统、实际发现的工具、Hook 输入样本及加载结果。Windows 验证含空格和中文的路径。macOS、Linux 验证安装、执行和升级 |
| 跨会话记忆 | 在会话 A 告知一条唯一的项目约定，中间触发多次工具调用。Core 只保存正确原始消息。等提炼完成，会话 B 在同一绑定中能召回，另一私有 Agent 不能读取。L0 写入与 L1 提炼分别取证 |
| 回合及内容清洗 | 连续两轮输入相同文字、同轮多次调用、取消、工具回声、后台任务、恢复和日志末尾半行分别测试。注入的旧记忆和思考过程不进入 L0。未知版本可诊断且不会污染资产 |
| 四类资产与权限 | 检索 L0/L1、读取 L2/L3、加载已绑定 Skill 和附件、完成一次 Wiki 页面读取和一次 CodeGraph 调用关系查询。覆盖借入可读不可写、解除绑定后拒绝旧引用、跨实例与伪造 ID 拒绝 |
| 提交故障 | 并发 Stop 与导入竞争时只有一个有效占用；已提交后丢响应，重发得到 duplicate 和原 ID；写入前崩溃，TTL 后可补写；L0 落库后、提交去重记录前崩溃，验证可恢复并如实记录重复数。同键不同内容返回冲突。两种存储运行同一契约，Skill 失败不影响已确认 L0 |
| 离线导入 | 安装前会话、在线已采集会话、两个来源目录包含同一会话、先 memory 后 skill、异常文件。报告扫描／新增／跳过／待确认计数与实际数据一致。`--dry-run` 既不写远端，也不推进本地检查点 |
| 运维与回归 | 首次配置、凭据轮换、禁用采集、离线再连接、升级回滚与卸载均实测。Hook 超时不阻断宿主。现有九种代理来源、历史导入和面板上游选择保持测试通过 |

各 PR 的验收附件应包含可自动重跑的契约／故障测试和带宿主版本的真实运行记录。当前已核实 Google 的事件与插件契约、本机 `agy 1.5.25` 的静态校验能力和仓库服务接口。**各宿主 JSONL 的稳定定位字段、Stop 与最终刷盘的先后、MCP 工具实际发现清单**由实现 PR 提交脱敏样本和实测结果后，才能写入支持版本表。[仓库贡献要求](../../CONTRIBUTING_CN.md) · [Google Hooks](https://antigravity.google/docs/hooks/) · [Google 插件校验](https://antigravity.google/docs/build-plugins/)
