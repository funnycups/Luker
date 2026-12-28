# 從 Termux 原版酒館遷移到 Luker APK

::: tip 將 Termux 資料匯入 Luker APK
在 Termux 中將 SillyTavern 資料打包為 ZIP，透過 Luker APK 首次啟動精靈或**帳號 → 還原**直接匯入，無需手動存取 `Android/data` 私有目錄。
:::

::: info 適用範圍
本指南面向 Android 裝置上的 **Termux SillyTavern → Luker APK**。PC、Linux、Docker 或 Termux 之間互遷，參閱[從 SillyTavern 遷移](/zh-TW/getting-started/migration/from-sillytavern)。
:::

## 首次啟動匯入精靈

此流程經系統檔案選擇器匯入資料，無需檔案管理員進入 `Android/data/`。在 Termux 中貼上命令時，長按終端機畫面並點擊**貼上**即可。

### 1. 在 Termux 中打包資料

1. 開啟 **Termux**，安裝 `zip` 並授予共用儲存權限，彈出系統權限詢問時點擊允許：

   ```bash
   pkg install zip
   termux-setup-storage
   ```

2. 將 SillyTavern 使用者資料打包至共用儲存的 `Download/` 目錄：

   ```bash
   cd ~/SillyTavern/data
   zip -r ~/storage/shared/Download/sillytavern-data.zip default-user
   ```

   多使用者模式下打包全部使用者子目錄：

   ```bash
   cd ~/SillyTavern/data
   zip -r ~/storage/shared/Download/sillytavern-data.zip *
   ```

3. 如需遷移全域第三方擴充套件，單獨打包至 `Download/`：

   ```bash
   cd ~/SillyTavern/public/scripts/extensions
   zip -r ~/storage/shared/Download/sillytavern-extensions.zip third-party
   ```

4. 曾自訂連接埠或代理等伺服端設定時，將 `config.yaml` 複製至 `Download/`：

   ```bash
   cp ~/SillyTavern/config.yaml ~/storage/shared/Download/sillytavern-config.yaml
   ```

5. 核驗 `Download/` 目錄中已產生目標檔案：

   ```bash
   ls -lh ~/storage/shared/Download/sillytavern-*
   ```

::: tip ZIP 路徑前綴相容
匯入器自動辨識 `characters/`、`chats/`、`worlds/` 等子目錄，無論封存檔內層級為 `data/default-user/...`、`default-user/...` 或直接位於根目錄，均能正確還原至目標位置。
:::

### 2. 安裝 Luker APK 並執行匯入

