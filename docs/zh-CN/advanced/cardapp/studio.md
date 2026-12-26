# CardApp Studio

::: tip CardApp Studio 的作用
CardApp Studio 是面向 [CardApp](/zh-CN/advanced/cardapp/) 角色卡的全屏开发环境，集成 AI 辅助开发、实时聊天预览、多文件代码编辑器与随卡导出的版本历史。
:::

::: quick
## 步骤 1：保存连接配置并绑定 Studio AI {#quick-ai-config}

1. 打开顶栏**API连接**，连通支持工具调用的聊天补全模型如 Claude 或 GPT-5，点击**API连接配置**工具栏新建按钮，输入名称如 `Claude Sonnet — Studio` 并点击**保存**，详见[保存连接配置](/zh-CN/core/connections#保存连接配置)。
2. 按下 `Alt+W` 打开**工作台** → **API 与预设** → **CardApp Studio**，或打开**扩展** → **CardApp**。
3. 选择已保存的连接配置，并将生成预设保持为**默认（内置 plugin-only）**，以保持文件编辑工具调用稳定。

## 步骤 2：为当前角色打开 CardApp Studio {#quick-open}

1. 在**角色管理**中选中准备新建或修改的角色卡。
2. 打开**工作台** → **扩展设置** → **CardApp**或**扩展** → **CardApp**，点击 **CardApp Studio**。

![Studio 三栏总览：左侧 AI 对话 / 中间实时预览 / 右侧代码编辑器](/images/cardapp-studio/studio-overview.png)

## 步骤 3：在左侧 AI 对话区提出修改并审批写入 {#quick-prompt}

1. 在左侧输入框描述目标需求，也可通过**添加图片**、粘贴或拖拽附带界面草图，例如：

   ```text
   添加一个紧凑的顶部状态栏显示生命、法力与金币，全部 AI 规则写入该角色绑定的世界书。
   ```

2. 发送消息后，Studio 会在写入前弹出逐行差异审批窗口。
3. 核对内容后点击批准写入磁盘。

![Studio AI 助手对话区](/images/cardapp-studio/studio-ai-chat.png)

## 步骤 4：检查实时预览、代码与版本回滚 {#quick-verify}

1. 查看中间聊天预览区，批准改动后界面自动重载并呈现最新 CardApp。
2. 在右侧面板中可通过**文件列表**切换文件、在**代码编辑器**直接手动修改并点击保存，或在底部**修改历史**中一键回滚至任意历史版本。

![右侧面板：代码编辑器、文件列表、版本历史](/images/cardapp-studio/studio-code-editor.png)
:::

::: full
::: tip 首次使用 Studio
阅读[从零写一个 CardApp](/zh-CN/advanced/cardapp/walkthrough/)，对照示例角色卡完整体验工作流与提示词实践要点。
:::

## 打开方式与 AI 配置

在**工作台** → **扩展设置** → **CardApp**中点击 **CardApp Studio** 打开，停用工作台时从**扩展** → **CardApp**进入。无论角色卡是否已含 CardApp，Studio 均作用于当前角色。

在 **CardApp** 设置或**工作台** → **API 与预设** → **CardApp Studio**中配置 AI 参数：

- **API 连接配置**：选用在[保存连接配置](/zh-CN/core/connections#保存连接配置)中建立的连接配置，或继承共享后台辅助连接。
- **聊天补全预设**：默认选用**默认（内置 plugin-only）**，可通过**查看内置 plugin-only** 检视或点击**从现有预设派生**定制衍生预设。

## 界面布局

Studio 采用三栏布局覆盖于 Luker 主界面之上：

![Studio 三栏总览：左侧 AI 对话 / 中间实时预览 / 右侧代码编辑器](/images/cardapp-studio/studio-overview.png)

- **左侧面板** —— AI 对话区域，用自然语言描述需求并由 AI 编辑文件
- **中间区域** —— 实时聊天界面与 CardApp 预览，批准修改后即时验证效果
- **右侧面板** —— 代码编辑器、文件列表与版本历史

### 左侧：AI 对话与会话

左侧承载 Studio 的 AI 助手对话区。所有对 CardApp 的修改从这里发起，支持通过**添加图片**、粘贴或拖拽附带界面草图或截图；图片随多轮对话保留在上下文中，清空对话或删除会话时自动清理：

![Studio AI 助手对话区](/images/cardapp-studio/studio-ai-chat.png)

点击顶部**会话**按钮展开当前角色下的全部 Studio 会话，支持创建、切换与删除：

![Studio 会话面板](/images/cardapp-studio/studio-sessions.png)

### 中间：CardApp 实时预览

中间区域呈现实时聊天界面并在其中渲染 CardApp。批准 AI 的文件修改后，预览自动重载：

![中间面板：abyss-walker CardApp 实时运行](/images/cardapp-studio/studio-preview.png)

上图展示示例角色「深渊行者」的 CardApp 运行界面：状态栏、动作按钮与自定义行动输入框均由 CardApp 渲染。

### 右侧：代码编辑器、文件树与版本历史

右侧整合代码编辑与版本管理：

![右侧面板：代码编辑器、文件列表、版本历史](/images/cardapp-studio/studio-code-editor.png)

- 顶部 **代码编辑器** —— 按文件扩展名自动语法高亮，支持 HTML、JS、CSS 与 JSON，提供保存与重载操作
- 中部 **文件列表** —— 列出 CardApp 全部文件及体积，点击切换编辑目标
- 底部 **修改历史** —— 展示版本标识、说明、时间与一键回滚按钮

## 支持的操作

Studio 中的 AI 通过结构化工具操作当前角色卡：

**CardApp 文件操作：**
- 列出全部文件
- 读取文件内容
- 创建或覆写文件
- 补丁式查找替换修改文件
- 删除文件
- 重命名或移动文件
- 启用或停用 CardApp

**角色卡字段操作：**
- 读取全部可编辑字段
- 更新单个或多个字段

**世界书操作：**
- 列出可见世界书并标注作用域，区分角色卡、聊天与全局
- 获取、创建、更新、删除或全量替换世界书条目
- 列出、替换、创建并绑定聊天专用世界书

**正则脚本操作** —— 列出、创建、更新与删除角色卡级或全局正则脚本。

**角色级编排器覆盖** —— 读取、替换或清空当前角色卡上的编排器覆盖，作用范围限于当前角色卡。

**角色级记忆图覆盖** —— 读取当前生效的记忆图配置、替换节点类型或调整高级设置，作用范围限于当前角色卡。

**查询辅助** —— 查询斜杠命令、运行时接口与 Luker 文档，生成代码前核对名称与用法。

::: tip CardApp 创作约定
按 Luker 的 CardApp 创作约定，全部 AI 可见设定写入绑定的世界书，保持角色卡主提示词整洁。Studio 默认遵循该约定，详见[角色卡开发者指南](/zh-CN/development/card-developers)。
:::

## 代码编辑器细节

- **语法高亮** —— 按文件扩展名自动识别 HTML、JS、CSS 与 JSON
- **多文件切换** —— 顶部标签页管理已打开的文件
- **新建文件** / **保存** / **重载**
- **手动修改记录** —— 直接手动编辑并保存的内容同样记入版本历史

## 文件变更审批

AI 提交的文件修改均需审批。界面展示完整改动与逐行对照，支持单项批准或批量批准，批准后写入磁盘。

## 会话管理

- 支持为当前角色维护多条开发会话，随时创建、切换或删除
- 会话记录持久化保存在角色状态中

## 版本历史 {#version-history-git}

Studio 自动记录文件版本历史：

- 批准变更后生成一条版本记录
- 支持检视历史版本的逐行改动
- 支持一键回滚至任意历史版本
- 版本历史随角色卡一并导出，接收方可查看完整开发记录

::: info 数据位置
版本记录保存在 Luker 扩展数据中，独立于角色卡标准字段。CardApp 依赖 Luker 运行时执行。
:::

## 与搜索插件集成

Studio 已集成[搜索插件](/zh-CN/extensions/search-tools)，搜索插件启用时 AI 可在开发期间联网查阅资料。

## 相关页面

- [CardApp](/zh-CN/advanced/cardapp/) —— 角色卡应用化概览
- [从零写一个 CardApp](/zh-CN/advanced/cardapp/walkthrough/) —— 端到端实战示例
- [API 连接](/zh-CN/core/connections#保存连接配置) —— 为 Studio AI 保存连接配置
- [工作台](/zh-CN/advanced/workbench/) —— 统一工作区与快速配置
- [AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 支持普通角色卡与世界书编辑的 AI 助手
- [角色卡开发者指南](/zh-CN/development/card-developers) —— CardApp API 参考与创作约定
:::