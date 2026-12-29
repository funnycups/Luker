<a name="readme-top"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-dark.png">
  <img alt="Luker —— 下一代角色扮演聊天平台" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-light.png">
</picture>

<div align="center">

[English](readme.md) | [Deutsch](readme-de_de.md) | **简体中文** | [繁體中文](readme-zh_tw.md) | [日本語](readme-ja_jp.md) | [Русский](readme-ru_ru.md) | [한국어](readme-ko_kr.md)

[![GitHub Stars](https://img.shields.io/github/stars/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/forks)
[![GitHub Issues](https://img.shields.io/github/issues/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/issues)
[![License](https://img.shields.io/github/license/funnycups/Luker.svg?style=flat)](../LICENSE)
[![Docs](https://img.shields.io/badge/docs-luker.cups.moe-orange?style=flat)](https://luker.cups.moe/zh-CN/)
[![Android APK](https://img.shields.io/badge/download-Android%20APK-3ddc84?style=flat&logo=android&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![HarmonyOS HAP](https://img.shields.io/badge/build-HarmonyOS%20HAP-000000?style=flat)](https://luker.cups.moe/zh-CN/getting-started/clients/harmonyos)
[![iOS IPA](https://img.shields.io/badge/download-iOS%20IPA-000000?style=flat&logo=apple&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![Desktop app](https://img.shields.io/badge/download-Windows%2C%20macOS%20%26%20Linux-0078d4?style=flat)](https://luker.cups.moe/zh-CN/getting-started/clients/desktop)

</div>

---

Luker 是一款下一代角色扮演聊天平台。

- **图谱级长程记忆**：自动将剧情沉淀为知识图谱，LLM 与 RAG 召回让长篇伏笔与人物关系始终连贯
- **多 Agent 导演级编排**：从固定流水线到主笔领衔的导演团队，协同侦察、规划、评审并按需加载 Skills
- **AI 原生工作台与 MCP 生态**：内置 AI 问问并开放 CLI 与 MCP 服务直连外部编程 agent，以自然语言排查请求、编辑各类资产，附带行级差异预览与跨刷新无损撤销
- **交互式 CardApp 与多模态体验**：在角色卡中内嵌可交互应用，结合双层模型自动插图、全局角色库外观一致控制与 NPC 多声线语音归属
- **全端原生与灵活部署**：覆盖桌面与移动全平台独立客户端，亦支持通过 npm、Docker 与 Node.js 自托管部署，后台持续生成、跨设备同步，完整兼容 SillyTavern 生态

## Luker 是什么

Luker 是面向大语言模型角色扮演场景打造的综合平台。开箱内置自适应 **Lens** 主题、统一**工作台**与全能 **AI 问问**、基于知识图谱的长期记忆、带可复用技能库与实时运行面板的多智能体编排、**CardApp Studio**、对话式图像生成与自动配图、局域网与加密 S3 同步，以及将完整后端内嵌于本地运行的原生桌面与移动客户端，均无需安装第三方扩展。

Luker 基于 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 深度重构，与其保持**双向 100% 数据兼容**。角色卡、世界书、预设与聊天记录均可在两者之间无损迁移。

## 核心亮点

### 工作台 —— 在一个窗口里配置、排查与管理

按 `Alt+W`、点击顶栏**工作台**按钮或从魔杖菜单进入**工作台**，可在**简易版**的一键开箱方案与健康检查，以及**进阶版**的提示词 token 分解、本地小建议、集中式 **API 与预设**管理、配置快照备份与跨刷新撤销之间自由切换，并嵌入记忆图、编排与图像生成完整工作区。

<img alt="工作台总览：展示提示词 token 分布、本地建议与嵌入工作区" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/01-overview.png" width="720">

→ [工作台文档](https://luker.cups.moe/zh-CN/advanced/workbench/)

### AI 问问 —— 在同一对话中实时排障并修改各类配置

内置于**工作台**，并可从角色卡编辑器、世界书、预设工具栏的 **AI** 按钮或编排悬浮**运行面板**一键直达。**AI 问问**按需读取原始模型请求、前后端日志、免上游请求的提示词模拟与实时页面状态，并以自然语言直接编辑角色卡、世界书、对话补全预设、正则脚本、记忆图、多 agent 编排与 Skill，每次写入均附带可展开的行级差异卡片与跨刷新三路无损**撤销**。

![AI 问问演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ai-assistant-demo.gif)

→ [AI 问问文档](https://luker.cups.moe/zh-CN/advanced/workbench/ai-assistant)

### CLI 与 MCP —— 将外部 AI agent 接入运行中的服务器

独立轻量包 `@funnycups/luker-cli` 不含服务端依赖，支持通过 `npm i -g @funnycups/luker-cli` 全局安装或直接执行 `npx -y @funnycups/luker-cli`；`luker-cli` 与内置 stdio MCP 服务 `luker-cli mcp` 直接连接运行中的 Luker 服务器，与内置 AI 问问共用服务端虚拟文件系统、浏览器页面桥接与三路撤销事务能力。Claude Code、Codex、OpenCode 等外部 AI agent harness 与任意 MCP 客户端均以当前账户权限直接读写角色卡、世界书、预设、记忆图与聊天状态，执行服务端沙箱检索与双向文件同步，排查请求日志与性能指标。

本地单用户模式自动完成回环 CSRF 握手；远程与多用户部署支持标准 RFC 8628 浏览器设备授权，`luker-cli auth login` 与第三方客户端均经由浏览器确认页一键批准并签发独立生命周期的个人访问令牌，同时支持在账户设置中手动管理；服务端日志与后端性能诊断严格限制为管理员专属。执行 `luker-cli skill install` 或 `npx skills add funnycups/Luker` 安装 harness 技能，执行 `luker-cli mcp print-config` 输出客户端 `mcpServers` 配置片段。

→ [CLI 与 MCP 文档](https://luker.cups.moe/zh-CN/advanced/workbench/cli-and-mcp)

### 记忆图 —— 让角色真的记得住

基于知识图谱的长期记忆。聊天内容提取为带类型的关联节点，覆盖角色、地点、事件与剧情线。回复前，通过 LLM 召回或 RAG 召回在图上游走并注入最相关的记忆——主角返回先前到访的地点时，长期未登场的早期角色与细节会被准确回忆起来。

![记忆图演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/memory-graph-demo.gif)

→ [记忆图文档](https://luker.cups.moe/zh-CN/advanced/memory-graph)

### 多 Agent 编排 —— 从固定流水线到主笔领衔的导演团队

可自由配置的 agent 团队先行探索上下文并协作规划：侦察 agent 查阅世界书与剧情线索，规划 agent 梳理场景走向，审校 agent 把关口吻与连贯性。运行进度实时流式展示在悬浮**运行面板**中，完整运行轨迹记录在**工作台 → 编排**中。支持 **Spec**、**单 Agent**、**Agenda**、**Loop** 与 **Director** 执行模式。

![多智能体编排演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/orchestrator-demo.gif)

→ [多智能体编排文档](https://luker.cups.moe/zh-CN/advanced/orchestrator/)

### 技能 —— 按需读取的可复用知识包

agent 按需读取的可复用知识包，用于沉淀写作规则、口吻约定与反八股清单，格式兼容 Anthropic Claude Skills。编排器默认 Director 配置与工作台 AI 问问均自带内置技能，技能还可随角色卡或预设分发。

<img alt="技能管理器：已安装与内置技能" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/skills/manager-installed-tab.png" width="720">

→ [技能文档](https://luker.cups.moe/zh-CN/advanced/skills/)

### CardApp Studio —— 构建交互式角色卡

日常角色卡与世界书编辑直接在**工作台 → AI 问问**完成；构建内嵌于角色卡的交互式 **CardApp** 时，打开全屏 **CardApp Studio**，集成 CodeMirror 6 代码编辑器、AI 对话面板、文件树、实时预览、提交历史与逐条 diff 审批。

![CardApp Studio 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/cardapp-studio-demo.gif)

→ [CardApp 概览](https://luker.cups.moe/zh-CN/advanced/cardapp/) · [CardApp Studio](https://luker.cups.moe/zh-CN/advanced/cardapp/studio)

### 图像生成与画室 —— 对话式生图与正文自动配图

在角色扮演中自动生成场景插图，或在**工作台 → 图像生成**画室中以参考图和多轮对话自由创作，并借助全局共享**角色库**保持角色外观在不同场景下的一致性。

<img alt="工作台内的图像生成画室" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/image-generation/03-workbench-studio-gallery.png" width="720">

→ [图像生成文档](https://luker.cups.moe/zh-CN/extensions/image-generation)

### Lens 主题与阅读排版 —— 专为长篇阅读打磨

默认内置 **Lens** 主题，提供 Night、Mist、Ink、Paper 与 Auto 配色方案，配合按角色自定义的阅读排版、实时预览以及跨设备同步的本地与在线字体库。

<img alt="Lens 主题与阅读排版设置" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/themes/01-theme-picker.png" width="720">

→ [主题文档](https://luker.cups.moe/zh-CN/core/settings/themes)

### 原生 Android 应用 —— 把整个平台装进手机

Luker 后端**内嵌于** Android 应用运行。安装 APK 并打开，即可在单台设备上获得完整的服务端与界面——无需 Termux、无需手动安装 Node、无需端口转发。首次启动界面支持导入备份 ZIP。

![Android APK 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/android-apk-demo.gif)

→ [Android 应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/android)

### 原生 HarmonyOS 应用 —— 把整个平台装进设备

Luker 后端同样**内嵌于** HarmonyOS 应用运行。使用 DevEco Studio 从源码构建 HAP，以华为开发者账号签名并安装，即可在单台设备上运行完整的服务端与界面。

![HarmonyOS 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/harmonyos-demo.gif)

→ [HarmonyOS 应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/harmonyos)

### 原生 iOS 应用 —— 把整个平台装进 iPhone 与 iPad

Luker 后端同样**内嵌于** iOS 应用运行。下载未签名 IPA，通过 AltStore 或 SideStore 使用个人 Apple ID 签名，即可在单台设备上运行完整的服务端与界面。

![iOS 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ios-demo.gif)

→ [iOS 应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/ios)

### 原生桌面应用 —— Windows、macOS、Linux

Luker 后端同样**内嵌于**打包好的桌面应用运行。从 Releases 下载对应平台的安装包或压缩包并打开，即可在原生窗口中运行完整的服务端与界面。

![原生桌面应用演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/desktop-app-demo.gif)

→ [桌面端应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/desktop)

### 搜索插件 —— 角色也能联网搜索

为写作模型提供 DuckDuckGo、SearXNG、Brave 等实时联网搜索工具，或作为预请求 agent 在生成前自动检索并将结果写入世界书。

→ [搜索插件文档](https://luker.cups.moe/zh-CN/extensions/search-tools)

### 局域网与 S3 同步

配对同一局域网内的两台 Luker 实例，或通过加密 S3 兼容对象存储同步所选聊天记录、角色卡、世界书与设置，让桌面端与移动端保持一致。

→ [同步总览](https://luker.cups.moe/zh-CN/operations/sync/) · [局域网同步](https://luker.cups.moe/zh-CN/operations/sync/lan-sync) · [S3 同步](https://luker.cups.moe/zh-CN/operations/sync/s3-sync)

### 聊天合并与拆分

在任意楼层拆分长聊天，或将多段聊天合并为一条对话，分支历史保持一致。

<img alt="聊天合并与拆分" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/chat-merge-split/07-split-dialog-three-segments.png" width="720">

→ [聊天合并与拆分](https://luker.cups.moe/zh-CN/core/chat/merge-split)

### TTS NPC 对白归属

开启 TTS 后，回复中的引号台词均可以说话者各自的声线朗读。后台识别每句台词的说话人，自动将新发现的 NPC 加入语音映射；提前添加的名称从首次播放起即可识别。

<img alt="消息中台词旁的播放按钮" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/tts-npc-attribution/03-inline-buttons-zoom.png" width="678">

→ [TTS NPC 对白归属](https://luker.cups.moe/zh-CN/extensions/tts/npc-attribution)

### 换模型不必重配提示词

SillyTavern 中 API 连接与聊天补全预设联动，切换模型会连带变更提示词配置。Luker 将两者解耦：切换模型保持提示词配置不变，切换预设不改动 API 凭据。

→ [预设解耦](https://luker.cups.moe/zh-CN/operations/architecture/preset-decoupling)

### 关掉标签页，回复照样在写

生成任务在后端执行，通过 WebSocket 流式推送给界面。刷新标签页、合上笔记本或切换网络时，后端持续完成生成并在回到页面后自动重连。

→ [后端实时存储](https://luker.cups.moe/zh-CN/operations/architecture/backend-storage)

---

此外还提供预设与提示词分组、角色卡绑定预设与人设、撤销 Toast、世界书激活链路追踪、请求检查器与提供商实时模型列表等实用能力。详见[文档](https://luker.cups.moe/zh-CN/)。

## 界面截图

<table>
  <tr>
    <td width="50%"><img alt="工作台 AI 问问：行级差异与撤销" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/02-ai-assistant.png"></td>
    <td width="50%"><img alt="记忆图检查器" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/memory-graph/memory-graph-view.png"></td>
  </tr>
  <tr>
    <td width="50%"><img alt="多智能体编排运行轨迹" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/orchestrator/orch-runtime-trace.png"></td>
    <td width="50%"><img alt="CardApp Studio 工作台" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/cardapp-studio/studio-overview.png"></td>
  </tr>
</table>

## 开始使用

- **桌面（Node.js）** —— `git clone https://github.com/funnycups/Luker.git && cd Luker && npm install && node server.js`，需要 Node.js 24 或更新版本。→ [快速开始](https://luker.cups.moe/zh-CN/getting-started/quick-start)
- **桌面端应用** —— 从 [Releases](https://github.com/funnycups/Luker/releases) 页面下载对应平台的安装包或压缩包并安装。→ [桌面端应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/desktop)
- **Android APK** —— 从 [Releases](https://github.com/funnycups/Luker/releases) 页面下载最新签名 APK 并安装。→ [Android 应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/android)
- **iOS IPA** —— 从 [Releases](https://github.com/funnycups/Luker/releases) 页面下载未签名 IPA，使用 AltStore 或 SideStore 签名安装。→ [iOS 应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/ios)
- **HarmonyOS HAP** —— 从源码构建未签名 HAP，使用华为开发者账号签名后安装。→ [HarmonyOS 应用指南](https://luker.cups.moe/zh-CN/getting-started/clients/harmonyos)
- **Docker** —— 使用仓库根目录的 compose 文件执行 `docker compose up`。→ [快速开始](https://luker.cups.moe/zh-CN/getting-started/quick-start)

## 从 SillyTavern 迁移过来？

Luker 与 SillyTavern 保持双向 100% 数据兼容。将 `data/` 目录完整复制过来即可迁移角色卡、世界书、预设、聊天记录、人设与设置；全局第三方扩展位于 `public/scripts/extensions/third-party/`，需单独复制。Luker 独有数据保存在独立状态文件中，SillyTavern 会自动忽略。**迁移前请务必先做备份。**

→ [迁移指南](https://luker.cups.moe/zh-CN/getting-started/migration/from-sillytavern)

## 社区与反馈

- Bug 反馈与功能请求：[GitHub Issues](https://github.com/funnycups/Luker/issues)
- 提交 Issue 前请先查阅文档：[luker.cups.moe](https://luker.cups.moe/zh-CN/)

## 参与贡献

欢迎 PR。请先阅读 [CONTRIBUTING.md](../CONTRIBUTING.md)；提交 Issue 前请先检索是否已有相同问题。

## 许可与鸣谢

以 **AGPL-3.0** 开源。本程序按现状分发，不附带任何担保；详见 [GNU Affero 通用公共许可证](../LICENSE)。

- 构建于 **SillyTavern** —— 由 Cohee、RossAscends、Wolfsblvt 以及 300 多位贡献者共同打造：<https://github.com/SillyTavern/SillyTavern>
- [TavernAI](https://github.com/TavernAI/TavernAI-v1) 1.2.8 by Humi（MIT 许可）
- 部分代码源自 CncAnon 的 TavernAITurbo mod，已获授权
- Visual Novel 模式灵感来自 [PepperTaco](https://github.com/peppertaco/Tavern/)
- Noto Sans 字体 by Google（OFL 许可）
- Lexer / Parser 使用 [Chevrotain](https://github.com/chevrotain/chevrotain)（Apache-2.0）
- 图标主题 [Font Awesome](https://fontawesome.com)（图标 CC BY 4.0、字体 SIL OFL 1.1、代码 MIT）
- 默认角色内容 by @OtisAlejandro（Seraphina）和 @kallmeflocc
- Docker 指南 by [@mrguymiah](https://github.com/mrguymiah) 与 [@Bronya-Rand](https://github.com/Bronya-Rand)
- kokoro-js 库 by [@hexgrad](https://github.com/hexgrad)（Apache-2.0）

## 主要贡献者

[![Contributors](https://contrib.rocks/image?repo=funnycups/Luker)](https://github.com/funnycups/Luker/graphs/contributors)
