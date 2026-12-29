# CLI 與 MCP 服務

::: tip CLI 與 MCP 服務的作用
透過 `luker-cli` 與內建 MCP 服務，可將 Claude Code、Codex、OpenCode、Cursor、Claude Desktop 等外部 AI 工具直接連線到執行中的 Luker，用於撰寫或修改角色卡與世界書、排查提示詞與正則問題、檢查聊天紀錄與頁面狀態，所有修改均支援隨時復原。
:::

::: quick
## 第一步：確認前置條件與接入方式 {#quick-choose}

本機需已安裝 Node.js 24 或更新版本，且目標 Luker 處於執行狀態。依你使用的 AI 工具選擇對應路徑：

- **終端 AI 程式設計工具**：使用 Claude Code、Codex、OpenCode 等可執行指令的工具，依下方**方式 A** 設定。
- **桌面或編輯器 MCP 用戶端**：使用 Claude Desktop、Cursor、Windsurf 等不支援直接執行指令的工具，依下方**方式 B** 設定。

## 第二步：方式 A —— 接入 Claude Code、Codex 或 OpenCode {#quick-harness}

1. 在終端安裝 `luker-cli` 與內建技能檔案，讓 AI 自動了解連線與操作方式：

```bash
npm install -g @funnycups/luker-cli
luker-cli skill install --target all
```

2. 開啟你的 AI 工具，直接以自然語言告知 Luker 位址與任務，例如複製以下任意一句：

```text
連線 http://127.0.0.1:8000 上的 Luker，檢查目前開啟的角色卡與綁定世界書，列出存在關鍵字衝突的條目。
```

```text
連線 https://luker.example.com 上的 Luker，新建名為「星港檔案員」的角色卡與配套綁定世界書，開啟事務記錄本次修改並展示差異摘要。
```

3. 完成首次授權：
   - 本機單使用者 Luker 自動連通，無須額外登入。
   - 遠端伺服器或多使用者 Luker 下，AI 會在對話中傳來授權連結與核對碼；於瀏覽器開啟連結，核對頁面代碼一致後點擊**批准**，再回覆 AI 已批准即可繼續。

![瀏覽器裝置授權確認頁面，展示核對碼、用戶端名稱、目前帳號角色、權杖名稱與有效天數輸入以及拒絕與批准按鈕](/images/cli-and-mcp/01-device-auth-approve.png)

## 第三步：方式 B —— 接入 Claude Desktop、Cursor 或 Windsurf {#quick-mcp}

1. 連線遠端或多使用者 Luker 時，先在終端執行一次登入並於瀏覽器點擊**批准**；本機單使用者模式可略過這一步：

```bash
npx -y @funnycups/luker-cli auth login --url https://luker.example.com
```

2. 開啟用戶端的 MCP 設定並寫入以下內容：
   - **Claude Desktop**：在設定中開啟 **Developer → Edit Config**，編輯 `claude_desktop_config.json`。
   - **Cursor**：在 **Settings → MCP** 中新增伺服器設定。
   - **Windsurf**：在 MCP 設定面板中貼上下方設定。

```json
{
  "mcpServers": {
    "luker": {
      "command": "npx",
      "args": ["-y", "@funnycups/luker-cli", "mcp"]
    }
  }
}
```

3. 重新啟動用戶端後，直接在對話框向 AI 下達指令，例如：

```text
檢視我目前 Luker 的環境狀態與最近一次提示詞紀錄，查明「沉沒哨塔」世界書條目為何沒有觸發。
```

## 第四步：檢視變動、復原與管理授權 {#quick-undo}

1. AI 儲存改動後，已開啟的 Luker 介面立即更新顯示最新內容。
2. 需要回退時，可直接讓 AI 復原剛完成的事務，或在 Luker 中開啟**工作台 → 改動記錄**逐條復原。
3. 需要取消某個外部工具的存取權限時，開啟**使用者設定 → 帳號 → API 權杖**點擊**撤銷**即可。

![帳號 API 權杖管理面板，展示現有權杖的名稱、前綴、建立時間、過期時間以及建立 API 權杖與撤銷按鈕](/images/cli-and-mcp/03-account-api-tokens.png)
:::

::: full
`luker-cli` 與內建 MCP 服務 `luker-cli mcp` 將 [AI 問問](/zh-TW/advanced/workbench/ai-assistant) 所用的資料讀寫、瀏覽器頁面操作與事務復原能力開放給外部 AI 工具。經由 CLI 或 MCP 儲存的改動會即時更新已開啟的 Luker 介面，並可在**工作台 → 改動記錄**中依輪次獨立復原。

