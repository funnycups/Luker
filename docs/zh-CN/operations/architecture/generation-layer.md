# 统一生成层

::: tip 多模型后端共享同一条生成管线
统一生成层将原本分散在各 API 端点中的请求转发、SSE 流解析、Token 计量、错误规范化与持久化确认收敛至单一后端模块，使所有提供商保持一致行为。
:::

## 问题背景

为 OpenAI、Anthropic、Google、Kobold 等不同后端分别维护独立请求代码会导致流式解析重复、错误格式与 Token 统计不一致，并提高新增后端的接入成本。

## 解决方案

Luker 通过 `/api/backends/luker-generation` 统一接收前端生成请求，依据当前聊天补全来源转发至对应上游服务，并在同一管线中完成流式响应解析、Token 计量、生成确认与持久化。

### 多后端统一封装

统一生成层覆盖以下后端：

- **OpenAI** 及其兼容 API
- **Anthropic** Claude
- **Google** Gemini 与 Vertex AI
- **Kobold** 与 **TabbyAPI**
- 其他兼容聊天补全协议的后端

各后端独立路由保留并接入请求检查器，统一生成层提供完整的流式处理与持久化确认管线。

### 共享 Token 计量

统一生成层在请求关键节点调用[请求检查器](/zh-CN/operations/diagnostics/request-inspector)：

1. 流式传输完成后调用 `completeInspectionFromStream` 记录流事件中的 Token 用量。
2. 请求失败时调用 `failInspection` 记录错误信息。
3. 生成中止时调用 `abortInspection` 记录中断状态。

后端端点在接收请求时调用 `startInspection`，保证各提供商均产出一致的用量记录。

### 统一流式处理

共享的 SSE 流式处理覆盖：

- 解析不同后端的 SSE 事件格式。
- 从流式事件中提取 Token 用量。
- 统一处理流中断与恢复。
- 配合 [WebSocket 代理](/zh-CN/operations/architecture/ws-proxy) 实现流偏移断点续传。

### 统一错误处理

各上游后端的异构报错在统一生成层规范化为一致的错误响应结构。

## 架构关系

```d2
direction: down

FE: "前端发起 AI 生成请求"
EP: "各后端端点文件\nchat-completions.js / kobold.js / ..." {
  shape: diamond
}
UL: "统一生成层\n/api/backends/luker-generation" {
  style.fill: "#e1f5ff"
}
INSP: "请求检查器\nToken 计量" {
  style.fill: "#fff3e0"
}
SSE: "SSE 流解析\n统一流式处理"
ERR: "错误规范化"
UPSTREAM: "上游 AI 服务\nOpenAI / Anthropic / Google / Kobold ..."

FE -> EP
EP -> INSP: "startInspection"
EP -> UL
UL -> SSE
UL -> INSP
UL -> ERR
UL -> UPSTREAM
UPSTREAM -> SSE: "流式响应" {style.stroke-dash: 3}
SSE -> INSP: "completeInspectionFromStream"
ERR -> INSP: "failInspection"
```

::: info 服务端自动生效
统一生成层作为后端内部模块自动运行，无需手动配置。
:::

## 与其他模块的关系

- **[请求检查器](/zh-CN/operations/diagnostics/request-inspector)** —— 接收统一生成层上报的生命周期状态与 Token 用量。
- **[认证与配额](/zh-CN/getting-started/deployment/auth-and-quota)** —— 存储配额中间件在生成层之前执行，拦截超额请求。
- **聊天持久化** —— 生成完成后触发 `acknowledge-generation`，将已落盘的回复与聊天记录关联。
