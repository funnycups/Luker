# 快速開始

::: tip 從安裝到首次對話
在電腦、手機或伺服器上安裝並啟動 Luker，設定大型語言模型服務並儲存**連線設定檔**，載入角色卡即可傳送首則訊息。
:::

::: quick

## 前置準備 {#quick-prerequisites}

準備一個可用的大型語言模型 API 金鑰或已啟動的本機推理服務位址：

- **OpenAI**：前往 [platform.openai.com](https://platform.openai.com) 建立 API 金鑰
- **Anthropic Claude**：前往 [console.anthropic.com](https://console.anthropic.com) 建立 API 金鑰
- **Google AI Studio Gemini**：前往 [aistudio.google.com](https://aistudio.google.com) 取得 API 金鑰
- **OpenRouter**：前往 [openrouter.ai](https://openrouter.ai) 建立 API 金鑰

## 第一步：安裝並啟動 Luker {#quick-install}

從以下方式任選其一安裝並啟動。

### 方式一：獨立 App {#quick-option-app}

1. 開啟 [Luker GitHub Releases](https://github.com/funnycups/Luker/releases/latest) 下載對應安裝包：
   - **Windows**：下載 `.exe` 安裝程式
   - **macOS**：下載 `.dmg` 映像檔
   - **Linux**：下載 `.AppImage` 或 `.deb` 安裝包
   - **Android**：下載內建本機服務的 `Full` 版 `.apk`
2. 安裝並開啟 Luker，桌面端與 Android Full 完整版啟動後直接進入主介面。
3. iPhone / iPad 或鴻蒙裝置參閱 [iOS 用戶端](/zh-TW/getting-started/clients/ios) 或 [HarmonyOS 用戶端](/zh-TW/getting-started/clients/harmonyos)。

### 方式二：npm 命令列 {#quick-option-npm}

1. 前往 [nodejs.org](https://nodejs.org/) 下載並安裝 **Node.js 24.0 及以上版本**。
2. 開啟終端機：
   - **Windows**：按 `Win + R`，輸入 `powershell` 後按 `Enter`。
   - **macOS**：按 `Cmd + Space`，搜尋並開啟「終端機」。
   - **Linux**：開啟系統終端機應用程式。
3. 執行以下命令確認 Node.js 版本不低於 `v24.0.0`：

   ```bash
   node -v
   ```

4. 全域安裝 Luker：

   ```bash
   npm install -g @funnycups/luker
   ```

5. 啟動伺服端：

   ```bash
   luker
   ```

6. 待終端機輸出監聽 `8000` 連接埠後，在瀏覽器開啟 `http://localhost:8000`。

### 方式三：Docker {#quick-option-docker}

1. 前往 [docker.com](https://www.docker.com/products/docker-desktop/) 安裝並啟動 Docker。
2. 開啟終端機：Windows 按 `Win + R` 輸入 `powershell` 按 `Enter`，macOS 與 Linux 開啟系統終端機；建立並進入資料目錄：

   ```bash
   mkdir luker
   cd luker
   ```

3. 在該目錄下新建 `docker-compose.yml`，貼上以下內容並儲存：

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

4. 啟動容器：

   ```bash
   docker compose up -d
   ```

5. 在瀏覽器開啟 `http://localhost:8000`。

## 第二步：設定 API 並儲存連線設定檔 {#quick-api}

1. 點擊頂列的**API 連線**。
2. 在 **API** 中選擇**聊天補全**，在**聊天補全來源**中選擇對應供應商，如 **OpenAI**、**Claude**、**Google AI Studio**、**OpenRouter** 或**自定義**。
3. 填入 API 金鑰；若使用自訂介面或相容介面，同時在**API 接入點 → Base URL** 填入服務位址。
4. 點擊**連線**，待狀態顯示已連線後在模型下拉選單中選擇模型。
5. 向下捲動至**連線設定檔 → 對話**，點擊**建立新的連線設定檔**。

![在 API 連線面板中儲存連線設定檔](/images/connections/01-save-profile.png)

6. 在彈窗中輸入易於辨識的名稱如 `主力模型` 並確認儲存。記憶圖、多 Agent 編排、AI 插圖、聯網搜尋與 TTS 對白歸屬等背景外掛均僅從已儲存的連線設定檔中選用模型，詳見[儲存連線設定](/zh-TW/core/connections#儲存連線設定)。

![建立連線設定檔彈窗，顯示介面、模型、金鑰摘要與設定檔名稱](/images/connections/01b-create-profile-dialog.png)

## 第三步：選擇或匯入角色卡 {#quick-character}

1. 點擊頂列的**角色管理**。
2. 點擊清單中的既有角色進入對話，或點擊**由本機檔案匯入角色**並從本機選取 `.png` 或 `.json` 角色卡檔案。

![角色管理面板，展示角色卡欄位與匯入操作](/images/character-cards/01-character-editor.png)

## 第四步：傳送首則訊息 {#quick-first-message}

1. 在頁面底部的訊息輸入框中輸入開場內容。
2. 點擊**發送**或按 `Enter` 鍵傳送。

## 遷移既有 SillyTavern 資料 {#quick-migration}

- 從 PC、Linux、Docker 或 Termux 同端遷移：參閱[從 SillyTavern 遷移](/zh-TW/getting-started/migration/from-sillytavern)。
- 從 Termux 上的 SillyTavern 遷移到 Android APK：參閱[從 Termux 遷移到 APK](/zh-TW/getting-started/migration/from-termux)。

## 驗證效果 {#quick-verify}

**API 連線**顯示已連線，已儲存的設定檔名稱出現在**連線設定檔**下拉清單中，且所選角色在聊天視窗內正常回覆。

:::

::: full

Luker 可執行在電腦、手機或伺服器上。依需求選用以下安裝方式，並準備可用的 LLM API，例如 OpenAI、Claude、Google Gemini、OpenRouter 或本機推理服務。

## 獨立 App

在原生應用程式中執行 Luker 介面。Full 完整版在應用程式內打包本機 Luker 服務，行動端同時提供用於連線既有遠端伺服器的 Lite 輕量版。

| 平台 | 取得方式 | 所需依賴 |
| --- | --- | --- |
| 桌面端：macOS、Windows、Linux | [桌面端 App](/zh-TW/getting-started/clients/desktop) | 無 |
| Android | [Android App](/zh-TW/getting-started/clients/android) | 無 |
| iOS | [自簽名 IPA](/zh-TW/getting-started/clients/ios) | 一台電腦，用於首次安裝 AltStore 或 SideStore |
| HarmonyOS | [從原始碼建置](/zh-TW/getting-started/clients/harmonyos) | Node.js >= 24.0、DevEco Studio |

iPhone 與 iPad 透過自簽名 IPA 安裝。

### 行動端 Full 與 Lite 版本

Android、iOS 與 HarmonyOS 均提供兩個版本：

- **Full 完整版**：內建本機 Luker 服務，可在裝置上獨立執行，也可連線遠端 Luker 伺服器。
- **Lite 輕量版**：移除內建本機服務，安裝包更小，專用於連線已部署的遠端 Luker 伺服器。Lite 使用獨立的應用程式識別碼，可與完整版同時安裝在同一台裝置上。

桌面端應用程式內建本機服務。

## Docker

Luker 提供預建置的 Docker 映像檔，適用於伺服器或容器化部署，需要安裝 Docker。

### 1. 建立 `docker-compose.yml`

在存放資料的目錄下建立 `docker-compose.yml`：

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
預設設定將連接埠綁定至 `127.0.0.1:8000`，僅允許本機存取。改為 `0.0.0.0:8000:8000` 開放遠端存取前，須設定以下安全措施：

- **反向代理與 HTTPS**：透過 Nginx 等反向代理提供 HTTPS 加密。
- **啟用登入鑑權**：開啟 Basic Auth（`basicAuthMode: true`）或多使用者登入（`enableUserAccounts: true`），詳見[基礎設定](/zh-TW/getting-started/deployment/configuration#認證與多使用者)。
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

安裝預發布版或開發快照時，在套件名稱後指定頻道標籤：

```bash
# 預發布版
npm install -g @funnycups/luker@rc

# release 分支最新開發快照
npm install -g @funnycups/luker@dev
```

::: tip SQLite 儲存引擎
npm 11 預設跳過原生擴充套件的安裝指令碼。使用 SQLite 儲存引擎時，安裝命令附帶 `--allow-scripts=better-sqlite3`：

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

直接從原始碼儲存庫安裝並手動更新，需要 Node.js >= 24.0 與 Git。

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

也可執行儲存庫提供的啟動腳本，自動安裝依賴並啟動服務：

```bash
bash start.sh
```

::: tip 其他執行環境
Luker 支援透過 Deno 或 Bun 啟動：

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

伺服端啟動完成後，在瀏覽器中開啟：

```text
http://localhost:8000
```

::: tip 獨立 App 使用者
桌面端與行動端 Full 完整版啟動後直接顯示主介面。行動端 Lite 輕量版首次啟動時提示輸入遠端 Luker 伺服器位址。
:::

### 設定 API 連線並儲存設定檔

1. 開啟頂列**API 連線**面板。
2. 選擇**聊天補全**或**文字補全**，並選擇供應商。
3. 填入 API 金鑰與選填的**API 接入點 → Base URL**，點擊**連線**後選擇模型。
4. 在下方**連線設定檔 → 對話**中點擊**建立新的連線設定檔**，輸入名稱並儲存。

儲存**連線設定檔**後，記憶圖、多 Agent 編排、圖像生成與 AI 插圖、TTS NPC 對白歸屬、聯網搜尋與工作台均可在下拉選單中選用該模型。詳見[儲存連線設定](/zh-TW/core/connections#儲存連線設定)。

### 選擇或匯入角色卡

開啟頂列**角色管理**面板：

- 在角色清單中點擊任意角色開啟對話。
- 點擊**由本機檔案匯入角色**，匯入 `.png` 或 `.json` 格式的角色卡。

詳見[角色卡基礎](/zh-TW/core/characters/cards)。

### 傳送首則訊息

在底部訊息輸入框輸入內容，點擊**發送**或按 `Enter` 鍵傳送。

## 從 SillyTavern 遷移

Luker 完整相容 SillyTavern 資料格式，直接複製 `data/` 目錄即可遷入，隨時可遷回 SillyTavern。

::: warning 遷移前先備份
開始遷移前先備份 SillyTavern 的 `data/` 目錄。
:::

- 伺服端、桌面端、Docker 與 Termux 同端遷移：[從 SillyTavern 遷移](/zh-TW/getting-started/migration/from-sillytavern)
- Termux 上的 SillyTavern 遷移到 Android APK：[從 Termux 遷移到 APK](/zh-TW/getting-started/migration/from-termux)

## 下一步

- [API 連線](/zh-TW/core/connections) —— 設定大型語言模型服務並儲存連線設定檔
- [角色卡基礎](/zh-TW/core/characters/cards) —— 匯入、編輯與管理角色卡
- [從 SillyTavern 遷移](/zh-TW/getting-started/migration/from-sillytavern) —— 匯入原有 SillyTavern 資料
- [使用者設定與介面](/zh-TW/core/settings/user-settings) —— 調整外觀、備份、同步與儲存工具

:::
