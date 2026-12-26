# Luker 是什么

::: tip Luker 简介
Luker 是基于 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 深度重构的角色扮演聊天平台，完整兼容 SillyTavern 的角色卡、世界书、聊天记录、预设与扩展，并内置记忆图、多 Agent 编排、CardApp 与后端实时架构。
:::

## 核心特性概览

### 工作台

通过快捷键 `Alt+W`、魔杖菜单 → **工作台**或界面入口打开统一工作区，整合快速向导、提示词 token 分解、本地排查建议、记忆图、编排与图像生成视图，以及统一的 **AI 问问**。可在同一界面完成排障、实时页面操作，以及角色卡、世界书、预设、记忆结构、编排配置与生图设置的差异预览编辑和撤销。

→ [工作台](/zh-CN/advanced/workbench/)

### 记忆图

基于知识图谱的角色记忆系统，在回复后将对话中的事件、人物、地点与主线提取为带类型的关联节点。生成回复前通过 **LLM 召回**或 **RAG 召回**检索与当前场景最相关的节点并注入上下文，提取过程支持内置流程与编排器子 agent。

→ [记忆图](/zh-CN/advanced/memory-graph)

### 多 Agent 编排

在创作模型生成正文前调度 agent 团队探索上下文并完成场景规划，支持 **Spec**、**单 Agent**、**Agenda**、**Loop** 与 **Director** 执行模式。运行过程实时流式展示在**运行面板**悬浮窗中，并记录在**工作台 → 编排**中，编排配置支持绑定角色卡并随卡导入导出。

→ [多 Agent 编排](/zh-CN/advanced/orchestrator/)

### 技能

遵循 Anthropic Claude Skills 格式的可复用知识包，供 agent 按需读取。默认 Director 配置附带内置技能，技能可随角色卡或预设分发。

→ [技能](/zh-CN/advanced/skills/)

### CardApp 与 CardApp Studio

角色卡内嵌应用运行时，提供上下文 API 与生命周期管理，配套全屏开发环境 **CardApp Studio**，集成语法高亮编辑器、文件树、实时聊天预览、AI 辅助编码与版本历史。

→ [CardApp 概览](/zh-CN/advanced/cardapp/) · [CardApp Studio](/zh-CN/advanced/cardapp/studio) · [工作台 AI 问问](/zh-CN/advanced/workbench/ai-assistant)

### 角色卡绑定预设与人设

角色卡可内嵌专属聊天补全预设与角色专属人设。绑定项仅在当前角色下生效，并随标准 PNG 与 JSON 角色卡导出和导入往返。

→ [角色卡绑定预设与人设](/zh-CN/core/presets/card-bound) · [人设管理](/zh-CN/core/characters/personas)

### 搜索插件

使用配置的搜索服务为对话提供联网检索能力，可作为创作模型的工具调用，或作为预请求 agent 在生成前自动搜索并写入世界书。

→ [联网搜索](/zh-CN/extensions/search-tools)

### 语音朗读与 NPC 对白归属

支持本地免费、云端与自托管语音服务商及角色语音映射。开启 NPC 对白归属后，后台识别回复中每句引号台词的说话人，使不同 NPC 使用各自声线朗读。

→ [TTS 基础配置与语音映射](/zh-CN/extensions/tts/) · [TTS NPC 对白归属](/zh-CN/extensions/tts/npc-attribution)

### 正则脚本与作用范围

通过全局、角色局部、预设内嵌与插件注册正则，按需改写聊天存档、界面显示、发往主模型的提示词、插件后台请求与插件返回正文。

→ [正则基础教程](/zh-CN/extensions/regex/) · [正则规则作用范围](/zh-CN/extensions/regex/scope) · [插件注册正则](/zh-CN/extensions/regex/provider)

### 聊天合并与拆分

在任意楼层拆分聊天，或将多段聊天合并为一条对话，同时保持分支历史一致。

→ [聊天合并与拆分](/zh-CN/core/chat/merge-split)

### 同步、备份与迁移

支持通过配对局域网设备或加密 S3 存储同步所选聊天、角色卡、世界书与设置，提供按数据类别的 ZIP 备份恢复与一次性局域网迁移；首次启动引导支持导入已有应用设置与扩展配置，便于在新设备上快速恢复环境。

