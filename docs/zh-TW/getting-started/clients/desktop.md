---
description: Luker 提供桌面版應用，讓 macOS、Windows 與 Linux 使用者以獨立應用的形式執行完整的 Luker 服務與介面。指南說明下載、安裝、首次啟動的系統安全提示放行、資料目錄位置與卸載。
---

# 桌面端 App

::: tip 桌面端 App 的作用
在 macOS、Windows 與 Linux 上以獨立桌面應用執行完整的 Luker 服務與介面，內建資料目錄管理與應用內更新。
:::

## 第一步：下載對應系統的安裝包

開啟 [GitHub Releases](https://github.com/funnycups/Luker/releases/latest)，展開頁面底部的 **Assets** 清單，依自己的電腦系統與處理器下載單一安裝包或免安裝壓縮包：

| 作業系統 | 安裝包 | 免安裝包 | 處理器判斷方式 |
| --- | --- | --- | --- |
| **macOS Apple 晶片** | `Luker-<version>-mac-arm64.dmg` | `Luker-<version>-mac-arm64.zip` | 左上角蘋果選單 → **關於這台 Mac** 顯示 Apple M 系列 |
| **macOS Intel 晶片** | `Luker-<version>-mac-x64.dmg` | `Luker-<version>-mac-x64.zip` | 左上角蘋果選單 → **關於這台 Mac** 顯示 Intel |
| **Windows 64 位元** | `Luker-<version>-win-x64.exe` | `Luker-<version>-win-x64.zip` | 一般 Intel 或 AMD 處理器電腦 |
| **Windows ARM** | `Luker-<version>-win-arm64.exe` | `Luker-<version>-win-arm64.zip` | 驍龍等 ARM 架構電腦 |
| **Linux 通用版** | `Luker-<version>-linux-x86_64.AppImage` | — | ARM64 裝置選擇 `arm64.AppImage` |
| **Debian / Ubuntu** | `Luker-<version>-linux-amd64.deb` | — | ARM64 裝置選擇 `arm64.deb` |
| **Fedora / openSUSE** | `Luker-<version>-linux-x86_64.rpm` | — | ARM64 裝置選擇 `aarch64.rpm` |

## 第二步：安裝並放行首次啟動提示

桌面端未購買付費程式碼簽署憑證，macOS 與 Windows 首次啟動時會彈出一次性安全提示，依系統放行即可正常執行。

### macOS

1. 雙擊 `.dmg` 檔案並將 **Luker** 拖入**應用程式**，或解壓縮 `.zip` 後將 `Luker.app` 移入**應用程式**。
2. 開啟**應用程式**並雙擊啟動 **Luker**。
3. 若彈出無法驗證開發者的提示，關閉彈窗後開啟**系統設定 → 隱私權與安全性**，找到關於 **Luker** 的項目點擊**仍要打開**並在二次確認彈窗中點擊**打開**。

### Windows

1. 雙擊 `.exe` 依安裝精靈完成安裝，或解壓縮 `.zip` 後直接執行 `Luker.exe`。
2. 若彈出 SmartScreen 安全提示視窗，點擊**其他資訊**，再點擊**仍要執行**；如被防毒軟體攔截，加入信任後重新啟動。

### Linux

在下載目錄開啟終端機，依所選格式執行對應命令。

**AppImage：**

```bash
chmod +x Luker-*-linux-*.AppImage
./Luker-*-linux-*.AppImage
```

在 Ubuntu 24.04 及以上版本若因沙盒權限無法啟動，附加 `--no-sandbox` 啟動；`.deb` 與 `.rpm` 套件可直接執行：

```bash
./Luker-*-linux-*.AppImage --no-sandbox
```

**Debian / Ubuntu `.deb`：**

```bash
sudo apt install ./Luker-*-linux-*.deb
luker
```

**Fedora / openSUSE `.rpm`：**

```bash
sudo dnf install ./Luker-*-linux-*.rpm
luker
```

## 第三步：完成首次啟動並驗證

1. 在首次啟動的資料目錄引導頁中，保留預設路徑，或選擇任意空目錄及既有 Luker 資料目錄，所選目錄不可與安裝目錄重疊。
2. 確認後內建本機服務啟動，視窗自動載入完整 Luker 介面。
3. 前往[儲存連線設定](/zh-TW/core/connections#儲存連線設定)設定模型介面即可開始對話。

## 資料目錄

各平台預設資料目錄路徑如下：

| 平台 | 路徑 |
| --- | --- |
| macOS | `~/Library/Application Support/Luker` |
| Windows | `%APPDATA%\Luker` |
| Linux | `~/.config/Luker` |

目錄內包含 `config.yaml`、`data/` 使用者資料與各使用者自動備份 `backups/`、伺服端遷移備份 `backups/`、`plugins/` 與 `extensions/third-party/`。

### 變更資料目錄

開啟**使用者設定 → 帳戶 → 儲存空間**，找到**資料目錄**並點擊**變更**，選擇空間充足的空目錄或既有 Luker 資料目錄。應用會自動遷移聊天、備份、外掛、擴充功能與 `config.yaml`，重新啟動並清理舊資料；若開啟了多使用者模式，遷移後重新登入即可。若啟動時所選目錄無法使用，應用提供重試、更換目錄與退出選項。

## 背景執行、更新與卸載

- **關閉視窗行為**：Windows 與 macOS 關閉視窗後服務與進行中的回覆繼續在背景執行。Windows 可透過系統匣圖示重新開啟視窗、開啟資料目錄或結束，Windows 11 可在系統匣摺疊面板中檢視圖示；macOS 點擊 Dock 圖示恢復視窗，透過頂部選單 **Luker → 開啟資料目錄**檢視檔案，按 `Cmd + Q` 徹底結束。Linux 關閉視窗時應用與服務同步結束。
- **應用內更新**：偵測到新版本時點擊介面提示中的**下載更新**，系統自動取得安裝包並交由系統安裝程式處理，Linux AppImage 直接原地替換並提示重新啟動。
- **儲存後端**：桌面端支援 `fs`、`mysql` 與 `postgres`，本機儲存請使用 `fs`。
- **原始碼啟動**：在程式碼倉根目錄執行 `npm run start:electron` 會與已安裝桌面端共用同一資料目錄。
- **解除安裝應用**：解除安裝程式僅移除應用本身並保留資料目錄，後續重新安裝自動沿用既有資料；如需徹底清除全部資料，解除安裝後手動刪除上述資料目錄。

## 相關頁面

- [快速開始](/zh-TW/getting-started/quick-start) —— 安裝 Luker 並設定首個 API 連線
- [基礎設定](/zh-TW/getting-started/deployment/configuration) —— 伺服端設定項說明
- [儲存後端](/zh-TW/getting-started/deployment/configuration#儲存後端) —— 支援的儲存引擎說明
