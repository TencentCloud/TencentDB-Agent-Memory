# Google Antigravity 接入 TencentDB Agent Memory 技术架构

**状态**　设计提案，面向目标分支 `feat/server_team` 的完整功能 PR。仓库基线为 `3eb5b04`。文中标为“新增”的目录、接口和命令均为拟交付内容。设计依据为本仓库已接入的 Agent 和 Google 官方宿主契约。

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

**插件**负责理解宿主格式、生成简短的注入内容、调用工具、保存本地读取进度。它只持有业务用户凭据。**Panel 后端**复用现有身份解析和资产权限逻辑，向插件提供窄接口。**Core**继续负责数据隔离、记忆写入与异步提炼，并为本接入新增持久的事件回执。**Knowledge**负责执行知识工具。部署复用已有服务，模型流量不会经过 Panel。只有 Core 的部署若要使用这套团队接入，需要同时启用 Panel API。仅使用 Chat Memory 和 Skill 时可不部署 Knowledge。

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

插件访问的公共前缀拟为 `/api/v1/native/antigravity`，以下均为**新增的 Panel 接口**。复用现有 `/api/v1` 请求头和响应封装，同时检查 HTTP 状态和业务码。服务端根据已校验的调用者和绑定生成内部隔离字段。插件协议包含版本号，服务端在绑定响应中返回兼容版本和可用资产能力。

| 新增操作 | 请求与返回要点 | 现有服务能力 |
|---|---|---|
| `POST /binding/resolve` | 档案目标、可选宿主会话 ID → 已授权的绑定、权限、能力、有效期。后台续传必须重新认证 | Core 元数据的 `auth/verify`、`user-session-default/get`、Team／Agent／Task 查询，以及分页读取的 `agent-fixed-asset/list-with-detail` |
| `POST /context` | 绑定、`startup` 或 `turn`、可选问题 → 带来源和截断标记的画像、场景目录、相关记忆和 Skill | L3 `/v3/core/read`、L2 `/v3/scenario/ls`、L1 `/v3/atomic/search`、`/v3/skill/listing`。按实例、用户、团队及来源 Agent 筛选。L1 支持跨会话，按绑定语义决定是否加 Task 过滤 |
| `POST /capture/append`、`POST /capture/status` | 绑定、原始会话、通道、事件 ID 与内容 → 逐事件提交状态。查询已有状态支持恢复 | Chat Memory 写 `/v3/conversation/add`，Skill 通道写 `/v3/skill/conversation/add`。新增 Core 回执逻辑见下一节 |
| `POST /assets/query` | 绑定、有限的操作名、资产或查询参数 → 授权结果和可继续读取的引用 | 对话检索、场景读取、Skill 列表／详情／文件。Wiki 和 CodeGraph 通过已绑定的 Knowledge 服务执行 `/v3/tools/list`、`/v3/tools/call` |
| `POST /capture/resolve`、`POST /skill/flush` | 管理命令携带绑定、指定会话及待决事件，分别用于人工结案和主动提交 Skill 提炼。结案要求当前状态版本、决定和原因，重复操作返回已有决定 | 写权限沿用 Agent 所有者规则。事件状态变更留审计记录。提炼复用 Core 的 `/v3/skill/conversation/force-archive` |

绑定引用与实例和调用者关联。每次使用都复核当前授权，持有引用本身不构成授权。读接口返回 `data`、`trace_id` 和分资产状态，以便区分“没有命中”和“该服务暂不可用”。写接口按 `event_id` 返回通道、状态、可用的后端记录 ID 和失败原因。过期身份提示重新配置，权限拒绝停止相关通道，ID 内容冲突转人工处理。HTTP 成功但业务码失败时保留未确认状态，不推进游标。

**Chat Memory** 在会话启动时提供 L3 和 L2 导航，每轮检索相关 L1，按需允许搜索 L0 及读取场景详情。写 L0 要求确定的 `session_id`。L2/L3 是 Team＋Agent 档案。L0 确认表示原始消息已落库。L1–L3 的可见时间取决于服务端提炼阈值、空闲触发和 worker 进度。[MemoryCore SDK](../../sdk/memory-core/typescript/README_CN.md) · [网关读写实现](../../MemoryCore/src/gateway/v2-router.ts)

