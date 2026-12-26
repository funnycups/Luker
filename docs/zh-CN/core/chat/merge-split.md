# 聊天合并与拆分

::: tip 聊天合并与拆分的作用
按自定义顺序与消息起止范围将多段聊天合并为一条新对话，或在指定楼层位置将单条聊天拆分为多段独立会话，原聊天文件保持不变。
:::

::: quick

## 方案 A：将多段聊天合并为一条 {#quick-merge}

1. 点击消息输入框旁的聊天选项菜单 → **管理聊天文件**打开**聊天记录**，点击顶部的**合并聊天**。

![两个待合并的聊天](/images/chat-merge-split/01-two-chats-ready.png)

2. 依次点击<strong>+ 添加聊天</strong>加入各个源聊天，拖动每行左侧的 `⋮⋮` 把手调整拼接顺序。

![合并对话框含两个源](/images/chat-merge-split/02-merge-dialog-two-sources.png)

3. 如需只截取某段聊天的部分楼层，修改该行的起始与结束序号，点击**全选**可恢复完整范围。

![已裁剪的段](/images/chat-merge-split/06-merge-dialog-trimmed.png)

4. 在顶部填入新聊天名称并点击**合并**，合并后的新对话立即打开，原有源聊天完整保留。

![新合并的聊天](/images/chat-merge-split/03-merged-chat-opened.png)

## 方案 B：将单条聊天拆分为多段 {#quick-split}

1. 滚动到计划拆分的起始楼层，点击该消息操作栏中的**拆分聊天**按钮。
2. 弹窗自动将该楼层预填为首个切点；如需拆成三段及以上，点击<strong>+ 添加切点</strong>继续追加，按需微调楼层数字并修改各分段名称。

![三段拆分对话框](/images/chat-merge-split/07-split-dialog-three-segments.png)

3. 点击**拆分**完成导出。

## 验证效果 {#quick-verify}

打开**管理聊天文件**确认合并结果或拆分生成的各段独立对话均已出现在列表中，且原聊天记录保持不变。

:::

::: full

## 合并聊天

1. 打开聊天选项菜单 → **管理聊天文件**进入当前角色或群组的**聊天记录**弹窗，点击顶部的**合并聊天**。

   ![两个待合并的聊天](/images/chat-merge-split/01-two-chats-ready.png)

2. 点击<strong>+ 添加聊天</strong>选择源聊天，同一聊天可重复添加多次。

   ![合并对话框含两个源](/images/chat-merge-split/02-merge-dialog-two-sources.png)

3. 拖动每行左侧的 `⋮⋮` 把手调整合并顺序。

   ![合并对话框含三个源](/images/chat-merge-split/04-merge-dialog-three-sources.png)

   ![拖拽重排后的效果](/images/chat-merge-split/05-merge-dialog-after-drag.png)

4. 修改起始与结束序号仅截取所需区间，彩色进度条同步标示所选范围；点击**全选**可恢复该行的完整消息范围。

   ![已裁剪的段](/images/chat-merge-split/06-merge-dialog-trimmed.png)

5. 在顶部输入目标名称并点击**合并**，新聊天自动打开。

   ![新合并的聊天](/images/chat-merge-split/03-merged-chat-opened.png)

## 拆分聊天

1. 找到计划拆分的起始楼层，点击该消息操作栏中的**拆分聊天**按钮。
2. 弹窗以该消息索引预填首个切点；点击<strong>+ 添加切点</strong>追加切点，并在数字框中微调楼层索引。

   ![三段拆分对话框](/images/chat-merge-split/07-split-dialog-three-segments.png)

3. 按需修改各分段名称后点击**拆分**，新聊天写入**聊天记录**列表，源聊天保持原样。

## 群组聊天

群组聊天的合并流程完全一致：在群组会话中打开**管理聊天文件**并点击**合并聊天**。

![待合并的群组聊天](/images/chat-merge-split/20-group-two-chats-ready.png)

![群组合并对话框](/images/chat-merge-split/21-group-merge-dialog-two-sources.png)

合并后的群组聊天自动登记至当前群组的**聊天记录**列表。

## 范围与注意事项

- **仅复制消息正文** —— 新生成的聊天仅包含消息内容；[记忆图](/zh-CN/advanced/memory-graph)、[多 Agent 编排](/zh-CN/advanced/orchestrator/)与[联网搜索](/zh-CN/extensions/search-tools)等按聊天隔离的插件状态在新聊天中重新初始化。
- **保留源聊天** —— 合并与拆分均创建新文件，源聊天保持原样。
- **自动重名后缀** —— 目标名称已存在时自动追加 ` (2)`、` (3)` 等序号后缀。
- **同类型限制** —— 角色聊天仅与角色聊天合并，群组聊天仅与群组聊天合并。

## 相关页面

- [聊天管理](/zh-CN/core/chat/management)
- [用户设置与界面](/zh-CN/core/settings/user-settings)

:::
