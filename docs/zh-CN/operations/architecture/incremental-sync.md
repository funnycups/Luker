# 增量同步

::: tip 增量同步如何降低流量与冲突
Luker 仅传输追加的消息、修补的行与变更的元数据字段，并在每次写入时校验 integrity UUID，显著降低长对话保存开销并防止多标签页或跨设备覆盖写入。
:::

## 问题背景

SillyTavern 采用全量保存模式：每次修改均将整个聊天记录序列化并覆盖写入后端，带来多项瓶颈：

- **带宽浪费** —— 数百条消息或包含扩展元数据的长对话单次保存可达数百 MB。
- **写入冲突** —— 多标签页或多设备并发编辑时，后写入内容会直接覆盖先写入内容。
- **性能瓶颈** —— 大型对话的序列化与网络传输消耗大量客户端资源。
- **保存延迟** —— 全量文件写入的磁盘 I/O 难以实现即时落盘。

```d2
direction: right

LK: "Luker：增量写入" {
  style.fill: "#e8f5e9"
  edit: "用户编辑一处"
  diff: "计算变更字段"
  patch: "发送 1-2 KB 改动"
  apply: "按行索引修补"
  edit -> diff -> patch -> apply
}

ST: "SillyTavern：全量覆盖" {
  style.fill: "#fff3e0"
  edit: "用户编辑一字"
  full: "序列化完整聊天 数百 MB"
  overwrite: "整文件覆盖写"
  edit -> full -> overwrite
}
```

## 增量端点

Luker 按修改场景拆分聊天写入端点：

### 追加消息（`append`）

发送新消息或接收新回复时，仅将新行追加至聊天文件末尾，时间复杂度为 O(1)，与对话总长度无关。后端同时对末条记录执行去重校验，防止网络重试引发重复写入。

### 修补消息（`patch`）

编辑已有消息、切换回复或更新消息元数据时，按消息行索引修补目标行。单次请求支持批量修补，并通过幂等检测跳过重复提交。

### 更新元数据（`patch-metadata`）

修改聊天标题、标签或聊天设置时采用深度合并，仅更新请求包含的字段，其余扩展元数据保持原样。

## Integrity Hash 并发冲突检测

每次写入完成后，后端生成新的 UUID 写入[聊天状态文件](/zh-CN/operations/architecture/backend-storage#chat-state-file)并在响应中返回。前端缓存该值并于下次写入时携带：

1. **匹配** —— 执行写入并返回新的 integrity UUID。
2. **不匹配** —— 返回 `409 Conflict`，表明文件在上次读取后已被其他来源修改。

```d2
shape: sequence_diagram

FE: "前端"
BE: "后端"
State: "聊天状态文件"

第一次写入：integrity 匹配: {
  FE -> BE: "PATCH（携带 integrity=A）"
  BE -> State: "读取当前 integrity=A"
  BE -> BE: "校验匹配 → 应用 patch"
  BE -> State: "写入新 integrity=B"
  BE -> FE: "200 OK + integrity=B"
}

并发场景：另一来源已修改: {
  FE -> BE: "PATCH（携带 integrity=B）"
  BE -> State: "读取当前 integrity=C\n（被其他标签页改过）"
  BE -> BE: "校验失败 B ≠ C"
  BE -> FE: "409 Conflict"
  FE -> FE: "重新拉取最新数据"
  FE -> BE: "基于最新状态重试\n（携带 integrity=C）"
}
```

::: warning 冲突处理
收到 `409 Conflict` 时，前端重新拉取服务端最新状态并基于最新基线重试，在并发编辑下保持数据一致。
:::

::: info 设计参考
元数据更新端点借鉴 [RFC 6902](https://datatracker.ietf.org/doc/html/rfc6902)（JSON Patch）的结构化修补思路；消息修补则使用适配 JSONL 行式存储的行索引定位。
:::

## 设置数据的增量 Patch 保存

用户偏好、扩展配置与预设参数同样采用深度合并增量保存，并附带 integrity hash 冲突检测；修改单个采样参数时仅传输变更字段。

## 延迟触发机制

短时间内的连续小修改经防抖合并后再发往服务端：

- 窗口期内的多次修改合并为单次 patch 请求。
- 连续编辑消息时于停顿后触发传输。
- 拖动设置滑块时合并为一次最终写入。

数据抵达服务端后由[后端实时存储](/zh-CN/operations/architecture/backend-storage)立即落盘。

## 与后端实时存储的协作

增量同步与[后端实时存储](/zh-CN/operations/architecture/backend-storage)构成完整持久化链路：

1. 前端捕获本地数据变更。
2. 防抖机制合并短时间内的连续修改。
3. 发送携带缓存 integrity UUID 的增量 patch 请求。
4. 前端通过[序列化聊天写入流程](/zh-CN/operations/architecture/backend-storage#序列化聊天写入)串行提交本地写任务。
5. 后端校验 integrity、应用 patch、立即落盘并更新聊天状态文件。
6. 返回新的 integrity UUID 供下次写入使用。

::: tip 传输体积对比
在包含 500 条消息的对话中编辑单条消息时，全量覆盖需传输约 2–5 MB，增量修补仅需传输约 1–2 KB。
:::

## 相关页面

- [后端实时存储](/zh-CN/operations/architecture/backend-storage)
- [改进总览](/zh-CN/operations/architecture/overview)
