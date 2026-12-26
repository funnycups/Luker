# 用 Skills 调整角色扮演输出

::: tip 本篇实战涵盖内容
演示如何为 Director 编排补充自定义写作规范 Skill，支持通过**工作台 → AI 问问**用自然语言自动创建并绑定，或在 Skill 管理器中手动编写 `SKILL.md`。
:::

::: quick
## 方式一：由 AI 问问一步编写并挂载 {#quick-path-a}

1. 按快捷键 `Alt+W` 或打开魔杖菜单 → **工作台**，切换到 **AI 问问**，也可在**编排**顶栏直接点击 **AI**。

![工作台 AI 问问输入界面](/images/skills/ai-assistant-skill-opened.png)

2. 复制并发送以下写作规范指令，同时指明可见助手范围：

```text
请编写一条全局 Skill，让 Director 避开翻译腔：角色对话中不要出现「当 X 的时候」句式，不要用「——」破折号分隔短句，把「是吗？」改为「是吧？」。让 Director 模式下所有 agent 均可见。
```

3. 展开回复下方的行级差异卡片核对新建的 `SKILL.md` 与绑定位置；需要微调时在同一会话继续追问，如需回退点击**撤销**。

![AI 问问创建并绑定 Skill 后显示的行级差异卡片](/images/skills/ai-assistant-skill-created.png)

## 方式二：在编辑器中手动编写并挂载 {#quick-path-b}

1. 打开**工作台 → 编排 → 准备阶段**，点击**管理技能…**。
2. 点击**新建**，填写小写英文**名称**如 `natural-dialogue`、一句话**描述**，并选择作用域如**全局**或**角色卡**。
3. 在内嵌编辑器中替换正文为具体规则与 `✗` / `✓` 正反对照示例，点击**保存**。

![内嵌 Skill 编辑器中的文件树与正文编辑区](/images/skills/rp-demo-8.5-editor-body-pasted.png)

4. 返回**工作台 → 编排 → 准备阶段**或**流程**点选目标助手，在 **Skill** 下拉菜单中选中新建条目并添加，点击**保存**。

![Director 编排可见列表中已添加的新 Skill 标签](/images/skills/rp-demo-11-director-chip-added.png)

## 在真实回合中验证效果 {#quick-verify}

返回聊天发送一条角色扮演消息，打开悬浮**运行面板**并展开文风评审或主笔行，确认新 Skill 已进入可用目录并在评审中生效。
:::

::: full
Skills 是提供给 Agent 的知识包。Director 派遣子代理时，会把「它可以读取哪些 Skills」的清单和查询工具一并提供给它，由它判断哪条相关，再读取正文。

核心是一条能实际改变输出的 Skill。Luker 自带一批出厂 Skill 作为起点。其中一条口吻规则规定每个角色（包括三无、android 这类冷感人设）首先是有感官与本能的角色，禁止在情绪戏中出现「她注意到对方瞳孔散大」这种观察分析体。该 Skill 默认包含在 Director 配置中，运行时所有子代理均可见。

出厂集合覆盖不到的规则，需要自行补充：可以让**工作台 → AI 问问**代为编写（推荐），也可以手动编写。

---

## 由 AI 问问编写

打开**工作台**（快捷键 `Alt+W` 或魔杖菜单 → **工作台**）→ **AI 问问**（或在**编排**工作区顶栏点 **AI**）。

![AI 问问界面](/images/skills/ai-assistant-skill-opened.png)

在输入框中用自然语言描述需求：

> 请编写一条 Skill，让 Director 避开翻译腔。角色对话中不要出现「当 X 的时候」这种句式，不要用「——」破折号分隔短句，把「是吗？」改为「是吧？」。让 Director 模式下所有 agent 都能看到。

点击**发送**。**AI 问问**会起草 `SKILL.md`、安装到对应作用域，并同步挂载到 Director 模式下所有 agent 可见的位置，同时在回复下方附带可展开的行级差异卡片与**撤销**按钮：

![AI 问问完成 Skill 创建与绑定](/images/skills/ai-assistant-skill-created.png)

下次在聊天中发送角色扮演消息触发 Director 时，相关的子 agent（这里是文风评审）就能在可见清单中看到这条新规则，评审时按需读取。

如需继续完善这条 Skill（添加规则、放宽约束、改名），可以在同一会话中继续对话；每轮写入均附带独立行级差异与跨刷新撤销支持。

---

## 手动编写（进阶）

适合你已经明确知道需要哪些段落、希望自行确定措辞、不希望受 LLM 套话影响的情况。

在**工作台 → 编排 → 准备阶段**点击**管理技能...**，再点击**新建**。填写名称、描述和作用域后，系统会自动生成一份模板 `SKILL.md` 并打开内嵌编辑器：

![内嵌 Skill 编辑器 —— 文件树与正文区](/images/skills/rp-demo-8.5-editor-body-pasted.png)

将模板正文替换为所需内容。需要格式参考时，可以打开任意一条自带 Skill 查看：它们使用双语段落、`✗` / `✓` 例子对照，结尾包含一个 Self-check 段。保存后回到**编排 → 流程**或**准备阶段**，将新 Skill 加入对应列表。

详见 [Skill 管理](/zh-CN/advanced/skills/management)。

---

## 相关

- [Skills 概览](/zh-CN/advanced/skills/) —— Skill 是什么、作用域如何使用、agent 如何读取
- [Skills 集成](/zh-CN/advanced/orchestrator/skills) —— 让 Skill 对某个 agent 可见
- [工作台 AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 统一 AI 问问完整能力
- [创作 Skill](/zh-CN/advanced/skills/authoring) —— SKILL.md 格式、frontmatter、多文件
:::
