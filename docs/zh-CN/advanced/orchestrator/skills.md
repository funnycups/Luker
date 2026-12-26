# 编排中的 Skills

::: tip 编排技能绑定的作用
编排技能绑定用于控制每位编排 agent 可见并按需加载的 Skill 范围，使系统提示词保持精简，同时支持角色卡作用域 Skill 覆盖全局同名版本。
:::

::: quick
## 方式一：通过 AI 问问一步创建并挂载 {#quick-path-a}

1. 按快捷键 `Alt+W` 或打开魔杖菜单 → **工作台**，点击 **AI 问问**。
2. 复制并发送以下示例指令，同时写明规则内容与目标可见助手：

```text
创建一条全局 Skill，命名为 dialogue-pacing，要求角色对白简练自然并禁止在回复末尾升华总结，并将其挂载给 Director 模式下的全部助手。
```

3. 在回复下方展开行级差异卡片核对写入的 Skill 与绑定变更，如需回退直接点击**撤销**。

![AI 问问自动创建并挂载 Skill 后展示的行级差异卡片](/images/skills/ai-assistant-skill-created.png)

## 方式二：在编排工作区手动挂载已有 Skill {#quick-path-b}

1. 确认已安装至少一条 Skill；如列表为空，先点击**工作台 → 编排 → 准备阶段 → 管理技能… → 浏览 Luker 内置 Skills** 安装内置条目。
2. 打开**工作台 → 编排 → 准备阶段**设置全部助手共享列表，或在**流程**中点选指定助手如文风评审设置单助手列表。
3. 滚动到 Skill 列表区域，展开下拉菜单选中目标 Skill 并点击添加，确认该 Skill 标签出现在列表中。
4. 点击**保存**。

![Director 编辑器中添加后的 Skill 标签列表](/images/skills/rp-demo-11-director-chip-added.png)

## 验证运行时可见 {#quick-verify}

1. 返回主聊天发送一条消息触发编排运行。
2. 打开悬浮**运行面板**并展开目标助手行，确认已挂载的 Skill 出现在可用目录中并按需被读取。
:::

::: full
编排器派遣某位 agent 时，该 agent 仅能看到为其分配的 Skill 列表。关于 Skill 的结构与 `SKILL.md` 编写方式，详见 [Skills 概览](/zh-CN/advanced/skills/)。

## 挂载方式

- **由 AI 问问代劳**：在**工作台 → AI 问问**中编写或修改 Skill 时说明可见对象，例如「让 Director 下全部 agent 可见」或「仅对文风评审可见」。AI 在同一轮对话中写入 Skill 并绑定到对应助手，回复下方附带行级差异卡片与**撤销**按钮。端到端示例见 [用 Skills 调整角色扮演输出](/zh-CN/advanced/recipes/rp-skills-walkthrough)。
- **自行挂载**：打开**工作台 → 编排 → 准备阶段**，或在**流程**中点选某位助手，滚动到 Skill 列表区域。每位助手各有一份独立列表，同时提供一份全部助手共享列表。从下拉菜单中选择 Skill 并添加后保存即可生效。

![Director 编辑器中的 Skill 列表，刚添加的一条 Skill](/images/skills/rp-demo-11-director-chip-added.png)

## Agent 看到的目录与解析顺序

派遣时，运行时在 agent 的系统提示词前附加一份精简目录，仅列出可见 Skill 的名称与描述。agent 依据描述判断相关性，并在需要时按名称读取正文。

按名称读取正文时依次检查角色卡、预设与全局作用域，前者覆盖后者。加载角色卡期间，同名的角色卡 Skill 覆盖全局版本；切换至其他角色卡后自动恢复全局版本。

## 相关页面

- [Skills 概览](/zh-CN/advanced/skills/) —— Skill 的结构与作用域
- [Skill 管理](/zh-CN/advanced/skills/management) —— 安装、导入、删除与切换作用域
- [创作 Skill](/zh-CN/advanced/skills/authoring) —— Skill 正文的写作规范
- [编排器集成](/zh-CN/advanced/skills/orchestrator-integration) —— 继承规则、通配符与禁用列表
- [工作台 AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 用自然语言起草并绑定 Skill
- [用 Skills 调整角色扮演输出](/zh-CN/advanced/recipes/rp-skills-walkthrough) —— 端到端实战示例
:::
