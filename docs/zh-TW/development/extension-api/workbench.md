# 工作台 API

工作台是內建擴充功能（`public/scripts/extensions/workbench/`，`loading_order: 0`），透過 `registerExtensionApi('workbench', api)` 發佈公開且凍結的介面（`apiVersion: 1`）。其他擴充功能借助它註冊設定介面、嵌入式工作區、AI 迭代目標、問答資料來源和本地建議規則，無需導入工作台內部文件，也不必互相依賴。`context.workbench` 已不存在：Luker 核心不知道工作台的存在。

儲存庫內參考實作：

- `public/scripts/extensions/memory-graph/settings-def.js`、`orchestrator/settings-def.js` — 完整的 `registerSettings` 宣告，含 `store`、`status`、`describe`、`quickTiers`
- `public/scripts/extensions/memory-graph/lens/index.js` — 工作區（`'memory'`）、問答資料來源、建議規則與迭代目標
- `public/scripts/extensions/orchestrator/lens/index.js` — 工作區（`'orch'`）、問答資料來源、建議規則與迭代目標
- `public/scripts/extensions/stable-diffusion/lens/index.js` — 工作區（`'sd'`）、問答資料來源、建議規則與迭代目標
- `public/scripts/extensions/workbench/targets/{preset,card,world}.js` — 內建 `'preset'`、`'card'`、`'world'` 迭代目標

## 獲取介面

訪問工作台的唯一方式是擴充功能 API 註冊表，不要導入工作台目錄裡的文件。

```js
const wb = Luker.getContext().getExtensionApi?.('workbench') ?? null;
if (wb) {
    wb.registerWorkspace({ id: 'my-ext', title: 'My Workspace', mount() { /* ... */ } });
}
```

