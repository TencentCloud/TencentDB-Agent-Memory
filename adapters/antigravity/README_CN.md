# Antigravity 归档开发说明

## 候选包 0.2.0

需要 Node.js 24、已安装的 `agy`，以及启用原生协议的 Panel／Core。业务凭据通过环境变量 `TDAI_USER_KEY` 提供。解压候选包后，从插件目录执行以下命令。工作区路径用于选择安装位置与用户私有档案；省略 `--workspace` 则使用用户级安装。

```sh
node src/manage.mjs install --workspace .
node src/manage.mjs setup --workspace . --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT
node src/manage.mjs doctor --workspace .
node src/manage.mjs status --workspace .
```

在这组示例中，将 `.` 换成实际项目目录。安装目标应位于解压目录之外。setup 默认启用记忆召回和对话采集。使用 `--no-recall`、`--no-capture` 分别关闭，使用 `--skill` 启用 Skill 采集，包含已验证的文件读取调用参数和结果。重新运行 setup 可调整设置。凭据来自进程环境，档案只保存目标与开关。升级使用新包的 `node src/manage.mjs upgrade --workspace PROJECT`，卸载使用 `uninstall`，确认记录保存在用户状态目录中。

新会话启动时，Hook 注入当前目标的画像、场景和资产目录；每轮首个模型调用取得相关 L1 和可见 Skill。注入有长度上限，读取失败时宿主继续运行。stdio 服务 `mem` 的只读工具如下。

| 工具 | 参数与用途 |
|---|---|
| status | 查看固定绑定和协议能力 |
| mem_find / chat_find | query 检索 L1 或原始对话，可传已配装的 chat_memory asset_id |
| scene_read | path 读取场景文件，可传已配装的 chat_memory asset_id |
| skill_find / skill_read | query 查目录，asset_id 读正文，附加 path 读附件 |
| kb_list / kb_tools / kb_read | 列出知识资产、发现指定资产的实际工具、传入 asset_id / tool / params 执行只读操作 |

历史导入使用和 Stop 相同的事件标识、解析器及服务端绑定。选中宿主原始 UUID；预演只读取日志，返回两个通道的数量。仓库中的 `agents/asset-import.ts --source antigravity --sessions UUID --extract both --dry-run` 提供同一入口。实际发送时使用 CLI 的 `--session UUID` 或显式 `--all`。Skill 可在 Chat Memory 完成后单独补发。

```sh
node src/manage.mjs import --workspace PROJECT --session UUID --extract both --dry-run
node src/manage.mjs import --workspace PROJECT --session UUID --extract memory
node src/manage.mjs sync --workspace PROJECT --session UUID --extract skill
node src/manage.mjs flush --workspace PROJECT --session UUID
```



此分支提供 Windows `agy 1.5.25` 的首条归档链路。CLI 的工作区 Hook 调用 Panel，Panel 使用调用者身份访问 MemoryCore。解析器支持 CLI 实测的用户输入和桌面端实测的助手文本回复。

## 本次采样

在一次性工作区发出合成提示，再用 `agy --conversation <id> --print ...` 恢复同一会话。首轮捕获 `SessionStart → PreInvocation → Stop`，恢复后的顺序是 `PreInvocation → Stop`。两轮均在模型阶段返回地区限制错误。CLI 实际提供的文件名是 `.system_generated/logs/transcript_full.jsonl`。用户消息位于步骤 0 和 2，另有一条系统通知。归档保留两条用户正文，并去掉宿主附加的时间、设置及系统通知。[脱敏样本](test/fixtures/agy-1.5.25/)

要采集新的开发样本，可在一次性工作区的 `.agents/hooks.json` 中，为上述三个事件配置命令 `node "<probe.cjs 的绝对路径>"`。为 CLI 设置 `AGY_PROBE_DIR` 指向仓库外的私有测试目录。探针记录事件，Stop 时复制 transcript。生成的原始文件含本地路径和测试正文，提交前须脱敏。[探针](test/probe.cjs)

桌面端在 `~/.gemini/antigravity/brain/<会话 ID>/.system_generated/logs/` 写入本次测试日志。成功回合的步骤 8 是用户提示，步骤 9 是 `MODEL / PLANNER_RESPONSE / DONE`，其 `content` 与界面显示的助手回复逐字一致。[脱敏样本](test/fixtures/desktop/transcript.jsonl)

## 插件与服务端

使用同一提交的 MemoryPanel、MemoryCore，并在启动 CLI 前配置以下环境变量。面板业务用户必须拥有选定 Agent，且是目标团队的有效成员。