→ [同步总览](/zh-CN/operations/sync/) · [局域网同步](/zh-CN/operations/sync/lan-sync) · [S3 同步](/zh-CN/operations/sync/s3-sync) · [用户设置与界面](/zh-CN/core/settings/user-settings#备份、迁移与存储)

### 独立客户端与更新器

提供面向 macOS、Windows、Linux、Android、iOS 与 HarmonyOS 的独立客户端，内置完整服务端与界面；检测到新版本时通过弹窗更新器引导升级，并识别 Docker 部署以给出对应更新步骤。

→ [桌面端 App](/zh-CN/getting-started/clients/desktop) · [Android App](/zh-CN/getting-started/clients/android) · [iOS](/zh-CN/getting-started/clients/ios) · [HarmonyOS App](/zh-CN/getting-started/clients/harmonyos)

### 诊断、认证与配额

提供**请求检查器**追踪生成、图像生成、向量嵌入与重排请求，提供前后端**日志**查看器与一键调试包导出，并支持 GitHub 与 Discord OAuth 登录及按用户分配存储配额。

→ [请求检查器](/zh-CN/operations/diagnostics/request-inspector) · [日志系统](/zh-CN/operations/diagnostics/logging) · [认证与配额](/zh-CN/getting-started/deployment/auth-and-quota)

## 技术架构亮点

Luker 对前后端核心链路进行了系统性重构：

- **函数调用运行时** —— 统一工具调用运行时，兼容 OpenAI、Claude、Gemini 等原生 tool call 协议，并为缺少原生支持的模型提供纯文本函数调用模式。→ [函数调用运行时](/zh-CN/operations/architecture/function-call-runtime)
- **WebSocket 代理** —— 在浏览器与服务端之间建立多路复用实时通道，承载流式推送与后台任务状态。→ [WebSocket 代理](/zh-CN/operations/architecture/ws-proxy)
- **增量同步** —— 保存变更时仅发送差异增量，配合防抖与冲突检测降低带宽消耗。→ [增量同步](/zh-CN/operations/architecture/incremental-sync)
- **后端实时存储** —— 在服务端执行生成并实时落盘，关闭标签页或切换网络时服务端继续生成并在回到页面后自动重连。→ [后端实时存储](/zh-CN/operations/architecture/backend-storage)
- **统一生成层** —— 将主聊天与插件后台请求汇入统一生成管线，直接复用已保存的连接配置与补全预设。→ [统一生成层](/zh-CN/operations/architecture/generation-layer)
- **预设解耦** —— 将 API 连接字段与采样和提示词参数分离，自由组合不同模型与提示词预设。→ [预设解耦](/zh-CN/operations/architecture/preset-decoupling)
- **性能优化** —— 优化冷启动、长列表渲染、消息媒体懒加载与桌面端和移动端交互流畅度。→ [性能优化](/zh-CN/operations/architecture/performance)

→ [改进总览](/zh-CN/operations/architecture/overview)

## 日常体验增强

- **撤销 Toast** —— 在删除聊天、角色卡、预设、世界书条目、提示词，以及切换提示词或调整提示管理器顺序后弹出撤销提示，便于误操作后立即恢复。
- **角色卡创作辅助** —— 提供[逐楼层变量](/zh-CN/core/macros/variable-op-log)、[状态系统](/zh-CN/core/macros/state-system)、[世界书激活链路追踪](/zh-CN/core/world-info/trace)与[预设关联世界书](/zh-CN/core/presets/world-info)。
- **界面与日常设置** —— 在[用户设置与界面](/zh-CN/core/settings/user-settings)中提供全局设置搜索、当前聊天工具面板、沉浸模式、移动端后台保活与回复通知，以及动态模型列表、提示词与预设分组折叠和[主题系统](/zh-CN/core/settings/themes)。

## SillyTavern 数据兼容性

| 数据类型 | 兼容性 |
|---|---|
| 角色卡（PNG / JSON） | 双向导入导出 |
| 世界书 / Lorebook | 直接使用 |
| 聊天记录 | 直接使用 |
| 聊天补全预设 | 直接使用 |
| 第三方扩展 | 兼容，支持 isomorphic-git 回退 |
| 用户设置 | 直接使用 |

Luker 独有子系统数据保存在独立状态文件中，支持在 SillyTavern 与 Luker 之间双向迁移。迁移前建议备份数据目录。

## 下一步

→ [快速开始](/zh-CN/getting-started/quick-start) · [从 SillyTavern 迁移](/zh-CN/getting-started/migration/from-sillytavern)
