# Zcode 接入 Memory Proxy

Zcode 客户端以 **OpenAI Chat Completions** 协议接入 Memory Proxy，路径与 CodeBuddy / OpenCode 同族：

```
http://<proxy-host>:8096/zcode/<spaceId>/v1/chat/completions
```

在 Zcode 的模型 / provider 配置里把 base URL 指向上面的地址，模型 ID 与代理的 `PROXY_UPSTREAM_MODEL` 保持一致，认证头用业务用户的 `sk-mem-...` key。

## 当前适配状态

- 请求分类：全部按主对话处理（暂无抓包证据表明 Zcode 会发 title-gen / compact 等辅助请求）。
- 用户输入提取：兼容裸字符串、`<user_query>` wrapper 与 text block 数组。
- 会话标识：沿用通用请求头（`x-conversation-id` / `x-session-id` 等）。若 Zcode 使用专用会话头，需要在 `MemoryProxy/src/session/session-key.ts::SESSION_HEADER_PRIORITY` 里补上，否则同一会话可能撞 key。

## 待抓包确认

当前无 Zcode 真实请求样本，以下两点是假设，接入出现会话串线或辅助请求误弹表单时需抓包复核：

1. 会话 ID 走通用头，而非专用头 / body 字段。
2. 无独立 aux 请求；若有，需在 `MemoryProxy/src/agent-adapters/zcode.ts::classifyRequest` 补分类判据。