1. 前往 [Luker GitHub Releases](https://github.com/funnycups/Luker/releases/latest) 下載最新的 Android `Full` 版 `.apk`。
2. 點擊 `.apk` 完成安裝，若系統提示限制安裝未知應用程式，依提示授權後開啟 **Luker**。
3. 首次啟動彈出<strong>歡迎來到 Luker!</strong>引導視窗。頂部可先將介面語言切換為「繁體中文」，中間**從 SillyTavern 遷移**區域提供以下入口：

| 按鈕 | 用途 | 在 `Download/` 中選取的檔案 |
| --- | --- | --- |
| **匯入 Data ZIP** | 匯入角色卡、聊天紀錄、世界書、預設、人設與 API 金鑰 | `sillytavern-data.zip` |
| **匯入 config.yaml** | 匯入原 SillyTavern 伺服端設定 | `sillytavern-config.yaml` |
| **匯入全域擴充套件 ZIP** | 匯入全域第三方擴充功能 | `sillytavern-extensions.zip` |

4. 依需求點擊對應按鈕並在系統選擇器進入 `Download` 目錄選取檔案，等待右上角提示匯入完成。各按鈕彼此獨立，點擊順序不限。

### 3. 完成精靈進入主介面

依提示填寫預設人設使用者名稱後確認進入主介面，角色卡、聊天紀錄、世界書、預設與 API 金鑰隨之載入。

## 錯過首次啟動精靈後的匯入方式

若已關閉引導視窗或已開始使用 Luker，可在**帳號**視窗重新匯入：

1. 開啟**使用者設定 → 帳號 → 還原**。
2. 點擊**選擇備份 ZIP，或拖到這裡**並選取 `Download/sillytavern-data.zip`。
3. 選擇還原模式：**增量恢復**依檔案路徑覆蓋並保留其餘檔案，**覆蓋恢復**先清空所選類別再還原。
4. 點擊**全選**，或僅勾選需要還原的資料類別。
5. 點擊**開始恢復**或**覆蓋並恢復**。

## 區域網遷移

當來源端執行另一台 Luker APK 或 Termux 中的 Luker 伺服端時，可透過區域網路直接傳輸，無需打包 ZIP：

1. 在來源端開啟**使用者設定 → 帳號 → 遷移 → 遷出這臺的資料**，勾選類別並點擊**生成遷移連結**。
2. 在目標端開啟**使用者設定 → 帳號 → 遷移 → 遷入資料到這臺**，貼上一次性連結並點擊**開始遷移**。

原版 SillyTavern 缺少該傳輸端點，首次從原版遷入需使用上述 ZIP 流程，後續 Luker 裝置間遷移均可使用區域網遷移。

## 備選方案：手動複製到應用程式專屬目錄

當 ZIP 匯入報錯、系統選擇器無法選取檔案、需保留非標準目錄檔案或僅需替換單一檔案時，可採用手動複製。

Luker APK 的資料目錄位於 `/storage/emulated/0/Android/data/com.luker.app/files/luker-data/`，內部結構與 SillyTavern 的 `data/` 一致。

1. 在 Termux 中將資料與第三方擴充功能匯出至共用儲存：

   ```bash
   mkdir -p ~/storage/shared/Luker-migration
   cp -r ~/SillyTavern/data ~/storage/shared/Luker-migration/
   cp -r ~/SillyTavern/public/scripts/extensions/third-party ~/storage/shared/Luker-migration/
   ```

2. 先啟動一次 Luker APK，使系統初始化 `luker-data/` 目標目錄。
3. 進入系統**設定 → 應用程式 → Luker → 強制停止**，確保背景服務完全退出。
4. 使用檔案管理員進入 `/storage/emulated/0/Android/data/com.luker.app/files/luker-data/`，將 `data/` **內部**的全部檔案與子目錄複製到 `luker-data/` 中，使 `default-user/` 或多使用者模式下的各使用者目錄直接位於 `luker-data/` 下一層；全域第三方擴充功能複製至 `luker-data/extensions/third-party/`。

::: warning 切勿覆蓋 `_runtime-persist`
Luker APK 在 `luker-data/_runtime-persist/` 中維護執行期持久化檔案，複製時保留該目錄，切勿覆蓋或刪除。
:::

5. 重新啟動 Luker APK，確認角色卡、聊天紀錄、世界書、預設與 API 連線已還原。

### Android 11 及以上版本存取 `Android/data`

Android 11 及以上版本尤其是 Android 13、Android 14 及後續系統對 `Android/data` 實施嚴格的分區儲存限制，多數系統內建檔案管理員均無法直接讀寫該目錄。優先使用上文的**首次啟動匯入精靈**或**帳號 → 還原** ZIP 匯入。

確需手動複製時，可採用以下方式：

- 透過電腦連接 USB 使用裝置開放的 MTP 傳輸，或執行 ADB 推送命令：

  ```bash
  adb push ./data/. /sdcard/Android/data/com.luker.app/files/luker-data/
  ```

- 使用支援系統原生 DocumentsUI 選擇器或 Shizuku 授權的第三方檔案管理員存取 `Android/data`。

## 資料目錄速查

| 內容 | Termux 原路徑 | Luker APK 目標路徑 |
| --- | --- | --- |
| 資料根目錄 | `~/SillyTavern/data/` | `…/com.luker.app/files/luker-data/` |
| 角色卡 | `data/<user>/characters/` | `luker-data/<user>/characters/` |
| 聊天紀錄 | `data/<user>/chats/` | `luker-data/<user>/chats/` |
| 世界書 | `data/<user>/worlds/` | `luker-data/<user>/worlds/` |
| 預設 | `data/<user>/OpenAI Settings/` 等 | 同名子目錄 |
| API 金鑰 | `data/<user>/secrets.json` | 同名檔案 |
| 第三方擴充功能 | `public/scripts/extensions/third-party/` | `luker-data/extensions/third-party/` |
| 伺服端外掛 | `plugins/` | `luker-data/plugins/` |

單一使用者模式下 `<user>` 為 `default-user`；多使用者模式下每個帳號對應同名子目錄。

## 常見問題

**首次啟動未出現歡迎引導視窗**

引導視窗僅在全新資料目錄首次啟動時彈出。開啟**使用者設定 → 帳號 → 還原**，選取 `Download/sillytavern-data.zip`、選擇**增量恢復**、點擊**全選**後點擊**開始恢復**即可完成匯入。

**還原備份提示封存檔不匹配選定的還原類別**

封存檔內未能辨識到 `characters/`、`chats/`、`worlds/` 等子目錄。在 `~/SillyTavern/data` 內執行 `zip -r ... default-user`，或在 `~/SillyTavern` 內執行 `zip -r ... data`，切勿在 `~/` 目錄打包整個原始碼目錄。

**手動複製後角色卡清單為空**

檢查目錄層級：`luker-data/` 下應直接放置 `default-user/`，避免嵌套為 `luker-data/data/default-user/`。存在多餘 `data/` 目錄時將內部檔案上移一層。

**手動複製後白屏或啟動報錯**

`_runtime-persist/` 受損會引發啟動異常。刪除 `luker-data/_runtime-persist/` 後重啟 Luker 令其重建；若故障持續，在系統應用程式資訊中清除儲存空間資料後重新遷移。

**第三方擴充功能未載入**

確認擴充功能位於 `luker-data/extensions/third-party/<extension-name>/`，且目錄內包含 `manifest.json`。

## 與 SillyTavern 雙向相容

Luker 保持 SillyTavern 原有資料格式不變，僅在 `data/` 中追加 `.luker-state.<chat_id>.json` 等自身狀態檔案。遷回 Termux 上的 SillyTavern 時直接複製 `luker-data/` 內容即可，SillyTavern 會忽略未辨識的狀態檔案。

完整相容清單參閱[資料相容性](/zh-TW/getting-started/migration/from-sillytavern#資料相容性)。

## 相關頁面

- [Android App](/zh-TW/getting-started/clients/android)
- [快速開始](/zh-TW/getting-started/quick-start)
- [從 SillyTavern 遷移](/zh-TW/getting-started/migration/from-sillytavern)
