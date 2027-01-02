# 後端外掛開發

Luker 的外掛系統支援執行在瀏覽器中的前端擴展與執行在 Node.js 行程中的後端外掛。後端外掛擁有完整的 Node.js 執行時能力，可以存取檔案系統、呼叫原生模組、代理外部 API 請求，並透過宿主上下文 API 安全讀寫 Luker 使用者資料。

本文件面向後端外掛開發者，說明啟用方式、模組介面、路由掛載、`init(router, context)` 宿主契約、安全約束與範例實作。

## 什麼是後端外掛

後端外掛是載入到 Luker 伺服器行程內的 Node.js 模組。前端擴展執行在瀏覽器端並透過 `manifest.json` 與 `index.js` 注入介面，而後端外掛具備以下特性：

- 執行在伺服端，擁有完整的 Node.js 執行時能力
- 透過 Express Router 註冊 API 端點，路由自動掛載在 `/api/plugins/{外掛ID}/` 路徑下
- 透過 `context` 領域服務或 Node.js 內建模組安全讀寫伺服器資料
- 支援安裝並引用 npm 套件
- 與 Luker 伺服器共享同一行程，沒有沙箱隔離

常見配合方式為前端擴展透過 `fetch` 請求 `/api/plugins/{外掛ID}/...` 端點，後端外掛完成伺服端處理後回傳 JSON 結果。

## 何時使用後端外掛

| 場景 | 前端擴展 | 後端外掛 |
|------|---------|---------|
| 修改 UI 與新增設定面板 | ✅ | ❌ |
| 監聽瀏覽器聊天事件與攔截生成流程 | ✅ | ❌ |
| 讀寫伺服器檔案系統 | ❌ | ✅ |
| 代理外部 API 請求並隱藏 API Key | ❌ | ✅ |
| 使用 Node.js 原生模組 | ❌ | ✅ |
| 在伺服端管理使用者級金鑰憑證 | ❌ | ✅ |
| 啟動 WebSocket 服務 | ❌ | ✅ |
| 執行與伺服器生命週期綁定的背景任務 | ❌ | ✅ |

僅需操作瀏覽器端介面與狀態時，採用前端擴展；需要伺服端能力或憑證隔離時，編寫後端外掛。

## 啟用後端外掛

後端外掛預設處於停用狀態。可在**使用者設定 → 管理面板 → 後端 → 設定 → 擴充功能與外掛 → 伺服端外掛**中開啟**啟用伺服端外掛**，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，或在 `config.yaml` 中啟用：

```yaml
enableServerPlugins: true
```

修改設定後重啟 Luker 生效。啟動載入外掛時，控制台輸出初始化訊息與目前已載入外掛總數：

```text
Initializing plugin from /path/to/luker/plugins/my-plugin/index.mjs
1 server plugin(s) are currently loaded. Make sure you know exactly what they do, and only install plugins from trusted sources!
```

## 外掛檔案結構

後端外掛存放在 Luker 根目錄的 `plugins/` 資料夾下，支援單檔案與目錄形式。

### 單檔案形式

```text
plugins/
├── my-plugin.js      # CommonJS 格式
└── my-plugin.mjs     # ESM 格式
```

### 目錄形式

```text
plugins/
└── my-plugin/
    ├── package.json   # 包含 "main" 入口欄位
    ├── index.js       # CommonJS 預設入口，優先級次於 package.json 的 main
    ├── index.cjs      # 顯式 CommonJS 入口
    └── index.mjs      # ESM 入口
```

目錄形式入口解析優先級按順序為：

1. `package.json` 的 `main` 欄位
2. `index.js`
3. `index.cjs`
4. `index.mjs`

### CommonJS 與 ESM

CommonJS 與 ESM 格式均受支援：

**CommonJS**，透過 `module.exports` 匯出：

```js
// plugins/my-plugin/index.js
async function init(router, context) {
  // 註冊路由並初始化資源
}

async function exit() {
  // 可選的關閉清理邏輯
}

const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};

module.exports = { init, exit, info };
```

> [!TIP]
> 由於 Luker 根 `package.json` 指定了 `"type": "module"`，採用 `.js` 副檔名的 CommonJS 目錄外掛需在自身外掛目錄中放置包含 `"type": "commonjs"` 的 `package.json`，或者直接使用 `.cjs` 副檔名。

**ESM**，透過 `export` 匯出：

```js
// plugins/my-plugin/index.mjs
export const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};

export async function init(router, context) {
  // 註冊路由並初始化資源
}

export async function exit() {
  // 可選的關閉清理邏輯
}
```

## 模組介面

後端外掛匯出 `info`、`init` 以及可選的 `exit`：

```typescript
import type { Router } from 'express';
import type { ServerPluginContext, ServerPluginInfo } from '@funnycups/luker';

export interface ServerPluginModule {
  info: ServerPluginInfo;
  init: (router: Router, context: ServerPluginContext) => void | Promise<void>;
  exit?: () => void | Promise<void>;
}
```

### `info` 物件

外掛載入時必檢的中繼資料物件：

```js
export const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};
```

- `id`：外掛唯一識別碼，用於路由掛載路徑與重複檢測
- `name`：顯示名稱
- `description`：外掛用途簡要說明

### `init(router, context)` 函式

必需的初始化函式，接收以下參數：

- `router`：Express `Router` 實例；當外掛註冊路由或中介軟體時，自動掛載到 `/api/plugins/{id}`
- `context`：凍結的 `ServerPluginContext` 物件，提供 `apiVersion: 1` 的宿主資訊、生命週期勾點、使用者解析、領域服務、短期回收站、同步寫鎖儲存、金鑰與技能儲存庫

`context` 為可選參數，僅宣告單參數 `init(router)` 的外掛可直接執行。

