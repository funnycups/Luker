# 逐楼层变量

::: tip 逐楼层变量的作用
自动提取聊天消息中的变量赋值宏并从可见文本中隐藏字面标记，在删除消息、切换回复或重新生成时按当前时间线自动重算变量状态。
:::

::: quick

## 第一步：在角色开场白中初始化变量 {#quick-seed}

打开顶栏**角色管理**选中目标角色，在**第一条消息**开头写入初始赋值：

```text
{{setvar::hp::50}}{{setvar::gold::10}}林间小径的提灯微微晃动，Seraphina 正站在界碑旁等待。
```

## 第二步：指示模型在回复末尾输出状态变更 {#quick-instruct}

在常驻世界书条目或**作者注释**中粘贴以下指令；示例宏前方的反斜杠用于向模型展示字面语法而不触发执行：

```text
当前状态：生命 {{getvar::hp}}，金币 {{getvar::gold}}。
当本轮回复中生命、金币或背包发生变化时，在回复最末尾附带对应宏：
- \{{setvar::hp::新数值}} 或 \{{decvar::hp}}
- \{{addvar::gold::变动数值}}
- \{{pushvar::inventory::物品名}}
```

## 第三步：发送对话并查看记录的楼层操作 {#quick-inspect}

1. 新建聊天并发送触发数值变动的行动，例如花费 3 金币购买灯油。
2. AI 回复保存后，原始宏标记自动从可见正文中隐藏，变量立即更新，该消息操作栏显示烧瓶图标。

![带有变量操作记录的消息烧瓶入口按钮](/images/variable-op-log/var-ops-flask-button.png)

3. 点击烧瓶图标打开操作编辑面板，查看本楼层记录的每条操作，按需修改数值、删除错误条目或新增操作后保存。

![逐楼层变量操作编辑面板](/images/variable-op-log/var-ops-panel.png)

## 第四步：验证分支与删除自动回退 {#quick-verify}

在聊天输入框发送 <span v-pre>`/echo HP={{getvar::hp}} Gold={{getvar::gold}}`</span> 查看更新后的数值；随后切换该楼层回复或删除该消息并再次执行同一命令，确认变量已自动回退至当前时间线对应的状态。

:::

::: full

角色扮演里的状态常常写在 AI 回复中：体力降到 40、获得一把匕首、某位 NPC 离队。逐楼层变量让这些变量赋值生效，并与聊天历史保持一致：删除消息、切换 swipe、重新生成后，变量自动回到当前时间线对应的状态。

## 解决什么问题

在原生 SillyTavern 中，<code v-pre>{{setvar::hp::50}}</code> 只有在预设、世界书或首楼等提示词模板里才会执行。AI 在回复里写同样的内容，不会改变任何变量，还会把这一段字面量显示给用户，打断叙事。

Luker 在保存消息时把这类赋值提取出来，作为该条消息的一部分保存，并从可见文本中移除。变量立即更新；消息删除或切换 swipe 时，Luker 按仍存在的赋值重新计算。

```d2
direction: down

AI: "回复写入聊天"
EXTRACT: "从消息中提取赋值宏\nsetvar / addvar / incvar / decvar / deletevar / pushvar / popvar" {
  style.fill: "#e1f5ff"
}
EVAL: "解析嵌套的展示宏"
APPLY: "写入当前变量"
LOG: "在消息上记录本次变量操作"
CLEAN: "从可见文本中移出赋值"
DISPLAY: "聊天界面显示纯叙事"

AI -> EXTRACT -> EVAL -> APPLY -> LOG -> CLEAN -> DISPLAY

REPLAY: "聊天结构变化" {
  shape: diamond
}
DEL: "删除消息"
SWIPE: "切换 swipe"
SWIPED: "删除 swipe"
EDIT: "编辑消息"
CHANGED: "切换聊天"
REBUILD: "按仍有效的赋值重新计算" {
  style.fill: "#fff3e0"
}

DEL -> REPLAY
SWIPE -> REPLAY
SWIPED -> REPLAY
EDIT -> REPLAY
CHANGED -> REPLAY
REPLAY -> REBUILD
```

## 支持的写法

以下赋值会从消息中提取：

