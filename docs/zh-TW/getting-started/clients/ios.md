# iOS

::: tip iOS 用戶端的作用
在 iOS 16.2 及以上版本的 iPhone 與 iPad 上以自簽名應用程式執行 **Full 完整版**本機服務或 **Lite 輕量版**遠端用戶端，支援系統檔案目錄共用、動態島即時動態與後台保活，亦支援透過 Safari 加入主畫面使用。
:::

## Full 完整版與 Lite 輕量版差異

兩個版本採用獨立應用程式識別碼，可在同一台 iPhone 或 iPad 上共存安裝：

| 版本 | 應用名稱 | 檔案名稱 | 內建本機服務 | 適用情境 |
| --- | --- | --- | --- | --- |
| **Full 完整版** | `Luker` | `Luker-<version>-ios-unsigned.ipa` | 包含內建本機 Luker 服務，可本機獨立執行，也支援切換連線遠端伺服器 | 在 iPhone 或 iPad 上獨立離線或本機執行 |
| **Lite 輕量版** | `Luker Lite` | `Luker-<version>-ios-lite-unsigned.ipa` | 移除內建服務，體積更小，專門用於連線已部署的區域網路或遠端 Luker 伺服器 | 連線執行在電腦、NAS 或雲端伺服器上的 Luker |

