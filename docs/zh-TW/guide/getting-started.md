# 快速開始

本指南將幫助你在幾分鐘內啟動並執行 Luker。

Luker 可以執行在你自己的電腦或手機上。選擇適合你的方式即可，只需準備所選方式對應的依賴。所有方式都需要一個可用的 LLM API（OpenAI、Claude、Google Gemini、本機模型等）。

## 獨立 App

在原生應用程式中執行 Luker 介面。Full 完整版在應用程式內打包本機 Luker 服務，行動端還提供用於連線既有遠端伺服器的 Lite 輕量版。

| 平台 | 取得方式 | 所需依賴 |
| --- | --- | --- |
| 桌面端（macOS、Windows、Linux） | [桌面端 App](/zh-TW/guide/desktop) | 無 |
| Android | [Android App](/zh-TW/guide/android) | 無 |
| iOS | [自簽名 IPA](/zh-TW/guide/ios) | 一台電腦，用於首次安裝 AltStore 或 SideStore |
| HarmonyOS | [從原始碼建置](/zh-TW/guide/harmonyos) | Node.js >= 24.0、DevEco Studio |

iPhone 與 iPad 透過自簽名 IPA 安裝，不經過 App Store。

### 行動端 Full 與 Lite 版本

Android、iOS 與 HarmonyOS 均提供兩個版本：

- **Full 完整版**：內建本機 Luker 服務，可在裝置上獨立執行，也可連線遠端 Luker 伺服器。
- **Lite 輕量版**：移除內建本機服務，安裝包更小，專門用於連線已部署的遠端 Luker 伺服器。Lite 使用獨立的應用程式識別碼，可與完整版同時安裝在同一台裝置上。

桌面端應用程式始終內建本機服務。

## Docker

適合伺服器部署或希望開箱即用的使用者。Luker 提供了預建置的 Docker 映像檔，需要安裝 Docker。

### 1. 建立 `docker-compose.yml`

在你希望存放資料的目錄下建立 `docker-compose.yml`：

```yaml
services:
  luker:
    image: ghcr.io/funnycups/luker:latest
    container_name: luker
    ports:
      - 127.0.0.1:8000:8000
    volumes:
      - ./plugins:/home/node/app/plugins
      - ./config:/home/node/app/config
      - ./data:/home/node/app/data
      - ./extensions:/home/node/app/public/scripts/extensions/third-party
    restart: unless-stopped
```

### 2. 啟動容器

```bash
docker compose up -d
```

::: warning 連接埠綁定與安全防護
預設設定將連接埠綁定到 `127.0.0.1:8000`，僅允許本機存取。如需遠端存取，請將 `127.0.0.1:8000:8000` 改為 `0.0.0.0:8000:8000`，並確保做好以下安全防護：

- **反向代理 + HTTPS**：透過 Nginx 等反向代理提供 HTTPS 加密
- **啟用登入機制**：開啟 Basic Auth（`basicAuthMode: true`）或多使用者登入（`enableUserAccounts: true`），防止未授權存取。詳見 [基礎設定](/zh-TW/guide/configuration#認證與多使用者)
:::

### 3. 更新映像檔

```bash
docker compose pull
docker compose up -d
```

## npm

透過全域 CLI 命令安裝並啟動 Luker，需要 Node.js >= 24.0。

### 1. 安裝

```bash
npm install -g @funnycups/luker
```

如需安裝預發布版或開發快照，可在套件名稱後指定頻道標籤：

```bash
# 預發布版
npm install -g @funnycups/luker@rc

# release 分支最新開發快照
npm install -g @funnycups/luker@dev
```

::: tip SQLite 儲存引擎
npm 11 預設跳過原生擴充套件的安裝指令碼。如需使用 SQLite 儲存引擎，安裝時附帶 `--allow-scripts=better-sqlite3`：

```bash
npm install -g --allow-scripts=better-sqlite3 @funnycups/luker
```
:::

### 2. 啟動服務

```bash
luker
```

### 3. 資料目錄

`luker` 命令將設定檔、使用者資料、伺服端外掛、備份與全域第三方擴充功能統一存放在應用程式資料目錄下：

| 平台 | 路徑 |
| --- | --- |
| macOS | `~/Library/Application Support/Luker` |
| Windows | `%LOCALAPPDATA%\Luker\Data` |
| Linux | `~/.local/share/Luker` |

### 4. 更新

發現新版本時，確認應用內更新提示即可安裝目標版本，完成後重啟 `luker` 程序。也可透過命令列直接更新：

```bash
npm install -g @funnycups/luker
```

## Git Clone

適合希望自行管理和更新的使用者，需要 Node.js >= 24.0 和 Git。

### 1. 複製儲存庫

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
```

### 2. 安裝依賴

```bash
npm install
```

### 3. 啟動服務

```bash
node server.js
```

你也可以使用儲存庫提供的啟動腳本，它會自動安裝依賴並啟動：

```bash
bash start.sh
```

::: tip 其他執行環境
Luker 也支援透過 Deno 或 Bun 啟動：
```bash
# Deno
npm run start:deno

# Bun
npm run start:bun
```
:::

### 4. 更新

```bash
git pull
npm install
```

## 首次設定

### 存取 Luker

啟動成功後，在瀏覽器中存取：

```
http://localhost:8000
```

::: tip 獨立 App 使用者
桌面端與行動端 Full 版本在開啟後直接顯示完整介面。行動端 Lite 版本首次啟動時提示輸入遠端 Luker 伺服器位址。
:::

### 設定 API 連線

首次進入 Luker 後，你需要設定至少一個 LLM API 才能開始對話：

1. 點擊頂部的 **API 連線** 圖示
2. 選擇你的 API 類型（如 OpenAI、Claude 等）
3. 填入 API 地址和金鑰
4. 測試連線是否成功

詳細說明請參閱 [API 連線設定](/zh-TW/basics/connections)。

### 選擇或匯入角色卡

設定好 API 後，你可以：

- 從角色卡列表中選擇一個角色開始對話
- 點擊 **匯入** 按鈕，匯入 `.png` 或 `.json` 格式的角色卡檔案

了解更多請參閱 [角色卡基礎](/zh-TW/basics/character-cards)。

## 從 SillyTavern 遷移

Luker 完全相容 SillyTavern 的資料。如果你是 SillyTavern 使用者，可以直接將 `data` 目錄複製到 Luker 中使用。如果之後不想用 Luker 了，也可以隨時降級回 SillyTavern，資料不會被破壞。

::: warning 備份提醒
雖然 Luker 相容 SillyTavern 資料，遷移前建議做好備份。
:::

詳細遷移指南請參閱 [從 SillyTavern 遷移](/zh-TW/guide/migration)。

## 下一步

- [設定 API 連線](/zh-TW/basics/connections) —— 連接你的 LLM 服務
- [了解角色卡](/zh-TW/basics/character-cards) —— 開始你的第一次角色扮演
- [從 SillyTavern 遷移](/zh-TW/guide/migration) —— 如果你是 SillyTavern 使用者
- [了解使用者設定新增功能](/zh-TW/features/user-settings-additions) —— 資料目錄、備份、同步與儲存工具