| 变量 | 含义 |
|---|---|
| `TDAI_PANEL_URL` | Panel 基地址，远程使用 HTTPS，本机测试可用 loopback HTTP |
| `TDAI_SERVICE_ID`、`TDAI_TEAM_ID`、`TDAI_AGENT_ID` | 实例、团队和写入 Agent |
| `TDAI_USER_KEY` | 业务用户凭据 |
| `TDAI_TASK_ID` | 可选任务 |
| `TDAI_AGY_STATE_DIR` | 可选的本地已确认事件缓存目录，默认在用户目录下的 `.tdam/antigravity` |

`SessionStart` 固定绑定。首个模型调用可读取当前目标的基础 L1 召回。`Stop` 只接受当前 CLI 或桌面端会话目录内的日志，通过服务端回执确认逐条写入。凭据无效、绑定冲突或网络中断会写诊断到 stderr，Hook 返回合法 JSON，让宿主正常继续。写入结果未确认时保留本地读取位置。下次提交沿用原事件 ID，Core 在占用到期后允许一个写者重试。

## 验证

从仓库根目录执行，使用 Node.js 24，先按仓库说明准备 MemoryCore 和 MemoryPanel 的开发依赖。

```sh
agy plugin validate adapters/antigravity --strict
node --test adapters/antigravity/test/transcript.test.mjs
node adapters/antigravity/test/smoke.mjs --fixture
node adapters/antigravity/test/smoke.mjs --live-stop
node adapters/antigravity/test/smoke.mjs --replay "<本机测试探针生成的 events.ndjson>"
node adapters/antigravity/test/smoke.mjs --desktop-transcript "<桌面测试会话的 transcript_full.jsonl 绝对路径>"
```

`--replay` 适用于仍保留原始 transcript 的本机测试会话。它把实际事件送入单独的插件进程，经新启动的 Panel 和 SQLite Core 写入，再查询 Core 比对正文和条数。重复 Stop 验证归档幂等性。不带参数时使用随仓库提供的脱敏样本验证服务端。显式 `--live` 会启动一个新的真实 CLI 会话。

在 `MemoryCore` 下运行存储契约测试。MongoDB 测试使用临时本机实例，首次运行可能需要下载测试二进制。

```sh
node --import tsx scripts/test-antigravity-state.ts --mongo
```

本次以 `--live-stop` 启动真实 CLI，在预调用阶段设置测试终止 Hook。该次 CLI 的结果为 ERROR，模型输出为 0，实际 Stop 经插件、Panel 写入了 1 条合成用户消息，已从 Core 查询正文。同时通过了插件严格校验、原始 Hook 回放（两条用户消息）、双用户权限、重复发言，以及 SQLite、MongoDB 回执并发和写入结果不确定的测试。桌面端的成功回复另用 `--desktop-transcript` 验证。该模式用真实 transcript 构造 Stop 输入，经插件与 Panel 写入隔离的 SQLite MemoryCore。重复 Stop 后从 Core 查回两条用户提示、一条助手回复。设置 `TDAI_TEST_EXPECT_REPLY` 可额外断言指定正文的助手回复恰好一条。

## 第一天补测记录

Windows 上的 `agy 1.5.28` 通过 ACP 的 `session/cancel` 返回 `cancelled`。取消回合观察到 SessionStart 和 PreInvocation。随后用 `--conversation` 恢复同一 ID，模型分两次读合成文件，触发编号 0、1、2 的三个 PreInvocation，最后一次 Stop 的原因为 `NO_TOOL_CALL`。该次 Stop 快照与会话结束后的完整日志逐字节相同。经 Panel 写入 SQLite MemoryCore 并重复回放 Stop 后，L0 只含步骤 0、1 的用户输入和步骤 7 的助手回复。两个工具结果、系统消息和思考字段均未入库。[脱敏事件与日志](test/fixtures/agy-1.5.28/)

另在 `--live-stop` 下恢复同一会话两次，每次都发送“继续”。从 Core 查询到三个独立用户步骤 0、2、4，每条 L0 的 ID 都与对应的 confirmed 回执一致。Core 为这个会话触发了 L1 提炼任务入队。该测试使用离线模型配置，入队记录不证明已经产出 L1。两种真实存储均通过并发绑定和回执竞争测试。Panel 测试使用同团队的两个用户，覆盖私有资产不可见、团队资产可读、他人 Agent 不可写，以及客户端丢弃已提交回执后重复发送返回原记录 ID。

