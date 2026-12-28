# API 连接

::: tip API 连接的作用
配置外部或本地大语言模型服务以驱动对话生成，并将连接参数保存为具名的**API连接配置**，供主聊天与各后台插件统一选用。
:::

::: quick

## 第一步：获取 API 密钥或准备本地服务地址 {#quick-prerequisites}

在打开 Luker 配置面板前，先从任意模型服务商获取 API 密钥：

- **OpenAI**：前往 [platform.openai.com/api-keys](https://platform.openai.com/api-keys) 创建密钥
- **Anthropic Claude**：前往 [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) 创建密钥
- **Google Gemini**：前往 [aistudio.google.com/apikey](https://aistudio.google.com/apikey) 创建密钥
- **OpenRouter 多模型聚合**：前往 [openrouter.ai/keys](https://openrouter.ai/keys) 创建密钥
- **自定义接口或本地推理服务**：准备好兼容接口的 Base URL 如 `http://127.0.0.1:11434/v1` 及对应密钥

## 第二步：连接主聊天模型 {#quick-connect}

1. 点击顶部导航栏的**API连接**图标打开连接面板。
2. 将 **API** 类型设为**聊天补全**。
3. 在**聊天补全来源**中选择对应提供商；连接通用 OpenAI 格式的自定义接口或本地服务时选择<strong>自定义（兼容 OpenAI）</strong>。
4. 粘贴 API 密钥。Luker 中包括 OpenAI、Claude、Google AI Studio、OpenRouter 在内的主流官方聊天补全来源均原生支持展开**API 接入点**填写自定义 **Base URL**；直连官方地址时保持留空即可。
5. 点击**连接**，等待状态变为已连接，再从模型下拉列表中选择目标模型。

## 第三步：保存为具名连接配置 {#quick-save-profile}

1. 在**API连接**面板下方找到**API连接配置 → 对话**区域，点击**新建一个API连接配置**。

![在 API 连接面板中新建连接配置](/images/connections/01-save-profile.png)

2. 在弹窗中输入易区分的名称如 `Claude-主力` 或 `OpenRouter-轻量`，点击确认保存。

![输入名称并保存新的连接配置](/images/connections/01b-create-profile-dialog.png)

3. 确认下拉框当前已选中刚保存的配置名称。

## 第四步：为后台插件配置全局默认连接 {#quick-plugin-linkage}

**记忆图**、**多 Agent 编排**、**图像生成与 AI 插图**、**TTS NPC 对白归属**、**联网搜索**与**工作台**的模型下拉框仅列出已保存的**API连接配置**：

![插件连接下拉框中选择已保存的连接配置](/images/connections/02-plugin-select-profile.png)

如需让各后台插件自动共用一套默认轻量模型：
1. 在**API连接**面板中切换到**API连接配置 → 后台辅助**。
2. 将**全局后台辅助模型**设为已保存的轻量配置，将**全局后台功能预设**设为内置 `plugin-only` 预设。

![全局后台辅助模型与功能预设配置](/images/connections/03-background-auxiliary.png)

## 第五步：按需开启断句续写与失败重试 {#quick-reliability}

遇到模型输出半途中断或接口频繁报错时，在**API连接配置 → 对话**下方展开**高级**，配置对应选项后点击**将当前设置保存到此配置**：

- **回复因审查或长度上限被截断**：勾选**回复被截断时自动继续**，并将**最大自动继续次数**设为 `3`。
- **接口不稳定或频繁返回 `429` 限流与 `5xx` 错误**：将**请求重试次数上限**设为 `3`，在**重试状态码白名单**中填入 `429, 500-599`；按需补充<strong>每分钟请求数（0 = 不限制）</strong>与<strong>请求超时（秒，0 = 禁用）</strong>。

## 第六步：验证效果 {#quick-verify}

1. 确认**API连接**顶部状态显示已连接及当前模型名称。
2. 确认已保存的配置名同时出现在**API连接配置**下拉框及任意插件的连接下拉框中。
3. 打开任意角色聊天并发送一句测试消息，确认模型正常返回回复。

:::

::: full

## 支持的 API 类型

### 聊天补全

| 提供商 | 适用模型 |
|---|---|
| **OpenAI / OpenAI Responses** | GPT 系列模型 |
| **Claude** | Anthropic Claude 系列模型 |
| **Google AI Studio / Google Vertex AI** | Gemini 系列模型 |
| **OpenRouter** | 多提供商聚合路由服务 |
| **自定义（兼容 OpenAI）** | 兼容 OpenAI 聊天补全协议的第三方或自建服务 |

### 文本补全

| 提供商 | 用途 |
|---|---|
| **KoboldAI / KoboldCpp** | 本地开源模型推理 |
| **Ollama** | 本地模型管理与推理 |
| **llama.cpp / TabbyAPI** | 本地推理后端 |
| **Text Generation WebUI** | 本地 Web 推理服务 |

商业云端服务使用**聊天补全**模式，本地推理后端通常同时支持两种模式。

## 保存连接配置 {#保存连接配置}

**API连接**面板底部的**API连接配置**用于保存 API 来源、接入点地址、密钥引用、模型与可靠性参数，供主聊天与插件复用。

::: warning 插件仅支持选用已保存的连接配置
**记忆图**、**多 Agent 编排**、**图像生成与 AI 插图**、**TTS NPC 对白归属**、**联网搜索**与**工作台**的模型下拉框仅读取已保存的**API连接配置**。仅在面板中临时填写但未保存的连接配置，无法在插件下拉框中选中。
:::

```d2
direction: right

PROFILES: "已保存连接配置" {
  CHAT: "对话配置" {
    style.fill: "#e0f2f1"
    style.stroke: "#00695c"
    style.bold: true
    style.font-size: 18
  }
  AUX: "后台辅助配置" {
    style.fill: "#e0f2f1"
    style.stroke: "#00695c"
    style.bold: true
    style.font-size: 18
  }
  VEC: "嵌入 / 重排序" {
    style.fill: "#fff8e1"
    style.stroke: "#f57f17"
    style.bold: true
    style.font-size: 18
  }
}

MAIN: "主聊天生成" {
  style.bold: true
  style.font-size: 18
}

PLUGINS: "插件连接下拉框" {
  grid-columns: 2
  MG: "记忆图" { style.font-size: 16 }
  ORCH: "多 Agent 编排" { style.font-size: 16 }
  IMG: "AI 插图" { style.font-size: 16 }
  TTS: "TTS 归属" { style.font-size: 16 }
  SEARCH: "联网搜索" { style.font-size: 16 }
  WB: "工作台" { style.font-size: 16 }
}

PROFILES.CHAT -> MAIN
PROFILES.CHAT -> PLUGINS
PROFILES.AUX -> PLUGINS
PROFILES.VEC -> PLUGINS
```

### 创建与管理对话配置

打开**API连接 → API连接配置 → 对话**：

1. 在上方配置好 API 类型、来源、密钥、接入点地址与模型。
2. 点击**新建一个API连接配置**，输入便于识别的名称并保存。
3. 使用配置下拉框旁的工具栏按钮维护配置：
   - **查看API连接配置详情** —— 查看当前配置保存的完整参数。
   - **将当前设置保存到此配置** —— 用当前面板参数覆盖所选配置。
   - **重命名连接配置** —— 修改配置显示名称。
   - **恢复此配置已保存的设置** —— 放弃未保存修改，重新载入该配置。
   - **删除API连接配置** —— 删除所选配置。

![在 API 连接面板中保存连接配置](/images/connections/01-save-profile.png)

![新建 API 连接配置弹窗，显示接口、模型、密钥摘要与配置名称](/images/connections/01b-create-profile-dialog.png)

保存完成后，该配置即出现在各插件的连接下拉框中：

![在插件下拉框中选用已保存的连接配置](/images/connections/02-plugin-select-profile.png)

### 连接配置分类标签

**API连接配置**按用途划分标签页：

- **对话** —— 保存用于主聊天与插件 LLM 请求的聊天补全与文本补全连接配置。
- **嵌入** —— 保存用于向量存储与记忆图 RAG 召回的向量嵌入模型配置。
- **重排序** —— 保存用于向量检索后对候选结果重新打分的重排模型配置。
- **后台辅助** —— 配置**全局后台辅助模型**与**全局后台功能预设**；当记忆图、多 Agent 编排、联网搜索、TTS 归属、图像生成或工作台留空自身配置槽位时，自动继承此处的模型与预设。

![后台辅助标签页，配置全局后台辅助模型与全局后台功能预设](/images/connections/03-background-auxiliary.png)

## API 密钥与接入点配置

### 获取 API 密钥

- **OpenAI**：前往 [platform.openai.com](https://platform.openai.com) 创建密钥
- **Anthropic**：前往 [console.anthropic.com](https://console.anthropic.com) 创建密钥
- **Google AI Studio**：前往 [aistudio.google.com](https://aistudio.google.com) 获取密钥
- **OpenRouter**：前往 [openrouter.ai](https://openrouter.ai) 获取密钥

API 密钥保存在 Luker 服务端，可通过**管理 API 密钥**进行管理。

### 接入点与网络代理

- **API 接入点 → Base URL** —— OpenAI、Claude、Google AI Studio、OpenRouter 等多数官方聊天补全来源以及<strong>自定义（兼容 OpenAI）</strong>均原生提供该字段。留空时请求官方默认地址；填入自定义兼容接口地址后，使用上方密钥向该地址发起请求。
- **API连接配置 → 高级 → 网络代理** —— 填入代理 URL 后，该配置的聊天补全请求与模型列表拉取均通过此代理发送；留空则使用全局代理。

### 配置高级选项

在**API连接配置 → 对话 → 高级**中，可为单个配置独立设置容错与运行策略，修改后点击**将当前设置保存到此配置**：

- **输出因审查或长度上限被截断** —— 勾选**回复被截断时自动继续**并设置**最大自动继续次数**如 `3`，在模型中途截断时自动衔接续写。
- **接口不稳定、频繁触发 `429` 限流或 `5xx` 报错** —— 设置**请求重试次数上限**如 `3` 与**重试状态码白名单**如 `429, 500-599`；留空时默认重试 `429` 与全部 `5xx`。可配合<strong>每分钟请求数（0 = 不限制）</strong>控制速率上限，并设置<strong>请求超时（秒，0 = 禁用）</strong>避免长时卡死。
- **纯文本函数调用**、重试格式错误的纯文本工具调用与重试次数 —— 为缺少原生工具调用能力的模型启用文本协议工具调用，详见[函数调用运行时](/zh-CN/operations/architecture/function-call-runtime)。

## 动态模型列表与自定义模型

Luker 支持从 OpenAI、Claude、Vertex AI 以及各类 OpenAI 兼容服务实时获取最新可用模型列表，替代静态硬编码列表。

若某服务商返回的列表中缺少目标模型，可在聊天补全区域展开**自定义模型**，按每行一个模型 ID 填入并点击**应用自定义模型**。自定义模型列表随当前连接配置一并保存。

## 提示词缓存

### Claude 提示词缓存

在 Claude、OpenRouter、Electron Hub 与 NanoGPT 配置下，展开**API连接配置 → 高级 → Claude 提示词缓存**：

- **缓存 system prompt** —— 为系统提示词添加缓存标记。
- **使用 1 小时 TTL（代替 5 分钟）** —— 在支持的服务商上申请延长缓存生存时间。
- **在对话历史指定深度缓存（-1 表示禁用）** —— 在指定消息深度放置历史缓存断点。

### OpenRouter Gemini 提示词缓存

在**API连接配置 → 高级 → OpenRouter Gemini 提示词缓存**中启用**缓存稳定的聊天历史**，可为声明支持显式缓存的 OpenRouter Gemini 模型缓存包含系统提示、总结与较早历史对话的前缀。

**不缓存最近几轮**默认为 `2` 个完整回合，当前用户输入始终排除在缓存前缀外。当正则或扩展按深度改写较早消息时，应调大该值。连续的用户消息合并计为一个回合，工具返回结果归入当前回合。

Luker 将单一缓存断点固定在稳定的历史边界并在复用前校验前缀；超过五分钟，或发生消息编辑、切换回复、总结替换、上下文裁剪、系统提示变动或工具变更时，重新选择新边界。短对话可使用**缓存 system prompt**；启用历史缓存时仅发出历史断点，并优先保留扩展提供的显式标记。

上述设置随连接配置保存，也可通过 `/gemini-enable-history-cache` 与 `/gemini-cache-keep-recent-turns` 读写，或在**管理员面板 → 后端 → 配置 → AI 提供商 → Gemini**中调整服务端默认值，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)，亦可在 `config.yaml` 中配置 `gemini.enableHistoryCache` 与 `gemini.cacheKeepRecentTurns`。

在[请求检查器](/zh-CN/operations/diagnostics/request-inspector)中检查发出请求，确认选中历史消息的最后一个文本块包含 `cache_control: { "type": "ephemeral" }`，并跨回合核对 OpenRouter 返回的 `usage.prompt_tokens_details.cached_tokens`。显式缓存的写入与存储按提供商规则计费，详见 [OpenRouter Gemini 缓存文档](https://openrouter.ai/docs/guides/best-practices/prompt-caching#google-gemini)。

## 与预设解耦的关系

Luker 将连接参数与生成参数分离管理：

- **API连接配置**负责 API 类型、地址、密钥、模型、代理与缓存设置。
- **聊天补全预设**负责提示词结构与采样参数。

切换连接配置时提示词预设保持原样，切换预设时当前 API 连接保持原样。详见[预设基础](/zh-CN/core/presets/)与[预设解耦](/zh-CN/operations/architecture/preset-decoupling)。

## 斜杠命令

| 命令 | 说明 |
|---|---|
| `/profile [名称]` | 切换到指定连接配置，或查看当前配置名称 |
| `/profile-list` | 列出全部已保存的对话连接配置 |
| `/profile-create <名称>` | 将当前连接参数保存为新配置 |
| `/profile-update` | 用当前连接参数更新已选中的配置 |

## 相关页面

- [预设基础](/zh-CN/core/presets/)
- [预设解耦](/zh-CN/operations/architecture/preset-decoupling)
- [请求检查器](/zh-CN/operations/diagnostics/request-inspector)
- [函数调用运行时](/zh-CN/operations/architecture/function-call-runtime)

:::
