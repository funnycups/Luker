# 搜索插件

::: tip 搜索插件的作用
搜索插件为对话接入网页搜索、网页正文提取与图片检索能力，既可作为主模型的可调用工具，也可在生成回复前通过独立搜索 agent 自动检索并写入世界书条目。
:::

::: quick
## 步骤 1：打开搜索工具并保持免费 DuckDuckGo {#quick-provider}

1. 打开**扩展** → **搜索工具**。
2. **搜索提供方**保持默认 `DuckDuckGo（无需登录）` 即可零密钥开箱使用；如需改用 **Brave Search**、**Tavily**、**Exa**、**Serper**、**SerpApi**、**Z.AI**、**DeepSeek** 或 **SearXNG**，切换后填写 API 密钥或实例地址。

![搜索工具设置面板](/images/search-tools/search-tools-settings.png)

## 步骤 2：开启工具模式或预请求 Agent 模式 {#quick-modes}

### 方案 A：工具模式，由主模型按需调用搜索 {#quick-tool-mode}

1. 开启**暴露工具给主模型**。
2. 确认当前聊天模型支持工具调用，或已在**API连接**中开启**纯文本函数调用**。

### 方案 B：预请求 Agent 模式，生成前自动搜索并写入世界书 {#quick-agent-mode}

