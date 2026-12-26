# 状态系统

::: tip 状态系统的作用
为 CardApp 与扩展提供按命名空间隔离的持久化状态存储，可附着于帐户、角色卡、聊天或预设，支持自动生命周期同步与按楼层回退。
:::

::: quick

## 第一步：选择对应的状态作用域 {#quick-scopes}

| 作用域 | 附着对象 | 常见用途 |
|---|---|---|
| **全局状态** | 当前帐户 | 跨角色共享的扩展偏好设置 |
| **角色状态** | 角色卡 | 长期摘要或跨对话角色进度 |
| **聊天状态** | 单条聊天 | 按会话保存的扩展快照数据 |
| **楼层状态** | 聊天楼层与切换回复 | 删除消息或切换回复时自动回退的 CardApp 或插件状态 |
| **预设状态** | 聊天补全预设 | 随预设绑定的配置或运行时元数据 |

## 第二步：在 CardApp 或扩展中读写状态 {#quick-code}

需要随删除楼层与切换回复自动回退时选用**楼层状态**；仅需按对话保存单份快照时选用**聊天状态**。

### 支持分支回退的楼层状态 {#quick-floor-state}

```js
const ctx = Luker.getContext();
const floorState = await ctx.createFloorState({ namespace: 'eldoria-status' });

// 通过 reducer 写入，自动标记当前楼层与回复分支
const writeRes = await floorState.update((current) => ({
  ...current,
  affinity: (current?.affinity ?? 0) + 5,
}));

// 读取当前时间线上的生效状态
const readRes = await floorState.get();
const affinity = readRes.ok ? (readRes.state?.affinity ?? 0) : 0;
```

### 单快照聊天状态 {#quick-chat-state}

```js
const ctx = Luker.getContext();

// 原子读改写，自动处理并发冲突重试
await ctx.updateChatState('my-extension', (current = {}) => ({
  ...current,
  visits: (current.visits || 0) + 1,
}));

const { ok, state } = await ctx.getChatState('my-extension');
```

角色级、预设级与全局状态接口参阅[扩展 API —— 聊天与状态](/zh-CN/development/extension-api/chat-and-state)。

## 第三步：通过界面管理生命周期 {#quick-lifecycle}

在 Luker 界面中重命名、备份或删除角色卡、聊天与预设，附着状态会自动同步移动、打包或清理，避免手工编辑底层状态文件。

## 验证效果 {#quick-verify}

刷新页面后调用 `floorState.get()` 或 `ctx.getChatState(...)` 确认写入值完整保留；采用楼层状态时，删除最新楼层或切换回复后确认状态已回退至对应分支。

:::

::: full

角色卡、聊天与预设均可保存自定义状态：CardApp 用于记录好感度、任务进度与物品清单，扩展用于保存每段聊天数据，与角色卡正文及聊天记录分离存储。

状态按命名空间隔离，各扩展与 CardApp 仅读写自身数据。状态在首次写入时创建，随所属对象同步重命名或删除，并在服务重启后保留。

```d2
direction: right

OBJ: "角色卡、聊天、预设" {
  MAIN: "对象自身的数据" {
    style.fill: "#e1f5ff"
  }
  NS1: "命名空间 A\n某个扩展的状态"
  NS2: "命名空间 B\n某个 CardApp 的状态"
}

READ: "扩展只读写自己的命名空间"
LIFE: "对象重命名或删除时\n状态随之移动或删除"

OBJ -> READ
OBJ -> LIFE
```

## 状态作用域

| 作用域 | 附着对象 | 常见用途 |
|---|---|---|
| 全局状态 | 当前帐户 | 跨角色共享的扩展状态数据 |
| 角色状态 | 角色卡 | 记忆摘要、游戏进度 |
| 聊天状态 | 聊天 | 生成确认、扩展的每聊天数据 |
| 预设状态 | 预设 | 预设级配置或运行时数据 |

Luker 统一管理状态文件的底层存储结构，避免手动移动或编辑状态文件以防格式失配。

## 楼层状态

普通聊天状态每次整体覆写；楼层状态为每次写入记录所属楼层与 swipe 索引。删除消息、编辑消息或切换 swipe 时，Luker 回放仍有效的提交记录，使插件状态与当前分支保持一致。

## 相关页面

- [CardApp](/zh-CN/advanced/cardapp/) —— 角色卡内嵌应用系统
- [扩展 API](/zh-CN/development/extension-api/) —— 扩展开发接口
- [楼层状态](/zh-CN/development/extension-api/chat-and-state#楼层状态) —— 带自动回退的聊天状态开发参考
- [增量同步](/zh-CN/operations/architecture/incremental-sync) —— 聊天数据的增量保存机制

:::
