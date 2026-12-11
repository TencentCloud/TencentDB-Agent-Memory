# Antigravity 归档开发说明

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

`SessionStart` 固定绑定。首个模型调用可读取当前目标的基础 L1 召回。`Stop` 只接受当前 CLI 或桌面端会话目录内的日志，通过服务端回执确认逐条写入。凭据无效、绑定冲突或网络中断会写诊断到 stderr，Hook 返回合法 JSON，让宿主正常继续。写入结果不明时保留回执并停止自动重发。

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
