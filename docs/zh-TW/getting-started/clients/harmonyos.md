---
description: Luker 提供鴻蒙應用 Full 完整版與 Lite 輕量版兩個變體。指南說明兩版差異、從原始碼建置 HAP、設定套件名稱、簽名並安裝到裝置的完整步驟。
---

# HarmonyOS App

::: tip HarmonyOS App 的作用
透過 DevEco Studio 與鴻蒙 SDK 從原始碼建置原生鴻蒙應用，提供內建本機服務的 **Full 完整版**與僅連遠端的 **Lite 輕量版**，支援後台保活與伺服器位址切換。
:::

> **為什麼必須自行建置？** 鴻蒙開發者工具必須登入華為帳號才能下載，且授權協議禁止再散布。公開 CI 服務無法發佈預先建置的 HAP，因此需使用華為官方工具在本機完成原始碼建置、簽名與安裝。

## Full 完整版與 Lite 輕量版差異

兩個版本使用獨立套件名稱，可在同一台鴻蒙裝置上共存安裝：

| 版本 | 應用名稱 | 內建本機服務 | 建置依賴 | 適用情境 |
| --- | --- | --- | --- | --- |
| **Full 完整版** | `Luker` | 包含內建本機 Luker 服務，可手機獨立執行，也支援連線遠端伺服器 | Node.js 24+、Git、DevEco Studio | 在鴻蒙手機或平板上獨立執行 |
| **Lite 輕量版** | `Luker Lite` | 移除內建服務與前端打包資源，體積更小，建置時跳過 Node.js 依賴安裝與執行階段打包 | Git、DevEco Studio | 僅連線已部署的區域網路或遠端 Luker 伺服器 |

## 第一步：安裝所需工具