```js
export async function init(router, context) {
  router.get('/hello', (req, res) => {
    res.json({
      plugin: context.plugin.id,
      hostVersion: context.host.version,
    });
  });
}
```

### `exit()` 與 `context.onExit(fn)`

外掛可透過匯出 `exit()` 或在 `init` 中呼叫 `context.onExit(fn)` 註冊退出清理邏輯：

```js
export async function init(router, context) {
  const timer = setInterval(() => {
    // 週期性背景任務
  }, 60_000);

  context.onExit(async () => {
    clearInterval(timer);
  });
}

export async function exit() {
  console.log('[my-plugin] Cleaning up resources...');
}
```

- 伺服器關閉時，Luker 透過 `Promise.allSettled` 獨立執行所有外掛的 `exit()` 與 `context.onExit(fn)` 勾點，單一外掛清理失敗不會阻塞其他外掛或伺服器退出。
- 若 `init(router, context)` 拋出異常或回傳 rejected Promise，載入器按逆序執行該次 `init` 中已登記的 `context.onExit(fn)` 回呼以回滾部分初始化資源，不掛載任何路由且不佔用該外掛 ID。

## 路由註冊與中介軟體

### 路由路徑對應

註冊到 `router` 上的路徑自動附加 `/api/plugins/{外掛ID}/` 前綴：

```js
router.get('/status', handler);
router.post('/config', handler);
router.put('/data/:id', handler);
```

| 外掛中的路由 | 完整 URL |
|-------------|---------|
| `GET /status` | `GET /api/plugins/my-plugin/status` |
| `POST /config` | `POST /api/plugins/my-plugin/config` |
| `PUT /data/:id` | `PUT /api/plugins/my-plugin/data/:id` |

### 非同步初始化與無路由背景外掛

`loadPlugins` 會先 `await init(router, context)` 執行完成，再檢查 `router.stack.length > 0` 並決定是否掛載 `/api/plugins/{id}`：

```js
export async function init(router, context) {
  // 在註冊路由前執行非同步準備工作可正常掛載
  const enabled = context.config.get('myPlugin.enabled', true, 'boolean');
  const data = await loadInitialState(context.plugin.dir);

  if (enabled) {
    router.get('/status', (_req, res) => {
      res.json({ loaded: Boolean(data) });
    });
  }
}
```

若外掛未向 `router` 新增任何路由或中介軟體，則 `router.stack.length` 為 `0`，Luker 不為其掛載 HTTP 路由，外掛作為純背景模組訂閱 `context.events` 或執行背景任務。

### 全域中介軟體與儲存錯誤對應

在外掛路由執行前，Luker 的 HTTP 鏈路已完成認證校驗與全域請求主體解析：

- **請求主體解析**：全域已在 `/api/plugins/*` 之前掛載 `bodyParser.json({ limit: '500mb' })` 與 `bodyParser.urlencoded({ extended: true, limit: '500mb' })`。`req.body` 已完成解析，外掛路由無需再次掛載 `express.json()`。
- **鑑權與工作階段保護**：外掛路由自動繼承 Luker 的 `requireLoginMiddleware`、Basic Auth、工作階段 Cookie 與 CSRF 保護。透過 `context.users.fromRequest(req)` 獲得已認證使用者資訊，透過 `context.users.requireAdmin` 限制管理員專用端點。
- **儲存錯誤轉換**：`storageErrorHandler` 掛載在 `loadPlugins` 之後、404 攔截中介軟體之前。外掛路由透過 `next(err)` 轉發儲存層異常時，框架自動對應 HTTP 狀態碼：
  - `StorageReadOnlyError` → `503` `{ error: 'storage_read_only', message }`
  - `ConflictError` → `409` `{ error: err.code, details }`
  - `NotFoundError` → `404`

```js
export async function init(router, context) {
  router.use((req, _res, next) => {
    console.log(`[${context.plugin.id}] ${req.method} ${req.path}`);
    next();
  });

  router.post('/data', (req, res) => {
    // req.body 已由全域 bodyParser 中介軟體解析
    res.json({ received: req.body });
  });
}
```

## 宿主上下文 API：`apiVersion: 1`

`context` 是由 `Object.freeze` 深度凍結的唯讀物件，透過以下命名空間提供宿主中繼資料與伺服端能力：

