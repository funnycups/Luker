# 從 SillyTavern 遷移

::: tip 完整相容 SillyTavern 資料
Luker 直接讀取 SillyTavern 的角色卡、聊天記錄、世界書、預設、人設、API 金鑰與第三方擴充功能；複製資料目錄並遷移自訂設定即可完成切換。
:::

::: info 適用範圍
本指南適用於 PC、Linux、Docker 及 Termux 上的 SillyTavern 遷至同環境 Luker，兩端共用檔案系統。Android 上從 Termux 上的 SillyTavern 遷至 Luker APK，依[從 Termux 遷移到 APK](/zh-TW/getting-started/migration/from-termux)操作。
:::

::: quick

## 第一步：停止 SillyTavern 並備份資料 {#quick-backup}

1. 停止正在執行的 SillyTavern 服務，在原視窗按 `Ctrl + C` 或停止對應 Docker 容器。
2. 先將原 `SillyTavern/data` 資料夾複製一份備份為 `SillyTavern-data-backup`，可透過下方方式一圖形介面直接複製貼上，或透過方式二終端機命令備份。

## 第二步：安裝 Luker 並確認資料目錄 {#quick-install}

依[快速開始](/zh-TW/getting-started/quick-start)安裝 Luker（支援獨立 App、npm 命令列、Git Clone 或 Docker），記錄 Luker 的資料目錄路徑：

- **桌面端 App / npm 全域命令 `luker`**：
  - Windows：`%LOCALAPPDATA%\Luker\Data\data`
  - macOS：`~/Library/Application Support/Luker/data`
  - Linux：`~/.local/share/Luker/data`
- **Git Clone**：儲存庫內的 `Luker/data`
- **Docker**：`docker-compose.yml` 同層目錄下的 `./data`

## 第三步：複製資料目錄與全域擴充功能 {#quick-copy}

任選**方式一**圖形介面檔案管理員操作，或**方式二**終端機命令複製。

### 方式一：透過檔案總管或 Finder 直接複製貼上 {#quick-copy-gui}

- **Windows 檔案總管**：
  1. 開啟檔案總管，進入原 `SillyTavern\data` 資料夾。
  2. 按 `Ctrl + A` 全選裡面的子資料夾如 `default-user`，按 `Ctrl + C` 複製。
  3. 再開啟一個檔案總管視窗，點擊頂部路徑列，貼上 Luker 的資料路徑如 `%LOCALAPPDATA%\Luker\Data\data` 或 `Luker\data` 後按 `Enter`。
  4. 按 `Ctrl + V` 貼上，出現同名提示時選擇合併與取代。
  5. 如安裝了全域第三方擴充功能，同樣將 `SillyTavern\public\scripts\extensions\third-party` 內資料夾複製到 Luker 對應擴充目錄。
- **macOS Finder**：
  1. 在 Finder 中開啟原 `SillyTavern/data` 資料夾，按 `Cmd + A` 全選並按 `Cmd + C` 複製。
  2. 按 `Cmd + Shift + G`，貼上 `~/Library/Application Support/Luker/data` 或你的 `Luker/data` 路徑後按 `Enter`。
  3. 按 `Cmd + V` 貼上進 Luker 的 `data` 目錄。
  4. 如安裝了全域第三方擴充功能，依同樣方式複製 `SillyTavern/public/scripts/extensions/third-party` 內容。

### 方式二：透過終端機或 PowerShell 複製 {#quick-copy-cli}

1. 開啟終端機並切換至包含 `SillyTavern/` 的上層目錄：
   - **Windows**：按 `Win + R`，輸入 `powershell` 後按 `Enter`，使用 `cd` 進入上層目錄。
   - **macOS**：按 `Cmd + Space`，搜尋並開啟「終端機」，使用 `cd` 進入上層目錄。
   - **Linux / Termux**：開啟系統終端機並 `cd` 至上層目錄。
2. 執行備份與複製命令；若使用 npm 安裝或自訂了 `dataRoot`，將命令中的 `Luker/data` 替換為實際路徑：

   **macOS / Linux / Termux：**

   ```bash
   cp -r SillyTavern/data/ SillyTavern-data-backup/
   cp -r SillyTavern/data/* Luker/data/
   cp -r SillyTavern/public/scripts/extensions/third-party/* Luker/public/scripts/extensions/third-party/
   ```

   **Windows PowerShell：**

   ```powershell
   Copy-Item -Recurse -Path .\SillyTavern\data -Destination .\SillyTavern-data-backup
   Copy-Item -Recurse -Force -Path .\SillyTavern\data\* -Destination .\Luker\data\
   Copy-Item -Recurse -Force -Path .\SillyTavern\public\scripts\extensions\third-party\* -Destination .\Luker\public\scripts\extensions\third-party\
   ```

## 第四步：遷入 `config.yaml` 自訂設定 {#quick-config}

