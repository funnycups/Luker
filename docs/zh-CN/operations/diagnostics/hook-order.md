# 钩子执行排序

::: tip 控制扩展在事件钩子中的执行顺序
按事件分组调整内置扩展与第三方扩展的先后次序，确保生成上下文的扩展先于消费上下文的扩展执行。
:::

## 调整事件分组中的执行顺序

1. 点击顶栏**扩展**，向下滚动并展开**Hook 顺序**面板。
2. 找到需要调整的事件分组卡片，例如协调联网搜索与记忆图时定位 `generation_after_world_info_scan`。
3. 点击扩展行右侧的上移或下移箭头按钮，让产出上下文的扩展位于消费扩展之上，靠上的扩展先执行：
   - 若希望记忆召回读取本轮搜索写入世界书的结果，将 `search-tools` 上移至 `memory-graph` 上方。
   - 保持 `memory-graph` 位于 `orchestrator` 上方，使多 Agent 编排读取已召回的记忆。
4. 点击任意事件卡片上的**重置为检测到的顺序**，可放弃该事件的自定义顺序并恢复默认注册次序。

![Hook 顺序面板](/images/hook-order/hook-order-panel.png)

自定义排序自动保存至用户设置，页面刷新或服务重启后自动恢复，自下一次生成起直接按新顺序执行，无需重启服务端。

## 为什么需要排序

### 扩展之间的依赖关系

多个扩展监听同一事件钩子如消息生成前与消息生成后时，执行顺序直接决定上下文与最终结果：

- 翻译扩展处理用户输入后，内容过滤扩展检查结果。
- 上下文扩展注入提示词内容后，格式化扩展执行格式转换。
- [记忆图](/zh-CN/advanced/memory-graph)在[多 Agent 编排](/zh-CN/advanced/orchestrator/)之前完成记忆召回。

```d2
direction: right

EVT: "generation_after_world_info_scan 触发"
H1: "memory-graph 完成记忆检索" {
  style.fill: "#e1f5ff"
}
H2: "search-tools 写入搜索结果到世界书" {
  style.fill: "#fff3e0"
}
NEXT: "继续下一阶段"

EVT -> H1 -> H2 -> NEXT
```

上图对应世界书扫描后事件的排序：记忆图排在联网搜索之前，记忆检索先执行，搜索结果随后写入。若需本轮检索读取当轮写入的搜索结果，将联网搜索上移至记忆图之前。

### 第三方扩展兼容

第三方扩展与内置扩展显示在同一事件分组列表中，使用相同排序控件调整顺序。

## 界面控件

- **事件分组** —— 每个事件如 `generation_before_world_info_scan` 与 `generation_after_world_info_scan` 独立保存排序。
- **上移 / 下移** —— 调整扩展在该事件分组中的先后顺序。
- **重置为检测到的顺序** —— 恢复扩展注册时检测到的默认顺序。

## 相关功能

- [多 Agent 编排](/zh-CN/advanced/orchestrator/) —— 编排流程中的多阶段执行依赖前置上下文
- [记忆图](/zh-CN/advanced/memory-graph) —— 记忆召回时机受事件钩子顺序影响
