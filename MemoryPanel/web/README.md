# Team Memory Control Web

Team Memory Control 的 Web 管理界面，对接同仓库的无状态 Control 服务。

## 技术栈

- React 18
- TypeScript
- Vite
- React Router
- Zustand
- Tailwind CSS

## 本地开发

先从仓库根目录启动 Control：

```bash
pnpm install
cp .env.example .env
cp config/metadata-instances.example.json config/metadata-instances.json
pnpm dev
```

再启动前端：

```bash
cd web
npm install
cp .env.example .env
npm run dev
```

浏览器访问 `http://127.0.0.1:5173`。

## 开发代理

`vite.config.ts` 默认配置：

| 请求前缀 | 默认目标 | 环境变量 |
|----------|----------|----------|
| `/api/v1`、`/health` | `http://127.0.0.1:8123` | `VITE_TMC_BACKEND_URL` |
| `/v3` | `http://127.0.0.1:8420` | `VITE_SKILL_GATEWAY_URL` |

如需连接其他开发环境，请在未提交的 `web/.env` 中使用实际地址。不要把内部地址、账号或凭证写入 README、源码或已跟踪的环境文件。

## 构建

```bash
npm run build
```

产物生成到 `web/dist/`。Control 可通过 `UI_DIST_DIR=./web/dist` 同源托管这些静态文件。

## API 边界

前端使用以下 Control API：

- `/api/v1/meta/*`
- `/api/v1/skill/*`
- `/api/v1/chat-memory/*`
- `/api/v1/knowledge/*`
- `/api/v1/agent-overview/*`
- `/api/v1/agent/*`

登录凭证保存在浏览器 `localStorage`，业务请求通过 `X-Tdai-Service-Id` 和 `X-Tdai-User-Key` Header 发送。前端不得记录、展示或上传完整凭证。

API 对接以仓库 `docs/api/` 下的公开契约为准；未列入公开契约的外部服务接口不属于前端对接范围。

## 常用命令

| 命令 | 说明 |
|------|------|
| `npm run dev` | 启动开发服务器 |
| `npm run build` | 类型检查并构建 |
| `npm run preview` | 预览构建产物 |
| `npm run lint:check` | 检查 ESLint |
| `npm run format:check` | 检查格式 |

## Antigravity 插件下载

普通前端开发和构建只需要 Node.js 环境。要提供插件下载，请确认当前提交已包含 [#2153](https://github.com/TencentCloud/TencentDB-Agent-Memory/pull/2153) 的插件和打包脚本，再从仓库根目录执行以下命令。需要 Python 3.9 或更高版本，Windows 上可将 `python3` 换成 `python`。

```sh
python3 adapters/antigravity/package.py --update-panel
python3 adapters/antigravity/package.py dist --check-panel
npm run build --prefix MemoryPanel/web
```

`--update-panel` 默认从当前 Git 提交生成 `public/downloads/tdam.json` 和 `tdam-<版本>.zip`。`dist --check-panel` 将插件另行打包到 `dist/`，并逐字节核对面板中的 ZIP 和清单。本地试用尚未提交的插件时可以运行 `python3 adapters/antigravity/package.py --worktree --update-panel`。

生成文件由 Git 忽略。Vite 将静态文件复制到 `dist/downloads/`，两种 Docker 前端构建沿用同一目录结构。缺少下载文件时，界面提示联系管理员，已安装的用户仍可查看配置和导入步骤。