> **為什麼不在 App Store 上架？** Luker 採用 AGPL-3.0 授權，其自由複製、修改與再散布要求與 App Store 條款衝突，構成[應用程式商店的法律障礙](https://en.wikipedia.org/wiki/GNU_General_Public_License#Legal_barrier_to_application_stores)。因此 Luker 在 GitHub Releases 發佈未簽名 `.ipa`，由使用者以自己的 Apple ID 自簽名安裝。

## 方案 A：透過 AltStore 或 SideStore 安裝自簽名應用

### 前置準備

- 執行 iOS 16.2 或更高版本的 iPhone 或 iPad。
- 一台 Windows 或 macOS 電腦，用於首次安裝 AltStore 或 SideStore。
- 一個 Apple ID：免費帳號即可完成 7 天有效期的簽名，付費開發者帳號可將簽名有效期延長至 1 年。

### 第一步：使用電腦在裝置上安裝簽名工具

1. 在電腦上造訪 [altstore.io](https://altstore.io/) 安裝 **AltStore Classic**，或造訪 [sidestore.io](https://sidestore.io/) 安裝 **SideStore**。
2. 用傳輸線將 iPhone 或 iPad 連接到電腦，在裝置上點擊**信任**，依桌面端引導使用 Apple ID 將 **AltStore** 或 **SideStore** 安裝到裝置。

### 第二步：在裝置上下載 Luker IPA

1. 使用裝置上的 Safari 開啟 [GitHub Releases](https://github.com/funnycups/Luker/releases/latest)，展開頁面底部的 **Assets** 清單。
2. 點擊下載 `Luker-<version>-ios-unsigned.ipa` 完整版或 `Luker-<version>-ios-lite-unsigned.ipa` 輕量版，儲存到系統**檔案**應用。

### 第三步：簽名並安裝 IPA

1. 開啟裝置上的 **AltStore** 或 **SideStore**：使用 AltStore 時保持電腦端 AltServer 執行並處於同一區域網路或傳輸線連線，使用 SideStore 時先開啟其內建 VPN。
2. 切換到 **My Apps**，點擊左上角 `+` 號，在**檔案**中選擇剛下載的 `.ipa` 檔案。
3. 依提示登入 Apple ID。彈出應用延伸功能詢問時，保留延伸功能可啟用鎖定畫面即時動態並佔用 2 個 App ID，移除延伸功能則僅佔用 1 個 App ID。
4. 等待進度結束，確認 **Luker** 或 **Luker Lite** 出現在 **My Apps** 清單中。

::: warning
免費 Apple ID 簽名有效期為 7 天，單台裝置最多同時保留 3 個自簽名應用。到期前在 AltStore 或 SideStore 點擊 **Refresh All** 續簽；付費 Apple 開發者帳號簽名有效期為 1 年。
:::

### 第四步：信任開發者憑證並開啟開發者模式

1. 開啟系統**設定 → 一般 → VPN 與裝置管理**，點擊**開發者 App** 下方的 Apple ID 帳號，點擊**信任**並確認。
2. 若系統提示需要開發者模式，開啟**設定 → 隱私權與安全性 → 開發者模式**將其開啟，重新啟動裝置後在彈窗中點擊**開啟**。

### 第五步：啟動與設定伺服器位址

- **Full 完整版**：開啟主畫面上的 **Luker**，應用自動啟動內建本機服務，首次啟動需稍等初始化，隨後載入完整介面。前往[儲存連線設定](/zh-TW/core/connections#儲存連線設定)設定模型即可開始對話。
- **Lite 輕量版**：開啟 **Luker Lite**，在首次啟動引導頁填入區域網路或遠端 `http://` 或 `https://` 位址如 `http://192.168.1.23:8000` 並儲存，後續啟動直接連線已儲存的伺服器。

兩個版本均可隨時在**使用者設定 → 通知與執行 → 應用程式與背景執行 → 伺服器位址**、**使用者設定**頂列的**端點**、長按主畫面應用圖示，或外接鍵盤按 `Cmd+Shift+E` / `Cmd+,` 切換或修改伺服器位址。

## 方案 B：免簽名透過 Safari 加入主畫面

1. 在電腦或伺服器上執行 Luker，並依[區域網路存取](/zh-TW/getting-started/deployment/lan-access)或[遠端存取](/zh-TW/getting-started/deployment/remote-access)放通網路。
2. 在 iPhone 或 iPad 上開啟 Safari，輸入伺服器位址如 `http://192.168.1.23:8000` 或公網 `https://` 網域。
3. 點擊 Safari 底部的**分享**按鈕，選擇**加入主畫面**，確認名稱後點擊**新增**。
4. 點擊主畫面上的 **Luker** 圖示，即可無網址列全螢幕獨立視窗執行。

## 資料目錄

執行 **Full 完整版**內建本機服務時，聊天記錄、備份、`config.yaml`、外掛與擴充功能均直接存放在系統**檔案**應用中：

- **iPhone**：**檔案 → 我的 iPhone → Luker**
- **iPad**：**檔案 → 我的 iPad → Luker**

開啟**使用者設定 → 帳戶 → 儲存空間**檢視**資料目錄**，點擊**在「檔案」中開啟**可直達該目錄。你可直接在**檔案**應用中瀏覽、複製或編輯檔案，也可透過傳輸線連接電腦在 macOS **Finder** 或 Windows **Apple 裝置**中存取同一 `Luker` 目錄。

使用 **Lite 輕量版**或連線自訂遠端伺服器時，本機資料目錄選項自動隱藏。使用同一 Apple ID 覆蓋安裝更新可完整保留資料；刪除應用會同步移除本機 `Luker` 目錄，更換簽名 Apple ID 前請先[備份資料](/zh-TW/core/settings/user-settings#備份、遷移與儲存)。

## 背景生成、即時動態與 iPad 適配

- **後台保活與動態島即時動態**：在**使用者設定 → 通知與執行 → 應用程式與背景執行**中開啟**行動端後台保活**。系統透過靜音混音維持背景請求連線並受 iOS 系統排程約束，鎖定畫面與動態島即時動態同步顯示角色名稱、耗時、字數與即時回覆預覽。
- **生成完成通知**：在**使用者設定 → 通知與執行 → 通知與提示音**中開啟**生成完成通知**，並在**通知詳情**中選擇**僅顯示狀態**或**包含訊息內容**。
- **iPad 多視窗適配**：支援四個方向旋轉以及分割顯示與側拉視窗，懸浮面板隨視窗尺寸自動適配。
- **當機診斷匯出**：若啟動失敗或異常結束，應用提供診斷包匯出功能，包含原生日誌、當機報告、效能指標、前端主控台紀錄與 **Full 完整版**本機服務日誌。

## 相關頁面

- [區域網路存取](/zh-TW/getting-started/deployment/lan-access) —— 在同一網路內的其他裝置上存取 Luker
- [遠端存取](/zh-TW/getting-started/deployment/remote-access) —— 從外網安全存取 Luker
- [Android App](/zh-TW/getting-started/clients/android) —— Android 用戶端
- [HarmonyOS App](/zh-TW/getting-started/clients/harmonyos) —— HarmonyOS 用戶端
- [桌面端 App](/zh-TW/getting-started/clients/desktop) —— 桌面端應用
