# Changelog

本文件记录 **TencentDB Agent Memory** 的显著变更，格式遵循
[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循
[Semantic Versioning](https://semver.org/)。

覆盖仓库全部开源模块：`MemoryCore` / `MemoryPanel` / `MemoryKnowledge` /
`MemoryProxy` / SDK。

---

## [Unreleased]

### ⏱️ L1 抽取 / 去重与 L3 画像 LLM 超时支持配置（#2070）

- 移除 `l1-extractor`、`l1-dedup`、`persona-generator` 中 5 处硬编码的 `180000ms` LLM 超时，新增分阶段配置项 `memory.extraction.llmTimeoutMs`（L1 抽取/去重）和 `memory.persona.personaTimeoutMs`（L3 画像），并支持通过环境变量 `TDAI_LLM_TIMEOUT_MS`（仅接受严格正整数毫秒，与 Gateway 解析一致）统一覆盖。
- 未设置 `TDAI_LLM_TIMEOUT_MS` 与分阶段配置时，L1/L3 默认超时保持 `180000ms` 不变。
- **升级行为提示**：此前上述路径不读取 `TDAI_LLM_TIMEOUT_MS`；若现有部署已显式导出 `TDAI_LLM_TIMEOUT_MS=120000`，升级后 L1 抽取/去重与 L3 画像超时会从原 `180000ms` 降至 `120000ms`，长会话场景请调大该环境变量或改用分阶段配置项。

---

## [2.0.4] — 2026-11-18

### 📦 技能压缩包导入

- 面板导入技能时可以一次选择或拖入多个压缩包，每个压缩包对应一个技能
- 每个包内需要有一份 SKILL.md；成功、跳过和失败会分开列出，一个失败不影响其余包
- 原有的目录导入和从对话导入保持不变

### ✍️ 自定义记忆提示词可替换内置段落（默认仍为追加）

- 自定义 L1 / L2 / L3 提示词可以选择替换系统提示里的对应段落，而不只是追加在后面
- 不指定该模式时，已有提示词和抽取结果与现在一致；已保存的提示词无需迁移
- 替换后，输出格式、长度上限和工具范围仍由系统保持。过长、或试图改写这些约束的内容会在保存时被拒绝，且模式一旦选定不能再改

### 🧠 记忆整理更稳

- 积压的场景整理改为分批完成，中断后从上次位置继续
- 单个场景文件默认不超过 256KB；已经超过的文件只允许变小
- 整理按对话发生的时间排序，后到的更早事实不再覆盖较新的结论
- 多实例部署中，一个实例整理缓慢不再挡住其他实例抽取记忆
- 旧配置无需修改

### ⏱️ 上游长时间无数据不再被提前掐断

- 上游连续不发数据时，不再在 5 分钟被连接掐断。两次收到数据的间隔默认 30 分钟，等待响应头默认 10 分钟
- 整次转发仍由已有的 1 小时上限兜底；未单独配置这两项时使用上述默认值

### 📼 在线会话记录（session trace）

- 在线会话由每轮记录一条，改为每次模型调用记录一条，原样保存该次请求和回复，工具调用的中间步骤也会被记录
- 记录字段随之调整：`messages` 改为 `request`（发往上游的完整请求），`output` 改为 `response`（上游返回的回复）；新增 `agent`、`protocol`、`status` 等字段，不再上传 `user_query`
- 兼容旧版 Proxy：`/v3/session/add` 仍接受旧版 Proxy 按轮上传的记录，校验规则和存储格式都与之前一致，旧版 Proxy 无需改动即可继续上传
- 升级到新版 Proxy 后，会话记录改按新的逻辑和格式存储。升级前后的记录在同一目录下，可以根据是否含有 `request` 字段来区分

### 🔎 排障日志

- 记忆从 L0 到 L3 的处理日志补充开始、完成、耗时和失败阶段，便于判断处理卡在对话记录、记忆抽取、场景整理还是人格生成
- 鉴权失败日志区分用户密钥无效与 Proxy→Core 内部鉴权失败，便于定位 401/403；日志不记录密钥内容

### 🐛 修复

- 模型未调用写入工具、只输出人格正文时，结构完整的文本仍会写入人格文件；结构不符或过长时保持不写入
- 客户端未提供会话标识时，同一用户密钥下的请求保持同一次会话，不再每次初始化都换成新的
- CodeBuddy 选中一个自己没有 Agent 的团队时立即跳过初始化，不再连续弹出无法识别的选择
- Agent 与 Task 的查看和列表按调用者、团队成员身份和可见范围过滤，无权访问的私有 Agent 不再出现
- 代码图谱构建失败后停在错误提示上，不再持续查询；手动重新同步后恢复
- Wiki 导入后不再无限查询进度。重复导入或很快结束时，完成和失败会显示出来；自动检查大约 10 分钟或连续读取失败后暂停，可以手动再查
- 用户消息中出现未闭合的分隔线和多行键值文本时，不再把代理卡住
- 浏览器无法保存语言偏好时，面板仍可使用
- 密钥缺失或无效时仍返回未授权。鉴权服务或记忆服务超时、中断时改为返回服务端错误，不再表现为密钥无效
- Python SDK 拒绝把超时设为非有限数值

---

## [2.0.3] — 2026-10-26

### 🔁 会话默认绑定

- 用户可为自己保存 Team、Agent、Task 的默认组合。新会话会直接使用该组合，不再每次弹出选择
- 未设置时仍走原来的选择流程；默认组合失效时自动回到原流程，并说明原因
- 可在会话中锁定或解锁该默认组合，避免后续会话被意外改掉

### 📄 Wiki 富文档

- Wiki 新增 Word、Excel、PowerPoint、PDF 等富文档的导入、预览和内容抽取
- 原有 Markdown、文本和 HTML 导入保持可用；修复 Markdown 粘贴在部分情况下导入失败的问题

### ⏱️ 长回复不再被提前截断

- 未单独配置超时时，上游等待时间由 10 分钟改为 1 小时；已填写 `forwardTimeoutMs` 的配置保持不变
- 流式回复连续 60 秒没有新内容时只记录告警，不再因此中断

### 🐛 修复

- 修复 DeepSeek Harness 的 token 计数、embeddings 等辅助接口返回 404 的问题
- 修复部分历史记忆因时间格式异常而无法生成 L1 记忆的问题
- 修复 macOS 上一键安装脚本遇到中文标点时退出的问题
- 修复面板拖拽结束后鼠标样式和文本选择未恢复的问题
- 修复面板标签页关闭键无法用键盘激活的问题
- 修复生成的 User Key 复制失败时没有提示的问题
- 修复 Knowledge 服务因 OpenTelemetry 依赖版本漂移而无法启动的问题
- 修复代理在 Redis 中断后不能自行恢复、必须重启进程的问题。短暂中断仍短暂排队；时间稍长则立即降级，不把请求拖住

---

## [2.0.3-beta.1] — 2026-10-13

### 🧩 可插拔决策服务（默认关闭）

- Skill 选择与 Memory L3 更新判定改为通过统一的决策服务接口调用，内置 JEV，
  可接入其他 decision API；配置用 `provider` 指定（默认 `jev`），旧配置无需修改
- 默认不调用 JEV，行为与之前一致；开启后决策服务调用失败不影响正常对话与记忆写入

### 🧰 技能（Skill）按需选择（默认关闭）

- 开启后由 Proxy 每轮自动选出合适的技能，通过一次客户端工具调用加载，
  不再向系统提示词注入完整技能目录

### 📼 会话轨迹记录

- Proxy 在每轮对话结束后，把发往上游的消息与模型回复记录到 MemoryCore
  （新增 `/v3/session/add`，写入本地存储）；随 `tdai.enabled` 开启

### 🧠 代码知识库

- 私有代码仓支持 SSH 克隆（含非 22 端口），在面板获取 SSH 公钥后即可建图

### 📈 可观测性

- `/health` 新增 `ftsAvailable`，便于排查 BM25 关键词召回不可用的问题
- LLM 调用失败日志补充状态码、URL 与响应内容

---

## [2.0.2] — 2026-10-09

### 🗄️ MongoDB 存储后端（试验特性，可选，默认关闭）

- MongoDB 后端能力进一步补全：新增 memory-prompt 与 generation-ref 两类存储，
  覆盖更多记忆数据结构
- 一键入口 `./start-all-mongo.sh` 会把 `STORE_MODE` 持久化写入 `.env`，后续启动
  保持同一后端，不再每次重复配置
- 修复索引冲突场景的自愈能力，重复的默认/抽取记录不再导致启动报错

### 🔀 更多客户端接入

- **OpenCode** 新增官方 Memory adapter 配置包（含 `opencode.json` 与接入文档），按说明配置即可接入，无需编写插件代码
- **OpenCode** 支持 2.0 的 v2 provider 配置结构，新版客户端可直接复用官方 `opencode.v2.json`
- **DeepSeek Harness** 新增dsh桌面端适配，配置方式可参考`./agents/dsh/README.md`中1.6的部分
- 新增 **Pi** 客户端接入（类似 Codex 的 AI Agent 客户端，走 OpenAI Chat 协议）

### 🧠 外部源导入（Wiki / 代码 / 任务）

- 新增从外部任务管理系统导入 Task 的能力，任务卡片直接展示来源、支持 ID 复制
  与分页
- 新增外部代码源（私有仓）注册与凭据隔离，各团队持有独立凭据、互不可见
- 新增 Wiki 外部来源导入，与代码源、任务源一起补齐外部资产导入链路

### 🧰 技能（Skill）体验优化

- 冷启动批量技能抽取新增严格模式，抽取质量更可控
- 技能抽取自动跟随用户语言，生成内容更贴合使用习惯
- 技能列表支持按使用活跃度排序，高频技能更容易被找到

### 🎛️ Memory Hub 面板

- 任务卡片支持来源展示、ID 复制与分页优化，批量导入交互更顺畅
- 手动刷新时自动重置时间筛选，新产生的记忆能即时看到

### 🔄 会话与接入体验

- 会话引导在更多客户端下更稳定：自动选中唯一 Agent、资产确认更精准、预设失败时
  自动绕过而非卡住
- 修复 WorkBuddy 并行子代理反复弹窗的问题，会话归一更稳健
- 修复多种客户端下记忆命令、工具结果污染、历史消息重复等影响体验的问题

### 🐛 修复

- 修复无 embedding 场景下 BM25 召回异常、L0 工具结果污染与原文展示问题
- 修复记忆召回为空、历史消息重复、多团队切换列表截断等问题
- 修复 Claude Code 的 AGENTS.md 指令丢失等问题
- 修复部署脚本在部分环境下的兼容性问题

---

## [2.0.2-beta.1] — 2026-09-07

### 🗄️ MongoDB 存储后端（试验特性，可选，默认关闭）

默认存储仍为 sqlite，现有部署无需变更。MongoDB 作为可选后端提供，
可用于需要 mongot 原生全文检索、或评估非 sqlite 数据面的场景：

- 新增一键入口 `./start-all-mongo.sh`；未配置 `MONGODB_ENDPOINT` 时，
  脚本在本机拉起 `mongodb-atlas-local` 容器（非云上 Atlas）
- 启用后将 `MEMORY_CORE_STORE_MODE=mongodb` 写入 `.env`，后续启动
  保持该后端，不会静默回退到 sqlite
- **切换存储后端不会迁移已有数据。** sqlite 与 MongoDB 使用相互独立的
  数据目录 / 实例，切换后原数据仍留在原后端。当前版本需自行备份并
  手工迁移；后续版本将提供官方迁移工具

用法见 [INSTALL_CN.md](./INSTALL_CN.md)「MongoDB 存储后端（试验特性）」章节。

### 🧰 技能（Skill）体验优化

- 技能检索与展示更结构化，信息更清晰、调用更稳定
- 历史遗留的异常技能数据自动修复，旧资产无缝兼容

### 🔄 会话与接入体验

- 更多客户端接入更顺畅，文字模式客户端也能开箱即用
- 团队 / Agent 选择列表完整展示，团队较多时不再漏选
- 会话重置完成提示更清晰

### 🔐 兼容 OAuth2 · 对接企业内部 OA 登录

- Panel 登录侧兼容标准 OAuth2 协议，可对接企业内部 OA / SSO 系统
- 各家 OA 协议细节不同，仓库里提供了对接骨架和配置项，
  用户按自家 OA 的 `authorize` / `token` / `userinfo` 端点做少量适配即可
- 完成对接后，团队成员可直接用 OA 账号登录 Panel，用户身份与 `user_key`
  自动打通，不再需要单独下发/记忆一串 `sk-mem-...`

### 📊 数据分析与可观测性（可选，默认关闭）

- 全新数据分析页，团队使用情况一目了然，辅助你判断记忆资产的沉淀效果
- 关键环节补充埋点与可观测数据，运维排查更直观
- **默认关闭**；开启需要三个服务分别配置 ClickHouse：Proxy / Knowledge
  负责埋点上报（Proxy 记录 memory / skill 工具调用，Knowledge 记录
  wiki / code-graph 工具调用），Core 负责查询接口。Panel 会调用
  Core 与 Knowledge 的配置发现接口判断是否启用，启用后再调查询接口
  拉取数据。详见 [INSTALL_CN.md](./INSTALL_CN.md) 的
  「数据分析与可观测性（可选）」章节

### 🐛 修复

- 修复部分场景下记忆召回为空、检索降级不生效的问题
- 修复个别情况下记忆解析失败、历史消息重复的问题
- 修复多团队切换时列表被截断、显示不全的问题
- 修复部署脚本在部分环境下的兼容性问题

---

## [2.0.1] — 2026-08-25

### 🚀 支持更多 Agent 客户端

现在无论你用哪款 coding agent，都能直接挂上团队记忆：

- 新增 **OpenCode** 客户端接入
- 新增 **DeepSeek Harness (dsh)** 接入 —— DeepSeek 官方 agent harness 的
  Web UI 会话可直接接入 Proxy，自动获得团队记忆 / skill / 知识注入
- 新增 **Codex CLI** 接入
- 新增 **WorkBuddy** 客户端接入，开箱即用
- 多款客户端的首次引导与重置体验保持一致，切换更顺畅

### 🤖 会话内直接下指令

不用切到面板，在对话里就能完成常用操作：

- 会话中途一键重置绑定（换团队 / 换 Agent / 换任务）
- 对话内直接创建 / 更新任务
- 指令响应更快，减少等待

### 🧠 冷启动开箱即用

- 创建团队或用户即自动生成默认 Agent，无需手工配置
- 管理员可自定义默认 Agent 模板，新用户冷启动自动套用
- 支持从 IDE 里已有的 Agent 一键导入资产，快速起步
- 接入后默认绑定任务，即开即用

### 🔄 会话绑定更稳定

- 会话绑定持久化保存，重启不丢失
- 切换 Agent 后记忆与技能正确跟随切换，不再串场
- 修复部分客户端历史回放被误判的问题

### 🧰 技能（Skill）体验升级

- 会话里新建的技能立即可被检索到，不再有"搜索盲区"
- 恢复技能 ID 的展示与一键复制
- 技能支持在线编辑
- 新增接入向导技能：跟着引导一步步配置，或一条命令自动完成 Proxy 接入

### 🎛️ Memory Hub 面板

- 全新登录页，加入点阵波纹动效
- 团队编辑 / 删除入口整合到团队切换器，操作更顺手、修复切换异常
- 管理员创建账号时可自定义 User_Key
- 新增对话记忆搜索：跨会话的语义与关键字检索，按权限精确控制可见范围；
  支持对单层记忆直接覆盖修改
- 资产 ID 直接展示并可复制；列表完整加载，修复分页截断显示不全的问题

### ⚙️ 一键部署增强

- 启动脚本支持交互式配置，自动预检 LLM 通路与端口占用，避免部署踩坑
- 客户端接入地址一键复制，单机部署下自动解析为宿主机地址，外部客户端可直接连接

### ⚡ 性能优化

- 知识库列表加载提速，常用路径更快响应
- Wiki 页面并发构建，单页失败自动重试，大批量文档导入时间大幅缩短

### 📚 文档

- 按客户端拆分独立接入文档，各 agent 各有一份清晰的接入指南
- 新增面板与 API 使用文档
- 补充英文面板截图与 README 更新

### 🐛 修复

- 修复多 Agent 场景下记忆检索为空的问题
- 修复资产解绑不生效、资产较多时记忆 tab 丢失的问题
- 修复导入历史会话时间错乱，恢复原始时间线
- 修复编辑场景时部分内容被重复展开的问题
- 修复 macOS 下部署脚本的兼容性问题
- 修复依赖缺失导致的安装报错
- 修复部分客户端首次引导表单在老版本上的兼容性问题
- 新增清空对话记忆功能，支持批量删除

---

## [2.0.1-beta.1] — 2026-08-13

### 🧠 冷启动开箱即用 · 默认 Agent + 预置 Skill

- 创建团队/用户即自动生成默认 Agent，无需手工配置
- 客户端接入地址一键复制，支持指向 Memory Proxy
- 单机部署下接入地址自动解析为宿主机地址，外部客户端可直接连接

### ⚡ Wiki 生成加速

- 优化 Wiki 生成，页面并发构建，大幅缩短大批量文档导入时间
- 单页失败自动重试，不再拖停整个批次
- 生成进度与单页状态实时可见

### 🧰 Skill 生态

- 新增 Skill 导出功能
- 优化 Skill 检索，私有 Skill 可被检索到，结果更精准
- 优化 Skill 提取能力，捕获范围更广

### 🔀 Memory Proxy · 新增客户端接入

- 新增 Codex CLI 接入
- 新增 WorkBuddy 客户端接入
- 新增 DeepSeek Harness (dsh) 接入 —— DeepSeek 官方 agent harness 的 Web UI 会话
  可直接接入 Proxy,拿到团队记忆 / skill / knowledge 注入;支持 aux 请求短路
  (compaction / title-gen) 与 CLI headless bypass
- 优化 code-graph 资源与工作区的关联

### 🎛️ Memory Hub 面板

- 重构首次使用引导流程，新增 Agent 绑定步骤
- 优化面板交互、加载骨架屏与过渡动效
- 优化 Task 页用户展示名解析
- 优化资产页面布局与归属/共享规则说明
- 修复资产较多时记忆 tab 丢失的问题

### 🐛 修复

- 修复多 Agent 场景下记忆检索为空的问题
- 修复资产解绑不生效的问题
- 导入的历史会话保留原始时间，时间线不再错乱
- 修复某些场景下记忆丢失的问题
- 新增清空对话记忆功能，支持批量删除

---

## [2.0.0] — 2026-08-03

> **产品定位**：让 Agent 的经验、文档、代码沉淀成可复用资产，让下一位 Agent
> 直接读档。详见 [README_CN.md](./README_CN.md)。

### 🧠 四种记忆资产 · 首次完整开源

四类资产从"对话/工作痕迹"里自动沉淀出来：

- **Chat Memory** — 从对话中逐层提取 L0 原始记录 → L1 事实 → L2 场景 → L3
  长期认知；跨会话保留偏好、决策、交互历史。
- **Skill** — 从跑通的任务里提炼可复用 SOP，附版本 / 资源文件 / 触发边界 /
  执行步骤 / 验证规则。新增 Skill 强制归档功能。
- **Wiki** — 把文档变成结构化页面 + 链接图谱（灵感来自 Karpathy 的 LLM 知识库
  实践）。
- **CodeGraph** — 索引仓库的符号 / 文件 / 调用关系 / 影响路径，Agent 改代码
  前先做 impact analysis。新增定时自动同步代码库功能。

### 🎛️ Memory Hub · 面向团队的操作台

管控面板（`agentmemory/memory-hub` 镜像，含 Panel + Knowledge Service）：

- 建 Team / Agent，把资产按 Owner / 版本 / 状态 / 可见性统一管理
- 三级可见性：`private` / `team` / `restricted`（User / Role / Agent ACL），
  外加 `agent` 定向装配
- Agent Loadout：给不同 Agent 绑定不同资产、调整优先级和使用方式
- Wiki + CodeGraph 工坊内置在 Hub，导入代码库/文档就能自动构建
- 管理员（System Admin）现在也可使用资产管理功能
- 面板全面支持中英文切换；统一页面设计风格，优化列表交互和分页体验

### 🔀 Memory Proxy · Agent 挂上记忆的通道

`agentmemory/memory-proxy` 让 Claude Code 等 coding agent 直接用上团队记忆：

- **Anthropic / OpenAI 双协议**：`/claude-code/<spaceId>/v1/messages` 和
  `/v1/chat/completions` 都接
- **首轮引导**：sessionInit 通过 `AskUserQuestion` 让用户选 team / agent /
  task，proxy 记住绑定
- **每轮注入**：把该 agent 的 L2/L3 记忆、matched skill、wiki/code-graph
  拼进 system prompt，转发上游 LLM
- **鉴权**：`x-tdai-user-key` → 内核 `/v3/meta/auth/verify` 换 `user_id`，
  按用户维度控制资产可见性
- Cost Guard 支持为不同 Agent 配置不同模型以降低成本

### 🚀 一条命令拉起完整三件套

三个镜像多架构（`linux/amd64` + `linux/arm64`）已发布到
[Docker Hub `agentmemory`](https://hub.docker.com/u/agentmemory)，公开可拉、
无需登录：

```bash
git clone https://github.com/Tencent/TencentDB-Agent-Memory.git
cd TencentDB-Agent-Memory/deploy/global-images
cp .env.example .env && $EDITOR .env    # 填入两组 LLM 参数
./start-all.sh                          # 一键起
```

`start-all.sh` 首次启动会自动 `init-admin`、生成 admin `sk-mem-...` 并落盘
`.admin-key`；自检 `/v3/meta/auth/verify` 后打印可复制的 `claude` 启动命令。
`stop-all.sh --purge` 彻底清 volume + admin key，方便重置。

详见 [INSTALL_CN.md](./INSTALL_CN.md) / [INSTALL.md](./INSTALL.md)。

### 🧰 官方 SDK

- **TypeScript** — `@tencentdb-agent-memory/memory-sdk-ts-v2`

  ```ts
  import { MemoryClient, SkillClient, MetadataClient } from "@tencentdb-agent-memory/memory-sdk-ts-v2";

  const memory = new MemoryClient({
    endpoint, apiKey, serviceId,
    teamId, agentId, userId,     // v3 严格 isolation：三项必填
  });
  ```

  顶级 export 就是 v3 严格 isolation 版本；老代码走 `.../v2/v3` 子路径也
  能继续用（子路径保留为向后兼容别名）。

- **Python** — `pip install tencentdb-agent-memory-sdk-python`

  ```python
  from tencentdb_agent_memory import MemoryClient                     # 默认（v2 兼容）
  from tencentdb_agent_memory.v3 import MemoryClient, MetadataClient, SkillClient
  ```

### 📖 文档

- 新增 CodeBuddy / Hermes / OpenClaw 接入指南
- 更新安装指南中的角色权限说明

---

## [2.0.0-beta.1] — 2026-07-21

首次公开发布。SemVer 从 `2.0.0-beta.1` 起步（npm 包名迁移到 `-v2` 后缀：
`@tencentdb-agent-memory/memory-tencentdb-v2`、`memory-sdk-ts-v2`）。
Docker 镜像 tag 独立于 npm 版本，本次镜像发的是 `:1.0.0-beta.1`。

> **产品定位**：让 Agent 的经验、文档、代码沉淀成可复用资产，让下一位 Agent
> 直接读档。详见 [README_CN.md](./README_CN.md)。

### 🧠 四种记忆资产 · 首次完整开源

四类资产从"对话/工作痕迹"里自动沉淀出来：

- **Chat Memory** — 从对话中逐层提取 L0 原始记录 → L1 事实 → L2 场景 → L3
  长期认知；跨会话保留偏好、决策、交互历史。
- **Skill** — 从跑通的任务里提炼可复用 SOP，附版本 / 资源文件 / 触发边界 /
  执行步骤 / 验证规则。
- **Wiki** — 把文档变成结构化页面 + 链接图谱（灵感来自 Karpathy 的 LLM 知识库
  实践）。
- **CodeGraph** — 索引仓库的符号 / 文件 / 调用关系 / 影响路径，Agent 改代码
  前先做 impact analysis。

### 🎛️ Memory Hub · 面向团队的操作台

管控面板（`agentmemory/memory-hub` 镜像，含 Panel + Knowledge Service）：

- 建 Team / Agent，把资产按 Owner / 版本 / 状态 / 可见性统一管理
- 三级可见性：`private` / `team` / `restricted`（User / Role / Agent ACL），
  外加 `agent` 定向装配
- Agent Loadout：给不同 Agent 绑定不同资产、调整优先级和使用方式
- Wiki + CodeGraph 工坊内置在 Hub，导入代码库/文档就能自动构建

### 🔀 Memory Proxy · Agent 挂上记忆的通道

`agentmemory/memory-proxy` 让 Claude Code 等 coding agent 直接用上团队记忆：

- **Anthropic / OpenAI 双协议**：`/claude-code/<spaceId>/v1/messages` 和
  `/v1/chat/completions` 都接
- **首轮引导**：sessionInit 通过 `AskUserQuestion` 让用户选 team / agent /
  task，proxy 记住绑定
- **每轮注入**：把该 agent 的 L2/L3 记忆、matched skill、wiki/code-graph
  拼进 system prompt，转发上游 LLM
- **鉴权**：`x-tdai-user-key` → 内核 `/v3/meta/auth/verify` 换 `user_id`，
  按用户维度控制资产可见性

### 🚀 一条命令拉起完整三件套

三个镜像多架构（`linux/amd64` + `linux/arm64`）已发布到
[Docker Hub `agentmemory`](https://hub.docker.com/u/agentmemory)，公开可拉、
无需登录：

```bash
git clone https://github.com/Tencent/TencentDB-Agent-Memory.git
cd TencentDB-Agent-Memory/deploy/global-images
cp .env.example .env && $EDITOR .env    # 填入两组 LLM 参数
./start-all.sh                          # 一键起
```

`start-all.sh` 首次启动会自动 `init-admin`、生成 admin `sk-mem-...` 并落盘
`.admin-key`；自检 `/v3/meta/auth/verify` 后打印可复制的 `claude` 启动命令。
`stop-all.sh --purge` 彻底清 volume + admin key，方便重置。

详见 [INSTALL_CN.md](./INSTALL_CN.md) / [INSTALL.md](./INSTALL.md)。

### 🧰 官方 SDK

- **TypeScript** — `@tencentdb-agent-memory/memory-sdk-ts-v2`

  ```ts
  import { MemoryClient, SkillClient, MetadataClient } from "@tencentdb-agent-memory/memory-sdk-ts-v2";

  const memory = new MemoryClient({
    endpoint, apiKey, serviceId,
    teamId, agentId, userId,     // v3 严格 isolation：三项必填
  });
  ```

  顶级 export 就是 v3 严格 isolation 版本；老代码走 `.../v2/v3` 子路径也
  能继续用（子路径保留为向后兼容别名）。

- **Python** — `pip install tencentdb-agent-memory-sdk-python`

  ```python
  from tencentdb_agent_memory import MemoryClient                     # 默认（v2 兼容）
  from tencentdb_agent_memory.v3 import MemoryClient, MetadataClient, SkillClient
  ```
