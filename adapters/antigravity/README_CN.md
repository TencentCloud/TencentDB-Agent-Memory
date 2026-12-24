# Google Antigravity 的 TencentDB Agent Memory 插件

[English](README.md)

## 安装 tdam

使用 Node.js 22.16+，确保宿主的 PATH 中能找到 `node` 和 `agy`。需要支持原生协议 1 和采集去重的 Core 与 Panel。Wiki 和 CodeGraph 还需部署 MemoryKnowledge。保留宿主的原有模型配置。远程地址使用 HTTPS，本机调试可用回环 HTTP。

在终端和宿主进程的环境中设置业务用户的 `TDAI_USER_KEY`。请勿把密钥写入项目、命令历史或插件。开始菜单和 Dock 启动的进程可能读不到当前终端的变量。先完全退出 App 或 IDE，再在同一个终端中设置变量并启动宿主。

- Windows PowerShell 可运行 `$env:TDAI_USER_KEY = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString TDAI_USER_KEY)).Password`，在隐藏输入提示中粘贴密钥。检查托盘进程也已退出，用 `& "C:\实际路径\应用.exe"` 启动，路径换成对应程序的完整路径。
- macOS 用 ⌘Q 退出，在 zsh 运行 `read -rs TDAI_USER_KEY`，粘贴密钥并回车，再运行 `export TDAI_USER_KEY`。在 Finder 中右键应用并选择「显示包内容」，把 `Contents/MacOS` 下的主程序拖进这个终端并回车。

每次重新启动桌面宿主都要确保它能继承变量。终端的 `doctor` 只验证当前命令的环境。安装完成后在宿主中新建会话，调用插件的 `status` 工具确认授权。若诊断提示缺少 Map.groupBy，请检查宿主 PATH 中的 `node`，使用 Node.js 22.16+ 并重启。

进入解压目录，替换面板地址、实例 ID、团队 ID 及本人拥有的 Agent ID。

```sh
node src/manage.mjs install
node src/manage.mjs setup --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT
node src/manage.mjs doctor
node src/manage.mjs status
```

默认安装到用户目录 `~/.gemini/config/plugins/tdam`。如需工作区安装，给**每条命令**加上 `--workspace "PROJECT"`，包括配置、导入、升级和卸载。使用解压目录以外的已有项目目录，插件会安装在 `.agents/plugins/tdam`。同一项目只启用一种安装方式。配置时可加 `--task TASK`。恢复会话沿用原绑定，切换目标后请新建会话。

默认开启记忆召回与对话采集。插件发送本轮问题以检索记忆，向 Panel 归档用户输入和可见回复。可给 setup 添加 `--no-recall`、`--no-capture` 分别关闭。显式加 `--skill` 会另行发送对话素材，以及 `read_file`、`run_command`、`edit_file`、`write_file`、`grep_search` 的调用参数和配对结果。文件内容、命令和输出可能包含敏感信息，启用前请检查项目数据范围。只使用手动查询时，同时指定两个关闭选项并省略 `--skill`。重新配置时请带齐期望的开关。

Hook 和 MCP 只读取各自安装范围的档案。卸载保留的项目档案不会被用户级插件重新启用。工作区 Hook 收到的项目路径必须包含安装目录所属项目。切换目标时请新建会话。

首次启用或重新开启采集时，插件在本机记录已有日志边界。普通 Stop 和同步会跳过关闭期间的内容，包括跨越开关的工具调用。需要补采时，先用 `import --dry-run` 核对范围，再显式执行 `import`。对话和 Skill 单独控制。已保存的 Skill 开关优先于环境变量。

可在 setup 中设置 `--startup-timeout-ms 3000` 和 `--turn-timeout-ms 2000`。默认值分别为 3000 和 2000 毫秒，允许范围为 250–7000 和 250–4500。用 status 查看当前设置。这是插件进程的等待上限。宿主启动进程和退出另有开销。向量检索超时仍可使用已完成的全文检索。启动和逐轮召回包含最多两个当前有权读取的共享记忆来源，显示资产 ID。

Stop 按日志来源和通道续传，长消息可以从上次未完成的分片继续。status 和 doctor 的 `isolated` 列出无法识别的记录位置和原因。后续正常记录可以继续归档。保留原日志，在日志或解析器修复后，用下方 sync 命令按所需通道重新扫描。请勿手改步骤编号或把元数据拼入用户消息。

