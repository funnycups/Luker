# 儲存審查

::: tip 檢視伺服端與瀏覽器儲存佔用
依類別檢視目前帳號的伺服端磁碟佔用明細，並在瀏覽器端檢視或清理 `localStorage`、`sessionStorage`、`IndexedDB` 與 `Cache Storage`。
:::

::: quick

## 第一部分：檢視伺服端磁碟佔用 {#quick-server}

1. 點擊頂列**使用者設定 → 帳號 → 儲存**，保持頂部切換在**伺服器儲存**。
2. 檢視頂部配額列與聊天、角色卡、世界書、圖片、附件、預設、擴充功能、向量、備份與其他類別的空間佔比。

![伺服器儲存總覽](/images/storage-inspector/01-self-l1.png)

3. 點擊佔用較大的類別如**聊天**下鑽檢視單一檔案大小；如需清理空間，前往對應管理介面刪除不需要的聊天或角色卡。
4. 管理員可在**使用者設定 → 管理面板 → 後端 → 儲存管理**檢視單一帳號或全站彙總佔用，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#server-tools)。

![聊天下鑽](/images/storage-inspector/02-self-chats-drilldown.png)

## 第二部分：檢視並清理瀏覽器儲存 {#quick-browser}

1. 點擊**使用者設定 → 帳號 → 儲存**，將頂部切換至**瀏覽器儲存**。
2. 檢視瀏覽器估算配額，點擊 `localStorage`、`sessionStorage`、`IndexedDB` 或 `Cache Storage` 下鑽檢視具體鍵、資料庫、物件儲存或快取。

![瀏覽器儲存總覽](/images/browser-storage-inspector/01-browser-l1.png)

3. 點擊目標條目旁的刪除按鈕並在彈窗中確認；刪除無法復原，清理語言或草稿類 `localStorage` 鍵後下次載入恢復預設值，語音與離線快取重新整理頁面後自動重建。

![刪除確認](/images/browser-storage-inspector/03-delete-confirm.png)

## 驗證效果 {#quick-verify}

兩個介面均正常載入配額列與下鑽檔案或鍵清單，確認刪除瀏覽器儲存條目後該條目立即從清單消失。

:::

::: full

Luker 在**使用者設定 → 帳號**下提供伺服端與瀏覽器兩套儲存審查工具，均採用配額列、堆疊使用條、圖例與可下鑽清單版面。

## 伺服器端儲存審查

**入口：** **使用者設定 → 帳號 → 儲存 → 伺服器儲存**

依磁碟佔用將帳號資料分為聊天、角色卡、世界書、圖片、附件、預設、擴充功能、向量、備份與其他類別，點擊任意類別可檢視具體檔案。

伺服端審查為唯讀視圖，刪除檔案需前往聊天管理或角色清單等對應介面操作。`secrets.json` 等敏感檔案僅展示體積。

管理員可在**使用者設定 → 管理面板 → 後端 → 儲存管理**檢視單一帳號或全部帳號的彙總佔用。

![伺服器儲存總覽](/images/storage-inspector/01-self-l1.png)

![聊天下鑽](/images/storage-inspector/02-self-chats-drilldown.png)

![管理員彙總視圖](/images/storage-inspector/05-admin-aggregate.png)

## 瀏覽器儲存審查

**入口：** **使用者設定 → 帳號 → 儲存 → 瀏覽器儲存**

依站點來源展示 `localStorage`、`sessionStorage`、`IndexedDB`、`Cache Storage` 與儲存配額，點擊任意類別可下鑽檢視單一鍵、資料庫、物件儲存或快取。

支援刪除 `localStorage` 或 `sessionStorage` 鍵、清空物件儲存、刪除資料庫與刪除快取；所有刪除操作均需二次確認且無法復原。配額視圖為唯讀。

瀏覽器儲存僅反映目前裝置與目前瀏覽器的資料。

![瀏覽器儲存總覽](/images/browser-storage-inspector/01-browser-l1.png)

![IndexedDB 下鑽](/images/browser-storage-inspector/02-indexeddb-l2.png)

![刪除確認](/images/browser-storage-inspector/03-delete-confirm.png)

## 常見問題

**配額顯示「無限」的含義**
部分瀏覽器未上報站點配額，Luker 顯示「無限」，實際儲存限制由瀏覽器自身決定。

**刪除 `localStorage` 鍵的影響**
介面語言覆寫、未儲存草稿與部分連線位址存放在 `localStorage` 中；刪除對應鍵後，該項設定在下次頁面載入時恢復預設值。確認彈窗會列出待刪除鍵名。

**IndexedDB 與 Cache Storage 大小顯示 `?` 的原因**
瀏覽器未提供快速查詢單一資料庫或快取位元組總量的介面，頂部數字展示瀏覽器上報的整站估算值。

**刪除 IndexedDB 資料庫後部分功能重設**
語音合成、模型快取與離線資源將狀態存放在 IndexedDB 與 Cache Storage 中，重新整理頁面即可重新擷取或初始化。

:::
