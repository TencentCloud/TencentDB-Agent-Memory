# Antigravity 接入验收

本页用于复跑。提交哈希、候选 ZIP 校验值、工作流链接和本次性能样本随评审或发行记录保存。

## 环境与范围

从仓库根目录执行命令。插件使用 Node.js 22.16 或更新版本。新安装应能禁用 SQLite 运行，旧库兼容测试需要内置 SQLite。开发验收使用 Node.js 24、Python 3、Git 和 `agy`。先按仓库的安装说明准备各组件依赖。MongoDB 用例需要可用的测试二进制，支持通过 `MONGOMS_SYSTEM_BINARY` 指定本机文件。宿主测试使用隔离目录和合成内容。不要把真实密钥、用户日志或私有知识内容放入夹具。

服务端需要公共会话锁和 L0 写入确认变更，面板测试需要独立的 KeepAlive 路由测试修复。合入各自依赖后三部分可分别验证。涉及真实服务与 ZIP 联调时需要同时具备服务端、插件和面板源码。

### 服务端

```sh
npm test --prefix MemoryCore -- --maxWorkers=1
npm run build --prefix MemoryPanel
npm test --prefix MemoryPanel -- --maxWorkers=1 --minWorkers=1
cd MemoryCore
node --import tsx --test scripts/test-antigravity-context.mjs
node --import tsx scripts/test-antigravity-state.ts --mongo
node scripts/test-antigravity-http.mjs
node scripts/test-antigravity-http.mjs --mongo
cd ..
```

- 使用真实配置服务动态关闭团队记忆，检查已有会话、新绑定和无会话读取。分别关闭四类资产，确认禁止的读取、追加和归档没有副作用。检查账号切换、成员与 Agent 归属、任务隔离、借用和撤权。
- 在有 112 个 Skill 的目录中检查首页按绑定顺序返回 100 项，只进行一次详情批量查询。慢向量请求应收到取消信号，全文检索仍可用。
- 批量请求只校验一次身份，拒绝结构不合法的整批输入。中途遇到配额不足保留已确认前缀，立即重试时跳过该前缀。单条写入失败或批量写入数量不足时，不保存成功回执，不触发提炼或上报新增用量。
- 同一会话并发追加和归档不可互相覆盖。锁竞争、续租、丢锁和同毫秒归档都有回归。模拟 Redis 测试只能说明并发协议的行为，正式多副本还需共享 Redis 和实际存储联调。
- 在 SQLite 和 MongoDB 两种元数据后端下分别强制终止 Core，再使用原请求恢复。写入前中断的事件重试后应只有一份。业务写入后、回执保存前中断时，等待占用到期再重试。Chat 应复用同一 L0 记录，Skill 在最近 100 个带键追加的窗口内应只保留一份。已保存回执的事件应返回原结果。

### 插件与导入

```sh
python adapters/antigravity/test/packaging.py
python adapters/antigravity/package.py dist --update-panel
python adapters/antigravity/package.py dist --check-panel
node --test --test-concurrency=1 adapters/antigravity/test/transcript.test.mjs adapters/antigravity/test/candidate.test.mjs adapters/antigravity/test/importer.test.mjs adapters/antigravity/test/recovery.test.mjs
node --test adapters/antigravity/test/distribution.test.mjs
```

默认从 Git 的 `HEAD` 打包。测试未提交源码时可加 `--worktree`，发行验证必须用提交打包。最低版本 Node 22.16 在直接执行通用导入器的 TypeScript 源码时需开启 `--experimental-strip-types`。独立插件的 `.mjs` 入口无需此选项。

检查安装、工作区子目录、混合根目录拒绝、CLI / App / IDE 日志发现、残缺记录隔离、工具配对、跨关闭区间、目标不符、失败后的恢复和升级回退。只开启对话采集时不得上传工具参数和输出。用相同材料重试时，本地进度和远端回执应一致。

### 面板和发行

在没有插件源码、ZIP 和下载清单的独立检出中执行以下命令。指南应可打开，不显示失效下载链接。

```sh
npm run build --prefix MemoryPanel/web
npm test --prefix MemoryPanel/web -- --maxWorkers=1 --minWorkers=1
```

生成下载包后将其解压到临时目录，将 `TDAI_TEST_CANDIDATE_DIR` 设为含 `plugin.json` 的绝对目录，再次运行前端测试。此时还需实际执行页面生成的命令，确认选择的团队、Agent 和任务与预演及写入一致。独立镜像使用 `MemoryPanel/` 作为构建上下文，合并镜像使用 `deploy/panel-knowledge-combined/build.sh` 准备的目录。在两个 UI 构建阶段分别核对 `dist/downloads/` 下的 ZIP 与 Git 产物是否逐字节相同。

### 联合验收

联合验收脚本在独立的集成测试分支中维护。先合入服务端、插件、面板和集成测试变更，并确认当前检出包含下列脚本。普通插件打包和单元测试不依赖这些脚本。

```sh
node adapters/antigravity/test/smoke.mjs --fixture --live-stop
node adapters/antigravity/test/smoke.mjs --mongo
node adapters/antigravity/test/fixture-recall.mjs
node adapters/antigravity/test/smoke.mjs --day2 --hook-perf
```

核对三类宿主日志、真实 CLI 的 Stop、两个会话间的 L0 写入和 L1 召回、无关 Agent 隔离及九个只读工具。固定提炼响应只验证提炼和召回链路，不能衡量模型效果。性能用例在本机回环上各启动 20 次 Hook 进程，分别记录启动和逐轮召回的 p95。保留超限样本，远程 TLS、网络与模型延迟另测。

## 本轮记录

本轮在 Windows 上用真实 Panel 与 Core 复核了权限开关、任务隔离、共享撤权、配额拒绝、并发回执和中断恢复。验证了本地 ZIP 的安装升级与回退、CLI 真实 Stop，以及桌面端日志回放。具体测试数量和平台结果见对应提交的验收证据。

正式发布前需在 App 和独立 IDE 中安装相同 ZIP，分别从桌面进程检查密钥继承、插件发现、每轮注入、Stop、断网后重放和卸载。应对远程部署独立测量冷启动、召回成功率和延迟。以上两项不计入本机回放结果。