## 检查接入结果

先升级 Core 和 Panel。doctor 与 MCP status 使用只读的 `binding/check`，返回协议 1。指定 `doctor --session UUID` 时只检查已有绑定。重启宿主，在新会话中写入一条独特的项目约定。用 `chat_find` 查到原文后，等待服务端完成提炼。再开一个相同绑定的新会话，用 `mem_find` 验证召回。原文写入 L0 和提炼出 L1 分开确认。自动召回超时会返回空结果，宿主可继续工作。

只读服务 `mem` 提供 `status`、`mem_find`、`chat_find`、`scene_read`、`skill_find`、`skill_read`、`kb_list`、`kb_tools`、`kb_read`。查询共享资产时使用有权限的资产 ID。读取 Skill 附件时传相对路径。先用 `kb_tools` 获取知识工具清单，再用 `kb_read` 调用。权限逐次复核，借用资产不会获得源 Agent 的写权限。

## 历史导入与恢复

使用仓库的统一导入脚本 `agents/asset-import.ts` 时，请显式指定 `--source antigravity`。下方插件命令已选定 Antigravity。

将 UUID 换成原始会话 ID。预演只读取本地日志，无需凭据，也不更新进度。确认预演结果后再发送历史。即使关闭自动采集，显式导入仍会发送选中内容。仅当确定处理本机 CLI 和桌面端全部会话时，才用 `--all` 替换 `--session UUID`。

核对预演中的 Panel、实例、团队、Agent、任务和条数。两条命令必须使用同一组目标参数。设置过任务时，两条都追加 `--task TASK`。仅当你确定可以上传相关工具输入和结果时，才把两条命令中的 `memory` 都改为 `skill` 或 `both`。已有记录的同步使用 `sync`，显式历史导入会覆盖自动采集的关闭区间。目标不符时暂停，核对当前环境变量和安装范围，重新预演。

```sh
node src/manage.mjs import --session UUID --extract memory --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT --dry-run
node src/manage.mjs import --session UUID --extract memory --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT
node src/manage.mjs sync --session UUID --extract memory
node src/manage.mjs flush --session UUID
```

明确选择 `memory`、`skill` 或 `both`。flush 请求 Skill 归档，生成 Skill 还需等待服务端处理。待同步项按日志来源分别记录，见 status 和 doctor。同步结果中的 `incomplete` 表示仍有半行或未完成工具组。遇到 `CAPTURE_BOUNDARY_CHANGED` 时保留原日志，人工核对后再决定是否显式导入。保留原始日志，恢复网络和原账号后对原目标执行 sync。轮换密钥后更新环境并重启宿主。遇到 HTTP 426 或协议能力缺失时，先升级 Core 和 Panel。遇到冲突先核对原始记录和绑定，勿改用其他会话 ID 绕过。

插件采用至少一次投递。已提交的事件重放时返回原结果。如果数据写入后、去重记录提交前发生崩溃，租约到期后重试可能导致重复。

从新包执行 `node src/manage.mjs upgrade` 升级。升级前请关闭宿主并备份整个状态目录。每个会话的同步进度保存在 `sessions/<uuid>.json`，新安装无需 SQLite。若目录内有旧版 `confirmed.sqlite`，请使用支持 SQLite 的 Node.js，插件会按需只读继承绑定、待同步项、进度及采集边界，保留旧库，跳过逐条回执。没有可验证的游标或接收回执时进程退出，可能造成重发。遇到 `INVALID_SESSION_STATE` 时，从可信备份恢复对应文件，核对目标后再重试。回退至使用 SQLite 的旧包时，关闭宿主，保留新状态的副本，恢复配套旧备份并从旧包执行相同命令。用原始日志核对备份后的待同步项。随后复查 doctor。运行 `node src/manage.mjs uninstall` 卸载托管插件，档案与进度保留在 `~/.tdam/antigravity` 或 `TDAI_AGY_STATE_DIR`。重装后可继续同步。环境中的密钥需另行清理。

工作区级插件支持从项目子目录启动。请只打开属于同一个项目的目录，跨项目或嵌套仓库的混合会话会跳过采集。已注入的同一段记忆不会在相邻轮次反复显示。若管理员停用团队记忆或某类资产，请让管理员核对设置。更换 Agent 或任务后请新开会话。