| 命名空間 | 用途 |
|---------|------|
| `context.host` | 權威宿主身分、版本、路徑、儲存模式與執行時能力標識 |
| `context.plugin` | 目前外掛的 `id`、`name`、`description`、`mountPath` 與實體目錄 `dir` |
| `context.onExit(fn)` | 動態登記退出清理勾點，並在 `init` 失敗時按逆序回滾 |
| `context.config` | 唯讀存取 `config.yaml` 與環境變數覆蓋設定 |
| `context.events` | 訂閱伺服器生命週期事件，暴露 `on`、`once`、`off` 與 `EVENT_NAMES` |
| `context.users` | 脫敏使用者查詢 `fromRequest`、`byHandle`、`listHandles` 與 `requireAdmin` |
| `context.chats` | 聊天領域服務與錯誤類別，內建同步寫鎖、備份排程與最近索引更新 |
| `context.characters` | 角色卡與狀態領域服務及錯誤類別 |
| `context.trash` | 短期可恢復回收站與復原服務，包含 `stageTrashEntry`、`restoreTrashEntry`、`commitTrashEntry`、`purgeUserTrash` 與 `errors` |
| `context.worldInfo` | 世界書領域服務與 `errors`，支援引用鎖、原子重新命名、批次刪除復原與設定引用清理 |
| `context.presets` | 預設領域服務與 `errors`，支援預設範本查詢與原地恢復、狀態管理、技能作用域連動與原子重新命名或批次刪除 |
| `context.themes` | 主題領域服務與 `errors`，支援內建主題唯讀保護、原子重新命名、設定裝配與批次刪除復原 |
| `context.fonts` | 跨裝置同步自訂字體庫領域服務與 `errors`，支援本機字體上傳、白名單 `@font-face` 線上匯入、重新命名與損毀項目清理 |
| `context.settings` | 篩選後的設定領域服務與 `errors`，涵蓋讀取、初始化、儲存、修補、重置、回應裝配與快照管理 |
| `context.groups` | 群組領域服務與 `errors`，支援群聊原子註冊、匯入、轉換與可復原刪除 |
| `context.storage` | 延遲解析、帶同步寫鎖的儲存庫介面，包含 `worldInfo`、`groups`、`presets`、`settings`、`namedDocs`、`pluginState`、`listGlobalStateNamespaces` 與 `errors` |
| `context.secrets` | 非同步且帶同步寫鎖的使用者級金鑰管理、嚴格金鑰解析輔助方法與 `SECRET_KEYS` |
| `context.skills` | 按使用者回傳的技能儲存庫工廠 `forOwner(owner)`（支援 `global`、`workbench`、`preset`、`orch-preset`、`character` 作用域）與拒絕錯誤碼常數 `SKILL_REFUSAL_CODES` |
| `context.sync` | 直接呼叫 `runGatedWrite(owner, fn, options?)` |
| `context.ai` | 凍結的伺服端 AI 虛擬檔案系統、輪次變更帳本、三路無損復原與瀏覽器頁面橋接介面 |

### `context.host`、`context.plugin`、`context.config` 與 `context.events`

- `context.host`：
  - `apiVersion`：固定為 `1`
  - `name`：固定小寫宿主標識 `'luker'`
  - `version`：Luker 版本號字串
  - `compatVersion`：上游相容版本號字串
  - `packageName`：`package.json` 中的套件名稱，例如 `'@funnycups/luker'`，缺失時為 `null`
  - `gitRevision`、`gitBranch`、`isDocker`、`isNpmPackage`、`serverDirectory`
  - `dataRoot`：動態 getter，回傳目前 `DATA_ROOT` 或 `null`
  - `storageMode`：動態 getter，回傳 `'fs' | 'sqlite' | 'mysql' | 'postgres' | null`
  - `isReadOnly()`：回傳目前儲存引擎是否處於唯讀鎖定狀態
  - `capabilities`：`{ hasWasm, isMobileRuntime, accountsEnabled }`
- `context.plugin`：
  - `id`、`name`、`description`、`mountPath`，其中 `mountPath` 形如 `/api/plugins/${id}`
  - `dir`：外掛對應的持久化實體目錄路徑，不受行動端載入別名軟連結影響；單檔案外掛回傳所在根目錄，缺失時為 `null`
- `context.config.get(key, defaultValue = null, typeConverter = null)`：
  - 讀取 `config.yaml` 及 `LUKER_*` / `SILLYTAVERN_*` 環境變數覆蓋值，`typeConverter` 支援 `'number'`、`'boolean'` 或 `null`。
- `context.events`：
  - 暴露 `EVENT_NAMES`，含 `SERVER_STARTED: 'server-started'`，以及 `on`、`once`、`off` 方法，不暴露 `emit` 與 `removeAllListeners`。

### `context.users`

提供剝離 `password` 與 `salt` 欄位的安全使用者查詢能力：

- `accountsEnabled`：對應 `enableUserAccounts` 開關的布林值
- `fromRequest(req)`：回傳 `{ handle, directories, profile }`，其中 `profile` 為脫敏的 `{ handle, name, created, enabled, admin }`；請求未關聯使用者時回傳 `null`
- `byHandle(handle)`：非同步查詢指定使用者，使用者存在且 `enabled !== false` 時回傳 `{ handle, directories, profile }`，否則回傳 `null`；當未設定 `DATA_ROOT` 時 `directories` 為 `null`
- `listHandles()`：非同步回傳已啟用使用者的 handle 列表，單使用者模式下回傳 `['default-user']`
- `requireAdmin`：校驗管理員權限的 Express 中介軟體，非管理員請求回傳 `403`

### `context.chats` 與 `context.characters`

兩者均封裝了無 Express 相依的領域服務，首參統一接收 `PluginUserOwner` 物件 `{ handle, directories? }`。省略 `directories` 時會依據 `handle` 自動解析使用者目錄與根目錄，確保 `syncGate: true` 始終進入 `runGatedWrite` 並觸發髒資料通知，同時自動協調檔案鎖、世界書引用檢查、備份排程、使用者儲存配額校驗與快取更新。

- `context.chats`：包含 `resolveChatTarget`、`getChat`、`getChatSummary`、`searchChats`、`getRecentChats`、`exportChat`、`getChatState`、`getChatStateBatch`、`listChatStateNamespaces`、`saveChat`、`appendMessages`、`patchMessages`、`updateMetadata`、`patchMetadata`、`mergeChats`、`splitChat`、`renameChat`、`renameChatAtomic`、`renameCharacterChats`、`deleteChat`、`deleteChatAtomic`、`deleteGroupAtomic`、`listGroupChats`、`branchChatAtomic`、`convertSoloChatToGroup`、`importCharacterChats`、`importGroupChat`、`patchChatState`、`setChatState`、`deleteChatState`，以及 `errors` 下的 `ChatIntegrityConflictError`、`ChatPatchValidationError`、`ChatPatchConflictError`、`ChatValidationError`、`classifyChatPatchError`。
- `context.characters`：包含 `resolveUniqueCharacterName`、`writeCharacterCard`、`getCharactersSnapshot`、`getCharacter`、`getCharacterResourceView`、`getCharacterRuntimeMeta`、`getCharacterSnapshot`、`listCharacterChats`、`getCharacterState`、`getCharacterStateBatch`、`listCharacterStateNamespaces`、`exportCharacter`、`createCharacter`、`renameCharacter`、`renameCharacterAtomic`、`patchCharacter`、`editCharacter`、`editCharacterAvatar`、`editCharacterAttribute`、`mergeCharacterAttributes`、`bulkMergeCharacterAttributes`、`deleteCharacter`、`deleteCharactersBatch`、`duplicateCharacter`、`batchDuplicateCharacters`、`importCharacter`、`setCharacterState`、`patchCharacterState`、`deleteCharacterState`，以及 `errors` 下的 `CharacterDomainError`、`CharacterValidationError`、`CharacterNotFoundError`、`CharacterInvalidResourceError`、`CharacterForbiddenError`。其中 `exportCharacter` 支援透過 `cardSpec` 指定匯出規範，可選 `'v3'`、`'v3-compat'` 與 `'v2'`，預設為 `'v3'`，`'v3-compat'` 僅適用於 PNG 格式。

