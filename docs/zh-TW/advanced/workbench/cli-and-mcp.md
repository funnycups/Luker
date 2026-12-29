# CLI 與 MCP 服務

::: tip CLI 與 MCP 服務的作用
`luker-cli` 與內建 stdio MCP 服務 `luker-cli mcp` 將 [AI 問問](/zh-TW/advanced/workbench/ai-assistant) 所依賴的伺服端虛擬檔案系統、瀏覽器頁面橋接與三路無損復原事務能力開放給 Claude Code、Codex、OpenCode 等外部 AI 程式設計 harness 及支援 MCP 的桌面用戶端，全程遵循目前認證帳號的完整權限邊界。
:::

## 前置條件與安裝

`luker-cli` 需要 Node.js 24 或更新版本，同時提供獨立輕量套件與主套件內建兩種方式：

- **獨立 CLI 套件**，適合連線遠端、Docker、桌面端應用程式或行動端執行的 Luker 實例：
  ```bash
  npm install -g @funnycups/luker-cli
  luker-cli --help
  # 或免全域安裝直接執行：
  npx -y @funnycups/luker-cli --help
  ```
- **隨主套件附帶**：全域安裝 `@funnycups/luker` 或在複製倉庫中執行 `npm link` 後，可直接呼叫 `luker-cli`，亦可於原始碼目錄執行 `node src/cli/index.js --help`。

## 認證與安全模型

`luker-cli` 透過 HTTP 連線執行中的 Luker 伺服器，並依據部署模式提供以下認證方式：

### 本機單使用者模式

當伺服器處於單使用者模式且目標網址為本機迴環位址 `127.0.0.1`、`::1` 或 `localhost` 時，`luker-cli` 無須建立個人存取權杖，自動執行標準的 `GET /csrf-token` 交握並在請求中攜帶工作階段 Cookie 與 `x-csrf-token` 標頭。

```bash
luker-cli env --url http://127.0.0.1:8000
```

在未提供權杖的情況下連線任意非迴環位址時，用戶端會立即拒絕請求。

### 瀏覽器裝置授權

Luker 實作了遵循 RFC 8628 標準的 **OAuth 2.0 Device Authorization Grant** 與 RFC 8414 中繼資料探索介面 `/.well-known/oauth-authorization-server`。於瀏覽器中點擊核准後，伺服器為目前登入帳號簽發標準個人存取權杖並靜默儲存至本機，全程不會於終端輸出或對話上下文中暴露明文權杖：

- **終端互動登入**：執行一條指令輸出授權連結與核對碼，等待瀏覽器核准後自動儲存憑證：
  ```bash
  luker-cli auth login --url https://luker.example.com
  ```
- **非阻塞兩步登入**：供外部 AI agent harness 使用，避免指令列等待期間無法向使用者傳送連結：
  ```bash
  # 第一步：立即回傳授權連結與核對碼，並將裝置碼以 0600 權限暫存本機
  luker-cli auth login start --url https://luker.example.com --json

  # 於瀏覽器開啟連結、核對頁面顯示代碼一致並點擊核准

  # 第二步：靜默領取權杖並寫入 ~/.config/luker/config.json，不輸出明文權杖
  luker-cli auth login finish --json
  ```

![瀏覽器裝置授權確認頁面，展示核對碼、用戶端識別、目前帳號角色、權杖名稱與有效天數輸入以及拒絕與核准按鈕](/images/cli-and-mcp/01-device-auth-approve.png)

![瀏覽器裝置授權完成頁面，提示用戶端授權成功並可關閉目前分頁](/images/cli-and-mcp/02-device-auth-approved.png)

- **第三方外部程式接入**：任意語言的外部工具、腳本或標準 OAuth 2.0 Device Flow 用戶端函式庫均可免預註冊直連 Luker，完整端點欄位、錯誤碼與程式碼範例詳見[裝置授權與個人存取權杖](/zh-TW/development/device-auth)。

### 手動個人存取權杖

