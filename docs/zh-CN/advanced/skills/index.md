# Skills

::: tip Skills 的作用
Skill 将写作规则、角色口吻约定与排障流程拆分为独立命名的知识包，由 agent 在运行时按名称按需读取，避免系统提示词臃肿重复。
:::

::: quick
## 第一步：打开统一 Skill 管理面板 {#quick-open}

1. 按快捷键 `Alt+W`，或打开输入框旁的魔杖菜单点击**工作台**。
2. 按目标作用域选择对应入口：
   - 管理 **AI 问问**技能：进入**工作台 → 设置 → 技能**，点击**管理技能…**，面板直接定位到工作台作用域。
   - 管理角色扮演、预设、编排与角色卡技能：进入**工作台 → 编排 → 准备阶段**，点击**管理技能…**。

## 第二步：安装内置 Skills {#quick-bundled}

1. 在管理弹窗顶部切换到**浏览 Luker 内置 Skills** 标签页。
2. 点击单行的**安装此 Skill** 按需安装，或点击顶部**安装全部内置 Skills** 一次装齐内置角色扮演与工作台助手集合。

![浏览 Luker 内置 Skills 标签页与单行安装按钮](/images/skills/manager-bundled-tab.png)

## 第三步：创建第一条自定义 Skill {#quick-create}

1. 切回**已安装**标签页点击新建；也可直接打开 [AI 问问](/zh-CN/advanced/workbench/ai-assistant) 用自然语言起草、修改并安装 Skill，每次修改均附带行级差异预览与撤销。
2. 填写小写英文标识符作为 `name` 如 `dialogue-discipline`，填写一句话 `description`，并选择所属作用域。
3. 在 `SKILL.md` 中写入直接可执行的规则，例如直接复制以下模板：

```markdown
---
name: dialogue-discipline
description: 保持角色对白简练自然，禁止在回复末尾做总结升华。
---

# dialogue-discipline

1. 角色发言从当下感官与具体动机出发，不使用旁观者分析口吻。
2. 回合以具体动作或台词收束，不追加情绪总结或主题升华句。
```

4. 点击**保存**。

## 第四步：验证安装并挂载到编排助手 {#quick-verify}

1. 返回**已安装**标签页并按所选作用域筛选，确认新 Skill 已显示名称、简介与作用域标签。

![已安装标签页列出各作用域下的 Skill 与行内操作](/images/skills/manager-installed-tab.png)

2. 需要让编排助手按需读取时，打开**工作台 → 编排 → 准备阶段**或在**流程**点选单个助手，将对应 Skill 加入其 **Skill** 列表并点击**保存**。
:::

::: full
Skill 是 Agent 按需读取的知识包。把每条写作规则、口吻约定和反八股清单都塞进一份超长系统提示词，会让提示词难以维护，也会在多个 Agent 之间重复拷贝。Skill 把这些规则拆成命名的小包，Agent 只在真正需要时读取。

Luker 的 Skill 格式与 Anthropic Claude Skills 兼容：一份 `SKILL.md` 加可选的子文件。编排器默认的 Director 配置就建立在 Skill 之上：主代理只保留很薄的身份提示词，具体写作规则放在 Skill 里，按名称读取。

## 结构

一个 Skill 是一个目录：

```text
my-skill/
├── SKILL.md          # 必需：frontmatter 与正文
├── references/       # 可选：较长的参考资料
├── examples/         # 可选：真实示例
└── assets/           # 可选：附件
```

`SKILL.md` 以 YAML frontmatter 开头，`name` 和 `description` 必需。正文是 Agent 实际读到的内容，应当写成直接、可执行的规则，而不是百科条目。

## 作用域

Skill 分为以下作用域：

| 作用域 | 何时生效 | 用途 |
| --- | --- | --- |
| 全局 | 角色扮演 agent 始终可见 | 通用写作规则、反八股清单、共享方法 |
| 工作台 | 供工作台 **AI 问问**加载 | 排障指南、创作规范与工作台自定义流程 |
| 预设 | 选中该聊天补全预设时 | 与某份预设强绑的规则 |
| 编排预设 | 使用该编排方案时 | 随指定编排方案分发的规则 |
| 角色卡 | 加载该角色卡时 | 角色专属设定、口吻约定、世界内用语 |

