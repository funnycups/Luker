# 日誌系統

::: tip 檢視與匯出前後端執行日誌
在 Luker 內直接檢視伺服端記憶體日誌與瀏覽器前端日誌，依來源、時間或關鍵字篩選，並一鍵匯出打包的除錯日誌供排障分析。
:::

## 開啟日誌檢視器

1. 點擊頂列**使用者設定**，再點擊頂部工具列的**日誌**。
2. 在日誌來源下拉選單選擇**後端**或**前端**。
3. 透過起訖時間、筆數上限或搜尋框篩選記錄，依需求點擊**重新整理**、**複製**或**清空**。

![日誌檢視器面板，顯示後端與前端來源切換、篩選選項與帶時間戳的日誌清單](/images/diagnostics/02-log-viewer.png)

## 後端日誌

服務啟動後，Luker 將伺服端主控台輸出收集至固定大小的記憶體緩衝區，寫滿後淘汰最舊項目。每筆記錄均附帶時間戳與日誌層級。

將來源切換至**後端**即可檢視伺服端啟動資訊、API 連線報錯與執行期事件，並依時間範圍或筆數篩選、搜尋、複製與清空；伺服端日誌面向管理員可見。

緩衝區位於記憶體並在服務重啟後清空。如需長期保留日誌，將伺服端主控台輸出重新導向至檔案。如需開關存取日誌 `logging.enableAccessLog` 或即時調整最低日誌層級 `logging.minLogLevel`，開啟**使用者設定 → 管理面板 → 後端 → 設定 → 媒體、效能與日誌 → 日誌**，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)。

## 前端日誌

將來源切換至**前端**即可檢視瀏覽器主控台輸出、未擷取錯誤、生成中斷記錄、未處理的 Promise 拒絕與擴充功能執行期報錯。

日誌檢視器始終記錄全部層級日誌；瀏覽器開發者工具主控台預設僅輸出 `error` 層級。開啟**使用者設定 → 診斷**並勾選**前端除錯日誌**後，全部層級同步輸出至瀏覽器主控台。

![日誌檢視器切換至前端來源，展示瀏覽器執行期日誌項目](/images/diagnostics/02b-log-viewer-frontend.png)

## 匯出除錯日誌

開啟**使用者設定 → 診斷 → 匯出除錯日誌**，下載 `luker-debug-<timestamp>.json`，內含前端日誌、伺服端日誌、效能標記、裝置與視口資訊及[請求檢查器](/zh-TW/operations/diagnostics/request-inspector)記錄。

::: warning 分享前先脫敏
日誌與請求檢查器記錄可能包含 API 金鑰、介面位址與對話片段，外發前須先檢查並移除敏感資訊。
:::

## 常見排查位置

- **API 連線失敗** —— 檢視**後端**日誌中的上游錯誤、接入點位址與金鑰狀態。
- **生成中斷** —— 檢視**前端**日誌，或開啟[請求檢查器](/zh-TW/operations/diagnostics/request-inspector)追蹤請求生命週期。
- **擴充功能報錯** —— 檢視**前端**日誌中擷取的擴充功能執行期異常。

## 相關頁面

- [管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center) —— 視覺化調整存取日誌與最低日誌層級
- [使用者設定與介面](/zh-TW/core/settings/user-settings) —— **日誌**、**診斷**與**匯出除錯日誌**入口
- [基礎設定](/zh-TW/getting-started/deployment/configuration) —— 伺服端日誌相關設定
- [認證與配額](/zh-TW/getting-started/deployment/auth-and-quota) —— 認證、權限與儲存配額
