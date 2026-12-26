# CardApp

::: tip CardApp 的作用
CardApp 將狀態面板、互動按鈕或小遊戲直接內嵌於角色卡中，隨角色卡自動載入與卸載，並在目前聊天中持久化儲存執行狀態。
:::

::: quick
## 步驟 1：準備角色卡與 API 連線設定 {#quick-prepare}

1. 開啟頂列**API 連線**，確認已儲存支援工具呼叫的聊天補全連線設定，詳見[儲存連線設定](/zh-TW/core/connections#儲存連線設定)。
2. 開啟**角色管理**，選取目標角色卡，或點擊**新建角色**輸入角色名稱建立空白卡。

## 步驟 2：開啟 CardApp Studio {#quick-open}

1. 按下 `Alt+W` 或透過魔杖選單開啟**工作台**，進入**擴充套件設定** → **CardApp**；停用工作台時開啟**擴充功能** → **CardApp**。
2. 點擊 **CardApp Studio** 啟動面向目前角色的三欄開發環境。

![Studio 三欄總覽：左側 AI 對話 / 中間即時預覽 / 右側程式碼編輯器](/images/cardapp-studio/studio-overview.png)

## 步驟 3：描述目標介面並批准寫入 {#quick-build}

1. 在左側 AI 對話框輸入介面需求，例如：

   ```text
   為目前角色啟用 CardApp，在聊天頂部新增一個顯示天數、體力與金幣的狀態列，並與聊天狀態變數同步更新。
   ```

2. 傳送訊息後，在彈出的變更確認框中逐列審閱差異並點擊批准。
3. 如需完整多輪實戰專案，可直接跟隨[異世界生存日誌](/zh-TW/advanced/cardapp/walkthrough/isekai)或[維多利亞案宗](/zh-TW/advanced/cardapp/walkthrough/victorian)。

## 步驟 4：驗證即時預覽 {#quick-verify}

批准改動後，中間聊天預覽區自動重載並展示生成的 CardApp 面板；切換至其他角色再切回本角色時，CardApp 與聊天狀態自動恢復。

![中間面板：abyss-walker CardApp 即時執行](/images/cardapp-studio/studio-preview.png)
:::

::: full
## 概述

CardApp 是隨角色卡載入的小應用，將狀態面板、互動按鈕、小遊戲與劇情選項直接呈現於聊天介面中。CardApp 歸屬於所在角色卡：切換至該角色時自動載入，離開時自動卸載。

## 應用場景

- **狀態面板**：即時展示好感度、體力、任務進度、物品清單等隨劇情變化的資料。
- **互動按鈕**：以契合世界觀的專用按鈕取代通用操作列。
- **小遊戲**：內建文字冒險選項、骰子、卡牌等輕量互動元件。
- **自訂介面**：以與設定一致的版式、配色與文案呈現世界狀態。

CardApp 的執行狀態儲存在目前聊天中，切換聊天或重新整理頁面後自動恢復。

## 構建方式

開啟 [CardApp Studio](/zh-TW/advanced/cardapp/studio) 描述需求，由 Studio 生成介面、寫入角色卡並提供即時預覽。完整的從零搭建範例見[異世界生存日誌](/zh-TW/advanced/cardapp/walkthrough/isekai)。

::: tip 開發環境
Studio 內建程式碼編輯器、即時預覽與 AI 輔助。需要編寫自訂腳本邏輯時，介面與約定見[角色卡開發者指南](/zh-TW/development/card-developers)。
:::

## 相關頁面

- [CardApp Studio](/zh-TW/advanced/cardapp/studio) —— 開發和除錯 CardApp 的全螢幕工作環境
- [從零寫一個 CardApp](/zh-TW/advanced/cardapp/walkthrough/) —— 端到端實戰範例
- [工作台](/zh-TW/advanced/workbench/) —— 統一工作區與快速設定
- [AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 面向角色卡與世界書編輯的 AI 助手
- [角色卡開發者指南](/zh-TW/development/card-developers) —— 完整的 CardApp API 參考與創作約定
- [狀態系統](/zh-TW/core/macros/state-system) —— 角色狀態與聊天狀態機制
:::