### `context.trash`

提供短期可恢復回收站暫存、恢復與徹底清理能力，所有方法均在儲存處於唯讀鎖定時報錯 `StorageReadOnlyError`：

- `stageTrashEntry(owner, spec, options?)`：將使用者根目錄內的檔案移入使用者回收站暫存目錄，並寫入包含儲存庫記錄與設定回滾規則的清單；預設啟用 `syncGate: true`，僅在 `spec.fsMoves` 非空時向同步寫鎖發送髒資料通知。
- `restoreTrashEntry(owner, tokenId, options?)`：在衝突預檢通過後按相依順序恢復暫存的檔案、儲存庫記錄、聊天狀態、群組成員與設定項目，並清空已恢復的回收站項目；預設啟用 `syncGate: true`。
- `commitTrashEntry(owner, tokenId)`：徹底刪除指定的回收站暫存目錄，對重複呼叫或已清理的權杖保持冪等。
- `purgeUserTrash(ownerOrRoot, handle?)`：清理目標使用者的所有已暫存回收站項目。
- `errors`：暴露 `TrashError`、`TrashNotFoundError`、`TrashValidationError` 與 `TrashConflictError`。

### `context.worldInfo`、`context.presets`、`context.themes`、`context.settings` 與 `context.groups`

上述命名空間均暴露無 Express 相依的領域服務，首參統一接收 `PluginUserOwner` 物件 `{ handle, directories? }`。寫入操作預設啟用 `syncGate: true`，省略 `directories` 時依據 `handle` 自動解析使用者根目錄，在儲存處於唯讀鎖定時報錯 `StorageReadOnlyError`，並與 HTTP 介面保持行為一致：

- `context.worldInfo`：
  - 方法：`normalizeWorldInfoFile`、`sanitizeImportedWorldInfoFilename`、`findMatchingWorldInfoFilename`、`listWorldInfo`、`listWorldInfoWithMetadata`、`getWorldInfoListWithMetadata`、`getWorldInfo`、`getWorldInfoBatch`、`saveWorldInfo`、`patchWorldInfo`、`importWorldInfo`、`renameWorldInfo`、`deleteWorldInfo`、`deleteWorldInfoBatch`。
  - 行為：讀取時自動規範化舊版結構，僅在實際回寫修復結果時取得同步寫鎖；`renameWorldInfo` 協調角色綁定、設定引用、目前聊天中繼資料與失敗回滾，`deleteWorldInfo` 與 `deleteWorldInfoBatch` 均在複合世界書鎖內同步清理匹配的設定引用，`deleteWorldInfoBatch` 同時支援暫存回收站復原記錄與失敗回滾；`getWorldInfoListWithMetadata` 為 `listWorldInfoWithMetadata` 的別名。
  - `errors`：`WorldInfoDomainError`、`WorldInfoValidationError`、`WorldInfoNotFoundError`、`WorldInfoConflictError`、`WorldInfoBoundError`。
- `context.presets`：
  - 方法：`listPresets`、`getPreset`、`getPresetEnvelope`、`getPresetExtension`、`savePreset`、`patchPreset`、`renamePreset`、`deletePreset`、`deletePresetsBatch`、`getDefaultPreset`、`restoreDefaultPreset`、`getPresetState`、`getPresetStatesBatch`、`setPresetState`、`patchPresetState`、`deletePresetState`、`deleteAllPresetStates`、`renamePresetStates`、`listPresetStateNamespaces`。
  - 行為：`deletePreset`、`renamePreset` 與 `deletePresetsBatch` 會連動處理獨佔技能作用域並更新設定引用；`patchPresetState` 在單次儲存庫交易內完成；`restoreDefaultPreset` 原地覆蓋預設設定文件，保留預設狀態、技能作用域與分組歸屬。
  - `errors`：`PresetDomainError`、`PresetValidationError`、`PresetNotFoundError`、`PresetConflictError`。
- `context.themes`：
  - 方法：`getThemeDirectory`、`listThemes`、`getTheme`、`loadThemesForSettings`、`saveTheme`、`patchTheme`、`renameTheme`、`deleteTheme`、`deleteThemesBatch`。
  - 行為：使用 `ThemeReadOnlyError` 保護內建主題，在寫入使用者主題前剔除伺服端內部管理欄位並自動執行舊版主題遷移；`renameTheme` 原子重新命名使用者主題並級聯更新 `power_user.theme`、`power_user.theme_overrides` 以及介面與角色主題綁定，遇到目標名稱衝突時報錯 `ThemeConflictError` 並在中途失敗時回滾；`deleteThemesBatch` 在批次刪除時清理對應的 `power_user.theme_overrides` 項目。
  - `errors`：`ThemeDomainError`、`ThemeValidationError`、`ThemeNotFoundError`、`ThemeReadOnlyError`、`ThemeConflictError`。
