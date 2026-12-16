# 导入 Antigravity 历史

以下说明适用于定位会话、手动核对命令和恢复中断的导入。[English](README.md#import-history)

## 选择会话与目标

在文件管理器中打开对应的 `brain` 目录。`~` 代表当前用户的主目录，Windows 可在资源管理器地址栏输入 `%USERPROFILE%\.gemini`，macOS 可在 Finder 中按 ⇧⌘G 输入路径。

| 客户端 | 所在目录 |
| --- | --- |
| 命令行 `agy` | `~/.gemini/antigravity-cli/brain/` |
| 桌面 App | `~/.gemini/antigravity/brain/` |
| 独立 IDE | `~/.gemini/antigravity-ide/brain/` |

会话目录名就是原始 UUID。按修改时间缩小范围，在本机查看该目录下 `.system_generated/logs/transcript_full.jsonl` 或 `transcript.jsonl`，确认项目和内容。请勿向他人发送整份日志。面板填写 UUID 时去掉 `agy-` 前缀。

**先核对授权范围。** 工作区参数选择本地配置，本机三个目录中的日志都可能被扫描。显式导入会检查整段会话，包括首次启用之前和暂停期间的内容。只需对话时选择 `memory`。选择 `skill` 或 `both` 可能额外发送工具参数、文件内容和命令输出。

## 按面板选择的目标预演

优先复制面板「导入历史数据」生成的命令。下面以工作区、单个会话、不指定任务为例，展示如何核对参数。在解压目录运行，替换项目绝对路径、Panel 地址、实例 ID、团队 ID、本人拥有的 Agent ID 和 UUID。

```sh
node src/manage.mjs import --workspace "PROJECT" --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT --session UUID --extract memory --dry-run
```

- 用户级安装请去掉 `--workspace "PROJECT"`。如指定了任务，请在预演和正式命令中都加上 `--task TASK`。
- 这组目标参数用于核对本地实际生效的配置。给出四项但省略 `--task`，表示要求当前没有指定任务。要更改目标，请回到「接入 IDE」重新配置。
- 预演只读取本地日志，无需业务密钥，也不会推进同步进度。核对 `target` 中的 `panel`、`service`、`team`、`agent`、`task` 和 `sessions` 中的 UUID。预演数量包含可能已经上传过的记录。
- 发现 `TARGET_MISMATCH`、目标为空或 `errors` 有内容时，先核对工作区和环境变量，修正后重新预演。确认无误后，仅去掉末尾的 `--dry-run` 执行导入。正式写入前会再次检查目标。
- 多个会话可用逗号连接 UUID。只有确认获准处理本机所有项目时，才用 `--all` 替换 `--session UUID`。

## 核对结果与恢复

查看 `summary`。其中 `scanned` 为扫描到的有效事件，`confirmed` 为新增，`skipped` 为已确认或重复的事件，`pending` 为本次尚未确认的事件。遇到非零退出码，先查看 `errors`。日志最后一行尚未写完或工具组尚未结束时，`incomplete` 可能大于零。

| 情况 | 处理方式 |
| --- | --- |
| 手动导入中断 | 保留原始日志和本地状态。恢复网络或原账号后，用相同目标、会话和通道重新预演并执行 `import`。普通对话结束后触发的同步不会替你补齐停用期间的历史。 |
| 自动保存中断 | 在面板生成的预演命令中把 `import` 换为 `sync`，其余参数保持不变。确认后再去掉 `--dry-run`。同步会遵守记录到的停用区间。 |
| 有待处理或异常记录 | 给面板生成的 `status` 命令追加 `--session UUID`，查看 `pending` 和 `isolated`。保留原始文件，核对来源和位置，修复后重试原操作。 |
| 账号、绑定或事件冲突 | 核对原账号、原始日志和目标。不要改会话 ID 或编辑日志绕过冲突。若出现 `CAPTURE_BOUNDARY_CHANGED`，请先与管理员核对停用区间。 |

已确认的事件会跳过。请避免在多台设备上同时导入同一会话。并发上传或服务在写入数据后、保存回执前中断，都可能产生重复。Skill 提炼在后台进行，提交成功后还需等待服务处理。

## 从仓库运行

维护脚本时，可在完整仓库根目录使用统一导入器。需要 Node.js 22.16 或更高版本。若状态目录中已有旧版 `confirmed.sqlite`，按需读取旧进度时还需要内置 SQLite。统一入口使用复数 `--sessions`，分发包使用单数 `--session`。

```sh
node agents/asset-import.ts --source antigravity --workspace "PROJECT" --sessions UUID --extract memory --dry-run
```

统一入口优先使用指定工作区或检测到的项目配置。这里的 `--team-id` 和 `--agent-id` 会覆盖本次目标，含义与面板命令中的目标核对不同。请始终检查预演的 `target`。如果环境变量覆盖了保存的目标，先处理 `TARGET_MISMATCH`。只复制了脚本时，用 `--plugin-dir "PATH_TO_TDAM"` 指向可信的解压目录，脚本会加载其中的代码。

单独导入 Skill 目录时，`DIR` 下每个子目录应有一份 `SKILL.md`。以下命令只预演指定目录，不扫描聊天。检查文件内容和目标后，移除 `--dry-run` 进行交互选择。

```sh
node agents/asset-import.ts --source antigravity --workspace "PROJECT" --skills-dir "DIR" --dry-run
```
