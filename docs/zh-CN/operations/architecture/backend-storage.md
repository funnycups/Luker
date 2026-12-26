# 后端实时存储

::: tip 服务端优先落盘以防意外丢数
Luker 将数据变更与 AI 生成结果的落盘时机前移至服务端响应之前，消除浏览器崩溃、标签页意外关闭或网络中断造成的未保存窗口。
:::

## 问题背景

由前端触发整文件上传保存的模式存在以下风险：

- **浏览器崩溃** —— 保存请求发出前的未保存修改全部丢失。
- **网络中断** —— 保存请求因断网失败导致变更未落盘。
- **生成中断** —— 回复传输途中断开导致已生成文本丢失。
- **竞态覆盖** —— 并发全量保存互相覆盖较早写入。

## 数据变更实时持久化

经由[增量同步](/zh-CN/operations/architecture/incremental-sync)端点到达服务端的全部变更均直接写盘，不经延迟回写缓存。每次追加、修补或元数据合并完成后，后端同步更新聊天状态文件中的 integrity UUID 与时间戳。

## 聊天状态文件 {#chat-state-file}

每个聊天在同目录下配对保存状态文件，记录：

- **integrity** —— 当前文件的 integrity UUID，用于[并发冲突检测](/zh-CN/operations/architecture/incremental-sync#integrity-hash-并发冲突检测)。
- **updated_at** —— 最近一次写入时间戳。

将同步元数据与聊天主文件分离，避免仅为更新 integrity 而重写整个聊天文件。消息记录、同步状态与各插件命名空间状态同属该聊天，并随聊天一起移动、备份与恢复：

- `{chat}.jsonl` —— 聊天主文件
- `{chat}.luker-state.chat_sync.json` —— 同步元数据
- `{chat}.luker-state.<namespace>.json` —— 各插件独立的命名空间状态文件

旧版本迁移的聊天若缺少状态文件，首次写入时自动创建。

## Generation Acknowledge

统一生成层在服务端完成生成结果持久化后再向前端返回确认响应：

```d2
shape: sequence_diagram

FE: "前端"
BE: "后端（统一生成层）"
LLM: "上游 LLM"
Disk: "磁盘"

FE -> BE: "发起 AI 生成请求"
BE -> LLM: "转发请求"
LLM -> BE: "流式响应"
BE -> Disk: "实时持久化生成结果"
Disk -> BE: "写入完成"
BE -> FE: "返回响应 + acknowledge"
FE -> FE: "更新本地 integrity 状态"

BE."即使前端在收到 ack 后崩溃,数据已落盘"
```

持久化在返回响应前完成，前端收到确认后更新本地 integrity 状态。

::: tip 与前端择机保存的对比
将落盘时机前移至后端响应之前，消除回复到达浏览器与整文件回传之间的丢失窗口。
:::

## 序列化聊天写入 {#序列化聊天写入}

前端按序串行化聊天写入任务，同时后端对每次写入执行 integrity 校验：

1. 前端将写入任务按到达顺序排队。
2. 逐个向增量端点提交写入请求。
3. 每次写入成功后，后端更新聊天状态文件中的 integrity UUID。
4. 携带过期 integrity 的请求收到 `409 Conflict`。

## 与增量同步的协作

后端实时存储与[增量同步](/zh-CN/operations/architecture/incremental-sync)分工协作：

- **增量同步**负责仅传输变更行与变更字段。
- **后端实时存储**负责变更到达服务端后立即写盘。
- **聊天状态文件**通过 integrity UUID 对齐前后端写入基线。

## 相关页面

- [增量同步](/zh-CN/operations/architecture/incremental-sync)
- [改进总览](/zh-CN/operations/architecture/overview)
