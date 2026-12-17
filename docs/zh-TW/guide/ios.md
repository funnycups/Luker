# iOS

Luker 可以在 iPhone 與 iPad 上以自簽名應用程式的方式執行，提供兩個版本：**Full 完整版**內建本機後端，同時支援連線遠端伺服器；**Lite 輕量版**移除內建後端，專門用於連線已部署的遠端 Luker 伺服器。

## 為什麼不在 App Store 上架

Luker 以 AGPL-3.0 授權。App Store 的條款與該授權要求的自由複製、修改和再散布衝突，構成[應用程式商店的法律障礙](https://en.wikipedia.org/wiki/GNU_General_Public_License#Legal_barrier_to_application_stores)，因此 Luker 在 App Store 之外以未簽名 IPA 發佈，由你使用自己的 Apple ID 簽名。

## 準備

- iPhone 或 iPad，iOS 16.2 或更高版本。
- 一台電腦，用於首次安裝 AltStore 或 SideStore。
- 一個 Apple ID。免費帳號即可，付費開發者帳號可將簽名有效期從 7 天延長到 1 年。
- 從 GitHub Releases 下載的未簽名 IPA。

## 下載

從 [GitHub Releases](https://github.com/funnycups/Luker/releases/latest) 下載最新的 iOS 安裝包：

| 版本 | 檔案名稱 | 說明 |
| --- | --- | --- |
| Full 完整版 | `Luker-<version>-ios-unsigned.ipa` | 內建本機服務，可在裝置上獨立執行，也可切換至遠端伺服器 |
| Lite 輕量版 | `Luker-<version>-ios-lite-unsigned.ipa` | 移除本機服務，安裝包更小，專門連線已部署的遠端 Luker 伺服器 |

Lite 使用獨立的應用程式識別碼，可與完整版同時安裝在同一台裝置上。

## 安裝

1. 在 iPhone 或 iPad 上安裝 AltStore 或 SideStore，依 [altstore.io](https://altstore.io/) 或 [sidestore.io](https://sidestore.io/) 的引導完成首次設定。AltStore Classic 需要電腦執行 AltServer；SideStore 在設定時產生配對檔案。
2. 把 IPA 儲存到裝置。
3. 在 AltStore 或 SideStore 中開啟 IPA，登入 Apple ID，開始簽名。
4. 打開「設定」→「一般」→「VPN 與裝置管理」，信任開發者憑證。
5. 如果 iOS 提示，打開「設定」→「隱私權與安全性」→「開發者模式」，開啟後重新啟動裝置。
6. 打開 **Luker** 或 **Luker Lite**。

::: warning
免費 Apple ID 的簽名有效期為 7 天，裝置上最多同時保留 3 個自簽名應用程式。安裝時保留小工具擴充套件可啟用即時動態，佔用 2 個 App ID 配額；移除擴充套件則只安裝主應用程式，佔用 1 個 App ID。到期前重新簽名即可，付費開發者帳號的簽名為 1 年。
:::

## 首次啟動與伺服器位址

- **Full 完整版**：啟動本機 Luker 服務並開啟介面，首次啟動需要一點時間準備本機環境。API 連線與角色卡匯入等操作與桌面版相同。
- **Lite 輕量版**：首次啟動顯示引導頁並彈出設定視窗，填入遠端或區域網路 `http://` 或 `https://` Luker 伺服器位址後即可進入介面，後續啟動直接連線已儲存的伺服器。

需要切換伺服器或修改已儲存位址時，可開啟**使用者設定** → **通知與執行** → **應用程式與背景執行** → **伺服器位址**、點擊**使用者設定**頂列的**端點**按鈕、長按主畫面應用程式圖示，或在外接鍵盤按下 `Cmd+Shift+E` 與 `Cmd+,`。

## 資料目錄

在 **Full 完整版** 中使用內建本機服務時，Luker 將聊天、備份、伺服器設定、外掛與擴充等本機資料儲存在系統**檔案**應用中公開的資料夾中：

- **iPhone**：**檔案** → **我的 iPhone** → **Luker**
- **iPad**：**檔案** → **我的 iPad** → **Luker**

開啟**使用者設定** → **帳號** → **儲存**，可以檢視**資料目錄**路徑，並點擊**在檔案 App 中開啟**直接跳轉到**檔案**應用中的該資料夾。

你可以直接在**檔案**應用中瀏覽、複製、備份或編輯 **Luker** 資料夾內的內容，也可以透過 USB 傳輸線將 iPhone 或 iPad 連接到電腦，在 macOS 的 **Finder** 或 Windows 的 **Apple Devices** 中透過檔案共用存取同一個 **Luker** 資料夾。

使用 **Lite 輕量版** 或連線遠端伺服器位址時，介面隱藏本機資料目錄項目。使用同一個 Apple ID 覆蓋安裝更新會保留資料夾中的資料；從裝置上刪除應用程式會一併移除其 **Luker** 資料夾，解除安裝前請先備份重要資料。

## iPad 與多尺寸螢幕

Luker 同時支援 iPhone 與 iPad 的四個方向旋轉，以及 iPad 分割顯示和側拉等多工視窗。調整視窗大小或旋轉螢幕時，浮動面板會自動適配可見區域。

## 背景生成、即時動態與通知

在**使用者設定** → **通知與執行** → **應用程式與背景執行**中開啟**行動端後台保活**後，進入背景期間可維持生成執行：

- 背景使用靜音音訊與其他音訊播放同時混音以維持請求存活，實際執行受 iOS 系統資源排程約束。
- 生成期間，鎖定畫面與動態島顯示即時動態卡片，包含角色名稱、經過時間、字數與即時預覽。
- 生成完成、停止或失敗時，即時動態短暫顯示最終狀態後自動收起。

在**使用者設定** → **通知與執行** → **通知與音效**中開啟**回覆完成通知**後，應用在背景完成回覆時會傳送本機通知，並可透過**通知內容**選擇**僅狀態**或**包含訊息內容**。開啟開關時系統會要求通知權限，應用保持執行時即可傳送通知。

啟動失敗或應用程式異常退出時，Luker 會提示匯出診斷包，內含原生記錄、崩潰報告、效能指標、網頁主控台記錄，Full 完整版還會附帶本機服務記錄。

## 限制

- 背景執行受 iOS 系統資源排程約束。
- 更新從 GitHub Releases 下載並重新簽名，使用同一個 Apple ID 簽名並覆蓋安裝即可。
- 如需更換簽名用的 Apple ID，請先[備份資料](/zh-TW/features/user-settings-additions#備份、遷移與儲存)，再解除安裝舊版應用程式並安裝新版本。

這裡指的是替應用程式簽名用的 Apple ID，裝置上登入的 iCloud 或 App Store 帳號與更新簽名相互獨立。

## 用瀏覽器存取 Luker

也可以不安裝應用程式，直接在瀏覽器中使用 Luker。在一台電腦上執行 Luker，然後在 Safari 中開啟：

1. 在電腦上開啟網路存取：
   - 同一網路內 —— 見[區域網路存取](/zh-TW/guide/lan-access)。
   - 從網路之外 —— 見[遠端存取](/zh-TW/guide/remote-access)。
2. 在 iPhone 或 iPad 上開啟 Safari，輸入主機地址。區域網路內形如 `http://192.168.1.23:8000`；經代理或隧道存取時，輸入你的網域。
3. 若啟用了身分驗證，需先登入。

## 加入主畫面

Luker 可以作為主畫面圖示安裝，開啟時在自己的視窗中執行，而不是瀏覽器分頁。

1. 在 Safari 中開啟 Luker。
2. 點一下**分享**按鈕。
3. 點一下**加入主畫面**。
4. 命名後點一下**加入**。

圖示會在獨立視窗中開啟 Luker，不顯示 Safari 網址列，並使用 Luker 圖示。

## 相關頁面

- [區域網路存取](/zh-TW/guide/lan-access) —— 讓同一網路內的裝置存取 Luker
- [遠端存取](/zh-TW/guide/remote-access) —— 從網路之外存取 Luker
- [Android App](/zh-TW/guide/android) —— Android 平台的應用程式
- [HarmonyOS App](/zh-TW/guide/harmonyos) —— HarmonyOS 平台的應用程式
- [桌面端 App](/zh-TW/guide/desktop) —— 桌面平台的應用程式
