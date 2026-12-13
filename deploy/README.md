# 远程部署脚本

`remote.sh` 把本仓库的当前提交部署到一台目标主机。默认在本机执行、通过 ssh
操作目标主机；也可以在目标主机上以 `local` 模式直接运行。适用于任意可通过
ssh 访问、且装有 Docker 的主机。

目标主机要求：

- 本仓库的 git 克隆（路径见 `DEPLOY_DIR`）；
- Docker 可用；
- git、curl 可用；
- ssh 模式需配置免密登录。

部署流程与目标主机上 `deploy/global-images/` 里的启动脚本保持一致：

1. 把本地提交通过 `git bundle` + `scp` 中继到目标主机（目标主机不需要能访问
   GitHub），在目标主机上 `git merge --ff-only` 快进合并；
2. 按变更路径选择性重建镜像（`MemoryCore/` → core，`MemoryPanel/`、
   `MemoryKnowledge/`、`deploy/panel-knowledge-combined/` → hub，
   `MemoryProxy/` → proxy）；
3. 备份目标主机的 `.env` 为 `.env.bak.deploy-<时间戳>`，只更新重建组件的镜像 tag；
4. 用非交互的 `start-memory-core.sh` / `start-memory-hub.sh` / `start-proxy.sh`
   按需重启（不调用会询问 LLM 配置的 `start-all.sh`）；
5. 等待并校验 core、hub 容器 healthy、panel 返回 200、proxy `/health` 返回
   `status=ok`；设置了 `DEPLOY_URL` 时再从本机 curl 该地址做一次外部健康检查。
   失败即停止并提示回滚。

## 配置

复制 `deploy/remote.env.example` 到 `~/.config/tdai/remote.env` 并填写：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DEPLOY_SSH` | ssh 模式 | 目标主机 ssh 地址（`user@host`），需已配置免密登录 |
| `DEPLOY_DIR` | ssh 模式 | 目标主机上本仓库的绝对路径 |
| `DEPLOY_MODE` | 否 | `ssh`（macOS 上默认）或 `local`（在目标主机本机运行） |
| `DEPLOY_TAG` | 否 | 覆盖镜像 tag，默认 `int<时间戳>-<短提交>` |
| `DEPLOY_URL` | 否 | 部署完成后从本机 curl 该 http(s) 地址做一次外部健康检查；未设置则跳过 |

也可以用 `DEPLOY_CONF` 指定其他配置文件路径；同名环境变量优先于文件内容。
缺少必填项时脚本会报错并指向本文件。仓库里不保存任何真实地址与路径。

## 用法

```bash
bash deploy/remote.sh                   # 预演：只读预检 + 打印将执行的命令
bash deploy/remote.sh --yes             # 实际部署
bash deploy/remote.sh --check           # 只读健康检查
bash deploy/remote.sh --rollback        # 预演回滚
bash deploy/remote.sh --rollback --yes  # 实际回滚到上一个版本
```

`--check` 只读，不做任何修改；输出不含目标主机地址、路径或端口，可直接贴到 PR。

## 回滚

每次实际部署前会把目标主机 `.env` 备份为
`deploy/global-images/.env.bak.deploy-<时间戳>`。`--rollback` 取最近一个未使用的
备份，校验其中镜像在目标主机上仍存在后覆盖 `.env`，重启三个服务并做健康检查；
成功后把该备份改名为 `*.applied`，再执行一次即可继续回滚到更早版本。

脚本只操作 `tdai-memory-core`、`tdai-memory-hub`、`tdai-proxy` 三个容器，
不使用 sudo，也不修改目标主机上的其他服务。

## 说明

- 首次运行（目标主机没有部署记录 `deploy/global-images/.deploy-state`）会重建全部三个镜像。
- 只改文档、脚本等不进入镜像的路径时，只同步源码，不重建、不重启，仅做健康检查。
- 构建在目标主机上进行，耗时取决于机器；脚本会等待构建完成。