CI 或無瀏覽器自動化場景可直接傳入 `lkr_` 前綴個人存取權杖：

1. 在 Luker 介面中開啟**帳號 → API 權杖**，點擊**建立 API 權杖**。
2. 填寫便於辨識的權杖名稱與可選的有效天數，建立後立即複製完整權杖。
3. 使用 `luker-cli` 登入並儲存憑證：
   ```bash
   luker-cli auth login --url https://luker.example.com --token lkr_...
   ```

![帳號 API 權杖管理面板，展示現有權杖的名稱、前綴、建立時間、過期時間以及建立與撤銷按鈕](/images/cli-and-mcp/03-account-api-tokens.png)

憑證預設寫入 `~/.config/luker/config.json` 並設為僅目前系統使用者可讀寫。亦可透過 `LUKER_URL` 與 `LUKER_TOKEN` 環境變數，或在單次指令中傳入 `--url` 與 `--token` 覆寫。

- **獨立生命週期**：無論經由瀏覽器裝置授權或手動建立的個人存取權杖，均與瀏覽器工作階段解耦；變更登入密碼或登出其他瀏覽器工作階段後權杖持續有效，僅在**帳號 → API 權杖**中顯式撤銷、到期、停用帳號或刪除帳號時失效。
- **權杖管理指令**：
  ```bash
  luker-cli auth status
  luker-cli auth token list
  luker-cli auth token create --label "codex-workstation" --expires-in-days 90
  luker-cli auth token revoke <tokenId>
  luker-cli auth logout
  ```

## 指令列參考

所有子指令均支援 `--url`、`--token`、`--turn <turnId>`、`--tab <tabId>`、`--session <sessionId>` 與 `--json` 選項。

### 環境檢查與技能探索

先檢查伺服器連通性、目前作用中瀏覽器分頁狀態、已啟用擴充功能與管理員身分：

```bash
luker-cli env --json
```

列出、查閱或檢索工作台內建技能、使用者技能以及已啟用擴充功能宣告的技能：

```bash
luker-cli skill list
luker-cli skill read luker-vfs-and-schemas
luker-cli skill read orchestrator
luker-cli skill search "floor_state"
```

將內建的 harness 技能文件安裝到本機 AI 程式設計工具目錄，供外部 agent 自動學習裝置授權與虛擬檔案系統操作規範：

```bash
# 預設安裝至 ~/.agents/skills/luker-cli/SKILL.md
luker-cli skill install

# 指定目標（agents | claude | codex | opencode | project | all）或自訂 --dir
luker-cli skill install --target all

# 亦可透過開放 Agent Skills 工具直接從倉庫安裝：
npx skills add funnycups/Luker

# 或僅將原始 SKILL.md 輸出至標準輸出：
luker-cli skill export-harness
```

### 虛擬檔案系統原語

伺服器執行期間，應透過虛擬檔案系統指令讀寫持久化資料，切勿直接修改磁碟上的 `data/` 檔案或資料庫。經由虛擬檔案系統的寫入會自動完成跨儲存引擎校驗、觸發已開啟瀏覽器頁面的即時更新，並接入三路復原事務帳本。

| 指令 | 用途 |
|------|------|
| `luker-cli ls [path] [-r]` | 列出虛擬檔案系統目錄項目，預設路徑為 `/` |
| `luker-cli stat <path>` | 檢視路徑中繼資訊 |
| `luker-cli read <path>` / `cat` | 依行讀取文字內容，支援 `--offset` 與 `--limit`，或加 `--raw` 輸出原始位元組流 |
| `luker-cli write <path> [content]` | 透過參數、`--file` 或標準輸入建立與覆寫 UTF-8 檔案，或加 `--delete` 刪除 |
| `luker-cli edit <path>` | 精確錨點文字取代，支援 `--old`、`--new`、`--replace-all` 與 `--edits-file` |
| `luker-cli rm <path> [-r] [-f]` | 刪除檔案或目錄 |
| `luker-cli mv <src> <dest>` | 移動或原子重新命名虛擬檔案系統資源 |
| `luker-cli mkdir <path> [-p]` | 建立目錄 |
| `luker-cli cp <src> <dest> [-r]` | 在本機宿主路徑、`vfs:/...` 與 `-` 標準流之間雙向複製二進位檔案或整個目錄樹 |
| `luker-cli bash [command]` | 在伺服端沙箱中直接對虛擬檔案系統執行 `rg`、`grep`、`jq`、`sed`、`awk`、`find`、`diff` 管線檢索 |

