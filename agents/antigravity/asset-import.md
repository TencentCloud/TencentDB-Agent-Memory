# 导入 Antigravity 历史

[接入指南](README_CN.md) · [English](README.md#import-recover-and-roll-back)

## 选择会话与目标

App、CLI 和独立 IDE 分别扫描 `~/.gemini/antigravity/`、`~/.gemini/antigravity-cli/` 和 `~/.gemini/antigravity-ide/` 下的 `brain` 目录。显式导入核对整份日志。同步会跳过档案中的关闭区间，普通 Stop 从校验过的检查点继续。遇到异常记录时查看 `status` 或 `doctor` 的 `isolated`，按通道和字节位置核实原因。修复后执行下方同步命令。未确认的网络写入单独列在 `pending`。

选用与在线采集相同的 Panel 实例、账号、团队和 Agent。工作区安装时，以下每条包内命令都要加 `--workspace "PROJECT"`。它用于寻找本地档案。日志按当前系统用户的宿主目录扫描，工作区路径不会把扫描范围缩小到该项目。

UUID 是原始会话 ID，不带 `agy-` 前缀。可在测试会话日志路径中确认，CLI 使用 `~/.gemini/antigravity-cli/brain/UUID/.system_generated/logs/`，桌面端使用 `~/.gemini/antigravity/brain/UUID/.system_generated/logs/`。只接受其中的 `transcript_full.jsonl` 或 `transcript.jsonl`。多个 ID 用逗号连接。仅在确实需要处理三个来源目录的所有会话时使用 `--all`。

## 在解压目录执行

```sh
node src/manage.mjs import --session UUID --extract both --dry-run
node src/manage.mjs import --session UUID --extract memory
node src/manage.mjs import --session UUID --extract skill
node src/manage.mjs sync --session UUID --extract both
node src/manage.mjs flush --session UUID
```

- 第一步可在没有凭据、尚未安装插件时运行。预演只读本机日志，不发请求、不建立或推进确认库。它只报告可扫描的事件，无法预测远端已有多少条。
- 第二步发送可见对话。第三步可稍后补做，另行发送 Skill 素材，包括 `read_file`、`run_command`、`edit_file`、`write_file`、`grep_search` 的调用参数及配对结果。显式导入独立于在线采集开关，可能上传文件内容、命令和输出。只需对话时选择 `memory`。
- 第四步用于恢复。已确认事件返回原结果，重放不会重新生成事件 ID。最后一步可选，强制归档已接收的 Skill 素材。归档后是否产出 Skill 取决于后台提炼结果。

## 从仓库运行

用 Node.js 24 在完整仓库根目录执行。通用入口使用复数 `--sessions`，分发包使用单数 `--session`。以下命令采用工作区档案。

```sh
node agents/asset-import.ts --source antigravity --workspace "PROJECT" --sessions UUID --extract memory --dry-run
node agents/asset-import.ts --source antigravity --workspace "PROJECT" --sessions UUID --extract memory
node agents/asset-import.ts --source antigravity --workspace "PROJECT" --sessions UUID --extract skill
```

不指定会话时，交互终端可以选择具体会话。自动化全量发送需明确加 `--yes`。显式来源优先，通用 `.agents` 目录本身无法证明有 Antigravity 历史。在完整仓库中默认使用 `adapters/antigravity`。每次按原始日志重扫，`--force` 不会绕过去重。

如果只复制了 `asset-import.ts`，请从面板重新下载并解压最新的 tdam 包。用 `--plugin-dir` 指定含有 `plugin.json` 的可信目录。这个选项会加载目录中的代码。脚本不会自动执行项目里发现的插件。仅导入会话时也可以直接使用上面的包内命令。

```sh
node asset-import.ts --source antigravity --plugin-dir "PATH_TO_TDAM" --sessions UUID --extract memory --dry-run
```

两种入口省略 `--extract` 时都只导入对话。显式选择 `skill` 或 `both` 才会把会话内的工具参数和结果发给服务端。关闭期间的旧内容需要使用 `import` 主动补采。历史导入失败时，按原选择重新执行导入即可安全核对已确认的事件。

仓库入口在当前项目发现 `.agents/plugins/tdam/.tdam-install` 后会使用该项目档案。找不到工作区配置时不会切换到全局 Agent。指定 `--workspace` 可明确选择目标。预演和写入共用同一个目标配置。指定 `--team-id` 或 `--agent-id` 会覆盖本次导入目标。环境变量优先于 `--env-file` 里的同名值，两者均优先于已保存的档案。Antigravity 导入只在本次调用中使用这些设置。

独立的 Skill 目录单独指定。DIR 下每个子目录包含一份 `SKILL.md`，可带 `scripts`、`references`、`assets` 或 `agents` 资源目录。只选择已检查过的目录。下面的命令不扫描会话。实际导入复用 Panel 的 `/api/v1/skill/create`，同名跳过。

```sh
node agents/asset-import.ts --source antigravity --skills-dir "DIR" --dry-run
node agents/asset-import.ts --source antigravity --skills-dir "DIR" --yes
```

## 核对结果与恢复

`summary.scanned` 按会话、通道和事件位置计数，同一份日志出现在两个根目录只算一次。一个配对的工具调用和结果算一个 Skill 事件。实际导入时，`confirmed` 是新增，`skipped` 是本地确认或服务端判重，`pending` 是已扫描但未确认的有效事件，`errors` 是错误项数。独立 Skill 创建结果在 `skills` 中。遇到错误检查非零退出码及 `errors` 数组。未写完的半行或工具组在 `summary.incomplete` 中按会话计数。半行和未结束的后台任务会保留在 `status.pending`。同一会话在另一宿主的短副本完成同步不会清除原文件的重试位置。遇到 `CAPTURE_BOUNDARY_CHANGED` 应先核对原日志和排除区间。

```sh
node src/manage.mjs status --session UUID
node src/manage.mjs doctor --session UUID
node src/manage.mjs sync --session UUID --extract memory
```

保持原用户与绑定。服务端返回 `IN_PROGRESS` 时等占用到期，使用原日志重试。若数据已写入但去重记录尚未提交，过期重试可能产生一条重复。若已提交后丢失响应，重试会拿到原 ID。遇到 `BINDING_CONFLICT`、`ACCOUNT_CHANGED` 或 `EVENT_CONFLICT` 请先核对配置、原始日志及源会话。本地状态只保留确认摘要与待处理位置，丢失源文件后需先从备份恢复原日志。