## 安裝

`luker-cli` 需要 Node.js 24 或更新版本：

- **獨立輕量套件**，適合連線遠端、Docker、桌面端或行動端 Luker：
  ```bash
  npm install -g @funnycups/luker-cli
  luker-cli --help
  # 或免全域安裝直接執行：
  npx -y @funnycups/luker-cli --help
  ```
- **隨主套件附帶**：全域安裝 `@funnycups/luker` 或在原始碼倉庫執行 `npm link` 後，可直接呼叫 `luker-cli`。

## 接入外部 AI 工具

### 接入 Claude Code、Codex 與 OpenCode

對於具備終端指令能力的 AI 程式設計工具，推薦直接安裝 `luker-cli` 及其配套技能檔案。技能檔案安裝完成後，AI 會自動掌握登入授權流程、Luker 各類資料路徑與事務復原規範。

1. 安裝指令列工具與技能檔案：

```bash
npm install -g @funnycups/luker-cli

# 安裝至 ~/.agents/skills/ 及本機已存在的 Claude Code、Codex、OpenCode 技能目錄
luker-cli skill install --target all

# 亦可僅安裝至指定目錄：agents、claude、codex、opencode、project 或自訂 --dir
luker-cli skill install --target claude

# 亦可透過開放 Agent Skills 工具直接從倉庫安裝
npx skills add funnycups/Luker
```

2. 在 AI 工具中直接下達自然語言任務。連線本機單使用者 Luker 時會自動連通；連線遠端或多使用者 Luker 時，AI 會先發起瀏覽器授權並將授權連結與核對碼傳到對話裡，你在瀏覽器核對代碼後點擊**批准**並回覆 AI 已完成，即可開始執行任務。

以下指令範例可直接複製並替換為你的實際位址與素材名稱：

- **排查世界書條目未觸發與提示詞構成**：

```text
連線 https://luker.example.com 上的 Luker，檢查最近一次對話的提示詞構成並做一次提示詞組裝模擬，查明「沉沒哨塔」世界書條目為何沒有觸發。
```

- **建立角色卡、綁定世界書並附帶可復原事務**：

```text
在 Luker 中為新角色「星港檔案員」建立角色卡與配套綁定世界書，把本次修改放進同一事務，完成後向我回報差異摘要。
```

- **擷取頁面截圖與前端效能報告排查卡頓**：

```text
檢查我目前開啟的 Luker 瀏覽器頁面，擷取一張目前畫面截圖與前端效能快照，定位造成輸入卡頓的正則腳本或擴充套件並給出修復方案。
```

- **同步本機 CardApp 目錄並核對介面效果**：

```text
把我目前目錄下的 ./my-cardapp 同步到角色 Seraphina.png 的 CardApp 目錄，然後截圖確認頁面渲染正常。
```

### 接入 Claude Desktop、Cursor、Windsurf 等 MCP 用戶端

不具備終端執行能力的桌面端或編輯器用戶端可透過內建 MCP 服務 `luker-cli mcp` 接入：

1. 若連線遠端或多使用者 Luker，先在本機終端登入一次並於瀏覽器點擊**批准**；連線本機單使用者 Luker 可略過此步：

```bash
npx -y @funnycups/luker-cli auth login --url https://luker.example.com
```

2. 將以下設定寫入目標用戶端的 MCP 設定檔並重新啟動用戶端：
   - **Claude Desktop**：在設定中進入 **Developer → Edit Config** 編輯 `claude_desktop_config.json`。
   - **Cursor**：在 **Settings → MCP** 中新增設定。
   - **Windsurf**：在 MCP 設定中新增設定。

```json
{
  "mcpServers": {
    "luker": {
      "command": "npx",
      "args": ["-y", "@funnycups/luker-cli", "mcp"]
    }
  }
}
```

若已全域安裝 `luker-cli`，可用指令直接輸出設定片段；在無互動環境或需要為指定用戶端固定帳號時，可透過 `--include-env` 顯式填入 `LUKER_URL` 與 `LUKER_TOKEN`：

```bash
luker-cli mcp print-config
luker-cli mcp print-config --npx
luker-cli mcp print-config --url https://luker.example.com --include-env
```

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