1. 前往 [Node.js 官網](https://nodejs.org/) 下載並安裝 **Node.js 24 及以上** LTS 版本，保持預設安裝選項；建置 **Full 完整版**或同時建置兩個版本時需要。
2. 前往 [Git 官網](https://git-scm.com/downloads) 安裝 **Git**；macOS 首次在終端機執行 `git` 時也會自動提示安裝命令列工具。
3. 前往 [華為開發者聯盟 — DevEco Studio](https://developer.huawei.com/consumer/en/deveco-studio/) 下載並安裝 **DevEco Studio**，首次開啟完成 SDK 初始化並使用華為開發者帳號登入。
4. 開啟終端機視窗驗證安裝結果：
   - **Windows**：按 `Win + R`，輸入 `powershell` 後按 Enter。
   - **macOS**：按 `Cmd + Space`，輸入 `終端機` 或 `Terminal` 後按 Enter。
   - **Linux**：開啟系統終端機或按 `Ctrl + Alt + T`。

```bash
node -v
git --version
```

確認第一條命令輸出 `v24.x.x` 及以上版本號，第二條命令正常輸出 Git 版本號。

## 第二步：下載 Luker 原始碼

在剛開啟的 PowerShell 或終端機視窗中執行以下命令複製倉庫並進入目錄：

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
```

確認目前路徑已進入新建立的 `Luker` 目錄。

## 第三步：修改唯一套件名稱

AppGallery Connect 要求鴻蒙應用套件名稱在全部鴻蒙與 Android 應用中全域唯一，且至少包含三段以點分隔的識別碼，僅允許字母、數字與底線。獨立分段禁止使用 `oh`、`ohos`、`harmony`、`harmonyos`、`openharmony`、`system`——例如 `com.yourname.luker` 合法，而 `com.yourname.harmony` 會被拒絕。

在 AppGallery Connect 建立 APP ID 後套件名稱無法修改，建置前請將範例中的 `yourname` 替換為個人唯一識別碼：

- **建置 Full 完整版**：開啟 `harmony-app/AppScope/app.json5`，修改預設值為 `com.luker.hmos` 的 `"bundleName"` 這一行：

```json5
// 修改前
"bundleName": "com.luker.hmos",

// 修改後（將 yourname 替換為個人唯一識別碼）
"bundleName": "com.yourname.luker",
```

- **建置 Lite 輕量版**：開啟 `harmony-app/build-profile.json5`，找到 `"name": "lite"` 產品區塊，修改預設值為 `com.luker.hmos.lite` 的 `"bundleName"` 這一行：

```json5
// 修改前
"bundleName": "com.luker.hmos.lite",

// 修改後（將 yourname 替換為個人唯一識別碼）
"bundleName": "com.yourname.luker.lite",
```

儲存檔案。

## 第四步：建置未簽名 HAP 安裝包

確保終端機位於 `Luker` 根目錄，依作業系統執行對應命令；如需建置 Lite 版將 `full` 改為 `lite`，同時建置兩版則改為 `both`。

**macOS 與 Linux 終端機：**

```bash
bash harmony-app/scripts/build.sh --flavor full
# 或建置 Lite 版 / 同時建置兩個版本：
# bash harmony-app/scripts/build.sh --flavor lite
# bash harmony-app/scripts/build.sh --flavor both
```

**Windows PowerShell：**

```powershell
powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor full
# 或建置 Lite 版 / 同時建置兩個版本：
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor lite
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor both
```

等待腳本執行完畢，檢查 `harmony-app/dist/` 目錄下已產生對應未簽名檔案：

- Full 完整版：`harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap`
- Lite 輕量版：`harmony-app/dist/Luker-<version>-harmonyos-lite-unsigned.hap`

## 第五步：連接裝置並取得 UDID

1. 在鴻蒙手機上開啟**設定 → 關於手機**，連續點擊版本號 7 次開啟**開發人員選項**。
2. 開啟**設定 → 系統 → 開發人員選項**，開啟 **USB 偵錯**。
3. 使用傳輸線連接手機與電腦，在手機彈出的授權視窗點擊**允許**。
4. 在 PowerShell 或終端機執行以下命令確認連線並讀取裝置 UDID：

```bash
hdc list targets
hdc shell bm get --udid
```

複製第二條命令輸出的 UDID 字串，供手動簽名登錄裝置時使用。

## 第六步：簽名並安裝到裝置

### 方案 A：使用 DevEco Studio 自動簽名與安裝

1. 開啟 DevEco Studio，點擊 **Open**，選擇 `Luker/harmony-app` 目錄。
2. 在頂部工具列選擇目標產物：`default` 對應 **Full 完整版**，`lite` 對應 **Lite 輕量版**，並確認已選取已連接的鴻蒙手機。
3. 點擊 **File → Project Structure → Signing Configs**，勾選 **Automatically generate signature**，依提示登入華為開發者帳號完成自動簽名。
4. 點擊 **Apply** 與 **OK** 儲存設定，點擊工具列綠色 **Run** 按鈕即可自動簽名並安裝到裝置。

### 方案 B：透過 AppGallery Connect 手動簽名與安裝

1. 登入 [AppGallery Connect](https://developer.huawei.com/consumer/en/service/josp/agc/index.html)，進入**憑證、APP ID 與 Profile**，選擇 **HarmonyOS** 建立應用，填寫與第三步完全一致的 `bundleName`。
2. 在 DevEco Studio 點擊 **Build → Generate Key and CSR** 產生 `.p12` 金鑰庫與 `.csr` 憑證簽署要求檔案，記下金鑰庫密碼、金鑰別名與金鑰密碼。
3. 返回 AppGallery Connect 完成三項設定：
   - 在**憑證**頁面建立**偵錯**憑證，上傳 `.csr` 後下載 `.cer` 檔案。
   - 在**裝置**頁面登錄第五步複製的手機 UDID。
   - 在 **Profile** 頁面為該 `bundleName` 建立**偵錯** Profile，勾選上述憑證與裝置並下載 `.p7b` 檔案。
4. 在 `Luker` 根目錄使用鴻蒙 SDK 內的 `hap-sign-tool.jar` 執行簽名，將尖括號參數替換為實際檔案路徑與密碼：

```bash
java -jar hap-sign-tool.jar sign-app \
  -keyAlias <key-alias> \
  -signAlg SHA256withECDSA \
  -mode localSign \
  -appCertFile <certificate>.cer \
  -profileFile <profile>.p7b \
  -inFile harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap \
  -keystoreFile <keystore>.p12 \
  -outFile luker-signed.hap \
  -keyPwd <key-password> \
  -keystorePwd <keystore-password>
```

5. 執行安裝命令將已簽名 HAP 推送到裝置：

```bash
hdc install -r luker-signed.hap
```

確認終端機輸出 `install bundle successfully`。

::: warning
偵錯 Profile 僅允許安裝到已登錄 UDID 的裝置。安裝到其他裝置前，需先在 AppGallery Connect 將新裝置加入 Profile 並重新下載 `.p7b` 檔案。
:::

## 第七步：啟動、切換端點與後台保活

- **Full 完整版**：應用自動啟動內建 Luker 服務並載入完整介面，前往[儲存連線設定](/zh-TW/core/connections#儲存連線設定)填寫 API 金鑰後即可開始對話。
- **Lite 輕量版**：首次啟動顯示歡迎介面並彈出伺服器位址設定視窗，填寫區域網路或遠端 `http://` 或 `https://` 位址如 `http://192.168.1.23:8000` 並儲存，後續啟動自動直連已儲存位址。

兩個版本均可隨時在**使用者設定 → 通知與執行 → 應用程式與背景執行 → 伺服器位址**、**使用者設定**頂列的**端點**或通知列的**端點**操作中切換伺服器。

在**使用者設定 → 通知與執行 → 應用程式與背景執行**中開啟**行動端後台保活**，可在切入背景時維持本機或遠端伺服器的進行中請求。

## 與桌面版的功能對比

鴻蒙版與桌面版功能保持一致，涵蓋多 API 連線、角色卡管理、世界書、預設與各類擴充功能，並針對行動端螢幕尺寸與觸控互動最佳化了介面版面。

## 相關頁面

- [快速開始](/zh-TW/getting-started/quick-start) —— 完整安裝與首次對話指南
- [基礎設定](/zh-TW/getting-started/deployment/configuration) —— 伺服端設定項說明
