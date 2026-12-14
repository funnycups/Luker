# 工作台 API

工作台是內建擴充套件（`public/scripts/extensions/workbench/`，`loading_order: 0`），透過 `registerExtensionApi('workbench', api)` 發佈公開且凍結的介面（`apiVersion: 1`）。其他擴充套件可透過它註冊設定介面、嵌入式工作區、AI 迭代目標、問答資料來源與本機建議規則，無需匯入工作台內部檔案，也不必互相依賴。Luker 核心不內建工作台命名空間，擴充套件一律透過擴充套件 API 註冊表存取工作台。

儲存庫內參考實作：

- `public/scripts/extensions/memory-graph/settings-def.js`、`orchestrator/settings-def.js` — 完整的 `registerSettings` 宣告，含 `store`、`status`、`describe`
- `public/scripts/extensions/memory-graph/quick-tiers.js`、`orchestrator/quick-tiers.js`、`search-tools/quick-tiers.js`、`stable-diffusion/illustration/quick-tiers.js` — `quickTiers` 與 `hooks.wasConfiguredAtStartup` 宣告
- `public/scripts/extensions/memory-graph/lens/index.js` — 工作區（`'memory'`）、問答資料來源、建議規則與迭代目標
- `public/scripts/extensions/orchestrator/lens/index.js` — 工作區（`'orch'`）、問答資料來源、建議規則與迭代目標
- `public/scripts/extensions/stable-diffusion/lens/index.js` — 工作區（`'sd'`）、問答資料來源、建議規則與迭代目標
- `public/scripts/extensions/workbench/targets/{preset,card,world}.js` — 內建 `'preset'`、`'card'`、`'world'` 迭代目標

## 取得介面

存取工作台的唯一方式是擴充套件 API 註冊表，切勿匯入工作台目錄內的檔案。

```js
const wb = Luker.getContext().getExtensionApi?.('workbench') ?? null;
if (wb) {
    wb.registerWorkspace({ id: 'my-ext', title: 'My Workspace', mount() { /* ... */ } });
}
```

