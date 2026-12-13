# 部署脚本

`246.sh` 用于把当前仓库部署到一台远程目标机（默认在 Mac 上通过 ssh 操作），
流程与目标机上 `deploy/global-images/` 里的启动脚本保持一致：

1. 把本地提交通过 `git bundle` + `scp` 中继到目标机（目标机不需要能访问 GitHub），
   在目标机上 `git merge --ff-only` 快进合并；
2. 按变更路径选择性重建镜像（`MemoryCore/` → core，`MemoryPanel/`、
   `MemoryKnowledge/`、`deploy/panel-knowledge-combined/` → hub，`MemoryProxy/` → proxy）；
3. 备份目标机 `.env` 为 `.env.bak.246-<时间戳>`，只更新重建组件的镜像 tag；
4. 用非交互的 `start-memory-core.sh` / `start-memory-hub.sh` / `start-proxy.sh`
   按需重启（不调用会询问 LLM 配置的 `start-all.sh`）；
5. 等待并校验 core、hub 容器 healthy、panel 返回 200、proxy `/health` 返回 `status=ok`，
   失败即停止并提示回滚。

## 配置

复制 `deploy/246.env.example` 到 `~/.config/agentmemory/246.env` 并填写：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DEPLOY_246_SSH` | ssh 模式 | 目标机 ssh 地址，需已配置免密登录 |
| `DEPLOY_246_DIR` | ssh 模式 | 目标机上本仓库的绝对路径 |
| `DEPLOY_246_MODE` | 否 | `ssh`（Mac 上默认）或 `local`（在目标机本机运行） |
| `DEPLOY_246_TAG` | 否 | 覆盖镜像 tag，默认 `int<时间戳>-<短提交>` |

也可以用 `DEPLOY_246_CONFIG` 指定其他配置文件路径；同名环境变量优先于文件内容。
缺少必填项时脚本会报错并指向本文件。仓库里不保存任何真实地址与路径。

## 用法

```bash
bash deploy/246.sh                   # 预演：只读预检 + 打印将执行的命令
bash deploy/246.sh --yes             # 实际部署
bash deploy/246.sh --check           # 只读健康检查
bash deploy/246.sh --rollback        # 预演回滚
bash deploy/246.sh --rollback --yes  # 实际回滚到上一个版本
```

`--check` 只读，不做任何修改；输出不含目标机地址、路径或端口，可直接贴到 PR。

## 回滚

每次实际部署前会把目标机 `.env` 备份为
`deploy/global-images/.env.bak.246-<时间戳>`。`--rollback` 取最近一个未使用的备份，
校验其中镜像在目标机上仍存在后覆盖 `.env`，重启三个服务并做健康检查；
成功后把该备份改名为 `*.applied`，再执行一次即可继续回滚到更早版本。

脚本只操作 `tdai-memory-core`、`tdai-memory-hub`、`tdai-proxy` 三个容器，
不使用 sudo，也不修改目标机上的其他服务。

## 说明

- 首次运行（目标机没有部署记录 `deploy/global-images/.246-state`）会重建全部三个镜像。
- 只改文档、脚本等不进入镜像的路径时，只同步源码，不重建、不重启，仅做健康检查。
- 构建在目标机上进行，耗时取决于机器；脚本会等待构建完成。