1. 用文字編輯器並排開啟原 `SillyTavern/config.yaml` 與 Luker 預設 `config.yaml`。
2. 僅將先前修改過的欄位如 `port`、`requestProxy`、`basicAuthMode`、`enableUserAccounts` 或 `whitelist` 填入 Luker 的 `config.yaml` 並儲存；也可先啟動 Luker，在**使用者設定 → 管理面板 → 後端 → 設定**中視覺化調整，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)。

## 第五步：啟動 Luker {#quick-launch}

直接開啟 Luker 桌面端 App，或在終端機啟動服務並在瀏覽器開啟 `http://localhost:8000`：

```bash
# Git Clone 安裝
cd Luker
node server.js

# npm 全域安裝
luker
```

## 驗證效果 {#quick-verify}

開啟 Luker 的**角色管理**、**世界資訊**、**預設面板**與**API 連線**，確認角色卡、聊天記錄、世界書、預設、人設與 API 金鑰均已正常載入。

:::

::: full

## 遷移步驟

### 1. 備份現有資料

遷移前先備份 SillyTavern 的 `data/` 目錄：

```bash
cp -r SillyTavern/data/ SillyTavern-data-backup/
```

### 2. 安裝 Luker

按照[快速開始](/zh-TW/getting-started/quick-start)中的步驟安裝 Luker。

### 3. 複製資料目錄

將 SillyTavern 的 `data/` 目錄內容複製到 Luker 的資料根目錄，預設為 `./data`：

```bash
cp -r SillyTavern/data/* Luker/data/
```

如果在 `config.yaml` 中自訂了 `dataRoot`，複製到對應路徑。

### 4. 遷移設定檔

以 Luker 預設 `config.yaml` 為基礎，將原 SillyTavern `config.yaml` 中的自訂項目逐項遷入。

### 5. 遷移第三方擴充功能

若已安裝全域第三方擴充功能，複製擴充目錄至 Luker：

```bash
cp -r SillyTavern/public/scripts/extensions/third-party/* Luker/public/scripts/extensions/third-party/
```

### 6. 複製多使用者資料

啟用多使用者模式（`enableUserAccounts: true`）時，每個帳號的資料存放在 `data/<使用者名稱>/` 子目錄中，目錄結構與 SillyTavern 一致，直接複製即可。

### 7. 啟動 Luker

```bash
node server.js
```

首次啟動時，Luker 自動識別並載入原有資料。

## 資料相容性

Luker 直接相容 SillyTavern 資料格式，以下資料類型均可直接使用：

| 資料類型 | 相容性 | 說明 |
| --- | --- | --- |
| 角色卡（PNG/JSON） | 完全相容 | 支援 V1/V2 規範 |
| 聊天記錄（.jsonl） | 完全相容 | 增量同步端點向下相容 |
| 世界書（World Info） | 完全相容 | 條目格式不變 |
| 預設 | 完全相容 | 載入時自動分離連線參數 |
| 使用者人設（Persona） | 完全相容 | —— |
| 擴充設定 | 完全相容 | 第三方擴充沿用相同載入機制 |
| 群聊 | 完全相容 | —— |
| API 金鑰（secrets） | 完全相容 | `secrets.json` 格式不變 |

## Luker 狀態檔案

執行期間，Luker 在資料目錄中產生額外的**狀態檔案**用於存放獨有功能資料：

- `.luker-state.<chat_id>.json` —— 聊天狀態檔案，存放增量同步的完整性校驗值等。
- 角色卡狀態檔案 —— 存放角色綁定預設、記憶圖資料與編輯工作階段。
- 預設狀態檔案 —— 存放預設關聯的世界書與擴充狀態。

原有 SillyTavern 資料檔案保持原格式不變；遷回 SillyTavern 時忽略這些狀態檔案即可。

## 注意事項

1. **Node.js 版本**：Luker 要求 Node.js >= 24.0，遷移前先確認執行環境版本。
2. **第三方擴充功能**：Luker 從 `public/scripts/extensions/third-party/` 載入全域第三方擴充功能，載入機制與 SillyTavern 一致。
3. **設定檔**：SillyTavern 的 `config.yaml` 與 Luker 格式相容，Luker 新增了 `sso`、`hostWhitelist` 等設定段，`requestProxy` 等原有欄位直接沿用。建議基於 Luker 預設 `config.yaml` 遷入自訂項目，或啟動後在**管理面板 → 後端 → 設定**中調整，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)與[基礎設定](/zh-TW/getting-started/deployment/configuration)。
4. **預設解耦**：Luker 將 API 連線參數與聊天補全預設分離，遷移後的預設在載入時自動分類並照常生效。
5. **遷回 SillyTavern**：原 SillyTavern 資料格式未被改寫，隨時可將 `data/` 遷回 SillyTavern；記憶圖與多 Agent 編排等 Luker 獨有功能產生的資料僅在 Luker 中可用。
6. **Docker 部署**：參照[快速開始](/zh-TW/getting-started/quick-start)中的 `docker-compose.yml` 範本，將遷移後的 `data/`、`config/`、`plugins/` 與 `extensions/` 掛載為資料卷。

:::