**Skill** 的目录和匹配结果可自动注入，正文与附件按需读取。管理员开启会话提炼后，单独提交业务相关、经过筛选的 `tool_call`／`tool_result`，通过同一个 `tool_call_id` 配对。附件仅允许读取已授权 Skill 内的资源路径。管理命令可显式触发该会话的 Skill 归档。提炼成功与否独立于 Chat Memory 的提交结果。[Skill 客户端](../../sdk/memory-core/typescript/src/v3/skill-client.ts)

**Wiki 和 CodeGraph** 先按当前调用者和 Agent 发现绑定，列出实际可用的知识工具。Wiki 支持搜索、读页面、浏览关联。CodeGraph 支持查符号、读源码、查调用方、被调用方和影响范围。服务端只接受登记过的只读工具及符合其 schema 的参数，Knowledge 地址来自受信任的服务配置。翻页过程中即使某页全部被可见性过滤，也应依返回的分页信息继续。Knowledge 暂不可用时，其余资产可独立使用。[知识工具路由](../../MemoryKnowledge/src/routes/tools.ts) · [仓库里的知识工具定义](../../MemoryKnowledge/src/mcp/tools.ts)

MCP 对外工具拟用短名 `status`、`mem_find`、`chat_find`、`scene_read`、`skill_find`、`skill_read`、`kb_list`、`kb_tools`、`kb_read`。最后一个只分派前述已授权的只读知识操作。插件名拟为 `tdam`，服务名拟为 `mem`。CI 对**宿主拼接后的工具全名**检查 64 字符上限，并在真机比对发现清单。关闭的能力在状态中给出原因。MCP 的 stdout 只传协议消息，诊断写 stderr。[Google MCP](https://antigravity.google/docs/mcp/) · [插件开发规范](https://antigravity.google/docs/build-plugins/)

## 6. 可靠写入与恢复

现有 Core 会为新消息分配 ID，部分存储实现逐条写入。连接超时、回执丢失和批内失败都可能发生在数据落库之后。客户端仅记录文件偏移或比较“上一条消息正文”，无法区分真实的重复发言与重复提交。[写入实现](../../MemoryCore/src/gateway/v2-router.ts) · [消息 schema](../../MemoryCore/src/gateway/generated/schemas.ts)

| 设计项 | 最终 PR 的行为 |
|---|---|
| 稳定事件 ID | 从来源、原始会话 ID、宿主记录位置／稳定步骤标识、消息片段序号计算。正文摘要单独用于一致性校验。在线采集与历史导入使用同一算法。同一 ID 遇到不同正文进入冲突状态 |
| 提交范围 | 回执按实例、业务用户、Team、写入 Agent、会话、通道和事件 ID 隔离，绑定携带原 Task。Chat Memory 和 Skill 分别确认。长消息按稳定边界拆分并保留分片序号。遵守 Core 每批 1–100 条、每条最多 8192 字符的限制，分片避免切断 Unicode 字符 |
| 持久回执 | 在 Core 增加仅供该接入使用的回执存储，复用部署的元数据后端，覆盖 SQLite 和 MongoDB。唯一键原子占用事件。并发请求读取现有状态。明确已确认时重放返回同一结果。Panel 保持无状态，旧客户端继续使用已有写入协议 |
| 不确定提交 | 区分 `pending`、`writing`、`confirmed`、`uncertain` 和 `conflict`。只有尚未开始数据面写入的事件可安全自动重试。确认核心写入后保存返回的记录 ID。收到部分结果时逐项推进。过期的 writing、进程崩溃或无法核实的部分写入进入 uncertain。只有可靠的存储证据能确认或排除该事件时才自动结案。正文相同、页数变化或查询失败都不足为据 |
| 写者竞争 | 回执保存写者 ID、租约和单调递增的状态版本，以比较并交换更新。后台提交和人工处理互斥。租约到期只触发核查。旧写入仍可能在下游执行时，不开放补发。延迟返回的 ACK 只能更新其所属尝试，并参与对账 |
| 操作员恢复 | `doctor` 展示脱敏的会话、通道、提交区间和 trace ID。`sync` 先查回执。仍有歧义时由有写权限的用户核对记录，显式标记已提交或确认补发，保留操作者及结果。服务端不承诺底层非事务写入的 exactly-once |
| 本地游标 | 一个会话同一通道只有一个本地写者。游标按连续已确认位置原子推进。未能发送时保留可重读的指针，读取半行不前移。全局和工作区重复安装、多个 Stop 或跨设备导入最终由服务端回执去重。无源文件又有未确认数据时，显示不可恢复区间 |

接入的读请求可以限时重试。Hook 对记忆服务故障返回空结果，宿主可继续工作。写入要么得到明确回执，要么留下可见的待处理状态。过期凭据、撤销授权和数据冲突都不能被当成成功。诊断只记录事件类型、阶段、耗时、计数、兼容版本和关联 ID，默认不记录用户正文、工具输出或密钥。

**两种回执粒度。** L0 的 `accepted_ids` 可对应到已确认的消息。Skill 以有序的完整回合或批次作为提交单位，用子事件有序列表计算批次 ID。拿到整批追加确认后才标记子事件。Skill 客户端分别呈现“已接收提炼素材”“已归档”“已生成 Skill”，后两者以相应的服务端状态或结果为准。对未提供逐项结果的下游，不用消息条数推断已成功的部分。[Skill 写入与归档响应](../../MemoryCore/src/gateway/skill-handlers.ts)

**延迟与容量。** 建议初始预算为启动背景 2 秒、每轮召回 1 秒，每轮最多注入 4,000 个字符，由用户档案配置并在真机记录 p50、p95。预算覆盖整个 Hook，包括所有下游调用。按优先级保留与当前问题相关的内容，在来源边界截断。Stop 只处理有界批次，剩余记录留给后续同步。已确认回执可压缩为去重索引。清理策略必须覆盖可重放历史的期限。待决回执在完成显式处理前保留。

## 7. 历史导入与安装运维

**历史导入。** 在 `agents/asset-import.ts` 注册 `--source antigravity`，沿用现有的交互式列举、目标选择、`--extract memory|skill|both` 和退出码约定。为该来源新增只读的 `--dry-run` 预演。显式来源优先，自动发现采用宿主专属日志证据。通用 `.agents/` 目录也可能属于 Codex。只扫描用户选择的目录及账户，展示会话数、Skill 数及目标。独立 Skill 文件走已有 `/api/v1/skill/create` 语义。会话历史复用插件解析器及新的带回执写入入口。通用导入器为 Antigravity 提供按通道的增量完成判定，保留其他来源的原行为。`--force` 可以重扫，不能令已确认的事件重复落库。必须覆盖“先导入 memory，稍后补 skill”和“历史导入与在线 Stop 同时处理同一段日志”。[现有资产导入实现](../asset-import.ts)

**打包与安装。** 交付可分发的插件目录和压缩包，根目录含 `plugin.json`、`hooks.json`、`mcp_config.json`、用户说明及图标，业务逻辑以可直接运行的 Node 产物随包交付。Hook 命令以插件根目录为工作目录。MCP 用独立参数传入插件脚本路径。安装器支持用户级和工作区级，检测同名重复生效，合并已有配置并可回滚。首次启用时展示采集范围、选择绑定，分别控制召回、对话采集和含工具内容的 Skill 提炼。只读使用者可只启用查询。

**管理入口。** 安装包提供 `setup`、`status`、`sync`、`doctor`、`uninstall`，并提供显式的 Skill 强制归档和待决事件处理入口。两类进程按约定共用用户私有状态目录，路径独立于插件版本和工作区。升级时迁移版本化状态，保留旧游标、档案和绑定，失败可回退。卸载前报告待同步项，默认保留可恢复状态，清理凭据和本地状态由用户明确选择。面板的原生插件卡片展示 Panel URL、实例和安装方式，不生成模型 `baseURL`。服务端先于客户端升级。旧 Panel 或回执能力缺失时提示版本要求，避免悄悄切换为无去重写入。[Google 插件安装与验证](https://antigravity.google/docs/build-plugins/) · [Panel 指南入口](../../MemoryPanel/web/src/pages/GuidePage/index.tsx)

## 8. 最终 PR 的文件范围

以下为建议的提交分组，均在同一个功能 PR 中交付，目录名以当前仓库结构为基础。

| 改动位置 | 可评审的产物 |
|---|---|
| `adapters/antigravity/`（新增） | 插件清单、Hook、MCP、共享解析与客户端、管理命令、打包脚本、中英文 README、脱敏样本与测试。安装包只包含运行所需文件 |
| `MemoryPanel/src/panel/http/` | 原生接入路由与窄接口、复用或抽取现有鉴权和资产权限检查。协议、负例及旧版本兼容测试 |
| `MemoryCore/src/gateway/`、`MemoryCore/src/metadata/` | 固定会话绑定、原生事件提交／回执查询、SQLite 与 MongoDB 存储及索引升级、故障恢复测试。契约和迁移需与现有数据兼容 |
| `agents/asset-import.ts`、`agents/antigravity/` | 导入源注册、复用解析与回执、来源手册、历史导入指南及本架构文档。其他客户端回归用例覆盖原行为 |
| `MemoryPanel/web/src/pages/GuidePage/`、前端翻译资源 | 原生接入卡、历史导入入口、安装与排障说明、双语文本。从页面到成功连接的验收路径 |
| 根目录 README、INSTALL 的中英文版、`agents/README.md`、CHANGELOG、相关 CI | 分开列明原生与模型代理接入，交代部署依赖、包版本和兼容矩阵。CI 构建分发包、运行契约和加载测试 |

## 9. 合并验收

| 场景 | 必须能观察到的结果 |
|---|---|
| 宿主加载 | 对最终分发包运行 `agy plugin validate --strict`。在 App、独立 IDE、CLI 记录实测版本、系统、实际发现的工具、Hook 输入样本及加载结果。Windows 验证含空格和中文的路径。macOS、Linux 验证安装、执行和升级 |
| 跨会话记忆 | 在会话 A 告知一条唯一的项目约定，中间触发多次工具调用。Core 只保存正确原始消息。等提炼完成，会话 B 在同一绑定中能召回，另一私有 Agent 不能读取。L0 写入与 L1 提炼分别取证 |
| 回合及内容清洗 | 连续两轮输入相同文字、同轮多次调用、取消、工具回声、后台任务、恢复和日志末尾半行分别测试。注入的旧记忆和思考过程不进入 L0。未知版本可诊断且不会污染资产 |
| 四类资产与权限 | 检索 L0/L1、读取 L2/L3、加载已绑定 Skill 和附件、完成一次 Wiki 页面读取和一次 CodeGraph 调用关系查询。覆盖借入可读不可写、解除绑定后拒绝旧引用、跨实例与伪造 ID 拒绝 |
| 提交故障 | 并发 Stop、单批部分写入、回执丢失、确认后客户端退出、Core 重启及双后端回执竞争。重放已确认事件返回原结果。不确定写入可查可处理。Skill 通道失败不影响已确认 L0 |
| 离线导入 | 安装前会话、在线已采集会话、两个来源目录包含同一会话、先 memory 后 skill、异常文件。报告扫描／新增／跳过／待确认计数与实际数据一致。`--dry-run` 既不写远端，也不推进本地检查点 |
| 运维与回归 | 首次配置、凭据轮换、禁用采集、离线再连接、升级回滚与卸载均实测。Hook 超时不阻断宿主。现有九种代理来源、历史导入和面板上游选择保持测试通过 |

PR 附件应包含可自动重跑的契约／故障测试和带宿主版本的真实运行记录。当前已核实 Google 的事件与插件契约、本机 `agy 1.5.25` 的静态校验能力和仓库服务接口。**各宿主 JSONL 的稳定定位字段、Stop 与最终刷盘的先后、MCP 工具实际发现清单**由实现 PR 提交脱敏样本和实测结果后，才能写入支持版本表。[仓库贡献要求](../../CONTRIBUTING_CN.md) · [Google Hooks](https://antigravity.google/docs/hooks/) · [Google 插件校验](https://antigravity.google/docs/build-plugins/)