重新啟動用戶端後，即可於對話中直接向用戶端暴露 Luker 工具與內建技能文件，透過自然語言讀寫角色卡、世界書、預設、記憶圖與聊天紀錄。

## 登入與憑證管理

### 本機單使用者模式

Luker 執行於本機位址 `127.0.0.1`、`::1` 或 `localhost` 且處於單使用者模式時，`luker-cli` 自動完成交握連線，無須建立權杖：

```bash
luker-cli env --url http://127.0.0.1:8000
```

未登入或未提供權杖時連線遠端位址，用戶端會立即拒絕請求。

### 瀏覽器授權

遠端伺服器與多使用者部署推薦使用瀏覽器裝置授權。於瀏覽器點擊**批准**後，伺服器為目前登入帳號簽發個人存取權杖並直接儲存至本機設定，終端輸出與 AI 對話紀錄均不出現明文權杖：

```bash
# 終端互動登入：輸出授權連結與核對碼，等待瀏覽器批准後自動儲存
luker-cli auth login --url https://luker.example.com

# 非阻塞流程：供外部 AI 工具先向使用者傳送授權連結，待批准後再領取憑證
luker-cli auth login start --url https://luker.example.com --json
luker-cli auth login finish --json
```

![瀏覽器裝置授權確認頁面，展示核對碼、用戶端名稱、目前帳號角色、權杖名稱與有效天數輸入以及拒絕與批准按鈕](/images/cli-and-mcp/01-device-auth-approve.png)

![瀏覽器裝置授權完成頁面，提示用戶端授權成功並可關閉目前分頁](/images/cli-and-mcp/02-device-auth-approved.png)

如需在自有外部程式、腳本或第三方用戶端中接入該授權協定，完整介面規範見[裝置授權與個人存取權杖](/zh-TW/development/device-auth)。

### 手動建立 API 權杖

CI、排程腳本或無瀏覽器環境可直接建立並傳入 `lkr_` 個人存取權杖：

1. 在 Luker 中開啟**使用者設定 → 帳號 → API 權杖**，點擊**建立 API 權杖**。
2. 填寫便於辨識的權杖名稱與可選有效天數，建立後立即複製完整權杖。
3. 儲存至本機憑證檔：

```bash
luker-cli auth login --url https://luker.example.com --token lkr_...
```

![帳號 API 權杖管理面板，展示現有權杖的名稱、前綴、建立時間、過期時間以及建立 API 權杖與撤銷按鈕](/images/cli-and-mcp/03-account-api-tokens.png)

憑證預設寫入 `~/.config/luker/config.json`，亦可透過 `LUKER_URL`、`LUKER_TOKEN`、`LUKER_HEADERS` 環境變數或單次參數 `--url`、`--token`、`-H` / `--header` 覆寫。變更瀏覽器登入密碼或登出其他裝置工作階段後，已簽發的權杖保持有效；僅於**使用者設定 → 帳號 → API 權杖**中點擊**撤銷**、權杖到期、重設資料或帳號停用刪除時失效。

### 反向代理與 Cloudflare Access 自訂要求標頭

若 Luker 部署於 Cloudflare Access Service Token 或其他需要額外驗證標頭的反向代理之後，可在登入時透過可重複的 `-H` / `--header` 參數傳入代理標頭：

```bash
luker-cli auth login --url https://luker.example.com \
  -H "CF-Access-Client-Id: <client-id>" \
  -H "CF-Access-Client-Secret: <client-secret>"
```

透過 `-H` / `--header` 傳入的自訂標頭與個人存取權杖會以 `0600` 權限寫入 `~/.config/luker/config.json`，自動附帶於所有 CLI 與 MCP 請求，包含 RFC 8628 裝置碼探索與輪詢階段，並嚴格按來源隔離；透過 `--url` 切換伺服器或遭遇跨來源重新導向時均不轉發其他來源的權杖與代理標頭。若需清除或替換已儲存的代理標頭而保留登入狀態，可在 `auth login` 中附帶 `--clear-headers`。無互動與 MCP 用戶端環境可設定 JSON 格式的 `LUKER_HEADERS` 環境變數，其僅於當次執行生效且不寫入設定檔，生效優先順序依序為 `--header`、`LUKER_HEADERS` 與已儲存設定。自訂標頭不會覆蓋 Luker 本身的 `Authorization: Bearer <token>` 與 CSRF 標頭，`auth status` 與 `mcp print-config` 僅顯示標頭名稱而不輸出明文金鑰。

