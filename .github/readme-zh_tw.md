<a name="readme-top"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-dark.png">
  <img alt="Luker —— 下一代角色扮演聊天平台" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-light.png">
</picture>

<div align="center">

[English](readme.md) | [Deutsch](readme-de_de.md) | [简体中文](readme-zh_cn.md) | **繁體中文** | [日本語](readme-ja_jp.md) | [Русский](readme-ru_ru.md) | [한국어](readme-ko_kr.md)

[![GitHub Stars](https://img.shields.io/github/stars/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/forks)
[![GitHub Issues](https://img.shields.io/github/issues/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/issues)
[![License](https://img.shields.io/github/license/funnycups/Luker.svg?style=flat)](../LICENSE)
[![Docs](https://img.shields.io/badge/docs-luker.cups.moe-orange?style=flat)](https://luker.cups.moe/zh-TW/)
[![Android APK](https://img.shields.io/badge/download-Android%20APK-3ddc84?style=flat&logo=android&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![HarmonyOS HAP](https://img.shields.io/badge/build-HarmonyOS%20HAP-000000?style=flat)](https://luker.cups.moe/zh-TW/getting-started/clients/harmonyos)
[![iOS IPA](https://img.shields.io/badge/download-iOS%20IPA-000000?style=flat&logo=apple&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![Desktop app](https://img.shields.io/badge/download-Windows%2C%20macOS%20%26%20Linux-0078d4?style=flat)](https://luker.cups.moe/zh-TW/getting-started/clients/desktop)

</div>

---

Luker 是一款下一代角色扮演聊天平台。

- **圖譜級長程記憶**：自動將劇情沉澱為知識圖譜，LLM 與 RAG 召回讓長篇伏筆與人物關係始終連貫
- **多 Agent 導演級編排**：從固定流水線到主筆領銜的導演團隊，協同偵察、規劃、評審並按需載入 Skills
- **AI 原生工作台與 MCP 生態**：內建 AI 問問並開放 CLI 與 MCP 服務直連外部程式設計 agent，以自然語言排查請求、編輯各類資產，附帶行級差異預覽與跨重新整理無損復原
- **互動式 CardApp 與多模態體驗**：在角色卡中內嵌可互動應用，結合雙層模型自動插圖、全域角色庫外觀一致控制與 NPC 多聲線語音歸屬
- **全端原生與靈活部署**：涵蓋桌面與行動全平台獨立用戶端，亦支援透過 npm、Docker 與 Node.js 自託管部署，後台持續生成、跨裝置同步，完整相容 SillyTavern 生態

## Luker 是什麼

Luker 是面向大型語言模型角色扮演場景打造的綜合平台。開箱內建自適應 **Lens** 主題、統一**工作台**與全能 **AI 問問**、基於知識圖譜的長期記憶、帶可重用技能庫與即時執行面板的多 Agent 編排、**CardApp Studio**、對話式圖像生成與自動配圖、區域網路與加密 S3 同步，以及將完整後端內嵌於本機執行的原生桌面與行動客戶端，均無需安裝第三方擴充。

Luker 基於 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 深度重構，與其保持**雙向 100% 資料相容**。角色卡、世界書、預設與聊天記錄均可在兩者之間無損遷移。

## 核心亮點

### 工作台 —— 在同一個視窗裡配置、排查與管理

按 `Alt+W`、點擊頂欄**工作台**按鈕或從魔杖選單進入**工作台**，可在**簡易版**的一鍵開箱方案與健康檢查，以及**進階版**的提示詞 token 分解、本機小建議、集中式 **API 與預設**管理、配置快照備份與跨重新整理復原之間自由切換，並嵌入記憶圖、編排與圖像生成完整工作區。

<img alt="工作台總覽：展示提示詞 token 分布、本機建議與嵌入工作區" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/01-overview.png" width="720">

→ [工作台文件](https://luker.cups.moe/zh-TW/advanced/workbench/)

### AI 問問 —— 在同一對話中即時排障並修改各類配置

內建於**工作台**，並可從角色卡編輯器、世界書、預設工具列的 **AI** 按鈕或編排懸浮**執行面板**一鍵直達。**AI 問問**按需讀取原始模型請求、前後端日誌、免上游請求的提示詞模擬與即時頁面狀態，並以自然語言直接編輯角色卡、世界書、對話補全預設、正則指令碼、記憶圖、多 agent 編排與 Skill，每次寫入均附帶可展開的行級差異卡片與跨重新整理三路無損**復原**。

![AI 問問演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ai-assistant-demo.gif)

→ [AI 問問文件](https://luker.cups.moe/zh-TW/advanced/workbench/ai-assistant)

### CLI 與 MCP —— 將外部 AI agent 接入執行中的伺服器

獨立輕量套件 `@funnycups/luker-cli` 不含伺服器端依賴，支援透過 `npm i -g @funnycups/luker-cli` 全域安裝或直接執行 `npx -y @funnycups/luker-cli`；`luker-cli` 與內建 stdio MCP 服務 `luker-cli mcp` 直接連接執行中的 Luker 伺服器，與內建 AI 問問共用伺服器端虛擬檔案系統、瀏覽器頁面橋接與三路復原事務能力。Claude Code、Codex、OpenCode 等外部 AI agent harness 與任意 MCP 客戶端均以目前帳戶權限直接讀寫角色卡、世界書、預設、記憶圖與聊天狀態，執行伺服器端沙箱檢索與雙向檔案同步，排查請求日誌與效能指標。

本機單使用者模式自動完成迴環 CSRF 交握；遠端與多使用者部署支援標準 RFC 8628 瀏覽器裝置授權，`luker-cli auth login` 與第三方客戶端均經由瀏覽器確認頁一鍵核准並簽發獨立生命週期的個人存取權杖，同時支援在帳戶設定中手動管理；伺服器端日誌與後端效能診斷嚴格限制為管理員專屬。執行 `luker-cli skill install` 或 `npx skills add funnycups/Luker` 安裝 harness 技能，執行 `luker-cli mcp print-config` 輸出客戶端 `mcpServers` 配置片段。

→ [CLI 與 MCP 文件](https://luker.cups.moe/zh-TW/advanced/workbench/cli-and-mcp)

### 記憶圖 —— 讓角色真的記得住

基於知識圖譜的長期記憶。聊天內容提取為帶類型的關聯節點，涵蓋角色、地點、事件與劇情線。回覆前，透過 LLM 召回或 RAG 召回在圖上游走並注入最相關的記憶——主角返回先前到訪的地點時，長期未登場的早期角色與細節會被準確回憶起來。

![記憶圖演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/memory-graph-demo.gif)

→ [記憶圖文件](https://luker.cups.moe/zh-TW/advanced/memory-graph)

### 多 Agent 編排 —— 從固定流水線到主筆領銜的導演團隊

可自由配置的 agent 團隊先行探索上下文並協作規劃：偵察 agent 查閱世界書與劇情線索，規劃 agent 梳理場景走向，審校 agent 把關口吻與連貫性。執行進度即時串流展示在懸浮**執行面板**中，完整執行軌跡記錄在**工作台 → 編排**中。支援 **Spec**、**單 Agent**、**Agenda**、**Loop** 與 **Director** 執行模式。

![多 Agent 編排演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/orchestrator-demo.gif)

→ [多 Agent 編排文件](https://luker.cups.moe/zh-TW/advanced/orchestrator/)

### 技能 —— 按需讀取的可重用知識包

agent 按需讀取的可重用知識包，用於沉澱寫作規則、口吻約定與反八股清單，格式相容 Anthropic Claude Skills。編排器預設 Director 配置與工作台 AI 問問均自帶內建技能，技能還可隨角色卡或預設分發。

<img alt="技能管理器：已安裝與內建技能" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/skills/manager-installed-tab.png" width="720">

→ [技能文件](https://luker.cups.moe/zh-TW/advanced/skills/)

### CardApp Studio —— 構建互動式角色卡

日常角色卡與世界書編輯直接在**工作台 → AI 問問**完成；構建內嵌於角色卡的互動式 **CardApp** 時，開啟全螢幕 **CardApp Studio**，整合 CodeMirror 6 程式碼編輯器、AI 對話面板、檔案樹、即時預覽、提交歷史與逐條 diff 審批。

![CardApp Studio 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/cardapp-studio-demo.gif)

→ [CardApp 概覽](https://luker.cups.moe/zh-TW/advanced/cardapp/) · [CardApp Studio](https://luker.cups.moe/zh-TW/advanced/cardapp/studio)

### 圖像生成與畫室 —— 對話式生圖與正文自動配圖

在角色扮演中自動生成場景插圖，或在**工作台 → 圖像生成**畫室中以參考圖和多輪對話自由創作，並藉助全域共享**角色庫**保持角色外觀在不同場景下的一致性。

<img alt="工作台內的圖像生成畫室" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/image-generation/03-workbench-studio-gallery.png" width="720">

→ [圖像生成文件](https://luker.cups.moe/zh-TW/extensions/image-generation)

### Lens 主題與閱讀排版 —— 專為長篇閱讀打磨

預設內建 **Lens** 主題，提供 Night、Mist、Ink、Paper 與 Auto 配色方案，配合按角色自訂的閱讀排版、即時預覽以及跨裝置同步的本機與線上字體庫。

<img alt="Lens 主題與閱讀排版設定" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/themes/01-theme-picker.png" width="720">

→ [主題文件](https://luker.cups.moe/zh-TW/core/settings/themes)

### 原生 Android 應用 —— 把整個平台裝進手機

Luker 後端**內嵌於** Android 應用執行。安裝 APK 並打開，即可在單台裝置上獲得完整的伺服器端與介面——無需 Termux、無需手動安裝 Node、無需連接埠轉送。首次啟動畫面支援匯入備份 ZIP。

![Android APK 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/android-apk-demo.gif)

→ [Android 應用指南](https://luker.cups.moe/zh-TW/getting-started/clients/android)

### 原生 HarmonyOS 應用 —— 把整個平台裝進裝置

Luker 後端同樣**內嵌於** HarmonyOS 應用執行。使用 DevEco Studio 從原始碼建置 HAP，以華為開發者帳號簽名並安裝，即可在單台裝置上執行完整的伺服器端與介面。

![HarmonyOS 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/harmonyos-demo.gif)

→ [HarmonyOS 應用指南](https://luker.cups.moe/zh-TW/getting-started/clients/harmonyos)

### 原生 iOS 應用程式 —— 把整個平台裝進 iPhone 與 iPad

Luker 後端同樣**內嵌於** iOS 應用程式執行。下載未簽名 IPA，透過 AltStore 或 SideStore 使用個人 Apple ID 簽名，即可在單台裝置上執行完整的伺服器端與介面。

![iOS 演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ios-demo.gif)

→ [iOS 應用程式指南](https://luker.cups.moe/zh-TW/getting-started/clients/ios)

### 原生桌面應用 —— Windows、macOS、Linux

Luker 後端同樣**內嵌於**打包好的桌面應用執行。從 Releases 下載對應平台的安裝包或壓縮包並開啟，即可在原生視窗中執行完整的伺服器端與介面。

![原生桌面應用演示](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/desktop-app-demo.gif)

→ [桌面版應用指南](https://luker.cups.moe/zh-TW/getting-started/clients/desktop)

### 搜尋外掛 —— 角色也能聯網搜尋

為創作模型提供 DuckDuckGo、SearXNG、Brave 等即時聯網搜尋工具，或作為預請求 agent 在生成前自動檢索並將結果寫入世界書。

→ [搜尋外掛文件](https://luker.cups.moe/zh-TW/extensions/search-tools)

### 區域網路與 S3 同步

配對同一區域網路內的兩台 Luker 實例，或透過加密 S3 相容物件儲存同步所選聊天記錄、角色卡、世界書與設定，讓桌面端與行動端保持一致。

→ [同步總覽](https://luker.cups.moe/zh-TW/operations/sync/) · [區域網路同步](https://luker.cups.moe/zh-TW/operations/sync/lan-sync) · [S3 同步](https://luker.cups.moe/zh-TW/operations/sync/s3-sync)

### 聊天合併與拆分

在任意樓層拆分長聊天，或將多段聊天合併為一條對話，分支歷史保持一致。

<img alt="聊天合併與拆分" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/chat-merge-split/07-split-dialog-three-segments.png" width="720">

→ [聊天合併與拆分](https://luker.cups.moe/zh-TW/core/chat/merge-split)

### TTS NPC 對白歸屬

開啟 TTS 後，回覆中的引號台詞均可以說話者各自的聲線朗讀。後台辨識每句台詞的說話人，自動將新發現的 NPC 加入語音映射；提前新增的名稱從首次播放起即可辨識。

<img alt="訊息中台詞旁的播放按鈕" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/tts-npc-attribution/03-inline-buttons-zoom.png" width="678">

→ [TTS NPC 對白歸屬](https://luker.cups.moe/zh-TW/extensions/tts/npc-attribution)

### 換模型不必重配提示詞

SillyTavern 中 API 連線與聊天補全預設聯動，切換模型會連帶變更提示詞配置。Luker 將兩者解耦：切換模型保持提示詞配置不變，切換預設不改動 API 憑證。

→ [預設解耦](https://luker.cups.moe/zh-TW/operations/architecture/preset-decoupling)

### 關掉分頁，回覆照樣在寫

生成任務在後端執行，透過 WebSocket 串流推送給介面。重新整理分頁、蓋上筆電或切換網路時，後端持續完成生成並在回到頁面後自動重連。

→ [後端即時儲存](https://luker.cups.moe/zh-TW/operations/architecture/backend-storage)

---

此外還提供預設與提示詞分組、角色卡綁定預設與人設、復原 Toast、世界書啟動鏈路追蹤、請求檢查器與提供商即時模型列表等實用能力。詳見[文件](https://luker.cups.moe/zh-TW/)。

## 介面截圖

<table>
  <tr>
    <td width="50%"><img alt="工作台 AI 問問：行級差異與復原" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/02-ai-assistant.png"></td>
    <td width="50%"><img alt="記憶圖檢查器" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/memory-graph/memory-graph-view.png"></td>
  </tr>
  <tr>
    <td width="50%"><img alt="多 Agent 編排執行軌跡" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/orchestrator/orch-runtime-trace.png"></td>
    <td width="50%"><img alt="CardApp Studio 工作台" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/cardapp-studio/studio-overview.png"></td>
  </tr>
</table>

## 開始使用

- **桌面（Node.js）** —— `git clone https://github.com/funnycups/Luker.git && cd Luker && npm install && node server.js`，需要 Node.js 24 或更新版本。→ [快速開始](https://luker.cups.moe/zh-TW/getting-started/quick-start)
- **桌面版應用** —— 從 [Releases](https://github.com/funnycups/Luker/releases) 頁面下載對應平台的安裝包或壓縮包並安裝。→ [桌面版應用指南](https://luker.cups.moe/zh-TW/getting-started/clients/desktop)
- **Android APK** —— 從 [Releases](https://github.com/funnycups/Luker/releases) 頁面下載最新簽名 APK 並安裝。→ [Android 應用指南](https://luker.cups.moe/zh-TW/getting-started/clients/android)
- **iOS IPA** —— 從 [Releases](https://github.com/funnycups/Luker/releases) 頁面下載未簽名 IPA，使用 AltStore 或 SideStore 簽名安裝。→ [iOS 應用程式指南](https://luker.cups.moe/zh-TW/getting-started/clients/ios)
- **HarmonyOS HAP** —— 從原始碼建置未簽名 HAP，使用華為開發者帳號簽名後安裝。→ [HarmonyOS 應用指南](https://luker.cups.moe/zh-TW/getting-started/clients/harmonyos)
- **Docker** —— 使用倉庫根目錄的 compose 檔案執行 `docker compose up`。→ [快速開始](https://luker.cups.moe/zh-TW/getting-started/quick-start)

## 從 SillyTavern 遷移過來？

Luker 與 SillyTavern 保持雙向 100% 資料相容。將 `data/` 目錄完整複製過來即可遷移角色卡、世界書、預設、聊天記錄、人設與設定；全域第三方擴充位於 `public/scripts/extensions/third-party/`，需另外複製。Luker 獨有資料儲存在獨立狀態檔案中，SillyTavern 會自動忽略。**遷移前請務必先做備份。**

→ [遷移指南](https://luker.cups.moe/zh-TW/getting-started/migration/from-sillytavern)

## 社群與回饋

- Bug 回報與功能請求：[GitHub Issues](https://github.com/funnycups/Luker/issues)
- 提交 Issue 前請先查閱文件：[luker.cups.moe](https://luker.cups.moe/zh-TW/)

## 參與貢獻

歡迎 PR。請先閱讀 [CONTRIBUTING.md](../CONTRIBUTING.md)；提交 Issue 前請先檢索是否已有相同問題。

## 授權與鳴謝

以 **AGPL-3.0** 開源。本程式按現狀分發，不附帶任何擔保；詳見 [GNU Affero 通用公共許可證](../LICENSE)。

- 建構於 **SillyTavern** —— 由 Cohee、RossAscends、Wolfsblvt 以及 300 多位貢獻者共同打造：<https://github.com/SillyTavern/SillyTavern>
- [TavernAI](https://github.com/TavernAI/TavernAI-v1) 1.2.8 by Humi（MIT 許可）
- 部分程式碼源自 CncAnon 的 TavernAITurbo mod，已獲授權
- Visual Novel 模式靈感來自 [PepperTaco](https://github.com/peppertaco/Tavern/)
- Noto Sans 字體 by Google（OFL 許可）
- Lexer / Parser 使用 [Chevrotain](https://github.com/chevrotain/chevrotain)（Apache-2.0）
- 圖示主題 [Font Awesome](https://fontawesome.com)（圖示 CC BY 4.0、字體 SIL OFL 1.1、程式碼 MIT）
- 預設角色內容 by @OtisAlejandro（Seraphina）和 @kallmeflocc
- Docker 指南 by [@mrguymiah](https://github.com/mrguymiah) 與 [@Bronya-Rand](https://github.com/Bronya-Rand)
- kokoro-js 函式庫 by [@hexgrad](https://github.com/hexgrad)（Apache-2.0）

## 主要貢獻者

[![Contributors](https://contrib.rocks/image?repo=funnycups/Luker)](https://github.com/funnycups/Luker/graphs/contributors)