- <code v-pre>{{setvar::name::value}}</code>
- <code v-pre>{{addvar::name::value}}</code>
- <code v-pre>{{incvar::name}}</code>
- <code v-pre>{{decvar::name}}</code>
- <code v-pre>{{deletevar::name}}</code>
- <code v-pre>{{pushvar::name::value}}</code>
- <code v-pre>{{popvar::name}}</code>

变量名支持点号路径，例如 <code v-pre>{{setvar::roster.alice.hp::50}}</code>。同一条消息中的赋值按出现顺序执行，后面的赋值可以读取前面的结果。

值里嵌套的展示宏会先按当前状态求值，例如 <code v-pre>{{setvar::greeting::{{user}}}}</code> 会写入当前用户名称。

## 编辑和查看

带有变量操作的消息会出现一个烧瓶图标。点开后可以：

- 查看这条消息记录的所有操作
- 修改操作类型、变量名或值
- 删除某条操作
- 新增操作

![带有变量操作记录的消息烧瓶入口按钮](/images/variable-op-log/var-ops-flask-button.png)

![逐楼层变量操作编辑面板](/images/variable-op-log/var-ops-panel.png)

保存后，变量按修改后的记录重新计算。手动调整变量时优先使用该面板，改动直接落在对应楼层上。

## 删除、编辑与 swipe

Luker 只回放当前聊天中存在的变量操作。删除一条消息时，这条消息写过的变量会回退到之前的状态；切换 swipe 时，变量跟随当前 swipe 的记录；编辑消息正文不会重新提取赋值，需要修改时请用烧瓶面板。

回放只影响变量操作记录中出现的顶层变量名。世界书、斜杠命令、Quick Reply 和第三方扩展写入的变量不会被覆盖。

## 与其他变量来源共存

| 来源 | 行为 |
| --- | --- |
| 世界书 <code v-pre>{{setvar}}</code> | 在提示词组装时执行，每轮都会覆盖同名变量。适合初始化或按当前情境重新计算的值。 |
| 预设 <code v-pre>{{setvar}}</code> | 与世界书相同。 |
| 斜杠命令 `/setvar` | 直接写入聊天变量。如果之后的消息操作也写了同一个变量，回放时会以消息记录为准。 |
| Quick Reply | 同斜杠命令。给 Quick Reply 管理的变量起一个 AI 不会使用的名字。 |
| <code v-pre>{{setglobalvar}}</code> 系列 | 不参与逐楼层提取。全局变量跨聊天共享，按原生语义工作。 |

## 给角色卡作者的建议

- 希望 AI 在剧情中修改的变量，只让 AI 通过回复里的赋值来改，不要再从世界书或 Quick Reply 重复写入。
- 只在聊天开始时初始化一次的变量，写在首楼或备选开场白里。
- 每轮都要按当前情境重新计算的变量，放在世界书里，让提示词组装时覆盖。
- 需要随剧情推进的面板数据，建模成聊天变量：开场白初始化，世界书条目指导 AI 更新，CardApp 读取并渲染。

## 结构化变量

一个变量可以保存完整的结构化数据：NPC 名册、队伍物品、任务日志、关系表。AI 每次只改其中一项，不必重写整个结构。

```text
{{setvar::roster.alice.hp::50}}
{{setvar::roster.alice.mood::cautious}}
{{pushvar::roster.alice.inventory::dagger}}
{{setvar::roster.alice.hp::40}}
{{deletevar::roster.bob}}
```

删除消息或切换 swipe 时，整个结构按聊天中存在的操作重建，改动落在对应的叶子上。

渲染时用 <code v-pre>{{each}}</code> 遍历：

```text
{{each::roster}}
- {{loop_key}}: {{loop_value::hp}} HP
{{/each}}
```

<code v-pre>{{loop_key}}</code> 是当前键，<code v-pre>{{loop_value}}</code> 是完整值，<code v-pre>{{loop_value::field}}</code> 读取其中的字段。集合也可以直接写成内联数组或嵌套宏。

## 相关页面

- [宏](/zh-CN/core/macros/) —— 变量宏的完整语法
- [世界书基础](/zh-CN/core/world-info/) —— 用条目指导 AI 更新变量
- [CardApp](/zh-CN/advanced/cardapp/) —— 读取变量并渲染界面

:::