常用權杖管理指令：

```bash
luker-cli auth status
luker-cli auth token list
luker-cli auth token create --label "codex-workstation" --expires-in-days 90
luker-cli auth token revoke <tokenId>
luker-cli auth logout
```

## 常用指令參考

除交由 AI 自動呼叫外，亦可在終端直接使用 `luker-cli` 進行排查與腳本自動化。所有子指令均支援 `--url`、`--token`、`-H` / `--header`、`--tab <tabId>`、`--session <sessionId>` 與 `--json` 參數。

### 環境檢查與技能查閱

檢視伺服器連通性、用戶端與伺服端版本、本機過期技能狀態、已連線瀏覽器分頁、已啟用擴充功能與管理員狀態：

```bash
luker-cli env --json
```

當本機 `luker-cli` 的語意化版本號低於所連線的 Luker 伺服端，或本機已安裝的 `luker-cli` `SKILL.md` 內容與目前 CLI 內建版本不一致時，`luker-cli` 在指令成功與失敗時均會向標準錯誤輸出升級提示，且不干擾標準輸出與 `--json` 結果；設定環境變數 `LUKER_NO_UPDATE_NOTICE=1` 可關閉提示。

列出、閱讀或檢索工作台內建技能、使用者技能與已啟用擴充功能宣告的技能：

```bash
luker-cli skill list
luker-cli skill read luker-vfs-and-schemas
luker-cli skill read orchestrator
luker-cli skill search "floor_state"
luker-cli skill export-harness
```

### 資料讀寫指令

Luker 執行期間，應透過 `luker-cli` 讀寫角色卡、世界書、預設、聊天與擴充功能設定，切勿直接修改磁碟上的 `data/` 目錄或資料庫。經由 `luker-cli` 寫入的資料會自動校驗格式、同步更新已開啟的瀏覽器分頁，並支援事務復原。

| 指令 | 用途 |
|------|------|
| `luker-cli ls [path] [-r]` | 列出目錄項目，預設路徑為 `/` |
| `luker-cli stat <path>` | 檢視路徑中繼資訊 |
| `luker-cli read <path>` | 帶行號分頁讀取文字，支援 `--offset`、`--limit` 與 `--raw` |
| `luker-cli cat <path>` | 原樣輸出檔案位元組流，適合管線傳給 `jq` 或重導向儲存 |
| `luker-cli write <path> [content]` | 透過參數、`--file` 或標準輸入建立與覆寫 UTF-8 檔案，或加 `--delete` 刪除 |
| `luker-cli edit <path>` | 精確錨點文字取代，支援 `--old`、`--new`、`--replace-all` 與 `--edits-file` |
| `luker-cli rm <path> [-r] [-f]` | 刪除檔案或目錄 |
| `luker-cli mv <src> <dest>` | 移動或原子重新命名資源 |
| `luker-cli mkdir <path> [-p]` | 建立目錄 |
| `luker-cli cp <src> <dest> [-r]` | 在本機路徑、`vfs:/...` 與 `-` 標準流之間雙向複製二進位檔案或整個目錄樹 |
| `luker-cli bash [command]` | 在伺服端沙箱中直接執行 `rg`、`grep`、`jq`、`sed`、`awk`、`find`、`diff` 管線檢索 |

常用範例：

```bash
# 上傳本機 CardApp 目錄或角色頭像圖片
luker-cli cp -r ./my-cardapp vfs:/character/by-avatar/hero.png/card-app
luker-cli cp ./portrait.png vfs:/character/by-avatar/hero.png/avatar.png

# 透過標準輸入執行伺服端檢索，避免多層引號跳脫
luker-cli bash <<'EOF'
rg -n "銀樺林" /worldbooks/all/*/entries /character/by-avatar
EOF
```

### 改動歷史與復原

所有持久化寫入（`edit`、`write`、`cp`、`rm`、`mv`、`mkdir` 以及包含寫入操作的 `bash`）都會自動記錄一筆可復原事務並在輸出中傳回 `turnId`。單次 `luker-cli bash` 內的多筆寫入以及 `luker-cli cp -r` 目錄上傳會自動合併為同一筆原子事務，並即時出現在**工作台 → 改動記錄**中支援依 `CLI` / `MCP` 來源篩選：

```bash
# 檢視已記錄的改動事務清單
luker-cli tx list

# 檢視指定事務的統一差異
luker-cli tx diff <turnId>

# 依三路合併回退整輪改動，或透過 --resource 指定部分資源回退
luker-cli undo <turnId>
```