角色扮演 agent 解析同名 Skill 时按角色卡、编排预设、预设、全局的顺序覆盖。工作台作用域的 Skill 与角色扮演作用域隔离，供 **AI 问问**默认加载，也可在**工作台 → 设置 → 技能**中额外挂载全局 Skill。引用只写名称，跨作用域移动后引用保持有效。

预设与角色卡作用域的 Skill 会随预设或角色卡一起导出，接收方无需单独安装。

```d2
direction: down

bundled: "Luker 自带的 Skill" {
  style.fill: "#fff3e0"
  pop: "首次安装时进入全局作用域" {
    style.fill: "#fffde7"
  }
}

user: "本地安装的 Skill" {
  style.fill: "#e1f5ff"
  fs: "全局 / 预设 / 角色卡" {
    style.fill: "#fffde7"
  }
}

profile: "编排配置" {
  style.fill: "#e8f5e9"
  mode: "模式级可见范围" {
    style.fill: "#fffde7"
  }
  agent: "Agent 级可见范围" {
    style.fill: "#fffde7"
  }
}

runtime: "派发时解析" {
  style.fill: "#fce4ec"
  walk: "按作用域优先级合并" {
    style.fill: "#fffde7"
  }
  policy: "应用可见与禁用规则" {
    style.fill: "#fffde7"
  }
  catalog: "生成 Skill 目录\n注入 Agent 上下文" {
    style.fill: "#fffde7"
  }
}

agent: "运行中的 Agent" {
  style.fill: "#f3e5f5"
  tools: "按名称读取 Skill 正文" {
    style.fill: "#fffde7"
  }
}

bundled.pop -> user.fs: "导入"
user.fs -> runtime.walk
profile.mode -> runtime.policy
profile.agent -> runtime.policy
runtime.walk -> runtime.policy
runtime.policy -> runtime.catalog
runtime.catalog -> agent.tools
```

## Agent 如何看到 Skill

编排器可以限制每个 Agent 能看到哪些 Skill。运行时把可见 Skill 的名称和描述作为一份简短目录注入 Agent 的上下文，Agent 需要正文时再按名称读取。它只能读取可见范围内的 Skill，无法越过限制。

Director 的默认配置已经为不同 Agent 绑定好各自的 Skill。其他模式默认让 Agent 看到全部已安装 Skill，可以在**工作台 → 编排**里收紧。

## 写入入口

面向用户的写入入口：

- **Skill 管理面板** —— 在<strong>工作台 → 设置 → 管理技能…</strong>或<strong>工作台 → 编排 → 准备阶段 → 管理技能…</strong>中安装、编辑、改名、迁移作用域与删除。
- **内嵌 Skill 编辑器** —— 浏览文件树并以 Markdown 编辑器修改 `SKILL.md` 与子文件。
- **导入 / 导出** —— 导出预设或角色卡时附带对应 Skill，导入时安装附带的 Skill。详见 [Skill 管理](/zh-CN/advanced/skills/management)。
- **工作台 AI 问问** —— 在[AI 问问](/zh-CN/advanced/workbench/ai-assistant)中描述需求，直接起草新 Skill 或将预设、编排提示词中的规则抽取为 Skill。

## 出厂 Skill

Luker 内置两类出厂 Skill：面向角色扮演的反八股、角色口吻、输出纪律与事件摘要等规则，首次启动时安装到全局作用域；面向工作台 **AI 问问**的数据结构、排障排查、创作指南与界面源码索引，首次启动时安装到工作台作用域。两类内置 Skill 均可在技能管理面板的**浏览 Luker 内置 Skills**中查看、按条安装或恢复。

## 下一步

- [创作 Skill](/zh-CN/advanced/skills/authoring) —— 目录结构、frontmatter 与正文写法
- [管理 Skill](/zh-CN/advanced/skills/management) —— 安装、导入、编辑与打包
- [编排器集成](/zh-CN/advanced/skills/orchestrator-integration) —— 让指定 Agent 看到指定 Skill
:::
