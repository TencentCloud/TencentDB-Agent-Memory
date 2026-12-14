# Antigravity 原生插件验收记录

2026-12-14 · [架构与合并条件](architecture.zh-CN.md#9-合并验收) · [用户指南](README_CN.md) · [导入与恢复](asset-import.md)

## 候选版本

| 项目 | 版本或结果 |
|---|---|
| 共同基线 | `TencentCloud/TencentDB-Agent-Memory` 的 `feat/server_team`，`8dd01fedd274` |
| 服务端 | [#2147](https://github.com/TencentCloud/TencentDB-Agent-Memory/pull/2147)，`bc200ef1ab6a`，[服务端 CI](https://github.com/kbob3687-hub/TencentDB-Agent-Memory/actions/runs/49190610795) |
| 插件及历史导入 | [#2148](https://github.com/TencentCloud/TencentDB-Agent-Memory/pull/2148)，`7f3ce1033325`，[分发 CI](https://github.com/kbob3687-hub/TencentDB-Agent-Memory/actions/runs/49191873239) |
| 可下载文件 | `tdam-0.2.0.zip`，原生协议 1，本地 SQLite 版本 3 |
| ZIP SHA-256 | `f7c0aa1dc1ad511081edcf1bdc3ef1b65cf08a4d576588086e9123d9eb66fb21` |
| Windows 本地环境 | Node.js 24.14.1、Python 3.12、agy 1.5.30 |

三份改动按服务端、插件、前端与文档的顺序合入。每个分支单独对比同一个基线。面板构建从第二部分读取插件清单和打包脚本，第三部分单独检出时不包含这项依赖。服务端和插件分支的 CI 分别验证各自具备的组件，跨组件的验收使用三份改动组合后的代码。

## 六项合入问题的复验

| 场景 | 验证方法与结果 |
|---|---|
| 切换安装范围 | 用真实 ZIP 安装项目插件，保留配置卸载，再安装用户插件并关闭采集和召回。旧项目的 Stop 没有建立待发送记录。工作区路径不匹配时停止处理，目录联接指向相同项目时可识别。 |
| 停用区间和工具结果 | 对话在暂停前上传失败。再次启用后补回该条和新消息，跳过暂停期间的完整行和半行。第二次暂停中未运行 Stop 也能正确排除。启用 Skill 时跳过旧结果及跨越启用边界的整组调用。显式导入可以补回历史。 |
| 自身资产的 Task 过滤 | 在真实 Panel 和 Core 中为同一 Agent 创建两个任务。L0 与 L1 搜索省略资产 ID 及显式指定自身 ID 时都只命中当前任务。撤销共享权限后，显式读取被拒，自动注入不再包含该来源。 |
| 识别项目与选择导入内容 | 同时保存用户和项目档案。在工作区执行预演和导入均选中项目 Agent，缺失项目档案时停止。默认发送两条对话，显式选择 Skill 后另发四个事件，其中两组为工具调用和结果。 |
| 同会话多份日志 | 原日志第三条写入失败，只有两条的另一宿主副本完成 Stop 后原指针仍可见。同步补回一条后才清空。版本 1 和 2 的旧指针保留。日志末尾半行由 `incomplete` 单列。 |
| 绑定恢复 | 关闭采集，首次启动模拟 503。服务恢复后下一轮完成绑定并召回，热路径仅发一次上下文查询。模拟服务端丢失绑定至多重建一次，持续缺失或 403 时停止。 |

以上检查使用临时账户、隔离状态和合成日志。[恢复测试](../../adapters/antigravity/test/recovery.test.mjs)和[导入测试](../../adapters/antigravity/test/importer.test.mjs)使用本机模拟服务注入故障。[HTTP 测试](../../MemoryCore/scripts/test-antigravity-http.mjs)连接本机启动的 Panel 与 Core。

## 自动化和联验结果

| 检查 | 结果 |
|---|---|
| Core | Vitest 16/16、原生查询契约 9/9。60 个 Skill worker 的退避、恢复、慢任务结束后的继续消费通过 |
| Panel | 后端构建及 50/50 测试、前端构建及 16/16 测试通过。前端实际执行了从页面复制的安装、任务绑定、预演、导入和重复导入命令 |
| 写入与恢复 | SQLite 与 MongoDB 均通过状态迁移、并发、回执清理、Core 进程中断与重启后的 HTTP 重放 |
| 分发 | Python 构建回归及 `agy plugin validate --strict` 通过。Git 构建与 Panel 的 `public/downloads`、`dist/downloads` 产物一致。Linux、Windows、macOS 的分发 CI 比对通过 |
| 插件与导入 | 44 项全部有通过记录。并行时 43/44，超时的分发用例随后单独通过，覆盖从旧包安装、升级、降级及恢复。目录联接、关闭采集、历史导入和状态库升级均有回归测试 |
| CLI 实机 | `agy 1.5.30` 在模型调用前结束三个合成回合。用户消息步骤 0、3、5 分别形成三条 L0 原文，最后一次 Stop 快照完整，Core 已收到 L1 排队通知 |
| 桌面端回放 | App 和独立 IDE 的两份样本各写入两条 L0 消息。恢复会话的样本写入四条，重复 Stop 保持原 ID |
| 本机服务联验 | Panel、Core 与 Knowledge 联调通过。真实 CLI 发现全部 9 个 MCP 工具，11 次调用覆盖记忆、场景、Skill 附件、Wiki 与 CodeGraph。两个 Stop 与显式导入并发后仍只有两条 L0 原文 |

在写入成功、回执尚未落库的崩溃点，Chat 和 Skill 的单条测试消息都出现了 1 → 2 条的情况。这是至少一次语义允许的重复窗口。回执已提交后再重试则保持 1 → 1，Chat 返回原记录 ID。不要通过更换会话 ID 处理冲突。

## 性能与适用范围

本机使用真实 Panel、Core、SQLite 和预置的全文检索数据。每类 Hook 采样 20 次。计时包含进程启动和退出，目标为 SessionStart p95 不超过 2 秒、PreInvocation p95 不超过 1 秒。

- 并行执行前端构建和多组回归时，Windows 可用内存降到约 250 MB。SessionStart p95 为 4060 ms，最高 11426 ms。测试在首个断言处停止，未给出该轮 PreInvocation p95。同一批分发测试中 `agy --version` 超过 30 秒。
- 第一次串行复跑的 SessionStart p95 为 1579 ms，PreInvocation p95 为 1008 ms，逐轮指标超出目标 8 ms。第二次在相同阈值下重跑，分别为 964 ms 和 625 ms。两轮均保留在记录中。当前证据表明响应时间受主机负载影响，尚不能保证所有负载下都达标。

以上耗时不能代表公网 HTTPS 和远程 Embedding 的生产时延。App 与独立 IDE 仅回放已脱敏日志，本次没有通过图形界面加载候选包。早期 Windows 实机记录对应哈希前缀 `eda45232487e` 的旧包。当前候选包未验证远端模型提炼质量或真实生产网络时延。

## 复跑

使用包含三部分改动的干净检出。准备 Node.js 24、Python 3、agy 和各项目依赖。Windows 运行 Panel 的 Pi 回归时将 Git Bash 放在 WSL 的 bash 之前。Knowledge 测试进程使用与其原生数据库依赖 ABI 匹配的 Node，本次通过 `KNOWLEDGE_TEST_NODE` 指定。按顺序运行耗时测试，单独记录并发负载下的测量结果。

```powershell
npm run build --prefix MemoryPanel/web
python adapters/antigravity/package.py dist --check-panel
$zip = 'MemoryPanel/web/public/downloads/tdam-0.2.0.zip'
agy plugin validate $zip --strict
$env:TDAI_TEST_CANDIDATE_DIR = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
python -m zipfile -e $zip $env:TDAI_TEST_CANDIDATE_DIR
python adapters/antigravity/test/packaging.py
node --test --test-concurrency=1 adapters/antigravity/test/distribution.test.mjs adapters/antigravity/test/transcript.test.mjs adapters/antigravity/test/candidate.test.mjs adapters/antigravity/test/importer.test.mjs adapters/antigravity/test/recovery.test.mjs
npm run build --prefix MemoryPanel
npm test --prefix MemoryPanel -- --maxWorkers=2 --minWorkers=1
npm test --prefix MemoryPanel/web -- --maxWorkers=2 --minWorkers=1
Push-Location MemoryCore
npm test -- --maxWorkers=2
node --import tsx --test scripts/test-antigravity-context.mjs
node --import tsx scripts/test-antigravity-workers.mjs
node --import tsx scripts/test-antigravity-state.ts --mongo
Pop-Location
node MemoryCore/scripts/test-antigravity-http.mjs
node MemoryCore/scripts/test-antigravity-http.mjs --mongo
node adapters/antigravity/test/smoke.mjs --fixture --live-stop
node adapters/antigravity/test/smoke.mjs --day2 --hook-perf
```

可在分发测试前设置 `TDAI_TEST_PREVIOUS_DIR` 为旧版解压目录以验证降级。已登录的 CLI 可设置 `TDAI_TEST_HOST_DISCOVERY=true`，再运行 `--day2` 核实宿主实际发现的工具。前端两个镜像的复验入口见[分发工作流](../../.github/workflows/antigravity.yml)。原始测试输出保留在运行环境中，PR 描述只摘录结果和包哈希。