- 工作台未安裝或已停用時，`getExtensionApi('workbench')` 會回傳 `undefined` / `null`。請務必使用可選鏈並保留回退（見[回退約定](#回退約定)）。
- 回傳物件已凍結。`wb.apiVersion` 為 `1`；`wb.settingsApiVersion` 是它可理解的設定宣告最高版本。後續版本只會新增成員，既有成員行為保持不變。
- 工作台會最先啟用（`loading_order: 0`），因此其他擴充套件執行 `activate` 時其 API 已就緒。
- Luker 內建擴充套件可使用 `public/scripts/lens-shared/workbench-api.js` 中的 `getWorkbenchApi(ctx, minApiVersion = 1)`；介面缺失或版本低於 `minApiVersion` 時回傳 `null`。

所有 `register*` 方法均與呼叫順序無關，並按 `id` 冪等，以相同 `id` 重新註冊會替換舊定義並保留原排序位置；`registerSettings` 例外，會拒絕重複的 `id`。工作區、迭代目標、問答資料來源與建議規則的註冊皆回傳 `unregister()` 清理函式，且支援宣告 `advancedOnly?: boolean`：未提供 `isEnabled(ctx)` 函式而設為 `advancedOnly: true` 的項目在 `'simple'` 模式下保持隱藏。

## 開啟與導航

```ts
wb.open(opts?: {
    page?: 'simple' | 'home' | 'ask' | 'ai' | 'hist' | 'api' | 'plugins' | 'settings' | `ws:${string}`;
    ws?: string;       // 工作區 id（導航至 ws:<id>），或在 page === 'ai' 時指定迭代目標 id
    settings?: string; // 開啟 page: 'plugins' 時自動展開並捲動定位的擴充套件設定宣告 id
    chrome?: 'full' | 'focused'; // 視窗外觀模式（'focused' 在單一工作區或 AI 檢視下隱藏左側欄）
    returnTo?: { label?: string; page?: string; ws?: string; chrome?: 'full' | 'focused'; keepOpen?: boolean; onReturn?: () => void };
    subview?: string;  // 工作區子視圖，例如 'run'、'graph'、'schema'
    runKey?: string;   // 例如 'orchestrator:<runId>'，跳轉至特定執行記錄
    scope?: string;    // 例如 'global' | 'character' | 'preset' | 'chat'
    scopeOwner?: { scope: 'character'; avatar: string };
    waitForClose?: boolean;
    onCancelWithoutApply?: () => void | Promise<void>;
    draft?: string;    // 開啟 page: 'ai' 時預填的輸入框文字
}): Promise<WorkbenchHandle | null>

wb.collapse(): boolean
```

在工作台 UI 掛載完成前發起的 `open()` 會自動排隊，待啟動時 `setOpenHandler` 就緒後依序執行。`wb.collapse()` 在工作台視窗已開啟時將其收起並回傳 `true`（若已收起或尚未掛載則回傳 `false`）。

`scopeOwner` 用於綁定 AI 迭代的角色身分。角色身分變更時，工作台停止自動請求，提示目標變更，並執行取消清理。

在 AI 頁面使用 `waitForClose` 等待工作台摺疊與取消清理完成。尚未儲存評審變更時，執行 `onCancelWithoutApply`。

## 註冊嵌入式工作區

`registerWorkspace(def)` 在工作台左側欄核心頁面下方新增一個工作區分頁。

```js
const unregister = wb.registerWorkspace({
    id: 'my-ext',
    title: 'My Workspace',
    icon: 'mark',        // 工作台內建圖示名稱或 DOM 節點
    order: 30,           // 側欄升序排列權重
    tone: 'other',       // 強調色權杖
    flush: true,         // 佔滿主內容區高度（取消外層內邊距）
    isEnabled: () => true,
    mount(container, { app, opts }) {
        const root = document.createElement('div');
        root.textContent = 'Workspace content';
        container.appendChild(root);
        return {
            show(showOpts) {},
            hide() {},
            update(nextOpts) {},
            onEscape() { return false; },
            onSnapshot() {},
            destroy() { root.remove(); },
        };
    },
});
```

`mount()` 在使用者首次切換至該工作區時按需執行，`destroy()` 在取消註冊或工作台卸載時呼叫。

## 註冊 AI 迭代目標

`registerIterateTarget(def)` 向 **AI 迭代**頁面（`page: 'ai'`）註冊一個可對話編輯的目標。

`targetDef` 核心欄位：

| 欄位 | 用途 |
| --- | --- |
| `id` | 唯一目標 id（`'memory'`、`'orch'`、`'preset'`、`'card'`、`'world'` 等） |
| `label` | 頂部目標切換器顯示的名稱（字串或 `() => string`） |
| `order` / `tone` | 排序權重與徽章色調 |
| `chips` | 可選，空會話時顯示的快捷範例陣列或 `() => string[]` |
| `scopes?(ctx)` | 非同步回傳 `{ global?, character?, preset?, chat? }` 可用性 |
| `scopeNotes` | 函式 `(scope, ctx) => string` 或映射 `{ [scope]: string \| (() => string) }`，顯示於作用域選擇器下方 |
| `isEnabled?(ctx)` | 可選的啟用條件檢查 |
| `getNativeAi?(ctx)` | 當工作台 AI 設定設為**跟隨外掛設定**時回傳 `{ connection, preset }` |
| `promptInfo?(ctx)` | 非同步回傳 `{ from, custom, text }`，供**設定 → 提示詞**顯示 |
| `load(scope, ctx)` | 讀取即時目標資料，回傳 `{ live, target, title }` |
| `tools(live, scope, ctx, { target })` | 回傳 OpenAI 風格的函式工具定義陣列（或 Promise） |
| `systemPrompt?(scope, live, { wrapper, ctx, target })` / `prompt?(live, scope, ctx, { wrapper, target })` | 目標專屬提示詞（`systemPrompt` 回傳完整系統提示詞；未提供時工作台會為 `prompt` 自動前置 `wrapper`） |
| `isRead(name)` | 回傳 `true` 表示唯讀工具，`false` 表示修改工具 |
| `runRead(call, live, helpers)` | 執行唯讀工具（`call` 為 `{ id, name, args }`） |
| `runEdit(call, live, helpers)` | 執行修改工具；回傳更新後的 `live` 或 `{ live, proposals }`，或透過 `helpers.propose(...)` 暫存提案 |
| `proposalKinds` | 可選 `ProposalBus` 配接器或內建類型名稱（`'profile-edit'`、`'lorebook-write'`、`'skill-author'`、`'preset-clone'`、`'custom-tool-author'`） |
| `units(data, targetRef)` | 單元投影，用於產生**改動清單**的差異項目 |
| `rebuild(base, ai, fieldKeys, targetRef)` | 基於 `base` 與使用者勾選的 `ai` 中 `fieldKeys` 重建待提交的 `next` |
| `commit(targetRef, base, next, fieldKeys)` | 將批准的修改寫回 Luker，回傳 `{ applied?, skipped?, failure?, undo() }` |
| `renderControls?({ live, scope, settings, onReload })` | 可選，對話區上方工具列控制項 DOM 節點 |
| `renderPreview?({ base, ai, target })` | 可選，右側即時預覽欄 DOM 節點 |

`runEdit` 作用於複製後的工作副本（`live`）或透過 `helpers.propose(...)` 將非欄位類提案暫存到 `ProposalBus`。當模型某一輪回傳零次工具呼叫時，迭代迴圈自動結束並將控制權交還使用者。

## 註冊問答資料來源

`registerAskProvider(def)` 向**總覽**與**問問**提供外掛的狀態快照、概覽卡片與唯讀工具：

```js
const unregister = wb.registerAskProvider({
    id: 'my-ext',
    label: 'My Extension',
    tone: 'other',
    icon: 'mark',
    overviewKey: 'myExtension',
    order: 30,
    async getSnapshot(ctx) {
        return { installed: true, items: 12 };
    },
    async getOverview(ctx) {
        return { enabled: true, items: 12 };
    },
    getSideInfo(pSnap, snap) {
        return {
            label: 'My Extension',
            countText: pSnap ? `${pSnap.items} items` : 'Not present',
            status: pSnap ? 'ok' : 'warn',
        };
    },
    renderHomeCard(pSnap, { snap, warn, status, askBtn, wsBtn, workspace }) {
        return {
            tone: 'other',
            iconName: 'mark',
            name: 'My Extension',
            by: pSnap ? 'Enabled' : 'Not installed',
            pill: status('my-ext', Boolean(pSnap)),
            stats: pSnap ? [['Items', String(pSnap.items)]] : [],
            acts: [
                pSnap ? askBtn('my-ext') : null,
                workspace ? wsBtn(workspace) : null,
            ],
        };
    },
    tools: [{
        type: 'function',
        function: {
            name: 'wb_read_my_ext',
            description: 'Read read-only status from My Extension.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    }],
    readers: {
        wb_read_my_ext: async (args, ctx) => ({ items: 12 }),
    },
});
```

`tools` 與 `readers` 中註冊到**問問**的工具必須嚴格唯讀，不產生任何狀態變更。

## 註冊本機建議規則

`registerSuggestRuleProvider(def)` 註冊在**總覽**展示、且可在**設定 → 小建議**中開關的零 AI 本機規則檢查：

```js
const unregister = wb.registerSuggestRuleProvider({
    id: 'my-ext',
    tone: 'other',
    rules: [
        {
            id: 'my-ext.high-count',
            name: 'High item count',
            when: 'Item count exceeds 100',
            defaultOn: true,
            check(snap) {
                const count = snap?.providers?.['my-ext']?.items || 0;
                if (count <= 100) return null;
                return {
                    text: `${count} items in My Extension`,
                    why: 'Large lists slow down processing.',
                    source: 'Based on My Extension state',
                    sig: String(count),
                    actions: [
                        { kind: 'ai', ws: 'my-ext', label: 'Have the AI look', prompt: 'Review My Extension items.' },
                    ],
                };
            },
        },
    ],
});
```

`actions` 支援的動作形態：

- `{ kind: 'ai', label, ws, prompt, primary? }` —— 開啟對應目標 `ws` 的 **AI 迭代**並預填 `prompt`
- `{ kind: 'ask', label, question, primary? }` —— 開啟**問問**並預填 `question`
- `{ kind: 'session', label, sessionId, primary? }` —— 開啟已有的 **AI 迭代**會話
- `{ kind: 'setHorizon', label, value, primary? }` —— 調整記憶圖常駐注入最大回溯樓層數
- `{ label, run: async (app) => { ... }, primary? }` —— 執行接收工作台 `app` 控制代碼的自訂非同步回呼

## 註冊設定介面

`registerSettings(def)` 會將擴充套件的一份設定宣告放入工作台的**擴充套件設定**頁（`page: 'plugins'`）。一份宣告、兩套繪製器：工作台以自家元件繪製，`lens-shared/settings-schema/native.js` 則在 Luker 原生擴充套件抽屜中呈現同一份宣告。兩端共用同一套驗證、狀態與顯隱邏輯。

```js
const handle = wb.registerSettings({
    apiVersion: 1,
    id: 'my_ext',
    title: 'My Extension',
    store: { get, set, subscribe },
    groups: [{ id: 'basic', title: 'Basics', fields: [{ key: 'enabled', type: 'toggle', label: 'Enable' }] }],
});
// handle: { id, unregister(), refresh(), open(opts?) }  or  null
```

`registerSettings` 不會拋出例外，遇下列情況時回傳 `null`：

- 宣告不是物件，`apiVersion` 缺失、非正整數，或高於 `wb.settingsApiVersion`；
- `id`、`title`、`store.get`、`store.set`、`groups` 缺失或格式錯誤，分組或欄位 id 重複，欄位類型未知，或 `hooks` 不合法（原因會透過 `console.warn` 輸出）；
- 該 `id` 已被另一個宣告物件註冊。

控制代碼為 `{ id, unregister(), refresh(), open(opts?) }`；`open()` 會開啟工作台擴充套件頁並定位至該宣告。

### 宣告結構（schema）

```js
export const SETTINGS_DEF = {
    apiVersion: 1,
    id: 'my_ext',                 // /^[a-z0-9][a-z0-9_.-]{0,63}$/i, unique
    extension: 'my-ext',          // optional: extension folder name
    title: 'My Extension',        // string (i18n key) or () => string
    description: 'One plain sentence.',
    icon: 'mark',
    order: 30,                    // ascending order in the Workbench list (default 100)
    workspace: 'my-ext',          // optional: id of your registerWorkspace() workspace
    store,                        // see "The store adapter"
    master: { key: 'enabled', label: 'Enable My Extension' },
    status: (state) => `Every ${state.interval} turns`,   // one-line live status
    groups: [
        {
            id: 'basic',
            title: 'Basics',
            fields: [
                { key: 'interval', type: 'number', label: 'Run every N turns', min: 1, max: 20,
                  help: 'Shown in the ? popup.',
                  describe: (state) => `Currently every ${state.interval} turn(s)` },
                { key: 'mode', type: 'segment', label: 'Mode', simple: true,
                  options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
            ],
        },
        {
            id: 'advanced',
            title: 'Advanced',
            collapsed: true,
            fields: [
                { key: 'presetRef', type: 'preset-ref', label: 'Background preset' },
                { key: 'embeddingProfile', type: 'connection-profile', profileKind: 'embedding', label: 'Embedding model' },
                { key: 'rerank', type: 'toggle', label: 'Rerank', visibleWhen: (s) => Boolean(s.embeddingProfile) },
            ],
        },
    ],
    links: [{ label: 'Open my workspace', workspace: 'my-ext' }],
};
```

欄位類型：`toggle`、`segment`、`select`、`number`、`slider`、`text`、`textarea`、`preset-ref`、`connection-profile`、`button`、`custom`。`button` 使用 `run({ store, state })`；`custom` 使用 `mount(host, { store, state, renderer })`，可回傳卸載函式或 `{ update(state), destroy() }`。

通用欄位屬性：

| 屬性 | 作用 |
| --- | --- |
| `key` | 點分路徑的存取鍵（`button` / `custom` 不需要） |
| `label` | 文字：字串（會經過 `translate`，可直接寫 i18n key）或 `() => string` |
| `help` | 放進 `?` 彈窗的說明，不會在控制項下方堆疊小字 |
| `describe(state)` | 隨設定變化的動態說明（例如「目前每 2 輪擷取一次」）。兩套繪製器皆會顯示於標籤列與 `?` 彈窗中；分組也支援 `describe` |
| `visibleWhen(state)` / `disabledWhen(state)` | 條件顯示 / 條件停用 |
| `options` | `segment` / `select` 的 `{ value, label }` 陣列，或 `(state) => 陣列` |
| `min`、`max`、`step`、`placeholder`、`rows` | 控制項參數 |
| `profileKind` | `connection-profile` 的類型：`'chat'`（預設）、`'embedding'`、`'rerank'` |
| `builtin`、`inheritLabel`、`allowEmpty`、`emptyLabel` | 擴充套件預設槽用的 `preset-ref` 選項 |
| `parse(value)` | 寫入 `store.set` 前對控制項值進行正規化 |

`state` 是扁平快照：每個已宣告的欄位 key（以及總開關 key）對應目前值，`state.get(path)` 可讀取其他 store 路徑。

頂層 `status(state)` 是一句話即時狀態，顯示在原生抽屜的擴充套件列與工作台卡片上，例如「每 2 輪擷取 · 均衡」。`master` 是總開關：`{ key, label }` 或 `{ label, get(store), set(store, value) }`。

`links` 項目為 `{ label, icon?, workspace?, open?, run? }`：在工作台內會開啟透過 `registerWorkspace` 註冊的工作區；原生介面則顯示按鈕並呼叫 `run`（工作台可用時改開對應工作區）。

`hooks` 是可選的深度整合物件：`wasConfiguredAtStartup()`、`runPanelProducer()`、`askSnapshot()`、`isActive(store)`（功能實際是否運作中，當它不只取決於總開關時宣告）以及 `aiSlots`（AI 連線 / 預設槽）。未知的頂層屬性會被忽略。

`hooks.aiSlots` 用於宣告在 `page: 'api'` 對應的 **API 與預設**頁面「**依功能個別指定**」區顯示的依功能 AI 連線與預設欄位：

```ts
hooks: {
    aiSlots?: Array<{
        id: string;                             // /^[a-z][a-zA-Z0-9_-]{0,47}$/，在目前宣告內唯一
        label: string | (() => string);
        note?: string | (() => string);
        connection?: {
            key: string;                        // 對話類傳設定檔名稱，嵌入或重排類傳設定檔 ID 的 store 路徑
            kind?: 'chat' | 'embedding' | 'rerank'; // 預設：'chat'
        };
        preset?: {
            key: string;                        // 預設名稱或內建參照的 store 路徑
            builtinDefault?: 'plugin-only' | 'agent-director'; // 預設：'plugin-only'
        };
    }>;
}
```

每個欄位均須提供 `id`、`label`，以及 `connection` 或 `preset` 至少其一。工作台透過宣告自帶的 `store` 讀寫各欄位，並在工作台刪除所參照的連線設定檔時自動清空對應的 `connection` 值。

`hooks.wasConfiguredAtStartup?(): boolean` 用於向首次啟動引導提示說明該擴充套件在啟動前已有設定；任意支援快捷調整的擴充套件回傳 `true` 時隱藏首次啟動彈窗。

### `quickTiers` 宣告結構

擴充套件在 `registerSettings(def)` 中宣告 `quickTiers` 後即可接入簡易版**快速設定**卡片與情境方案：

```ts
quickTiers?: {
    label?: Text;                   // 預設使用 def.title
    offTier?: string;               // 表示關閉的檔位 id，宣告 'off' 時預設為 'off'
    help?: Text;                    // 顯示在卡片 ? 彈窗中的說明
    openLabel?: Text;               // 開啟 def.workspace 的按鈕標籤
    tiers: Array<{                  // 至少包含兩個檔位
        id: string;                 // /^[a-z0-9][a-z0-9_.-]{0,63}$/i
        label: Text;
        status?: Text;
        hidden?: boolean;           // 不繪製為快捷按鈕，例如 'managed'
        requires?: string[];        // 依賴的其他設定宣告 id
        apply(store): void | Promise<void>;
    }>;
    detect(store): string;          // 回傳目前檔位 id，自訂狀態回傳 ''，不拋出例外
    describe?(store): Text;         // 顯示在卡片狀態標籤上的即時摘要
    facets?: Array<{
        id: string;
        label?: Text;
        options: Array<{ id: string; label?: Text; hidden?: boolean }>;
        detect(store): string;
        apply(store, optionId): void | Promise<void>;
    }>;
    actions?: Array<{
        id: string;
        label: Text;
        run(store, value): void | Promise<void>;
        validate?(value): boolean;
        describe?(value): Text;
    }>;
    capture?(store, opts: { owner: 'global' | 'card'; previous?: object | null }): object;
    restore?(store, patch): void | Promise<void>; // 必須與 capture 成對宣告
    check?(store): { ok: boolean; missing: string[] };
    alerts?(store): Array<{
        id: string;
        text: Text;
        tone?: 'warn' | 'bad';
        action?: { label: Text; run: () => any };
    }>;
    needsFunctionCalling?(store): boolean;
};
```

`capture` 與 `restore` 必須成對宣告，用於開箱方案、功能快捷開關與問問待確認修改的交易式回滾及跨重新整理持久復原。`actions` 用於向問問修改提議公開帶引數的操作，例如追加忽略標籤。

### store 轉接器

資料始終歸擴充套件所有。工作台不會按路徑直接寫入 `extension_settings`，所有讀寫均透過 `store` 進行：

```ts
store: {
    get(path: string): any;
    set(path: string, value: any): void | Promise<void>;   // 在此持久化並執行副作用
    subscribe?(listener: () => void): () => void;           // 任何變更後呼叫 listener；回傳取消訂閱函式
}
```

`createObjectStore({ root, save?, write?, read? })`（由 `lens-shared/settings-schema/core.js` 與 `index.js` 匯出）可基於你自己的設定物件建立此類 store。`write(path, value, root)` 可攔截特定路徑以執行自有副作用（處理完成回傳 `true`）；`read(path, root)` 可回應計算路徑（回傳 `undefined` 表示交由預設讀取）。回傳的 store 亦提供 `emit()`。

## 回退約定

工作台可能不存在（未安裝、已停用、介面版本過舊或拒絕了宣告）。此時擴充套件仍須保持完整可用：

1. 僅透過 `getExtensionApi('workbench')?.…` 存取工作台，將 `null` / `undefined` / 回傳 `null` 的控制代碼均視為「沒有工作台」。
2. 設定宣告保留在自己的擴充套件內，註冊失敗時改用原生介面呈現：`renderNativeSettings(def, host)`，或直接使用 `mountExtensionSettings(def, { host })` 由它完成整套判斷。
3. 註冊成功後，原生抽屜僅保留一行「在工作台中開啟」，不重複顯示設定。
4. 切勿匯入工作台擴充套件目錄內的任何檔案；一律透過 `getExtensionApi('workbench')` 存取工作台。
5. 擴充套件卸載時呼叫 `unregister()` / `destroy()`。若需在執行期回應工作台的出現或消失，請重新執行掛載邏輯。

## 查詢、訂閱與偏好

- `wb.getWorkspaces({ enabledOnly? })`、`wb.getIterateTargets()`、`wb.getAskProviders()`、`wb.getSuggestRuleProviders()`
- `wb.getSettingsDefs({ withHook? })` — 按 `order` 排序的已註冊設定宣告；`wb.getSettingsDef(id)` — 單筆宣告，不存在時回傳 `null`
- `wb.collapse()` — 視窗已開啟時將其收起（回傳布林值）
- `wb.subscribe(listener)` — 註冊或設定變更時觸發，回傳 `unsubscribe()`；`wb.notify()` 通知工作台重新讀取全部內容
- `wb.getUiMode()` — 回傳目前介面模式 `'simple'` 或 `'advanced'`
- `wb.setUiMode(mode)` — 非同步切換 `'simple'` 與 `'advanced'`，透過 `saveSettings()` 持久化 `workbench.uiMode`、觸發 `onUiModeChange` 與 `subscribe` 監聽並在儲存失敗時自動回滾，解析為最終 `'simple' | 'advanced'` 值，且不更動任何擴充套件、預設設定檔、角色卡或聊天設定
- `wb.onUiModeChange(listener)` — 訂閱介面模式切換事件 `(next, prev) => void` 並回傳取消訂閱函式
- `wb.getEntryMode()` / `wb.setEntryMode(mode)` — `'topbar'`、`'pill'` 或 `'menu'`
- `wb.getAiAssignment(role)` — 使用者為工作台角色（`'memory'`、`'orch'`、`'sd'` 等）指定的 `{ connection, preset, defaultConnection, defaultPreset }`

## 連線管理員介面

連線管理員擴充套件透過 `registerExtensionApi('connection-manager', api)` 發佈公開介面，供工作台與其他擴充套件在不匯入內部檔案的前提下讀取與管理連線設定檔：

```ts
const cm = Luker.getContext().getExtensionApi?.('connection-manager') ?? null;

cm.getState(): {
    selectedProfileId: string;
    auxiliaryProfile: string;
    auxiliaryPreset: string;
    profiles: PublicProfile[];
    embedProfiles: PublicProfile[];
    rerankProfiles: PublicProfile[];
}
// PublicProfile: { id, name, mode, api, source, apiUrl, model, hasSecret, isMain, isAuxiliary }

cm.openPlugDrawer(mode?: 'chat' | 'embed' | 'rerank'): boolean
cm.getQuickProviderCatalog(mode: 'chat' | 'embed' | 'rerank'): QuickProviderSpec[]
cm.selectMainProfile(profileId: string): Promise<{ ok: boolean; error?: string }>
cm.setAuxiliaryConfig(config: { profileName?: string; presetName?: string }): Promise<{ ok: boolean; error?: string }>
cm.createQuickProfile(spec: {
    mode: 'chat' | 'embed' | 'rerank';
    name: string;
    source: string;
    apiUrl?: string;
    apiKey?: string;
    model?: string;
    assignAs?: 'none' | 'main' | 'auxiliary';
}): Promise<{ ok: boolean; profile?: object; error?: string }>
cm.deleteProfile(args: { mode: 'chat' | 'embed' | 'rerank'; id: string }): Promise<{ ok: boolean; deletedId?: string; deletedName?: string; error?: string }>
cm.listModelsForDraft(
    spec: { mode: 'chat' | 'embed' | 'rerank'; source: string; apiUrl?: string; apiKey?: string },
    options?: { signal?: AbortSignal },
): Promise<{ ok: true; models: Array<{ id: string; name?: string }> } | { ok: false; code: string; status?: number; message: string }>
```

- `getState()` 回傳去識別化後的連線設定檔摘要，省略明文 API 金鑰與金鑰識別碼。
- `openPlugDrawer(mode)` 開啟頂欄連線管理員抽屜並切換至 `'chat'`、`'embed'` 或 `'rerank'` 分頁，抽屜元素不可用時回傳 `false`。
- `getQuickProviderCatalog(mode)` 回傳支援快速新增的提供商能力描述陣列，包含 `id`、`label`、`secretKey`、`supportsUrlOverride`、`requiresUrl`、`defaultUrl`、`requiresKey`、`supportsModelList`、`defaultModel` 與 `needsModel`。
- `selectMainProfile(profileId)`、`setAuxiliaryConfig(config)` 與 `createQuickProfile(spec)` 均透過 `saveSettings()` 持久化，並在儲存失敗時復原記憶體變更。`createQuickProfile` 寫入金鑰儲存區時除 `assignAs === 'main'` 外均寫入非啟用金鑰；使用自訂網址的嵌入與重排設定檔直接將憑證儲存在設定檔物件內而不更動啟用金鑰。
- `deleteProfile({ mode, id })` 直接刪除已儲存的設定檔且不顯示確認彈窗，並觸發設定檔與設定更新事件。
- `listModelsForDraft(spec, { signal })` 為未儲存草稿探測可用模型清單並支援透過 `AbortSignal` 中止，全過程不寫入金鑰且不修改目前生效設定。

## 核心啟動引導介面

Luker 核心在 `Luker.getContext()` 上提供啟動引導協調介面，同時在 `public/scripts/lib/settings-onboarding-state.js` 匯出 `SETTINGS_ONBOARDING_IDS`：

```ts
const ctx = Luker.getContext();

ctx.wasFirstRunAtBoot(): boolean

ctx.registerStartupOnboardingPrompt(promptDef: {
    id: string;
    shouldPrompt: () => boolean;
    run: () => Promise<void>;
}): () => void

ctx.completeOnboardingPrompt(id: string): Promise<{ ok: boolean; persisted: boolean }>
```

- `wasFirstRunAtBoot()` 回傳本次啟動載入設定時是否處於全新首次執行狀態，在內建啟動引導將 `firstRun` 改寫為 `false` 之前擷取。
- `registerStartupOnboardingPrompt(promptDef)` 將擴充套件引導彈窗依註冊順序排在核心內建引導，即完成通知、通知權限授權與行動端後台保活之後依序執行；重複或內建 ID 回傳空清理函式；若主流程已結束則非同步補執行。回傳值為取消註冊函式 `unregister()`。
- `completeOnboardingPrompt(id)` 將 `id` 寫入 `power_user.luker_onboarding_completed` 並等待 `saveSettings()` 寫入磁碟，儲存失敗時回滾完成標記。工作台使用的常數為 `SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP`，對應值為 `'workbench_quick_setup'`。

## 記憶圖編排託管介面

編排器與工作台快速設定透過 `Luker.getContext().getExtensionApi('memory-graph')` 協調背景記憶任務所有權：

```ts
const mg = Luker.getContext().getExtensionApi?.('memory-graph') ?? null;

mg.isEnabled(): boolean
mg.isManagedByOrchestration(): boolean
mg.getAutoTaskState(): {
    enabled: boolean;
    autoExtraction: boolean;
    autoCompression: boolean;
    recall: boolean;
}
mg.setManagedByOrchestration(
    managed: boolean,
    options?: { silent?: boolean; ensureEnabled?: boolean },
): Promise<{ ok: boolean; managed: boolean }>
```

- `isManagedByOrchestration()` 回傳目前記憶圖背景擷取、壓縮與召回是否正由編排接管。
- `setManagedByOrchestration(true, { ensureEnabled })` 記錄 `{ enabled, autoExtractionEnabled, autoCompressionEnabled, recallEnabled }` 快照並關閉獨立自動擷取、壓縮與召回任務；當 `ensureEnabled` 為 `true` 時同時開啟記憶圖總開關，清除召回快照、發出設定變更事件並等待 `saveSettings()` 儲存，儲存失敗時回滾記憶體變更。傳入 `false` 時無損恢復先前快照。

## 預設包與設定快照備份鉤子

透過 `registerSettings(def)` 註冊設定的擴充套件可宣告 `hooks.backup` 與 `hooks.presetPack`，藉此接入工作台**預設包**與伺服器**設定快照備份**，並透過 `workbench.openPresetPackModal({ kind, mode })` 開啟限定至目前模組的預設包管理器：

```ts
hooks: {
    backup: {
        sections: string[];
        export: (store, opts) => Record<string, object>;
        normalize: (raw, opts) => Record<string, object> | null;
        import: (store, normalized, opts) => void | Promise<void>;
        presetRefs?: (section) => string[];
        remapPresetRefs?: (section, remap) => object;
        summary?: (section) => string;
    };
    presetPack: {
        kind: string; // 例如 'memory' | 'orchestrator' | 'search' | 'image'，禁止使用 'bundle'
        label?: string | (() => string);
        validate: (raw, opts) => object | null;
        extract: (store, opts) => object;
        apply: (store, payload, opts) => void | Promise<void>;
        describe: (payload) => string;
        presetRefs?: (payload) => string[];
        remapPresetRefs?: (payload, remap) => object;
        readFeature?: (store) => boolean;
        writeFeature?: (store, enabled) => void | Promise<void>;
    };
}
```

- 在擴充套件設定連結中呼叫 `Luker.getContext().getExtensionApi('workbench')?.openPresetPackModal?.({ kind: 'memory', mode: 'library' })`，即使工作台主視窗處於收起狀態也能直接開啟預設包視窗。
- 完整的封包格式、去敏安全規則與定向 `featurePresets` 打包契約請參閱[預設包協定規範](/zh-TW/development/extension-api/preset-pack-spec)。

## 完整範例

```js
// public/scripts/extensions/my-ext/settings-def.js
import { createObjectStore } from '../../lens-shared/settings-schema/index.js';

const ctx = () => Luker.getContext();

export const store = createObjectStore({
    root: () => (ctx().extensionSettings.my_ext ??= { enabled: false, interval: 2 }),
    save: () => ctx().saveSettingsDebounced(),
});

export const SETTINGS_DEF = {
    apiVersion: 1,
    id: 'my_ext',
    extension: 'my-ext',
    title: 'My Extension',
    order: 30,
    store,
    master: { key: 'enabled', label: 'Enable My Extension' },
    status: (s) => (s.enabled ? `Every ${s.interval} turn(s)` : 'Off'),
    groups: [{
        id: 'basic',
        title: 'Basics',
        fields: [
            { key: 'interval', type: 'number', label: 'Run every N turns', min: 1, max: 20,
              describe: (s) => `Currently every ${s.interval} turn(s)` },
        ],
    }],
};
```

```js
// public/scripts/extensions/my-ext/index.js
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { SETTINGS_DEF } from './settings-def.js';

let mounted = null;

function mount() {
    mounted?.destroy();
    // Workbench present  -> registered there; the drawer keeps one "Open in Workbench" line.
    // Workbench missing / disabled / rejected -> the full native settings UI is rendered here.
    mounted = mountExtensionSettings(SETTINGS_DEF, { host: '#extensions_settings2', id: 'my_ext_settings' });
}

jQuery(mount);   // run once the settings container exists
```

不使用此輔助函式時，同一份宣告同樣適用：

```js
import { renderNativeSettings } from '../../lens-shared/settings-schema/native.js';

const handle = Luker.getContext().getExtensionApi?.('workbench')?.registerSettings?.(SETTINGS_DEF) ?? null;
if (!handle) renderNativeSettings(SETTINGS_DEF, '#extensions_settings2');
```
