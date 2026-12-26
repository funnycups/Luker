# CardApp Studio

::: tip CardApp Studio 的作用
CardApp Studio 是面向 [CardApp](/zh-TW/advanced/cardapp/) 角色卡的全螢幕開發環境，整合 AI 輔助開發、即時聊天預覽、多檔案程式碼編輯器與隨卡匯出的版本歷史。
:::

::: quick
## 步驟 1：儲存連線設定並綁定 Studio AI {#quick-ai-config}

1. 開啟頂列**API 連線**，連通支援工具呼叫的聊天補全模型如 Claude 或 GPT-5，點擊**連線設定檔**工具列新建按鈕，輸入名稱如 `Claude Sonnet — Studio` 並點擊**儲存**，詳見[儲存連線設定](/zh-TW/core/connections#儲存連線設定)。
2. 按下 `Alt+W` 開啟**工作台** → **API 與預設** → **CardApp Studio**，或開啟**擴充功能** → **CardApp**。
3. 選取已儲存的連線設定，並將生成預設保持為**預設（內建 plugin-only）**，以保持檔案編輯工具呼叫穩定。

## 步驟 2：為目前角色開啟 CardApp Studio {#quick-open}

1. 在**角色管理**中選取準備新建或修改的角色卡。
2. 開啟**工作台** → **擴充套件設定** → **CardApp**或**擴充功能** → **CardApp**，點擊 **CardApp Studio**。

![Studio 三欄總覽：左側 AI 對話 / 中間即時預覽 / 右側程式碼編輯器](/images/cardapp-studio/studio-overview.png)

## 步驟 3：在左側 AI 對話區提出修改並審批寫入 {#quick-prompt}

1. 在左側輸入框描述目標需求，也可透過**新增圖片**、貼上或拖曳附帶介面草圖，例如：

   ```text
   新增一個精簡的頂部狀態列顯示生命、法力與金幣，全部 AI 規則寫入該角色繫結的世界書。
   ```

2. 傳送訊息後，Studio 會在寫入前彈出逐列差異審批視窗。
3. 核對內容後點擊批准寫入磁碟。

![Studio AI 助手對話區](/images/cardapp-studio/studio-ai-chat.png)

## 步驟 4：檢查即時預覽、程式碼與版本回滾 {#quick-verify}

1. 檢視中間聊天預覽區，批准改動後介面自動重載並呈現最新 CardApp。
2. 在右側面板中可透過**檔案列表**切換檔案、在**程式碼編輯器**直接手動修改並點擊儲存，或在底部**修改歷史**中一鍵回滾至任意歷史版本。

![右側面板：程式碼編輯器、檔案列表、版本歷史](/images/cardapp-studio/studio-code-editor.png)
:::

::: full
::: tip 首次使用 Studio
閱讀[從零寫一個 CardApp](/zh-TW/advanced/cardapp/walkthrough/)，對照範例角色卡完整體驗工作流與提示詞實踐要點。
:::

## 開啟方式與 AI 設定

在**工作台** → **擴充套件設定** → **CardApp**中點擊 **CardApp Studio** 開啟，停用工作台時從**擴充功能** → **CardApp**進入。無論角色卡是否已含 CardApp，Studio 均作用於目前角色。

在 **CardApp** 設定或**工作台** → **API 與預設** → **CardApp Studio**中設定 AI 參數：

- **API 連線設定**：選用在[儲存連線設定](/zh-TW/core/connections#儲存連線設定)中建立的連線設定，或繼承共享背景輔助連線。
- **聊天補全預設**：預設選用**預設（內建 plugin-only）**，可透過**檢視內建 plugin-only** 檢視或點擊**從現有預設派生**客製衍生預設。

## 介面佈局

Studio 採用三欄佈局覆蓋於 Luker 主介面之上：

![Studio 三欄總覽：左側 AI 對話 / 中間即時預覽 / 右側程式碼編輯器](/images/cardapp-studio/studio-overview.png)

- **左側面板** —— AI 對話區域，用自然語言描述需求並由 AI 編輯檔案
- **中間區域** —— 即時聊天介面與 CardApp 預覽，批准修改後即時驗證效果
- **右側面板** —— 程式碼編輯器、檔案列表與版本歷史

### 左側：AI 對話與會話

左側承載 Studio 的 AI 助手對話區。所有對 CardApp 的修改從這裡發起，支援透過**新增圖片**、貼上或拖曳附帶介面草圖或截圖；圖片隨多輪對話保留在上下文中，清空對話或刪除會話時自動清理：

![Studio AI 助手對話區](/images/cardapp-studio/studio-ai-chat.png)

點擊頂部**會話**按鈕展開目前角色下的全部 Studio 會話，支援建立、切換與刪除：

![Studio 會話面板](/images/cardapp-studio/studio-sessions.png)

### 中間：CardApp 即時預覽

中間區域呈現即時聊天介面並在其中渲染 CardApp。批准 AI 的檔案修改後，預覽自動重新載入：

![中間面板：abyss-walker CardApp 即時執行](/images/cardapp-studio/studio-preview.png)

上圖展示範例角色「深淵行者」的 CardApp 執行介面：狀態列、動作按鈕與自訂行動輸入框均由 CardApp 渲染。

### 右側：程式碼編輯器、檔案樹與版本歷史

右側整合程式碼編輯與版本管理：

![右側面板：程式碼編輯器、檔案列表、版本歷史](/images/cardapp-studio/studio-code-editor.png)

- 頂部 **程式碼編輯器** —— 依副檔名自動語法高亮，支援 HTML、JS、CSS 與 JSON，提供儲存與重新載入操作
- 中部 **檔案列表** —— 列出 CardApp 全部檔案及體積，點擊切換編輯目標
- 底部 **修改歷史** —— 展示版本標識、說明、時間與一鍵回滾按鈕

## 支援的操作

Studio 中的 AI 透過結構化工具操作目前角色卡：

**CardApp 檔案操作：**
- 列出全部檔案
- 讀取檔案內容
- 建立或覆寫檔案
- 補丁式尋找取代修改檔案
- 刪除檔案
- 重新命名或移動檔案
- 啟用或停用 CardApp

**角色卡欄位操作：**
- 讀取全部可編輯欄位
- 更新單個或多個欄位

**世界書操作：**
- 列出可見世界書並標註作用域，區分角色卡、聊天與全域
- 取得、建立、更新、刪除或全量取代世界書條目
- 列出、取代、建立並繫結聊天專用世界書

**正則腳本操作** —— 列出、建立、更新與刪除角色卡級或全域正則腳本。

**角色級編排器覆蓋** —— 讀取、取代或清空目前角色卡上的編排器覆蓋，作用範圍限於目前角色卡。

**角色級記憶圖覆蓋** —— 讀取目前生效的記憶圖設定、取代節點類型或調整進階設定，作用範圍限於目前角色卡。

**查詢輔助** —— 查詢斜線指令、執行期介面與 Luker 文件，生成程式碼前核對名稱與用法。

::: tip CardApp 創作約定
依 Luker 的 CardApp 創作約定，全部 AI 可見設定寫入繫結的世界書，保持角色卡主提示詞整潔。Studio 預設遵循該約定，詳見[角色卡開發者指南](/zh-TW/development/card-developers)。
:::

## 程式碼編輯器細節

- **語法高亮** —— 依副檔名自動識別 HTML、JS、CSS 與 JSON
- **多檔案切換** —— 頂部頁籤管理已開啟的檔案
- **新建檔案** / **儲存** / **重新載入**
- **手動修改記錄** —— 直接手動編輯並儲存的內容同樣記入版本歷史

## 檔案變更審批

AI 提交的檔案修改均需審批。介面顯示完整改動與逐行對照，支援單項批准或批次批准，批准後寫入磁碟。

## 會話管理

- 支援為目前角色維護多條開發會話，隨時建立、切換或刪除
- 會話紀錄持久化儲存在角色狀態中

## 版本歷史 {#version-history-git}

Studio 自動記錄檔案版本歷史：

- 批准變更後產生一條版本記錄
- 支援檢視歷史版本的逐行改動
- 支援一鍵回滾至任意歷史版本
- 版本歷史隨角色卡一併匯出，接收方可檢視完整開發紀錄

::: info 資料位置
版本記錄保存在 Luker 擴充功能資料中，獨立於角色卡標準欄位。CardApp 依賴 Luker 執行環境執行。
:::

## 與搜尋外掛整合

Studio 已整合[搜尋外掛](/zh-TW/extensions/search-tools)，搜尋外掛啟用時 AI 可在開發期間聯網查閱資料。

## 相關頁面

- [CardApp](/zh-TW/advanced/cardapp/) —— 角色卡應用化概覽
- [從零寫一個 CardApp](/zh-TW/advanced/cardapp/walkthrough/) —— 端到端實戰範例
- [API 連線](/zh-TW/core/connections#儲存連線設定) —— 為 Studio AI 儲存連線設定
- [工作台](/zh-TW/advanced/workbench/) —— 統一工作區與快速設定
- [AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 支援普通角色卡與世界書編輯的 AI 助手
- [角色卡開發者指南](/zh-TW/development/card-developers) —— CardApp API 參考與創作約定
:::