# 聊天合併與拆分

::: tip 聊天合併與拆分的作用
依自訂順序與訊息起訖範圍將多段聊天合併為一條新對話，或在指定樓層位置將單條聊天拆分為多段獨立工作階段，原聊天檔案保持不變。
:::

::: quick

## 方案 A：將多段聊天合併為一條 {#quick-merge}

1. 點擊訊息輸入框旁的聊天選項選單 → **管理聊天檔案**開啟**聊天記錄**，點擊頂部的**合併聊天**。

![兩個待合併的聊天](/images/chat-merge-split/01-two-chats-ready.png)

2. 依序點擊<strong>+ 新增聊天</strong>加入各個來源聊天，拖動每列左側的 `⋮⋮` 把手調整拼接順序。

![合併對話框含兩個來源](/images/chat-merge-split/02-merge-dialog-two-sources.png)

3. 如需只截取某段聊天的部分樓層，修改該列的起始與結束序號，點擊**全選**可還原完整範圍。

![已裁剪的段](/images/chat-merge-split/06-merge-dialog-trimmed.png)

4. 在頂部填入新聊天名稱並點擊**合併**，合併後的新對話立即開啟，原有來源聊天完整保留。

![新合併的聊天](/images/chat-merge-split/03-merged-chat-opened.png)

## 方案 B：將單條聊天拆分為多段 {#quick-split}

1. 捲動至計畫拆分的起始樓層，點擊該訊息操作列中的**拆分聊天**按鈕。
2. 彈窗自動將該樓層預填為首個切點；如需拆成三段及以上，點擊<strong>+ 新增切點</strong>繼續追加，依需微調樓層數字並修改各分段名稱。

![三段拆分對話框](/images/chat-merge-split/07-split-dialog-three-segments.png)

3. 點擊**拆分**完成匯出。

## 驗證效果 {#quick-verify}

開啟**管理聊天檔案**確認合併結果或拆分產生的各段獨立對話均已出現在清單中，且原聊天記錄保持不變。

:::

::: full

## 合併聊天

1. 開啟聊天選項選單 → **管理聊天檔案**進入目前角色或群組的**聊天記錄**彈窗，點擊頂部的**合併聊天**。

   ![兩個待合併的聊天](/images/chat-merge-split/01-two-chats-ready.png)

2. 點擊<strong>+ 新增聊天</strong>選擇來源聊天，同一聊天可重複加入多次。

   ![合併對話框含兩個來源](/images/chat-merge-split/02-merge-dialog-two-sources.png)

3. 拖動每列左側的 `⋮⋮` 把手調整合併順序。

   ![合併對話框含三個來源](/images/chat-merge-split/04-merge-dialog-three-sources.png)

   ![拖拽重排後的效果](/images/chat-merge-split/05-merge-dialog-after-drag.png)

4. 修改起始與結束序號僅截取所需區間，彩色進度條同步標示所選範圍；點擊**全選**可還原該列的完整訊息範圍。

   ![已裁剪的段](/images/chat-merge-split/06-merge-dialog-trimmed.png)

5. 在頂部輸入目標名稱並點擊**合併**，新聊天自動開啟。

   ![新合併的聊天](/images/chat-merge-split/03-merged-chat-opened.png)

## 拆分聊天

1. 找到計畫拆分的起始樓層，點擊該訊息操作列中的**拆分聊天**按鈕。
2. 彈窗以該訊息索引預填首個切點；點擊<strong>+ 新增切點</strong>追加切點，並在數字框中微調樓層索引。

   ![三段拆分對話框](/images/chat-merge-split/07-split-dialog-three-segments.png)

3. 依需修改各分段名稱後點擊**拆分**，新聊天寫入**聊天記錄**清單，來源聊天保持原樣。

## 群組聊天

群組聊天的合併流程完全一致：在群組工作階段中開啟**管理聊天檔案**並點擊**合併聊天**。

![待合併的群組聊天](/images/chat-merge-split/20-group-two-chats-ready.png)

![群組合併對話框](/images/chat-merge-split/21-group-merge-dialog-two-sources.png)

合併後的群組聊天自動登記至目前群組的**聊天記錄**清單。

## 範圍與注意事項

- **僅複製訊息正文** —— 新生成的聊天僅包含訊息內容；[記憶圖](/zh-TW/advanced/memory-graph)、[多 Agent 編排](/zh-TW/advanced/orchestrator/)與[聯網搜尋](/zh-TW/extensions/search-tools)等依聊天隔離的外掛狀態在新聊天中重新初始化。
- **保留來源聊天** —— 合併與拆分均建立新檔案，來源聊天保持原樣。
- **自動重名後綴** —— 目標名稱已存在時自動追加 ` (2)`、` (3)` 等序號後綴。
- **同類型限制** —— 角色聊天僅與角色聊天合併，群組聊天僅與群組聊天合併。

## 相關頁面

- [聊天管理](/zh-TW/core/chat/management)
- [使用者設定與介面](/zh-TW/core/settings/user-settings)

:::