常用範例：

```bash
# 上傳本機 CardApp 目錄或角色頭像圖片
luker-cli cp -r ./my-cardapp vfs:/characters/by-avatar/hero.png/cardapp
luker-cli cp ./portrait.png vfs:/characters/by-avatar/hero.png/avatar.png

# 透過標準輸入傳入伺服端沙箱檢索腳本，避免多層引號跳脫
luker-cli bash <<'EOF'
rg -n "銀樺林" /worldbooks/all /character/by-avatar
EOF
```

### 事務管理與三路無損復原

對多檔案或高影響改動啟用事務，可在提交後審閱統一差異，並在需要時依輪次或指定資源執行三路無損復原，同時保留之後在其他位置做的獨立修改：

```bash
export LUKER_TURN_ID="$(luker-cli tx begin --json | jq -r .turnId)"

luker-cli edit /settings/global_variables.json \
  --old '"chapter": "1"' \
  --new '"chapter": "2"'

luker-cli tx commit "$LUKER_TURN_ID"
luker-cli tx diff "$LUKER_TURN_ID"

# 回退整輪改動，或透過 --resource 指定部分資源回退：
luker-cli undo "$LUKER_TURN_ID"
```

執行 `luker-cli tx list` 可檢視歷史事務紀錄。

### 瀏覽器頁面橋接與 REST 透傳

當 `luker-cli env` 顯示 `pageConnected: true` 時，可直接呼叫已連線瀏覽器分頁的即時動作：

```bash
# 免上游請求的提示詞組裝與世界書觸發模擬
luker-cli page prompt_simulate

# 擷取目前頁面畫面並儲存到本機檔案
luker-cli page app_capture --out ./shot.jpg

# 在作用中分頁中呼叫擴充功能透過 registerExtensionApi 註冊的執行期介面
luker-cli page app_evaluate --file ./inspect-graph.js
```

對於未對應為虛擬檔案的伺服端操作，例如聊天分支拆分合併、分詞計數、資料清理、回收桶復原、備份匯出、中止生成或管理員堆積快照，透過 `luker-cli api` 以目前帳號權限直接呼叫任意 `/api/*` 介面：

```bash
luker-cli api GET /api/stats/get
luker-cli api POST /api/chats/export -d '{"avatar_url":"Seraphina.png","file":"chat.jsonl"}' -o ./chat.jsonl
```

### 診斷快捷指令

| 指令 | 說明 |
|------|------|
| `luker-cli logs [frontend\|server] [-n N]` | 讀取前端主控台日誌或管理員專屬伺服器日誌 |
| `luker-cli inspect [list\|show\|messages\|tools\|reply] [requestId]` | 檢查已擷取的模型請求紀錄，`requestId` 預設為 `latest` |
| `luker-cli perf frontend [--profile <ms>]` | 讀取瀏覽器即時效能快照或執行前端效能採樣 |
| `luker-cli perf backend` | 讀取管理員專屬伺服端處理程序、儲存引擎與記憶體診斷指標 |
| `luker-cli perf heap [-o file.heapsnapshot]` | 觸發管理員專屬 Node.js 堆積快照採集並下載至本機 |

## MCP 服務

不具備本機指令列能力的用戶端可透過 `luker-cli mcp` 以 stdio 協定接入 Luker。

### 產生用戶端設定

執行 `print-config` 直接輸出可貼上的 `mcpServers` 設定片段：

