# iOS

Luker 可以在 iPhone（含 iPhone Duo 摺疊螢幕內外螢幕）與 iPad 上以自簽名應用程式的方式執行。應用程式提供兩種未簽名安裝包：**完整版**內建 Node.js 後端，可完全離線獨立執行；**輕量版（Lite）**剝離內建執行時，作為純遠端用戶端連線其他裝置上的 Luker 伺服器。

## 為什麼不在 App Store 上架

Luker 以 AGPL-3.0 授權。App Store 的條款與該授權要求的自由複製、修改和再散布衝突，構成[應用程式商店的法律障礙](https://en.wikipedia.org/wiki/GNU_General_Public_License#Legal_barrier_to_application_stores)，因此 Luker 不透過 App Store 散布。iOS 安裝包以未簽名 IPA 發布，由你用自己的 Apple ID 簽名。

## 準備

- iPhone（含 iPhone Duo）或 iPad，iOS 16 或更高版本。
- 一台電腦，用於首次安裝 AltStore 或 SideStore。
- 一個 Apple ID。免費帳號即可。付費開發者帳號可以把簽名有效期從 7 天延長到 1 年。
- 從 GitHub Releases 下載的未簽名 IPA（完整版或輕量版）。

## 下載

從 [GitHub Releases](https://github.com/funnycups/Luker/releases/latest) 下載最新的 iOS 安裝包：

- **完整版（`-ios-unsigned.ipa`）** —— 內建 Node.js 後端與完整伺服端，安裝後無需電腦或遠端伺服器即可在本機執行，也可隨時切換到遠端伺服器。
- **輕量版（`-ios-lite-unsigned.ipa`）** —— 純遠端用戶端薄殼，不包含內建 Node.js 執行時，體積小巧，需連線區域網路或公網上的遠端 Luker 伺服器。

## 安裝

1. 在 iPhone 或 iPad 上安裝 AltStore 或 SideStore，依 [altstore.io](https://altstore.io/) 或 [sidestore.io](https://sidestore.io/) 的引導完成首次設定。AltStore Classic 需要電腦執行 AltServer；SideStore 在設定時產生配對檔案。
2. 把 IPA 儲存到裝置。
3. 在 AltStore 或 SideStore 中開啟 IPA，登入 Apple ID，開始簽名。
4. 打開「設定」→「一般」→「VPN 與裝置管理」，信任開發者憑證。
5. 如果 iOS 提示，打開「設定」→「隱私權與安全性」→「開發者模式」，開啟後重新啟動裝置。
6. 打開 Luker。

::: warning
免費 Apple ID 的簽名 7 天後過期，裝置上最多同時保留 3 個自簽名應用程式。到期前重新簽名即可。付費開發者帳號的簽名為 1 年。
:::

## 首次啟動與切換遠端伺服器

- **完整版** —— 啟動內建本機服務並直接開啟介面。首次啟動需要一點時間準備本機環境；安裝完成後無需電腦或遠端伺服器。
- **輕量版（Lite）** —— 首次啟動會直接彈出伺服器位址設定視窗，輸入遠端 Luker 伺服器位址（`http://` 或 `https://`）後即可連線使用。

進入應用程式後如需隨時切換伺服器，開啟「使用者設定」，在「介面主題」分區點選**伺服器位址**（或頂列點選**端點**）即可修改遠端位址；完整版清空自訂位址即可切回內建本機服務。

在摺疊螢幕 **iPhone Duo** 以及 iPad 分割顯示 / 幕前調度下，開合內外螢幕或調整視窗尺寸時，WebView 容器、安全區與懸浮面板（工作台、執行面板及收合膠囊）會自動動態重排並限制在可視視口內，無需重新載入頁面。

## 背景生成、動態島即時動態與通知

在「使用者設定 → 介面主題」中開啟**行動端後台保活**後，AI 生成可在 Luker 切入背景或鎖定畫面期間繼續執行：

- 生成活躍期間，應用程式透過 `.mixWithOthers` 靜音混音工作階段配合前後台短期任務過渡橋接維持多階段請求執行，生成結束後自動釋放，不會暫停、壓低其他音樂或 Podcast 應用程式的音量，也不會搶占鎖定畫面歌詞與媒體控制卡片。
- 在支援即時動態（Live Activities）的裝置上，動態島與鎖定畫面卡片會即時顯示正計時碼錶、目前角色名稱、已生成字數與串流尾部預覽文字，生成完成後短暫顯示狀態並自動收起。若系統關閉了即時動態或個人自簽時移除了小工具擴充功能，應用程式會自動回退至 `.mixWithOthers` 靜音混音保活。

開啟**回覆完成通知**後，回覆在背景完成時會傳送本機通知。開啟開關時系統會要求通知權限。僅在 Luker 執行時傳送通知。

啟動失敗或應用程式異常退出時，Luker 會提示匯出診斷包。診斷包包含原生記錄、崩潰報告、內建服務記錄與網頁主控台記錄。

## 限制

- 背景生成是盡力而為。iOS 在資源緊張時可能暫停應用程式。
- 更新從 GitHub Releases 下載並重新簽名。建議使用同一個 Apple ID 簽名並覆蓋安裝。
- 如果需要更換簽名用的 Apple ID，請先[備份資料](/zh-TW/features/user-settings-additions#備份、遷移與儲存)，再解除安裝舊版應用程式並安裝新版本。

這裡指的是替 App 簽名用的 Apple ID；裝置上登入的 iCloud 或 App Store 帳號不影響更新。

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