- `context.fonts`：
  - 方法：`listFonts`、`uploadFont`、`importRemoteFont`、`renameFont`、`deleteFont`。
  - 行為：將字體清單與本機二進位存放於 `user/fonts/` 並透過 `fonts` 同步分類跨裝置同步；`uploadFont` 校驗 `.woff2`、`.woff`、`.ttf` 與 `.otf` 副檔名與檔案魔數；`importRemoteFont` 經 `getUntrustedRequestAgent()` 探測直鏈字體或抓取線上樣式表，僅白名單擷取 `@font-face` 描述符並剔除一般選擇器與內網位址；`listFonts` 將損毀清單或缺失二進位標記為 `valid: false` 並附帶明確錯誤訊息，`deleteFont` 依安全 ID 直接清理且不依賴清單解析。
  - `errors`：`FontDomainError`、`FontValidationError`、`FontNotFoundError`、`FontImportError`。
- `context.settings`：
  - 方法：`getSettings`、`loadOrInitializeSettings`、`saveSettings`、`patchSettings`、`resetSettings`、`buildSettingsResponse`、`listSettingsSnapshots`、`makeSettingsSnapshot`、`loadSettingsSnapshot`、`restoreSettingsSnapshot`。
  - 行為：`loadOrInitializeSettings` 與 `patchSettings` 在同步寫鎖內為缺失設定的帳戶自動初始化文件，儲存與修補會排程防抖備份，`resetSettings` 在所有儲存引擎上統一重置為預設設定，並提供磁碟快照管理。行程生命週期與內部 HTTP 輔助函式 `initSettingsBackups`、`flushSettingsBackups`、`getSettingsBackupFilePrefix`、`getRequestCompressionConfig` 與 `loadOrInitializeSettingsReadEntry` 不暴露於外掛上下文。
  - `errors`：`SettingsDomainError`、`SettingsValidationError`、`SettingsNotFoundError`。
- `context.groups`：
  - 方法：`listGroups`、`getGroupsSnapshot`、`getGroup`、`createGroup`、`editGroup`、`deleteGroup`、`saveGroupChatAndRegister`、`convertSoloChatToGroup`、`deleteGroupAtomic`、`importGroupChat`、`listGroupChats`。
  - 行為：`deleteGroup` 在級聯刪除成員聊天後自動重新整理最近聊天索引；`saveGroupChatAndRegister` 與傳入 `groupId` 的 `importGroupChat` 在同一次同步寫鎖內完成群聊儲存與 `group.chats` 註冊，並在失敗時回滾新建立的聊天記錄。
  - `errors`：`GroupDomainError`、`GroupValidationError`、`GroupNotFoundError`。

### `context.storage`、`context.secrets`、`context.skills`、`context.sync` 與 `context.ai`

- `context.storage`：
  - 狀態輔助方法：`isInitialized()`、`isReadOnly()`、`getMode()`。
  - 全域狀態命名空間列舉：`listGlobalStateNamespaces(ownerOrHandle)` 依字典序非同步回傳該使用者已存在的全域狀態命名空間清單 `Promise<string[]>`。
  - 各儲存庫方法均在呼叫時延遲解析底層儲存庫，首參支援傳入 `PluginUserOwner` 物件或 `handle` 字串，所有寫入方法在存在使用者根目錄時自動經 `runGatedWrite` 保護：
    - `worldInfo`：讀取方法 `get`、`read`、`getVersion`、`exists`、`captureIdentity`、`list`、`listNames`、`resolveName`；寫入方法 `save`、`delete`、`patch`
    - `groups`：讀取方法 `get`、`list`、`listWithChatStats`；寫入方法 `save`、`delete`
    - `presets`：讀取方法 `get`、`read`、`exists`、`getState`、`getStatesBatch`、`list`、`listWithDocs`、`listStateNamespaces`、`listStateRecords`；寫入方法 `save`、`delete`、`patch`、`setState`、`patchState`、`deleteState`、`deleteAllStates`、`renameStates`；常數 `PRESET_FOLDER_BY_API_ID`
    - `settings`：讀取方法 `get`、`read`、`getField`、`getFieldType`；寫入方法 `save`、`patch`
    - `namedDocs`：讀取方法 `get`、`read`、`list`、`listWithDocs`；寫入方法 `save`、`delete`、`patch`；常數 `BUCKET_TO_DIR`
    - `pluginState`：基於 `namedDocs` 的 `'globalStates'` 桶封裝的外掛狀態介面，命名空間鎖定為 `plugin.${id}` 與 `plugin.${id}.${subKey}`，提供 `get(ownerOrHandle, subKey?)`、`save(ownerOrHandle, doc, subKey?)`、`patch(ownerOrHandle, ops, subKey?)`、`delete(ownerOrHandle, subKey?)`、`listKeys(ownerOrHandle)`
    - `errors`：`ConflictError`、`NotFoundError`、`PatchTestFailedError`、`PatchMissingParentError`、`UnsupportedPatchOpError`、`UnsafePatchPathError`、`StorageReadOnlyError`、`InvalidArgumentError`、`RestoreDumpInvalidError`、`UnreadableResourceError`
