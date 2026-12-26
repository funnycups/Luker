# 编排器集成

::: tip 编排器 Skill 集成的作用
通过模式级与单个 agent 级的 Skill 可见列表与禁用列表，精确控制编排运行时各个 agent 可读取的知识包集合。
:::

::: quick
## 方式一：在编排工作区手动配置可见与禁用列表 {#quick-manual}

1. 按快捷键 `Alt+W` 或打开魔杖菜单 → **工作台**，进入**编排**工作区。
2. 在顶栏模式选择器中选定目标执行模式，每种模式独立保存各自的 Skill 策略。
3. 设置该模式全部助手的默认可见范围：打开**准备阶段**，滚动到共享 **Skill** 行，从下拉菜单选中目标 Skill 并添加。
4. 为单个助手覆写可见范围：切换到**流程**点选目标助手或在**准备阶段**展开其配置，按需调整 **Skill** 标签：
   - **在模式默认值基础上追加**：保留首位的继承标记，再从下拉菜单添加额外 Skill。
   - **完全替换模式默认值**：移除继承标记，仅保留该助手允许读取的 Skill。
   - **屏蔽某条继承来的 Skill**：将该名称加入该助手的禁用列表，禁用优先级高于可见列表。
5. 点击**保存**。

![在编排编辑器中为助手添加 Skill 标签](/images/skills/rp-demo-11-director-chip-added.png)

## 方式二：通过 AI 问问调整绑定策略 {#quick-ai}

1. 打开**工作台 → AI 问问**。
2. 复制并发送以下示例指令，明确写出模式、助手与 Skill 名称：

```text
在 Director 模式下，保留全部助手的共享 Skill 列表，仅向文风评审追加 dialogue-discipline，并在主笔的禁用列表中屏蔽 event-summary-rules-zh。
```

3. 展开回复下方的行级差异卡片确认修改，如需回退直接点击**撤销**。

![AI 问问更新 Skill 绑定后展示的行级差异卡片](/images/skills/ai-assistant-skill-created.png)

## 验证运行时可见目录 {#quick-verify}

返回主聊天发送消息，打开悬浮**运行面板**并展开目标助手行，确认其可用 Skill 目录与所配继承、追加与禁用规则一致。
:::

::: full
编排器里的每个 Agent 都有一份 Skill 列表，决定它运行时能读到哪些知识包。

## 编辑 Agent 的 Skill

在**工作台 → 编排**的**流程**中点选助手（或在**准备阶段**展开配置），即可编辑它的 **Skill** 列表：

- **继承标记**：沿用该模式的默认列表。
- **具名条目**：这个 Agent 额外可见的 Skill。点条目可以移除，也可以从已安装的 Skill 里添加。
- **禁用列表**：明确不让这个 Agent 看到的 Skill，优先级高于可见列表。

**准备阶段**中的共享 **Skill** 行是模式级默认值，作用于该模式下的所有 Agent。编辑单个 Agent 只改它自己的覆写。

切换执行模式时，Skill 行按该模式的配置重新显示。每种模式各自保存一份策略。

## 列表如何合并

- Agent 没有设置列表：继承模式默认值。
- Agent 的列表以继承标记开头：保留模式默认值，再追加自己的条目。
- Agent 的列表不以继承标记开头：完全替换模式默认值。
- 禁用列表在两层之间取并集，禁用的名称优先。

## Agent 看到什么

运行时把可见 Skill 的名称与描述作为一份简短目录注入 Agent 的上下文。Agent 需要正文时按名称读取，也可以在一份 Skill 内搜索。它只能访问可见范围内的 Skill。

## Skill 缺失

Skill 按名称引用。改名、删除或尚未安装时，运行时在派遣阶段跳过它，Agent 看不到这个 Skill，但派遣不会失败。编辑器里对应条目会变灰并提示未安装。

角色卡或预设带来的 Skill 没有装齐时，编排仍可运行；补装后引用自动恢复。

## 用 AI 编辑

[工作台 AI 问问](/zh-CN/advanced/workbench/ai-assistant)支持按自然语言修改绑定关系。描述要让哪个 agent 看到哪些 Skill，AI 直接更新方案并在回复下方提供行级差异与撤销按钮。

## 相关页面

- [Skills 概览](/zh-CN/advanced/skills/) —— 什么是 Skill、作用域与可见性
- [创作 Skill](/zh-CN/advanced/skills/authoring) —— 写自己的 Skill
- [Skill 管理](/zh-CN/advanced/skills/management) —— 安装、迁移、删除
- [Director 模式](/zh-CN/advanced/orchestrator/director) —— 出厂自带完整 Skill 集成的多 agent 配置
- [工作台 AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 用自然语言修改策略
:::