- 工作台未安裝或被禁用時，`getExtensionApi('workbench')` 返回 `undefined` / `null`。務必使用可選鏈並保留回退（見[回退約定](#回退約定)）。
- 返回對象已凍結。`wb.apiVersion` 為 `1`；`wb.settingsApiVersion` 是它能理解的設定宣告的最高版本。後續版本只會新增成員，已有成員行為不變。
- 工作台最先激活（`loading_order: 0`），其他擴充功能執行 `activate` 時它的 API 已就緒。
- Luker 自帶擴充功能可使用 `public/scripts/lens-shared/workbench-api.js` 中的 `getWorkbenchApi(ctx, minApiVersion = 1)`；介面缺失或版本低於 `minApiVersion` 時返回 `null`。

所有 `register*` 方法與調用順序無關，並按 `id` 冪等（用同一 `id` 重新註冊會替換舊定義，保留原排序位置）；`registerSettings` 例外，它會拒絕重複的 `id`。工作區、迭代目標、問答資料來源、建議規則的註冊都返回 `unregister()` 清理函數。

## 開啟與導航

```ts
wb.open(opts?: {
    page?: 'home' | 'ask' | 'ai' | 'hist' | 'settings' | `ws:${string}`;
    ws?: string;       // 工作區 id（導航至 ws:<id>），或在 page === 'ai' 時指定迭代目標 id
    subview?: string;  // 工作區子視圖，例如 'run'、'graph'、'schema'
    runKey?: string;   // 例如 'orchestrator:<runId>'，跳轉至特定執行記錄
    scope?: string;    // 例如 'global' | 'character' | 'preset' | 'chat'
    scopeOwner?: { scope: 'character'; avatar: string };
    waitForClose?: boolean;
    onCancelWithoutApply?: () => void | Promise<void>;
    draft?: string;    // 開啟 page: 'ai' 時預填的輸入框文字
}): Promise<WorkbenchHandle | null>
```

在工作台 UI 掛載完成前發起的 `open()` 會自動排隊，待啟動時 `setOpenHandler` 就緒後依序執行。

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
- `{ label, run: async (app) => { ... }, primary? }` —— 執行接收工作台 `app` 句柄的自訂非同步回呼

## 註冊設定介面

`registerSettings(def)` 把擴充功能的一份設定宣告放進工作台的插件設定頁、奶人版首頁和問問助手。一份宣告、兩套渲染器：工作台用自己的組件渲染，`lens-shared/settings-schema/native.js` 在 Luker 原生擴充功能抽屜裡渲染同一份宣告。兩邊共用同一套校驗、狀態和顯隱邏輯。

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

`registerSettings` 不會拋異常，出現以下情況返回 `null`：

- 宣告不是對象，`apiVersion` 缺失、不是正整數，或高於 `wb.settingsApiVersion`；
- `id`、`title`、`store.get`、`store.set`、`groups` 缺失或格式錯誤，分組或字段 id 重複，字段類型未知，或 `quickTiers` / `hooks` 不合法（原因會用 `console.warn` 輸出）；
- 該 `id` 已被另一個宣告對象註冊。

句柄為 `{ id, unregister(), refresh(), open(opts?) }`；`open()` 會打開工作台插件頁並定位到該宣告。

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

字段類型：`toggle`、`segment`、`select`、`number`、`slider`、`text`、`textarea`、`preset-ref`、`connection-profile`、`button`、`custom`。`button` 使用 `run({ store, state })`；`custom` 使用 `mount(host, { store, state, renderer })`，可返回卸載函數或 `{ update(state), destroy() }`。

通用字段屬性：

| 屬性 | 作用 |
| --- | --- |
| `key` | 點分路徑的存取鍵（`button` / `custom` 不需要） |
| `label` | 文本：字符串（會經過 `translate`，可直接寫 i18n key）或 `() => string` |
| `help` | 放進 `?` 彈窗的說明，不會在控件下方堆小字 |
| `describe(state)` | 隨設定變化的動態說明（如“當前每 2 輪提取一次”）。兩套渲染器都會顯示在標籤行和 `?` 彈窗裡；分組也支持 `describe` |
| `visibleWhen(state)` / `disabledWhen(state)` | 條件顯示 / 條件禁用 |
| `simple` | 為 `true` 時在工作台奶人版也顯示 |
| `options` | `segment` / `select` 的 `{ value, label }` 數組，或 `(state) => 數組` |
| `min`、`max`、`step`、`placeholder`、`rows` | 控件參數 |
| `profileKind` | `connection-profile` 的類型：`'chat'`（默認）、`'embedding'`、`'rerank'` |
| `builtin`、`inheritLabel`、`allowEmpty`、`emptyLabel` | 插件預設槽用的 `preset-ref` 選項 |
| `parse(value)` | 寫入 `store.set` 之前對控件值做規範化 |

`state` 是扁平快照：每個已宣告的字段 key（以及總開關 key）對應當前值，`state.get(path)` 可讀取其他 store 路徑。

頂層 `status(state)` 是一句話實時狀態，顯示在原生抽屜的擴充功能行和工作台卡片上，例如“每 2 輪提取 · 均衡”。`master` 是總開關：`{ key, label }` 或 `{ label, get(store), set(store, value) }`。

`links` 項為 `{ label, icon?, workspace?, open?, run? }`：工作台裡打開透過 `registerWorkspace` 註冊的工作區；原生介面顯示按鈕並調用 `run`（有工作台時則打開對應工作區）。

`hooks` 是可選的深度集成對象：`wasConfiguredAtStartup()`、`runPanelProducer()`、`askSnapshot()`、`isActive(store)`（功能實際是否在運行，當它不止取決於總開關時聲明）、`aiSlots`（AI 連接 / 預設槽）、`backup`、`presetPack`。未知的頂層屬性會被忽略。

### store 轉接器

數據始終歸擴充功能所有。工作台不會按路徑直接寫 `extension_settings`，所有讀寫都經過 `store`：

```ts
store: {
    get(path: string): any;
    set(path: string, value: any): void | Promise<void>;   // 在這裡持久化並執行副作用
    subscribe?(listener: () => void): () => void;           // 任何變化後調用 listener；返回取消訂閱函數
}
```

`createObjectStore({ root, save?, write?, read? })`（從 `lens-shared/settings-schema/core.js` 和 `index.js` 導出）可以基於你自己的設定對象生成這樣的 store。`write(path, value, root)` 可攔截某個路徑來執行自己的副作用（處理完返回 `true`）；`read(path, root)` 可回答計算出來的路徑（返回 `undefined` 表示交給默認讀取）。返回的 store 還帶有 `emit()`。

## 奶人版快捷檔位（quickTiers）

`def.quickTiers` 讓工作台的奶人版首頁、開箱方案、問問助手的“改檔位”動作和方案自檢都能操作你的擴充功能，而不需要知道它內部的設定鍵名。

```js
SETTINGS_DEF.quickTiers = {
    label: 'My Extension',
    tiers: [
        { id: 'off',  label: 'Off',  apply: (store) => store.set('enabled', false) },
        { id: 'low',  label: 'Light', apply: (store) => { store.set('enabled', true); store.set('interval', 6); } },
        { id: 'high', label: 'Fine',  apply: (store) => { store.set('enabled', true); store.set('interval', 1); } },
    ],
    // Must return the id of the tier whose settings are currently in effect, or ''.
    detect: (store) => {
        if (!store.get('enabled')) return 'off';
        const n = store.get('interval');
        return n === 6 ? 'low' : n === 1 ? 'high' : '';
    },
};
```

規則：

- 至少兩檔。每檔有 `id`、`label`、`apply(store)`；可選 `status`、`hidden`、`requires`（該檔依賴的其他宣告 id）。
- `detect(store)` 必須是 `apply` 的反函數：執行某一檔的 `apply(store)` 後，`detect(store)` 要返回該檔的 id；設定對不上任何一檔時返回 `''`（介面顯示“自定義”）。
- `offTier` 指定“關閉”檔（宣告了 `'off'` 檔時默認就是它）。
- 可選：`describe`、`facets`（帶自己 `apply` / `detect` 的額外維度）、`capture` + `restore`（必須同時宣告）、`check`、`alerts`、`needsFunctionCalling`、`help`、`openLabel`、`actions`。
- `core.js` 裡的輔助函數：`detectQuickTier(def)`、`applyQuickTier(def, tierId)`、`describeQuickTiers(def)`。

## 回退約定

工作台可能不存在（沒裝、被禁用、介面版本太舊，或拒絕了宣告）。這時擴充功能必須仍然完整可用：

1. 只透過 `getExtensionApi('workbench')?.…` 訪問工作台，把 `null` / `undefined` / 返回 `null` 的句柄都當作“沒有工作台”。
2. 設定宣告留在自己的擴充功能裡，註冊失敗時用原生介面渲染：`renderNativeSettings(def, host)`，或直接用 `mountExtensionSettings(def, { host })`，它會替你完成整個判斷。
3. 註冊成功後，原生抽屜只保留一行“在工作台中打開”，不重複顯示設定。
4. 不要導入工作台擴充功能目錄裡的任何檔案；不要讀寫 `getContext().workbench`（它已不存在）。
5. 擴充功能卸載時調用 `unregister()` / `destroy()`。如果需要在運行時響應工作台的出現或消失，請重新執行你的掛載邏輯。

## 查詢、訂閱與偏好

- `wb.getWorkspaces({ enabledOnly? })`、`wb.getIterateTargets()`、`wb.getAskProviders()`、`wb.getSuggestRuleProviders()`
- `wb.getSettingsDefs({ withQuickTiers?, withHook? })` — 按 `order` 排序的已註冊設定宣告；`wb.getSettingsDef(id)` — 單個宣告，不存在返回 `null`
- `wb.subscribe(listener)` — 註冊或設定變化時觸發，返回 `unsubscribe()`；`wb.notify()` 讓工作台重新讀取全部內容
- `wb.getUiMode()` / `wb.setUiMode(mode)` / `wb.onUiModeChange(fn)` — `'simple'` 或 `'advanced'`
- `wb.getEntryMode()` / `wb.setEntryMode(mode)` — `'topbar'`、`'pill'` 或 `'menu'`
- `wb.getAiAssignment(role)` — 用戶給工作台角色（`'memory'`、`'orch'`、`'sd'` 等）指定的 `{ connection, preset, defaultConnection, defaultPreset }`
- `wb.presetPacks` — `{ CHANGED_EVENT, renderCustomSection(opts), clearActive(kind, ctx?) }`，用於已保存的功能預設包

## 完整示例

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
            { key: 'interval', type: 'number', label: 'Run every N turns', min: 1, max: 20, simple: true,
              describe: (s) => `Currently every ${s.interval} turn(s)` },
        ],
    }],
    quickTiers: {
        tiers: [
            { id: 'off', label: 'Off', apply: (st) => st.set('enabled', false) },
            { id: 'on', label: 'On', apply: (st) => { st.set('enabled', true); st.set('interval', 2); } },
        ],
        detect: (st) => (!st.get('enabled') ? 'off' : st.get('interval') === 2 ? 'on' : ''),
    },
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

The same declaration also works without the helper:

```js
import { renderNativeSettings } from '../../lens-shared/settings-schema/native.js';

const handle = Luker.getContext().getExtensionApi?.('workbench')?.registerSettings?.(SETTINGS_DEF) ?? null;
if (!handle) renderNativeSettings(SETTINGS_DEF, '#extensions_settings2');
```