- `context.secrets`：
  - 暴露 `SECRET_KEYS`、`HOST_SECRET_PREFIX`、`getHostSecretKey(host)`、`SecretResolutionError`、嚴格金鑰解析輔助方法 `parseRequestedSecretId(request)`、`resolveSecretValue({ directories, key, secretId?, fallbackKeys?, required?, strictSecretId? })`、`resolveRequestSecret(request, key, options?)` 與 Express 中介軟體 `requireRequestSecret(key, options?)`，以及非同步儲存方法 `read(owner, key, id?)`、`write(owner, key, value, label?, options?)`、`delete(owner, key, id?)`、`deleteMany(owner, items)`、`rotate(owner, key, id)`、`rename(owner, key, id, label)`、`getState(owner)`。非同步儲存方法均要求 `owner.directories.root` 為非空字串，寫入操作受 `runGatedWrite` 保護。`getState` 透過 `fs.promises.access` 非同步探測 `secrets.json` 是否存在，檔案缺失時直接回傳全 `null` 脫敏映射且不在磁碟建立空檔案。
- `context.skills`：
  - 暴露拒絕錯誤碼常數 `SKILL_REFUSAL_CODES` 與 `forOwner(owner)`。`forOwner(owner)` 校驗 `owner.directories.root` 後回傳凍結的技能儲存庫物件，支援全部五類 `SkillScope`（`{ kind: 'global' }`、`{ kind: 'workbench' }`、`{ kind: 'preset', name }`、`{ kind: 'orch-preset', mode, name }`、`{ kind: 'character', characterFile }`），包含讀取方法 `list`、`inspect`、`get`、`previewInstall`、`readFile`、`listFiles`、`listFileStats`、`search` 與帶同步寫鎖的寫入方法 `install`、`delete`、`rename`、`moveScope`、`writeFile`、`editFile`、`deleteFile`、`renameFile`、`deleteScope`、`renameScope`、`copyScope`；寫入操作成功後自動重新整理對應使用者的技能記憶體索引。
- `context.sync`：
  - `runGatedWrite(owner, fn, options?)` 校驗 `owner.directories.root` 後在使用者級讀寫同步鎖下執行自訂寫入回呼，並在成功時觸發髒資料通知，傳入 `{ dirty: false }` 可略過髒資料通知。
- `context.ai`：
  - 凍結的伺服端 AI 虛擬檔案系統（`LukerVfs`）、輪次變更帳本、三路 `diff3` 無損復原與 WebSocket 瀏覽器頁面橋接門面。所有方法首參均接收 `PluginUserOwner` 並遵守 `syncGate` 與 `isReadOnly()` 護欄：
    - 輪次生命週期與復原：`beginTurn(owner, { sessionId?, turnId?, tabId?, source? })`、`listTurns(owner)`（回傳輪次中繼資料、來源、復原狀態與輕量變更摘要）、`getTurnSummary(owner, { turnId })`、`finalizeTurn(owner, { sessionId?, turnId })`（合併本輪淨變更、伺服端持久化快照並回傳行級差異）以及 `revertTurn(owner, { turnId, resourceIds?, tabId? })`（執行三路合併無損復原、更新復原狀態並向瀏覽器廣播即時重新整理）。未傳 `turnId` 的持久化虛擬檔案系統寫入會自動建立並提交單步輪次紀錄。
    - 沙箱 VFS 指令與檔案操作：`execBash(owner, { sessionId?, turnId?, tabId?, callId?, command, cwd?, spill?, signal? })` 在隔離的 `just-bash` 沙箱中面向掛載的 Luker 虛擬路徑執行指令（在支援 WebAssembly 的執行環境中啟用沙箱 CPython `python3`），`readFile`、`editFile`、`writeFile`、`statFile`、`listDir`、`moveFile`、`mkdir`、`removeFile`、`readBinary` 與 `writeBinary` 覆蓋文字與二進位讀寫及目錄原語，`deleteSession(owner, { sessionId })` 釋放指定會話的臨時 `/scratch` 工作區。
    - 瀏覽器即時頁面橋接：`requestPageAction(owner, { sessionId?, tabId?, action, params?, signal? })` 將頁面 RPC 動作（`app_snapshot`、`app_interact`、`app_capture`、`app_evaluate`、`prompt_simulate`、`regex_test` 等）轉發至線上瀏覽器分頁；`getActivePageContext(owner, { tabId? }?)` 回傳分頁目前啟用的角色、群組、聊天與預設指標，無線上分頁時回傳 `null`。

### TypeScript 與 JSDoc 型別宣告

`@funnycups/luker` 透過根 `index.d.ts` 匯出了完整的 `src/types/server-plugin.d.ts` 宣告。

在 TypeScript 外掛中直接匯入型別：

```ts
import type { Router } from 'express';
import type { ServerPluginContext, ServerPluginInfo } from '@funnycups/luker';

export const info: ServerPluginInfo = {
  id: 'typed-plugin',
  name: 'Typed Plugin',
  description: 'Server plugin with full TypeScript support',
};

export async function init(router: Router, context: ServerPluginContext): Promise<void> {
  // 完整型別提示與校驗
}
```

在 JavaScript 外掛中透過 JSDoc 引用型別：

```js
/** @type {import('@funnycups/luker').ServerPluginInfo} */
export const info = {
  id: 'jsdoc-plugin',
  name: 'JSDoc Plugin',
  description: 'Server plugin with JSDoc typing',
};

/**
 * @param {import('express').Router} router
 * @param {import('@funnycups/luker').ServerPluginContext} context
 */
export async function init(router, context) {
  // 透過 JSDoc 獲得完整的型別補全與檢查
}
```

## 外掛 ID 規則

外掛 ID 必須滿足以下約束：

- 僅允許小寫字母 `a-z`、數字 `0-9`、橫槓 `-` 與底線 `_`
- 符合正規表示式 `/^[a-z0-9_-]+$/`
- 全域唯一，重複宣告同一 ID 時後載入的外掛將被略過並輸出錯誤日誌

```js
// 合法 ID
id: 'my-plugin'
id: 'llm_proxy'
id: 'image-cache-v2'

// 非法 ID
id: 'MyPlugin'      // 包含大寫字母
id: 'my.plugin'     // 包含點號
id: 'my plugin'     // 包含空格
```