```bash
# 本機單使用者模式，或已透過 luker-cli auth login 儲存憑證
luker-cli mcp print-config

# 輸出免全域安裝的 npx 輕量套件設定片段
luker-cli mcp print-config --npx

# 遠端或多使用者實例，顯式附帶環境變數預留項目
luker-cli mcp print-config --url https://luker.example.com --include-env
```

輸出範例：

```json
{
  "mcpServers": {
    "luker": {
      "command": "luker-cli",
      "args": ["mcp"],
      "env": {
        "LUKER_URL": "https://luker.example.com",
        "LUKER_TOKEN": "<your-lkr-token>"
      }
    }
  }
}
```

將上述片段寫入目標 MCP 用戶端的設定即可啟用。

### 暴露的工具與唯讀資源

stdio MCP 服務與 `luker-cli` 共用同一套用戶端 SDK，對外提供以下核心工具：

| 工具 | 能力 |
|------|------|
| `luker_vfs_read` | 執行 `read` 依行讀取、`list` 目錄列舉與 `stat` 路徑中繼資訊查詢 |
| `luker_vfs_edit` | 執行單筆或有序批次精確錨點取代，回傳差異區塊或結構化錨點診斷 |
| `luker_vfs_write` | 執行 `write` 文字寫入、`write_base64` 二進位寫入、`delete`、`mv` 與 `mkdir` |
| `luker_vfs_bash` | 在伺服端沙箱中對虛擬檔案系統與 `/scratch` 執行 Bash 管線檢索 |
| `luker_page_action` | 呼叫即時瀏覽器頁面橋接動作，其中 `app_capture` 會直接回傳 MCP 圖像內容區塊 |
| `luker_api` | 以目前帳號權限透傳呼叫任意 `/api/*` HTTP 介面 |
| `luker_turn` | 管理事務生命週期，涵蓋 `begin`、`list`、`summary`、`finalize` 與 `revert` |

同時暴露以下唯讀 MCP 資源：

- `luker://env` —— 執行環境、作用中瀏覽器分頁指標、已啟用擴充功能與管理員狀態
- `luker://skills/index` —— 使用者技能、工作台技能與已啟用擴充功能技能的精簡索引
- `luker://skills/{path}` —— 讀取 `/skills/` 下的任意技能正文或參考文件

## 多使用者權限與管理員邊界

`luker-cli` 與 `luker-cli mcp` 執行與瀏覽器工作階段完全一致的伺服端存取控制：

- **依帳號嚴格隔離**：所有虛擬檔案系統讀寫、已擷取請求紀錄、作用中生成清單與前端日誌均限定在目前認證帳號作用域內。
- **伺服端內部資訊僅對管理員開放**：多使用者模式下，一般帳號存取 `/runtime/perf/server.json`、`/runtime/logs/server.log`、`/runtime/code/server/`、`/admin/config.yaml` 與 `/api/debug/capture/*` 時均回傳權限拒絕，對應目錄項目在列目錄時自動隱藏，且 `/env.json` 不輸出 `storageEngine`。單使用者模式下本機唯一帳號擁有管理員權限。

## 相關頁面

- [AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 工作台內建的即時排障與全能創作 agent
- [工作台概覽與設定](/zh-TW/advanced/workbench/) —— 改動紀錄、跨重新整理復原與工作台設定
- [技能](/zh-TW/advanced/skills/) —— 跨作用域創作與管理可重用技能
- [前端外掛開發](/zh-TW/development/frontend-plugin) —— 在 `manifest.json` 中宣告擴充功能 `skills` 並監聽 `VFS_MUTATED`
- [後端外掛開發](/zh-TW/development/server-plugin) —— 在伺服端外掛中呼叫 `context.ai` 虛擬檔案系統服務
- [裝置授權與個人存取權杖](/zh-TW/development/device-auth) —— 供外部用戶端接入的 RFC 8628 與 RFC 8414 完整協定規範
