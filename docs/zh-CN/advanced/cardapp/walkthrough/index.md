# 从零写一个 CardApp

::: tip 实战教程的作用
通过完整示例角色卡演示如何在 CardApp Studio 中用自然语言描述需求、审批 AI 提案，并从空白角色卡做出可随剧情联动的 CardApp 面板。
:::

::: quick
## 步骤 1：先配置 Studio AI 连接 {#quick-prereq}

1. 打开顶栏**API连接**，连通支持工具调用的聊天补全模型如 Claude 或 GPT-5，点击**API连接配置**工具栏新建按钮，填写配置名并点击**保存**，详见[保存连接配置](/zh-CN/core/connections#保存连接配置)。
2. 按下 `Alt+W` 打开**工作台** → **API 与预设** → **CardApp Studio**或**扩展** → **CardApp**，选定已保存的连接配置并将生成预设保持为**默认（内置 plugin-only）**。

## 步骤 2：任选示例按步骤完成 {#quick-pick}

### 入门示例：异世界生存日志 {#quick-isekai}

从空白角色卡制作带有天数、体力、饱食度与心情顶部状态栏、专属世界书与可选场景插画的西式低魔生存卡：

- 立即开始：[实战：异世界生存日志](/zh-CN/advanced/cardapp/walkthrough/isekai)

![成品截图](/images/walkthrough/isekai/step-08-end-to-end.png)

### 多子系统联动示例：维多利亚案宗 {#quick-victorian}

从空白角色卡一次性接入自定义记忆图案件节点、Loop 多 Agent 编排、专属世界书与随案情更新的「当前案宗」面板：

- 立即开始：[用 Studio 制作一张接入记忆图与多 Agent 编排的角色卡](/zh-CN/advanced/cardapp/walkthrough/victorian)

![CardApp 面板第二轮后：嫌疑人、线索、取证地点逐条显示](/images/walkthrough/victorian/step-06b-cardapp-turn2.png)

## 步骤 3：验证成品 {#quick-verify}

按任一示例完成审批写入并发送对话，聊天界面中呈现随剧情实时更新的 CardApp 面板。
:::

::: full
## 示例选择

[CardApp Studio](/zh-CN/advanced/cardapp/studio) 根据自然语言需求构建完整角色卡：说明目标效果，Studio 逐项提交改动，确认后写入。以下示例均产出一张可直接对话且随剧情自动更新面板的角色卡。

| 示例 | 题材 | 构建内容 | 适用场景 |
| --- | --- | --- | --- |
| [异世界生存日志](/zh-CN/advanced/cardapp/walkthrough/isekai) | 西式低魔异世界生存 RP | 记录日期、体力、饥饿与心情的顶部状态栏、专属世界书与可选场景插画 | 快速搭建可运行的 CardApp |
| [维多利亚案宗](/zh-CN/advanced/cardapp/walkthrough/victorian) | 1888 伦敦侦探卡 | 记忆图节点类型、多 Agent 编排、角色卡专用世界书与案件状态驱动面板 | 实践记忆图与编排器的协同联动 |

示例均遵循相同循环：Studio 提案、审阅确认、写入文件并自动重载实时预览。

## 相关页面

- [CardApp](/zh-CN/advanced/cardapp/) —— CardApp 概念概览
- [CardApp Studio](/zh-CN/advanced/cardapp/studio) —— 全屏开发环境与功能说明
- [角色卡开发者指南](/zh-CN/development/card-developers) —— CardApp 运行时 API 与创作约定
:::