## 安全注意事項

### 沒有沙箱

後端外掛與 Luker 伺服器執行在同一行程中，沒有沙箱隔離。外掛可存取整個檔案系統、呼叫 `child_process` 執行外部命令並讀寫執行時狀態。僅安裝受信任來源的外掛。

### 路徑穿越防護

Luker 的外掛載入器會校驗外掛路徑，防止透過 `../../` 逃逸 `plugins/` 目錄。外掛路由若接受使用者輸入作為檔案參數，必須自行校驗解析路徑是否位於安全目錄內：

```js
import path from 'node:path';
import fs from 'node:fs';

export async function init(router, context) {
  const safeDir = path.resolve(context.plugin.dir || '.', 'data');

  router.get('/file/:name', (req, res) => {
    const resolved = path.resolve(safeDir, req.params.name);
    if (!resolved.startsWith(safeDir + path.sep)) {
      return res.status(403).json({ error: 'Path not allowed' });
    }

    const content = fs.readFileSync(resolved, 'utf-8');
    res.send(content);
  });
}
```

### 憑證儲存

API Key 等敏感憑證應儲存在伺服端的 `context.secrets` 或僅伺服端讀取的設定檔中，避免回傳給瀏覽器前端：

```js
// 透過 context.secrets 讀取目前使用者金鑰
const apiKey = await context.secrets.read(owner, context.secrets.SECRET_KEYS.OPENAI);

// 禁止向前端介面直接回傳明文憑證
router.get('/key', (_req, res) => {
  res.status(403).json({ error: 'Forbidden' });
});
```

使用本地設定檔時，將實際設定存放在 `context.plugin.dir` 下並加入 `.gitignore`，僅向儲存庫提交 `.example` 範例檔案：

```text
plugins/my-plugin/
├── config.json.example   # 提交到 Git 的範例設定
├── config.json           # 實際設定，由 .gitignore 排除
└── index.js
```

## 前後端通訊

### 前端呼叫後端

```js
// 前端擴展中的程式碼
async function callBackend() {
  const response = await fetch('/api/plugins/my-plugin/process', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'some input' }),
  });

  if (!response.ok) {
    console.error('Backend request failed:', response.status);
    return;
  }

  const result = await response.json();
  console.log('Result:', result);
}
```

### 後端回傳結果

`req.body` 已由全域 `bodyParser.json` 中介軟體解析：

```js
// 後端外掛中的程式碼
router.post('/process', (req, res) => {
  const { text } = req.body;
  if (!text) {
    return res.status(400).json({ error: 'Missing text field' });
  }

  const processed = doSomething(text);
  res.json({ result: processed });
});
```

### 錯誤處理約定

業務校驗錯誤建議回傳統一結構的 JSON 回應，儲存異常透過 `next(err)` 交給全域 `storageErrorHandler` 轉換為 `503`、`409` 或 `404`：

```js
router.post('/save', async (req, res, next) => {
  try {
    const owner = context.users.fromRequest(req);
    if (!owner) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    await context.storage.pluginState.save(owner, req.body);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});
```

## 外掛安裝與更新

### 從管理面板安裝

管理員可在**使用者設定 → 管理面板 → 後端 → 伺服端外掛**中從 Git 位址安裝外掛。Luker 將儲存庫克隆到外掛目錄，並在安裝或更新後提示安裝外掛宣告的 npm 依賴。

### 手動安裝

將外掛檔案或目錄放置到 `plugins/` 資料夾後重啟 Luker。

### Git 自動更新

當外掛目錄為 Git 儲存庫，且 `config.yaml` 中同時開啟 `enableServerPlugins` 與 `enableServerPluginsAutoUpdate` 時，Luker 啟動時透過 `simple-git` 自動拉取更新，在系統 Git 不可用時回退至 `isomorphic-git`。

### npm 依賴

Luker 支援在桌面端與 Android 端按需安裝後端外掛宣告的 npm 依賴，無需操作終端機。當外掛宣告了尚未安裝的依賴時，伺服端外掛分頁對應外掛列顯示**安裝依賴**按鈕；依賴安裝就緒後展示已安裝狀態並隱藏該按鈕。

外掛可直接引用 Luker 根目錄 `node_modules` 中已有的套件，在自身 `package.json` 中僅宣告額外需要的依賴即可。

## 實戰範例

### Hello World

提供單一健康檢查端點的最小後端外掛：

```text
plugins/hello-world/
└── index.mjs
```

```js
// plugins/hello-world/index.mjs
export const info = {
  id: 'hello-world',
  name: 'Hello World',
  description: 'A minimal server plugin example',
};

export async function init(router) {
  router.get('/hello', (_req, res) => {
    res.json({ message: 'Hello from server plugin!', time: new Date().toISOString() });
  });

  console.log(`[${info.id}] Plugin loaded.`);
}
```

啟動 Luker 後，造訪 `/api/plugins/hello-world/hello` 獲得 JSON 回應。

### 宿主上下文整合範例

完整 ESM 範例，涵蓋宿主探測、實體外掛目錄 `context.plugin.dir`、事件監聽與 `context.onExit`、使用者解析與管理員鑑權、角色與聊天服務、同步寫鎖狀態儲存 `pluginState`、金鑰與技能查詢以及 `runGatedWrite`：

