# 從零寫一個 CardApp

::: tip 實戰教學的作用
透過完整範例角色卡示範如何在 CardApp Studio 中以自然語言描述需求、審批 AI 提案，並從空白角色卡做出可隨劇情連動的 CardApp 面板。
:::

::: quick
## 步驟 1：先設定 Studio AI 連線 {#quick-prereq}

1. 開啟頂列**API 連線**，連通支援工具呼叫的聊天補全模型如 Claude 或 GPT-5，點擊**連線設定檔**工具列新建按鈕，填寫設定名並點擊**儲存**，詳見[儲存連線設定](/zh-TW/core/connections#儲存連線設定)。
2. 按下 `Alt+W` 開啟**工作台** → **API 與預設** → **CardApp Studio**或**擴充功能** → **CardApp**，選定已儲存的連線設定並將生成預設保持為**預設（內建 plugin-only）**。

## 步驟 2：任選範例依步驟完成 {#quick-pick}

### 入門範例：異世界生存日誌 {#quick-isekai}

從空白角色卡製作帶有天數、體力、飽食度與心情頂部狀態列、專屬世界書與可選場景插畫的西式低魔生存卡：

- 立即開始：[實戰：異世界生存日誌](/zh-TW/advanced/cardapp/walkthrough/isekai)

![成品截圖](/images/walkthrough/isekai/step-08-end-to-end.png)

### 多子系統連動範例：維多利亞案宗 {#quick-victorian}

從空白角色卡一次性接入自訂記憶圖案件節點、Loop 多 Agent 編排、專屬世界書與隨案情更新的「當前案宗」面板：

- 立即開始：[用 Studio 製作一張接入記憶圖與多 Agent 編排的角色卡](/zh-TW/advanced/cardapp/walkthrough/victorian)

![CardApp 面板第二輪後：嫌疑人、線索、取證地點逐條顯示](/images/walkthrough/victorian/step-06b-cardapp-turn2.png)

## 步驟 3：驗證成品 {#quick-verify}

依任一範例完成審批寫入並傳送對話，聊天介面中呈現隨劇情即時更新的 CardApp 面板。
:::

::: full
## 範例選擇

[CardApp Studio](/zh-TW/advanced/cardapp/studio) 依據自然語言需求構建完整角色卡：說明目標效果，Studio 逐項提交改動，確認後寫入。以下範例均產出一張可直接對話且隨劇情自動更新面板的角色卡。

| 範例 | 題材 | 構建內容 | 適用場景 |
| --- | --- | --- | --- |
| [異世界生存日誌](/zh-TW/advanced/cardapp/walkthrough/isekai) | 西式低魔異世界生存 RP | 記錄日期、體力、飢餓與心情的頂部狀態列、專屬世界書與可選場景插畫 | 快速搭建可執行的 CardApp |
| [維多利亞案宗](/zh-TW/advanced/cardapp/walkthrough/victorian) | 1888 倫敦偵探卡 | 記憶圖節點類型、多 Agent 編排、角色卡專用世界書與案件狀態驅動面板 | 實踐記憶圖與編排器的協同連動 |

範例均遵循相同循環：Studio 提案、審閱確認、寫入檔案並自動重載即時預覽。

## 相關頁面

- [CardApp](/zh-TW/advanced/cardapp/) —— CardApp 概念概覽
- [CardApp Studio](/zh-TW/advanced/cardapp/studio) —— 全螢幕開發環境與功能說明
- [角色卡開發者指南](/zh-TW/development/card-developers) —— CardApp 執行期 API 與創作約定
:::