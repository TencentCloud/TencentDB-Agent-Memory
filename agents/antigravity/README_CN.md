# Google Antigravity 原生插件

**[第一次使用？从普通用户指南开始](user-guide.zh-CN.md)**　跟着面板选择自己的 Agent，用两段对话验证能否找回上次的项目约定。原来的模型设置保持不变。

| 需要做什么 | 从这里开始 |
| --- | --- |
| 检查保存和召回 | [用两次对话验证](user-guide.zh-CN.md#用两次对话验证) |
| 补录旧对话或重试失败的导入 | [选择会话、核对目标和恢复导入](asset-import.md) |
| 暂停自动保存、升级或卸载 | [管理插件](user-guide.zh-CN.md#暂停升级或卸载) |
| 排查连接、环境变量或权限问题 | [常见问题](user-guide.zh-CN.md#遇到问题怎么办) |
| 核对实测范围与已知限制 | [验收记录](acceptance.zh-CN.md) · [架构](architecture.zh-CN.md) |

## 管理员准备

1. 备份元数据与对话数据。先升级 MemoryCore，再升级 MemoryPanel 后端，确保支持原生协议 1 和 `capture/append`。需要 Wiki 或 CodeGraph 时，再配置 MemoryKnowledge。
2. 为用户提供可信的 HTTPS 面板地址、团队成员资格和本人拥有的 Agent。用户通过面板领取个人业务密钥，服务端凭据由管理员保管。
3. 发布前端。若要在面板提供下载，先[准备插件压缩包和清单](../../MemoryPanel/web/README.md#antigravity-插件下载)。仅构建前端时，页面会提示联系管理员获取插件。
4. 用测试账号检查 `doctor` 的协议版本，并在新的 `agy` 会话中调用 `status`。两项均通过后，用无敏感内容的测试对话分别验证聊天原文和提炼后的记忆。

[English](README.md)