```js
// plugins/workspace-tools/index.mjs
import fs from 'node:fs/promises';
import path from 'node:path';

/** @type {import('@funnycups/luker').ServerPluginInfo} */
export const info = {
  id: 'workspace-tools',
  name: 'Workspace Tools',
  description: 'Demonstrates Luker server plugin host context APIs',
};

/**
 * @param {import('express').Router} router
 * @param {import('@funnycups/luker').ServerPluginContext} context
 */
export async function init(router, context) {
  const localConfigPath = context.plugin.dir
    ? path.join(context.plugin.dir, 'plugin-config.json')
    : null;
  const maxRecent = context.config.get('workspaceTools.maxRecent', 10, 'number');

  const onStarted = ({ url }) => {
    console.log(`[${context.plugin.id}] Host ${context.host.name} ${context.host.version} listening on ${url.href}`);
  };
  context.events.on(context.events.EVENT_NAMES.SERVER_STARTED, onStarted);

  context.onExit(async () => {
    context.events.off(context.events.EVENT_NAMES.SERVER_STARTED, onStarted);
  });

  if (localConfigPath) {
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
  }

  router.get('/summary', async (req, res, next) => {
    try {
      const owner = context.users.fromRequest(req);
      if (!owner) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const [state, characters, recentChats, secretState, skills] = await Promise.all([
        context.storage.pluginState.get(owner),
        context.characters.getCharactersSnapshot(owner, { shallow: true }),
        context.chats.getRecentChats(owner, { max: maxRecent }),
        context.secrets.getState(owner),
        context.skills.forOwner(owner).list({ scope: 'all' }),
      ]);

      return res.json({
        host: {
          apiVersion: context.host.apiVersion,
          name: context.host.name,
          storageMode: context.host.storageMode,
        },
        pluginDir: context.plugin.dir,
        state,
        characterCount: characters.length,
        recentChatsCount: recentChats.length,
        hasOpenAiSecret: Boolean(secretState[context.secrets.SECRET_KEYS.OPENAI]),
        skillCount: skills.length,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/note', async (req, res, next) => {
    try {
      const owner = context.users.fromRequest(req);
      if (!owner) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      await context.storage.pluginState.save(owner, {
        note: String(req.body?.note || ''),
        updatedAt: Date.now(),
      });

      const syncedValue = await context.sync.runGatedWrite(owner, async () => {
        return { savedAt: new Date().toISOString() };
      });

      return res.json({ ok: true, ...syncedValue });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/admin/handles', context.users.requireAdmin, async (_req, res, next) => {
    try {
      const handles = await context.users.listHandles();
      return res.json({ handles });
    } catch (err) {
      return next(err);
    }
  });
}
```

### API 代理外掛

在伺服端儲存外部 API Key 並代理請求的 CommonJS 範例：

```text
plugins/llm-proxy/
├── index.js
├── config.json.example
└── package.json
```

**package.json**：

```json
{
  "name": "llm-proxy",
  "version": "1.0.0",
  "type": "commonjs",
  "main": "index.js"
}
```

**config.json.example**：

```json
{
  "apiUrl": "https://api.example.com/v1/chat/completions",
  "apiKey": "your-api-key-here",
  "model": "gpt-4"
}
```

**index.js**：

```js
const fs = require('node:fs');
const path = require('node:path');

const info = {
  id: 'llm-proxy',
  name: 'LLM API Proxy',
  description: 'Proxies LLM API requests with server-side credential storage',
};

let config = null;

function loadConfig(configPath) {
  try {
    if (fs.existsSync(configPath)) {
      config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    }
  } catch (err) {
    console.error(`[${info.id}] Failed to load config:`, err.message);
  }
}

async function init(router, context) {
  const configPath = path.join(context.plugin.dir || __dirname, 'config.json');
  loadConfig(configPath);

  router.get('/status', (_req, res) => {
    res.json({
      configured: !!config?.apiKey,
      model: config?.model || 'not set',
    });
  });

  router.post('/config', context.users.requireAdmin, (req, res) => {
    const { apiUrl, apiKey, model } = req.body;
    if (!apiUrl || !apiKey || !model) {
      return res.status(400).json({ error: 'Missing required fields: apiUrl, apiKey, model' });
    }

    config = { apiUrl, apiKey, model };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    res.json({ ok: true });
  });

  router.post('/chat', async (req, res) => {
    if (!config?.apiKey) {
      return res.status(503).json({ error: 'Plugin not configured. Set config via POST /config first.' });
    }

    const { messages, temperature } = req.body;
    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({ error: 'Missing or invalid messages field' });
    }

    try {
      const response = await fetch(config.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages,
          temperature: temperature ?? 0.7,
        }),
      });

      if (!response.ok) {
        const body = await response.text();
        return res.status(502).json({ error: `Upstream API error (${response.status}): ${body.slice(0, 200)}` });
      }

      const data = await response.json();
      const text = data?.choices?.[0]?.message?.content;
      if (!text) {
        return res.status(502).json({ error: 'Upstream API returned empty response' });
      }

      res.json({ text });
    } catch (err) {
      console.error(`[${info.id}] Chat request failed:`, err.message);
      res.status(500).json({ error: 'Internal error' });
    }
  });

  console.log(`[${info.id}] Plugin loaded. Configured: ${!!config?.apiKey}`);
}

async function exit() {
  console.log(`[${info.id}] Plugin unloaded.`);
}

module.exports = { init, exit, info };
```

前端擴展呼叫範例：

```js
// 前端擴展程式碼
async function queryLLM(messages) {
  const res = await fetch('/api/plugins/llm-proxy/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, temperature: 0.8 }),
  });

  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || `Request failed: ${res.status}`);
  }

  const data = await res.json();
  return data.text;
}
```

## 相關頁面

- [前端外掛開發](/zh-TW/development/frontend-plugin) —— 前端擴展開發指南
- [Extension API 參考](/zh-TW/development/extension-api/) —— 前端 API 完整列表
- [貢獻指南](/zh-TW/development/contributing) —— 如何向 Luker 提交程式碼
