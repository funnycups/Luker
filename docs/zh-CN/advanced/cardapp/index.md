# CardApp

::: tip CardApp 的作用
CardApp 将状态面板、互动按钮或小游戏直接内嵌在角色卡中，随角色卡自动加载与卸载，并在当前聊天中持久化保存运行状态。
:::

::: quick
## 步骤 1：准备角色卡与 API 连接配置 {#quick-prepare}

1. 打开顶栏**API连接**，确认已保存支持工具调用的聊天补全连接配置，详见[保存连接配置](/zh-CN/core/connections#保存连接配置)。
2. 打开**角色管理**，选中目标角色卡，或点击**新建角色**输入角色名称创建空白卡。

## 步骤 2：打开 CardApp Studio {#quick-open}

1. 按下 `Alt+W` 或通过魔杖菜单打开**工作台**，进入**扩展设置** → **CardApp**；停用工作台时打开**扩展** → **CardApp**。
2. 点击 **CardApp Studio** 启动面向当前角色的三栏开发环境。

![Studio 三栏总览：左侧 AI 对话 / 中间实时预览 / 右侧代码编辑器](/images/cardapp-studio/studio-overview.png)

## 步骤 3：描述目标界面并批准写入 {#quick-build}

1. 在左侧 AI 对话框输入界面需求，例如：

   ```text
   为当前角色启用 CardApp，在聊天顶部添加一个显示天数、体力与金币的状态栏，并与聊天状态变量同步更新。
   ```

2. 发送消息后，在弹出的变更确认框中逐行审阅差异并点击批准。
3. 如需完整多轮实战项目，可直接跟随[异世界生存日志](/zh-CN/advanced/cardapp/walkthrough/isekai)或[维多利亚案宗](/zh-CN/advanced/cardapp/walkthrough/victorian)。

## 步骤 4：验证实时预览 {#quick-verify}

批准改动后，中间聊天预览区自动重载并展示生成的 CardApp 面板；切换至其他角色再切回本角色时，CardApp 与聊天状态自动恢复。

![中间面板：abyss-walker CardApp 实时运行](/images/cardapp-studio/studio-preview.png)
:::

::: full
## 概述

CardApp 是随角色卡加载的小应用，将状态面板、互动按钮、小游戏与剧情选项直接呈现于聊天界面中。CardApp 归属于所在角色卡：切换至该角色时自动加载，离开时自动卸载。

## 应用场景

- **状态面板**：实时展示好感度、体力、任务进度、物品清单等随剧情变化的数据。
- **互动按钮**：以契合世界观的专用按钮替代通用操作栏。
- **小游戏**：内置文字冒险选项、骰子、卡牌等轻量互动组件。
- **自定义界面**：以与设定一致的版式、配色与文案呈现世界状态。

CardApp 的运行状态保存在当前聊天中，切换聊天或刷新页面后自动恢复。

## 构建方式

打开 [CardApp Studio](/zh-CN/advanced/cardapp/studio) 描述需求，由 Studio 生成界面、写入角色卡并提供实时预览。完整的从零搭建示例见[异世界生存日志](/zh-CN/advanced/cardapp/walkthrough/isekai)。

::: tip 开发环境
Studio 内置代码编辑器、实时预览与 AI 辅助。需要编写自定义脚本逻辑时，接口与约定见[角色卡开发者指南](/zh-CN/development/card-developers)。
:::

## 相关页面

- [CardApp Studio](/zh-CN/advanced/cardapp/studio) —— 开发和调试 CardApp 的全屏工作环境
- [从零写一个 CardApp](/zh-CN/advanced/cardapp/walkthrough/) —— 端到端实战示例
- [工作台](/zh-CN/advanced/workbench/) —— 统一工作区与快速配置
- [AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 面向角色卡与世界书编辑的 AI 助手
- [角色卡开发者指南](/zh-CN/development/card-developers) —— 完整的 CardApp API 参考与创作约定
- [状态系统](/zh-CN/core/macros/state-system) —— 角色状态与聊天状态机制
:::