### 即時頁面操作與 REST 介面

當瀏覽器已開啟 Luker 分頁時，可透過 `luker-cli page <action>` 直接呼叫即時頁面動作，執行 `luker-cli page --help` 檢視完整動作與參數清單：

```bash
# 免上游請求的提示詞組裝與世界書觸發模擬
luker-cli page prompt_simulate

# 擷取目前頁面畫面並儲存到本機檔案
luker-cli page app_capture --out ./shot.jpg

# 在作用中分頁中呼叫擴充功能註冊的執行期介面
luker-cli page app_evaluate --file ./inspect-graph.js
```

對於聊天匯出、合併拆分、分詞計數、資源回收桶復原、備份與中止生成等操作，可透過 `luker-cli api` 以目前帳號權限直接呼叫對應 `/api/*` 介面：

```bash
luker-cli api POST /api/stats/get
luker-cli api POST /api/chats/export -d '{"avatar_url":"Seraphina.png","file":"chat.jsonl","format":"jsonl"}' -o ./chat.jsonl
```

### 診斷快捷指令

| 指令 | 說明 |
|------|------|
| `luker-cli logs [frontend\|server] [-n N]` | 讀取前端主控台日誌或管理員專屬伺服端日誌 |
| `luker-cli inspect [list\|show\|messages\|tools\|reply] [requestId]` | 檢視已擷取的模型請求紀錄，`requestId` 預設為 `latest` |
| `luker-cli perf frontend [--profile <ms>]` | 讀取瀏覽器即時效能快照或執行前端效能採樣 |
| `luker-cli perf backend` | 讀取管理員專屬伺服端處理程序與記憶體診斷指標 |
| `luker-cli perf heap [-o file.heapsnapshot]` | 擷取管理員專屬伺服端堆積快照並下載至本機 |

## MCP 工具與資源一覽

`luker-cli mcp` 對外提供以下工具：

| 工具 | 能力 |
|------|------|
| `luker_vfs_read` | 依行讀取文字、列舉目錄與查詢路徑中繼資訊 |
| `luker_vfs_edit` | 執行單筆或批次精確錨點取代，回傳差異區塊或錨點診斷 |
| `luker_vfs_write` | 寫入文字或 Base64 二進位內容、刪除、移動與新建目錄 |
| `luker_vfs_bash` | 在伺服端沙箱中執行檢索與篩選管線 |
| `luker_page_action` | 呼叫即時瀏覽器頁面動作，其中 `app_capture` 直接回傳圖像內容區塊 |
| `luker_api` | 以目前帳號權限呼叫 `/api/*` 介面 |
| `luker_turn` | 檢視改動歷史與差異摘要，並依 `turn_id` 執行三路無損復原 |

同時提供以下唯讀 MCP 資源：

- `luker://env` —— 執行環境、作用中瀏覽器分頁狀態、已啟用擴充功能與管理員識別
- `luker://skills/index` —— 使用者技能、工作台技能與已啟用擴充功能技能的目錄索引
- `luker://skills/{path}` —— 讀取指定技能正文或參考文件

## 帳號權限

`luker-cli` 與 `luker-cli mcp` 使用目前授權帳號的身分存取 Luker，可見資料與可操作範圍與網頁端保持一致。多使用者模式下，一般帳號僅可讀寫自己的角色卡、世界書、聊天紀錄、預設、設定與前端日誌；伺服器日誌、後端效能、堆積快照與伺服器設定僅對管理員開放。單使用者模式下本機唯一帳號擁有管理員權限。

## 相關頁面

- [AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 工作台內建的即時排障與全能創作 agent
- [工作台概覽與設定](/zh-TW/advanced/workbench/) —— 改動記錄、跨重新整理復原與工作台設定
- [技能](/zh-TW/advanced/skills/) —— 跨作用域創作與管理可重用技能
- [前端外掛開發](/zh-TW/development/frontend-plugin) —— 在 `manifest.json` 中宣告擴充功能 `skills` 並監聽 `VFS_MUTATED`
- [後端外掛開發](/zh-TW/development/server-plugin) —— 在伺服端外掛中呼叫 `context.ai` 服務
- [裝置授權與個人存取權杖](/zh-TW/development/device-auth) —— 供第三方用戶端與外部腳本接入的完整認證與介面文件
:::
