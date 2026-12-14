# Google Antigravity 原生接入

[English](README.md) · [历史导入](asset-import.md) · [验收记录](acceptance.zh-CN.md) · [架构](architecture.zh-CN.md)

本机 App、独立 IDE 和 `agy` CLI 沿用宿主的模型服务。插件通过 Panel 处理用户身份和资产授权。团队成员只需业务用户密钥。托管 Remote Agent 不在本次范围内。各系统和宿主实际验证了哪些操作，见[兼容性记录](acceptance.zh-CN.md)。

## 按面板接入

1. 管理员先升级 Core，再升级 Panel 后端，最后发布面板。要求原生协议 1 和 `capture/append`。使用 Wiki、CodeGraph 时还需配置 MemoryKnowledge。准备团队、本人的 Agent 和业务用户 Key。
2. 安装 Node.js 24 和 `agy`。在面板使用指南中选择 Antigravity，下载 `tdam-0.2.0.zip`。把 ZIP 解压到目标项目以外的目录。让终端与宿主进程都能从环境读取 `TDAI_USER_KEY`。勿把密钥填入项目配置、聊天消息或命令参数。
3. 选择用户级或工作区级，确认面板地址、实例、当前团队和本人拥有的 Agent。远程地址要求 HTTPS，本机调试可用回环 HTTP。按指南在解压目录执行命令。例如下面这组命令只为一个项目启用插件。将 PROJECT 换成已有项目的绝对路径，并替换四个目标参数。

```sh
node src/manage.mjs install --workspace "PROJECT"
node src/manage.mjs setup --workspace "PROJECT" --panel https://panel.example.org --service INSTANCE --team TEAM --agent AGENT
node src/manage.mjs doctor --workspace "PROJECT"
node src/manage.mjs status --workspace "PROJECT"
```

用户级安装从所有命令中去掉 `--workspace "PROJECT"`。同一项目只保留一份插件。切换范围前先卸载原来的副本，全局安装无法枚举各项目里的已有副本。设置 `TDAI_PANEL_URL`、`TDAI_SERVICE_ID`、`TDAI_TEAM_ID`、`TDAI_AGENT_ID` 和 `TDAI_TASK_ID` 会覆盖已保存的配置。配置任务可用 `setup --task TASK`。doctor 应返回 `protocol: 1`，status 应返回 `installed: true`。完整选项见[包内说明](../../adapters/antigravity/README_CN.md)。

用户级插件忽略卸载后保留的项目档案。工作区 Hook 和 MCP 沿用安装项目的档案。首次启用采集只处理之后新增的内容。关闭期间的记录不会随重新开启或普通同步自动补传。如需补采，请先预演，再显式导入。仓库入口与分发包均默认只导入对话。

## 验证读写和权限

- 重启宿主。默认按问题召回记忆，Stop 归档用户输入和可见助手回复。给 setup 加 `--no-recall`、`--no-capture` 可分别关闭。只读查询同时使用这两个开关。Skill 采集另需 `--skill`，会上传文件读写、编辑、搜索和命令执行的参数及配对结果。这些内容可能包含敏感信息，开启前请检查项目数据范围。
- 在会话 A 输入一条独特约定，例如「项目晨星的主题色统一使用冰川蓝」。使用 `chat_find` 搜索原文。待服务端提炼完成后，在同一绑定的新会话 B 里询问「晨星的主题色是什么」，用 `mem_find` 复核。若只有原文，查提炼阈值、队列和模型服务。恢复同一会话时沿用原绑定，切换账号或目标要新建会话。
- `mem` 服务有 9 个只读工具。`status` 查看权限和能力，`scene_read` 读取场景，`skill_find`、`skill_read` 获取 Skill 和授权附件。先用 `kb_list` 和 `kb_tools` 查配装资产及工具，再传 `asset_id`、`tool`、`params` 给 `kb_read`。例如 Wiki 的 `read_page` 可传 `{"refs":["guide.md"]}`，CodeGraph 的 `callers` 可传 `{"symbol":"chooseColor"}`。借入资产的读权限不包含源 Agent 的写权限，撤权后原引用失效。

## 升级和排障

先备份元数据、对话存储和用户私有状态。保留旧包。从新包执行 `node src/manage.mjs upgrade`，再执行 doctor。本地 SQLite 状态迁移到版本 3 后，旧版客户端无法直接打开。回退到版本 1 或 2 前关闭宿主，另存新状态目录，恢复配套旧备份，从旧包执行 upgrade 并核对备份后的待同步项。工作区用户保留同一个 `--workspace` 参数。服务端回退按前端、插件、Panel 后端、Core 的顺序，保留会话绑定和去重表。旧版 Panel 或 Core 缺少协议能力时停止采集，先升级服务端。

同步前保留宿主日志，检查 status 和 doctor 的 pending。401 时在原账号下更新密钥并重启宿主，403 时检查成员身份、Agent 归属和资产配装。遇到绑定或正文冲突，核对旧配置和日志位置。按[恢复步骤](asset-import.md)重发同一事件。卸载用 `node src/manage.mjs uninstall`。本地进度和档案保留在 `~/.tdam/antigravity` 或 `TDAI_AGY_STATE_DIR`，重装后可继续同步。自行清理环境中的凭据。
