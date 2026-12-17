---
description: Luker 提供鴻蒙應用 Full 完整版與 Lite 輕量版兩個變體。指南說明從原始碼建置 HAP、設定套件名稱、簽名並安裝到裝置的完整步驟。
---

# HarmonyOS App

> **為什麼必須自己建置？** 鴻蒙的開發者工具必須登入華為帳號才能下載，且其授權禁止再散布。公開 CI 服務因此無法合法建置鴻蒙應用，沒有可直接安裝的 HAP 可供下載，只能從原始碼建置。簽名與安裝同樣依賴這些工具，每一步都繞不開華為開發者帳號。若鴻蒙生態允許，Luker 會直接發佈現成的 HAP。

Luker 提供從原始碼建置的鴻蒙應用，包含兩個使用獨立套件名稱、可在同一台裝置上同時安裝的版本：

- **Full 完整版**：內建本機 Luker 服務與介面，可在裝置上獨立執行，也支援連線遠端 Luker 伺服器。
- **Lite 輕量版**：移除內建服務與前端打包資源，體積更小，建置時跳過 Node.js 依賴安裝與執行時打包，專門用於連線已部署的遠端 Luker 伺服器。

## 從原始碼建置

### 先決條件

- Node.js 24 或更高版本，建置 Full 完整版或同時建置兩個版本時需要
- DevEco Studio，安裝並登入一次，它提供鴻蒙工具鏈與 `hvigorw`

### 設定套件名稱

兩個版本分別設定套件名稱：

- **Full 完整版**預設套件名稱為 `com.luker.hmos`，在 `harmony-app/AppScope/app.json5` 中設定。
- **Lite 輕量版**預設套件名稱為 `com.luker.hmos.lite`，在 `harmony-app/build-profile.json5` 的 `lite` product 項目中設定。

鴻蒙應用程式的套件名稱在 AppGallery 內必須全域唯一，且不能與其他 Android 應用程式重複，因此請在建置前換成你自己的套件名稱。如果 AppGallery 提示名稱已被使用，換一個並同步修改對應設定檔。

套件名稱至少包含三段，以點號分隔，每段只能使用字母、數字與底線。以下保留字不能單獨作為一段：`oh`、`ohos`、`harmony`、`harmonyos`、`openharmony`、`system`。例如 `com.yourname.luker` 可用，`com.yourname.harmony` 不可用。

APP ID 建立後套件名稱不能修改，填寫時必須與這裡設定的套件名稱一致。

### macOS 與 Linux

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
bash harmony-app/scripts/build.sh --flavor full
# 或建置 Lite 輕量版、同時建置兩個版本：
# bash harmony-app/scripts/build.sh --flavor lite
# bash harmony-app/scripts/build.sh --flavor both
```

### Windows

```powershell
git clone https://github.com/funnycups/Luker.git
cd Luker
powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor full
# 或建置 Lite 輕量版、同時建置兩個版本：
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor lite
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor both
```

建置完成後，未簽名的 HAP 輸出在 `harmony-app/dist/` 目錄下：

- Full 完整版：`harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap`
- Lite 輕量版：`harmony-app/dist/Luker-<version>-harmonyos-lite-unsigned.hap`

## 簽名與安裝

### 1. 建立應用

登入 [AppGallery Connect](https://developer.huawei.com/consumer/en/service/josp/agc/index.html)，進入 **憑證、App ID 和 Profile**，選擇 **HarmonyOS**，建立應用。填寫應用名稱、對應版本設定的套件名稱以及其餘應用資訊；Full 完整版填寫 `harmony-app/AppScope/app.json5` 中的套件名稱，Lite 輕量版填寫 `harmony-app/build-profile.json5` 中的套件名稱。

### 2. 建立簽名憑證

在 DevEco Studio 裡產生金鑰與憑證請求檔：依序選擇 **Build** → **Generate Key and CSR**，設定金鑰庫名稱與路徑、金鑰庫密碼、金鑰別名與金鑰密碼。

然後建立憑證與描述檔：

1. 在 **憑證** 下建立 **偵錯** 憑證，上傳 `.csr` 檔案，下載產生的 `.cer` 檔案。
2. 連接裝置，執行 `hdc shell bm get --udid` 讀取裝置 UDID。在 **裝置** 下用該 UDID 新增裝置。
3. 在 **Profile** 下為這個套件名稱建立 **偵錯** 描述檔，選擇憑證與裝置，下載 `.p7b` 檔案。

### 3. 簽名 HAP

用鴻蒙 SDK 裡的 `hap-sign-tool.jar` 為建置出的 HAP 簽名：

```bash
java -jar hap-sign-tool.jar sign-app \
  -keyAlias <金鑰別名> \
  -signAlg SHA256withECDSA \
  -mode localSign \
  -appCertFile <憑證>.cer \
  -profileFile <描述檔>.p7b \
  -inFile harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap \
  -keystoreFile <金鑰庫>.p12 \
  -outFile luker-signed.hap \
  -keyPwd <金鑰密碼> \
  -keystorePwd <金鑰庫密碼>
```

### 4. 安裝 HAP

在裝置上啟用 **開發者選項** 與 **USB 偵錯**，連接裝置後安裝：

```bash
hdc install -r luker-signed.hap
```

::: tip
也可以用 DevEco Studio 完成簽名與安裝：開啟專案，Full 完整版選擇 `default` product、Lite 輕量版選擇 `lite` product，在 **File** → **Project Structure** → **Signing Configs** 裡設定自動簽名，再在已連接的裝置上執行應用。
:::

::: warning
偵錯描述檔只能安裝到其中已登記 UDID 的裝置。若要在另一台裝置上安裝，需在 AppGallery Connect 裡把該裝置加入描述檔並重新下載。
:::

## 使用方式

- **Full 完整版**：開啟後自動啟動內建 Luker 服務並載入完整介面，直接在裝置上設定 API 連線、匯入角色卡並開始對話。
- **Lite 輕量版**：首次啟動顯示引導頁面並彈出設定視窗，輸入遠端或區域網路 `http://` 或 `https://` Luker 伺服器位址後即可進入介面，後續啟動直接連線已儲存的伺服器。

在兩個版本中均可透過**使用者設定** → **通知與執行** → **應用程式與背景執行** → **伺服器位址**、**使用者設定**頂列的**端點**按鈕或系統通知上的**端點**操作修改及切換伺服器位址。

在**使用者設定** → **通知與執行** → **應用程式與背景執行**中開啟**行動端後台保活**後，切換至背景時可維持本機與遠端伺服器連線的請求存活。

## 與桌面版的功能差異

鴻蒙版本與桌面版在功能上基本一致，你可以使用所有核心功能，包括多 API 連線、角色卡管理、世界書、預設等。

由於行動裝置的螢幕尺寸和互動方式不同，部分介面佈局會自動適配行動端顯示。

## 相關頁面

- [快速開始](/zh-TW/guide/getting-started) —— 完整的安裝指南
- [基礎設定](/zh-TW/guide/configuration) —— 設定項說明