1. 先打开顶栏**API连接**确认已保存专用连接配置：点击**API连接配置**工具栏新建按钮，输入名称如 `Gemini Flash — 后台插件` 并点击**保存**，详见[保存连接配置](/zh-CN/core/connections#保存连接配置)。
2. 回到**扩展** → **搜索工具**，开启**请求前运行搜索 Agent**。
3. 在 **Agent API 预设**中选用已保存的连接配置，留空则沿用主连接。
4. **Agent 预设**保持**默认（内置 plugin-only）**；仅当目标模型需要主聊天提示词规则时再切换为**跟随当前主预设**或点击**从现有预设派生**。

## 步骤 3：将「仅格式提示词」清洗正则同步至插件请求 {#quick-regex-sync}

启用**请求前运行搜索 Agent**时，未勾选**短暂**选项的清洗正则已在入库时改写聊天存档，保持**插件请求**未勾选即可。仅当规则勾选了**仅格式提示词**以保留存档原文并仅清洗主模型提示词时，补充勾选**插件请求**：

1. 打开**扩展** → **正则**。
2. 点击已勾选**仅格式提示词**的状态栏或思维链清理脚本右侧的编辑按钮。
3. 在**作用范围**勾选 **AI输出**，在**插件消息**勾选**插件请求**，并确认**短暂**下的**仅格式提示词**已勾选。
4. 点击**保存**，详见[正则规则作用范围](/zh-CN/extensions/regex/scope)。

![正则编辑器作用范围与短暂选项特写](/images/regex/03-regex-scope-options.png)

## 步骤 4：发送实时查证问题验证 {#quick-verify}

在聊天中提出需要实时检索的问题，例如 `查询今日京都天气`。工具模式下主模型直接发起联网搜索；预请求 Agent 模式下共享**运行面板**自动弹出，实时展示检索步骤与世界书写入结果后开始生成回复。

![预请求搜索 Agent 在运行面板中的运行](/images/search-tools/run-panel.png)
:::

::: full
## 工作模式

```d2
direction: right

TOOL: "工具模式" {
  T_USER: "用户提问"
  T_LLM: "创作 LLM"
  T_DECIDE: "LLM 判断\n需要搜索吗" {
    shape: diamond
  }
  T_TOOL: "调用 luker_web_search\n/ luker_web_visit" {
    style.fill: "#e1f5ff"
  }
  T_RESULT: "结果作为工具调用返回值\n注入对话上下文"
  T_FINAL: "LLM 生成最终回复"

  T_USER -> T_LLM -> T_DECIDE
  T_DECIDE -> T_TOOL: "是"
  T_TOOL -> T_RESULT
  T_RESULT -> T_LLM
  T_DECIDE -> T_FINAL: "否"
}

AGENT: "预请求 Agent 模式" {
  A_USER: "用户提问"
  A_AGENT: "搜索 Agent\n独立 LLM 预设"
  A_DECIDE: "分析对话\n需要搜索吗" {
    shape: diamond
  }
  A_SEARCH: "执行搜索\n多轮可循环"
  A_WRITE: "结果写入世界书条目" {
    style.fill: "#fff3e0"
  }
  A_LLM: "创作 LLM"
  A_FINAL: "LLM 生成最终回复\n世界书条目作为参考资料注入"

  A_USER -> A_AGENT -> A_DECIDE
  A_DECIDE -> A_SEARCH: "是"
  A_SEARCH -> A_WRITE -> A_LLM -> A_FINAL
  A_DECIDE -> A_LLM: "否"
}
```

### 工具模式

搜索功能作为创作 LLM 的可调用工具注册到[函数调用运行时](/zh-CN/operations/architecture/function-call-runtime)中，涵盖网页搜索、网页正文提取、图片搜索与网页图片提取。当 AI 判断需要检索资料或视觉参考时，主动发起工具调用，并将结果送入上下文。

### 预请求 Agent 模式

在创作 LLM 生成回复之前，自动运行一个独立的搜索 Agent。Agent 分析当前对话内容，判断是否需要搜索，并将结果写入世界书条目：

- 通过**请求前运行搜索 Agent** 开关启用
- 可使用独立的提示词预设与 API 连接，与创作模型分开
- 执行工具调用循环，直到返回纯文本且无工具调用为止
- 可回读、更新和删除自己创建的条目，持续修订已有笔记
- 搜索结果自动保存为世界书条目，供创作 LLM 在生成时读取
- 运行过程实时流式显示在共享**运行面板**悬浮窗中，默认开启**运行时自动打开**，亦可在运行面板菜单中切换

![预请求搜索 Agent 在运行面板中的运行](/images/search-tools/run-panel.png)

::: tip 模式的选择
**工具模式**适合模型在对话中自主决定何时搜索的场景，例如用户询问近期新闻。

**预请求 Agent 模式**在 AI 生成前自动执行搜索，使检索过程与主对话分离。
:::

## 设置面板

搜索插件的配置位于**扩展** → **搜索工具**：

![搜索工具设置面板](/images/search-tools/search-tools-settings.png)

顶部开关以**暴露工具给主模型**控制工具模式，以**请求前运行搜索 Agent**控制预请求 Agent 模式，可单独或同时启用。下方可配置搜索引擎、Agent 专用预设与世界书注入参数；点击**显示搜索运行面板**可随时打开共享运行面板。

### 与连接配置、预设及正则的联动

- **API 连接配置**：先在 [API 连接](/zh-CN/core/connections#保存连接配置)中保存连接配置，才能在 **Agent API 预设**中选用；留空时使用主聊天连接。
- **补全预设**：**Agent 预设**默认选择<strong>默认（内置 plugin-only）</strong>以维持工具调用稳定；仅在需要特定主聊天提示词规则时切换为**跟随当前主预设**或点击**从现有预设派生**。
- **正则作用范围**：未勾选**短暂**选项的清洗规则在入库时已直接改写存档，无需额外勾选**插件请求**。仅当规则勾选了**仅格式提示词**以保留存档原文并仅清洗主模型提示词时，在正则编辑器中同时勾选对应消息类型如 **AI输出** 与**插件请求**，使预请求搜索 agent 读取清洗后的上下文，详见[正则规则作用范围](/zh-CN/extensions/regex/scope)。

## 支持的搜索引擎

| 搜索引擎 | 说明 | 配置要求 |
|----------|------|----------|
| **DuckDuckGo** | 默认搜索引擎，无需 API 密钥 | 开箱即用 |
| **SearXNG** | 自托管元搜索引擎 | 需要提供自托管实例 URL |
| **Brave Search** | Brave 提供的搜索 API | 需要 API 密钥 |
| **Tavily** | 面向 LLM 的搜索 API | 需要 API 密钥 |
| **Exa** | 神经 / 语义搜索 API | 需要 API 密钥 |
| **Serper** | 通过 serper.dev 获取 Google 结果 | 需要 API 密钥 |
| **SerpApi** | 通过 SerpApi 获取 Google 结果 | 需要 API 密钥 |
| **Z.AI** | Z.AI 网页搜索 | 需要 API 密钥 |
| **DeepSeek** | DeepSeek 原生网页搜索 | 需要 DeepSeek API 密钥 |

DuckDuckGo、SearXNG、Brave Search、Tavily、Exa 和 SerpApi 支持安全搜索过滤。

## 图片搜索与网页图片提取

DuckDuckGo、SearXNG、Brave Search、Tavily、Serper 与 SerpApi 支持图片搜索，返回原图链接、缩略图、标题、来源页面与尺寸信息。Exa、Z.AI 与 DeepSeek 属于纯文本检索引擎，发起图片搜索时直接报错提示当前引擎不支持图片搜索。

网页图片提取从公开网页解析社交卡片封面与正文图片候选链接，并自动过滤追踪像素与微小装饰图标。

## 世界书条目管理

在预请求 Agent 模式下，搜索结果自动写入世界书条目。可在设置面板中调整**注入位置**、**注入深度**、**注入角色**与**注入顺序**，并通过**管理已保存的搜索条目**查看或清理记录。

## 供其他功能使用

图像生成角色探索 agent、CardApp Studio 与通过内置 `web_search` 自定义工具接入的工作台 **AI 问问**同样支持调用搜索能力，用于联网查阅设定资料与角色参考图。开发者接口见[扩展 API](/zh-CN/development/extension-api/)。

## 结果复用

满足以下全部条件时，系统复用上一次搜索 Agent 的结果：

1. 当前聊天与上次快照为同一聊天
2. 最后一条用户消息与上次快照一致
3. 当前生成类型支持复用，例如重新生成或继续生成

结果复用时，运行面板显示已复用标记。

## 消息操作的影响

聊天内容变化时，插件同步维护已保存的搜索条目：

- **删除消息** —— 被删除消息所在轮次及其后的搜索结果一并清除
- **切换分支** —— 被切换轮次的搜索结果清除
- **编辑消息** —— 已保存的结果保留；编辑某次搜索对应的轮次后，下次生成重新执行搜索

## 配置参考

| 设置项 | 说明 |
|--------|------|
| **暴露工具给主模型** | 开启工具模式，由模型在对话中自主调用搜索 |
| **请求前运行搜索 Agent** | 开启预请求 Agent 模式，生成前自动搜索 |
| **搜索提供方** | 选择使用的搜索引擎 |
| **默认搜索结果上限** | 单次搜索返回的结果条数 |
| **默认网页摘录最大字符数（0=不截断）** | 访问网页时提取的最大文本长度，`0` 为完整提取 |
| **默认安全搜索** | 搜索结果的安全过滤级别 |
| **Agent API 预设** | 预请求 Agent 使用的已保存 API 连接配置，留空时使用主连接 |
| **Agent 预设** | 预请求 Agent 使用的预设，默认选择**默认（内置 plugin-only）**，也可切换为**跟随当前主预设**或用户预设。下拉框下方的**查看内置 plugin-only** 打开只读查看器，**从现有预设派生**打开**工作台 → AI 问问**并预填基于**内置 · plugin-only** 的预设派生请求 |

::: info 相关页面
- [API 连接](/zh-CN/core/connections#保存连接配置) —— 保存供预请求搜索 agent 使用的连接配置
- [正则规则作用范围](/zh-CN/extensions/regex/scope) —— 让状态栏与标签清洗正则同步生效于**插件请求**
- [图像生成与 AI 插图](/zh-CN/extensions/image-generation) —— 结合图片搜索自动探索同人角色设定与参考图
- [AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 在 AI 问问中结合联网搜索与网页阅读
- [CardApp Studio](/zh-CN/advanced/cardapp/studio) —— Studio 中的联网搜索能力
- [运行面板 API](/zh-CN/development/extension-api/run-panel) —— 共享运行面板开发参考
:::
:::