App 2.38.0 已验证真实助手日志回放。独立 IDE 2.10.0 的 Windows 包已实装，其 `chat` 命令本次在 renderer 日志报 `workbench.action.chat.newChat` 未注册。随后由测试者分别在 App 和独立 IDE 中手动发送同一句测试提示，两个会话均在已安装探针的工作区触发原生 Hook。

两次会话都使用 `antigravity/brain/<conversationId>`，目录名不能区分 App 和 IDE。每次的原生事件顺序都是 SessionStart、PreInvocation(0)、PreInvocation(1)、Stop，Stop 报告 fullyIdle 和 NO_TOOL_CALL。两次读取在同一模型步骤里发起，每次最终查询均恰有两条 L0：步骤 0 是用户提示，步骤 4 是包含两行的助手回复（glacier blue、hexagon）。两条工具结果和思考字段均未入库。混合事件文件按会话回放，每个 Stop 重复一次，并逐条核对 Core 回执、角色和正文。[双会话脱敏样本](test/fixtures/desktop-multitool/)

本次旧探针共用快照文件，第二次 Stop 的快照与最终日志逐字节一致，第一次只保留了最终日志，无法独立核对该次 Stop 的刷盘时序。探针现在按会话保存最后一次 Stop 的快照。使用 `--fixture` 可以在隔离目录重现双会话回放，不需要安装宿主。

### 第一天五个 HTTP 接口和桌面 Stop 验收（2026-12-11）

Windows App 2.38.0 在同一测试会话追加一轮双文件读取后触发原生 Stop。探针在 Hook 内按会话复制的原始 JSONL 与宿主最终日志均为 3,736 字节，SHA-256 均为 `0f0b10503190cdaa5d785a9ed49e180ea7537680d4c2239c87b19e89be7cc884`。此前保留的另一个桌面会话 Stop 与其最终日志也已复核，均为 1,829 字节，SHA-256 为 `235b23ee44a96f543bb12a5296ff43d5f39e4439b8148b6c78145d926eaeb9b9`。仓库保存字段脱敏后的[恢复会话快照](test/fixtures/desktop-stop/transcript.jsonl)。回放取出两条用户消息（步骤 0、5）和两条内容相同的助手回复（步骤 4、9）。工具结果与思考内容不入库。

事件 ID 使用 `agy-<conversationId>:<step_index>:<fragment>`。Core 在实例、用户、固定会话绑定和 chat 通道内去重，并单独比较角色与正文的摘要。旧调用方省略 ID 时由服务端按相同规则生成。

| Panel POST 接口 | 第一天覆盖范围 |
|---|---|
| binding/resolve | 绑定并返回协议版本与能力；并发绑定一致；改变已有绑定的目标返回冲突 |
| context | startup 返回当前绑定的画像和场景目录；turn 返回基础 L1 召回结果 |
| capture/append | 新提交返回 duplicate=false；同事件重发返回 duplicate=true 和原 record_id；同 ID 不同内容返回 409 |
| assets/query | assets.list 查询当前 Agent 的可见绑定资产；conversation.query 查询本会话的归档消息；其他操作名返回 400 |
| skill/flush | 对已绑定会话复核写权限，归档已有 Skill 缓冲区并返回任务 ID；归档后再次调用返回 empty |

占用状态为 `in_progress`，租期 60 秒。并发请求收到 `IN_PROGRESS` 和剩余等待毫秒数；到期后只有比较更新成功的写者能接管。成功状态为 `committed`。旧 confirmed 回执保留原 ID，旧 writing、uncertain 回执首次重放时进入一个完整租期。原有 capture/status 诊断接口仍按旧协议返回 confirmed。

两种元数据存储运行同一组故障注入。在实际写入之前中断，租期后得到一次写入；模拟写入完成但未提交去重记录时，重试后共两次写入。提交后丢响应则只写一次。旧写者延迟返回不会覆盖接管者的结果。

本地验收结果：五个 Panel HTTP 接口在 SQLite 和 MongoDB 元数据后端均通过。skill/flush 实测包含未绑定会话返回 404、其他用户返回 403、空缓冲返回 empty。在隔离目录制造归档任务索引写入故障后返回 502，恢复存储后重试得到 archived 和任务 ID，归档文件中保留了测试消息，再次调用返回 empty。此项验证到归档入队为止。

从仓库根目录复跑 HTTP 契约与桌面回放：

```sh
node adapters/antigravity/test/smoke.mjs --fixture
node adapters/antigravity/test/smoke.mjs --mongo
```

第二条命令使用隔离的 MongoDB 副本集保存绑定和去重记录，L0 数据面仍使用本地 SQLite。第二天继续验收四类资产的完整读取、插件侧 Skill 采集及管理命令。
