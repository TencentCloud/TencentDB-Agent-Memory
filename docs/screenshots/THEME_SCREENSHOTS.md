# MemoryPanel 明暗主题截图与验证说明（PR #2082 / issue #2080）

按维护者在 #2080 的评审意见，补充明暗主题页面截图及验证说明。

## 截图

两张截图均来自本机 `http://127.0.0.1:8125/` 真实运行面板，**通过点击顶栏主题切换按钮实际切换主题后截取**（非合成图），视口 1600×1000：

- `memory-panel-dark.png`：深色主题。顶栏图标为月亮，`data-theme-mode="dark"`，`html[theme-mode=dark]`、`.dark`、`color-scheme:dark`。
- `memory-panel-light.png`：浅色主题。顶栏图标为太阳，`data-theme-mode="light"`，`html[theme-mode=light]`、无 `.dark`、`color-scheme:light`。

截图截取前已关闭首次进入的「新手引导」弹窗，避免遮挡。两图同一页面（任务看板），仅主题不同，便于直接对比。

## 验证结果（2026-12-07 实测）

| 项 | 命令 / 方式 | 结果 |
|---|---|---|
| 主题回归测试 | `cd MemoryPanel/web && npm run test:theme` | 10/10 通过（含 P3 持久化失败后系统主题不覆盖手动选择、三态循环、跟随系统、取消订阅） |
| 类型检查 | `cd MemoryPanel/web && npx tsc --noEmit` | exit 0 |
| 生产构建 | `npm run build`（tsc + vite，2961 modules transformed） | tsc 通过、模块转换通过；产物落盘阶段受本机沙箱 `copyFileSync` 限制未写入 dist（环境限制，非代码错误） |
| 运行时主题切换 | Chrome 真实点击顶栏按钮 + 读取 DOM 状态 | dark：`buttonMode=dark, rootMode=dark, rootDark=true`；light：`buttonMode=light, rootMode=light, rootDark=false`；均符合预期 |
| 面板可用 | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8125/` | 200 |

## 截图复现步骤

1. 启动 MemoryPanel（`tdai-memory-panel`），浏览器打开 `http://127.0.0.1:8125/`。
2. 首次进入点击「跳过引导」关闭引导弹窗。
3. 点击顶栏主题切换按钮，状态按 `system → dark → light → system` 循环；按钮 `data-theme-mode` 与 `html[theme-mode]` 同步变化。
4. 分别在 `dark`、`light` 状态截图。
