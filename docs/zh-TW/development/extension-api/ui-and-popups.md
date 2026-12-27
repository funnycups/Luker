# UI 與彈窗

顯示對話框、長操作期間阻塞 UI、渲染外掛範本、格式化訊息內容的相關 API。

## 彈窗

### Popup 類別

```ts
new Popup(content: string | HTMLElement | JQuery, type: POPUP_TYPE, inputValue?: string, options?: PopupOptions): Popup
```

完整控制的彈窗原語。當你需要拿到結果、自訂按鈕，或輸入控制項時用它。

| `PopupOptions` 欄位 | 說明 |
|------|------|
| `okButton` / `cancelButton` | 自訂按鈕文字。傳 `false` 隱藏 |
| `rows` | 輸入框行數（INPUT 類型） |
| `placeholder` | 輸入框佔位符 |
| `tooltip` | 彈窗本體上的 tooltip |
| `wide` / `wider` / `large` | 尺寸預設 |
| `transparent` | 透明背景 |
| `defaultResult` | esc 關閉時的預設 `POPUP_RESULT` |
| `customButtons` | `{ text, tooltip?, result?, classes?, icon?, action?, appendAtEnd? }` 陣列 |
| `customInputs` | `{ id, label, tooltip?, defaultState?, type?, rows?, min?, max?, step?, disabled? }` 陣列 |
| `allowEscapeClose` | 允許 esc 關閉 |
| `closeOnBackdropClick` | 點擊遮罩背景時取消並關閉彈窗 |
| `danger` | 將確認按鈕渲染為危險操作樣式 |
| `flush` | 移除預設內距以承載自訂滿版版面配置 |
| `className` | 附加到彈窗元素的空格分隔 CSS 類別名稱 |
| `ariaLabel` | 設定到彈窗元素的無障礙標籤 |
| `onOpen(popup)` / `onClosing(popup)` / `onClose(popup)` | 生命週期鉤子 |
| `cropAspect` / `cropImage` | CROP 類型設定 |

### Popup 實例方法

| 方法 | 回傳 | 備註 |
|------|------|------|
| `await popup.show()` | `Promise<string \| number \| boolean \| null>` | 加入 + 顯示。以結果值解析 |
| `await popup.complete(result)` | `Promise<void>` | 程式化關閉。`onClosing` 取消時回傳 `undefined` |
| `popup.completeAffirmative()` | —— | OK 的捷徑 |
| `popup.completeNegative()` | —— | Cancel 的捷徑 |
| `popup.completeCancelled()` | —— | Esc 的捷徑 |

`popup.value` 在 INPUT 類型下持有輸入字串；`popup.cropData` 在 CROP 類型下持有資料 URL。

### POPUP_TYPE

```ts
context.POPUP_TYPE: {
    TEXT: 1,        // 內容 + 按鈕
    CONFIRM: 2,     // Yes / No 焦點
    INPUT: 3,       // 文字輸入，回傳值
    DISPLAY: 4,     // 僅內容，X 關閉
    CROP: 5,        // 圖像裁切，回傳資料 URL
}
```

### POPUP_RESULT

```ts
context.POPUP_RESULT: {
    AFFIRMATIVE: 1,
    NEGATIVE: 0,
    CANCELLED: null,
    CUSTOM1: 1001,
    // ...
    CUSTOM9: 1009,
}
```

未指定 `result` 欄位的自訂按鈕會自動取得 `CUSTOM1`–`CUSTOM9` 值。

### callGenericPopup

```ts
callGenericPopup(
    content: string | HTMLElement | JQuery,
    type: POPUP_TYPE,
    inputValue?: string,
    popupOptions?: PopupOptions,
): Promise<POPUP_RESULT | string | boolean | null>
```

`new Popup(...).show()` 的函式式捷徑。當你不需要持有彈窗實例的參照時用它。

```js
const ctx = Luker.getContext();

// 確認
const result = await ctx.callGenericPopup(
    'Delete this conversation?',
    ctx.POPUP_TYPE.CONFIRM,
);
if (result === ctx.POPUP_RESULT.AFFIRMATIVE) {
    // ...
}

// 輸入
const userInput = await ctx.callGenericPopup(
    'Enter your name:',
    ctx.POPUP_TYPE.INPUT,
    'Anonymous',
    { rows: 1 },
);

// 僅顯示
await ctx.callGenericPopup(
    '<h3>Done</h3><p>Plugin initialized.</p>',
    ctx.POPUP_TYPE.DISPLAY,
);
```

### callPopup（已棄用）

```ts
callPopup(text: string, type: string, ...): Promise<any>
```

使用字串鍵類型（`'text'`、`'confirm'`、`'input'` 等）的傳統彈窗輔助函式。請遷移到 `callGenericPopup` 並使用數字 `POPUP_TYPE` 值。

### openRequestInspector

```ts
openRequestInspector(requestId?: string): Promise<void>
```

開啟 Luker 的請求檢查器彈窗。傳入非空 `requestId` 時直接顯示對應請求的詳情檢視；若記錄不存在或已過期，則退回請求清單並顯示提示。

```js
const ctx = Luker.getContext();
await ctx.openRequestInspector('req_abc123');
```

## 載入器

### loader.show / loader.hide

```ts
loader.show(options?: ActionLoaderOptions): ActionLoaderHandle
loader.hide(handle?: ActionLoaderHandle): Promise<void>
```

長操作期間阻塞 UI 的推薦 API。`loader.show()` 回傳一個 handle；把它傳回給 `loader.hide(handle)` 可只關閉這一個 loader。`loader.hide()` 不帶引數則隱藏所有 loader。

| `ActionLoaderOptions` 欄位 | 預設 | 說明 |
|------|------|------|
| `blocking` | `true` | overlay 是否阻擋輸入 |
| `toastMode` | `'stoppable'` | `'none'` / `'static'` / `'stoppable'` |
| `slug` | `null` | 用於 handle 查找的可選 ID |
| `message` | `'Generating...'` | overlay 中顯示的文字 |
| `title` | `''` | 訊息上方的可選標題 |
| `stopTooltip` | `'Stop'` | 停止按鈕的 tooltip |
| `overlayContent` | `null` | 自訂 DOM 內容 |
| `onStop` | `null` | 使用者點 Stop 時呼叫 |
| `onHide` | `null` | loader 隱藏時呼叫 |

```js
const ctx = Luker.getContext();

const handle = ctx.loader.show({
    message: 'Importing...',
    toastMode: 'stoppable',
    onStop: () => abortController.abort(),
});

try {
    await doImport();
} finally {
    await ctx.loader.hide(handle);
}
```

### loader 命名空間工具

| 方法 | 說明 |
|------|------|
| `loader.active()` | 當前所有活躍的 handle |
| `loader.get(id)` | 按 id 查 handle |
| `loader.isBlocking()` | 是否有任何阻塞 loader 處於活躍狀態 |
| `loader.ToastMode` | toast 模式列舉 |
| `loader.Handle` | `ActionLoaderHandle` 類別 |
| `loader.createOverlay()` | 建構預設的 overlay 元素 |

### showLoader / hideLoader（已棄用）

舊的入口點。請遷移到 `loader.show` / `loader.hide`。傳統的 `showLoader()` 現在只是個薄包裝，會委派給現代 API。

## 範本

### renderExtensionTemplateAsync

```ts
renderExtensionTemplateAsync(
    extensionName: string,
    templateId: string,
    templateData?: object,
    sanitize?: boolean,
    localize?: boolean,
): Promise<string>
```

從 `scripts/extensions/${extensionName}/${templateId}.html` 載入 HTML 範本並回傳渲染後的 HTML。會應用消毒（DOMPurify）和本地化（i18n 自動翻譯）。

對於位於 `scripts/extensions/third-party/MyExt/dialog.html` 的第三方擴充功能：

```js
const ctx = Luker.getContext();
const html = await ctx.renderExtensionTemplateAsync('third-party/MyExt', 'dialog', {
    title: 'Settings',
    items: ['a', 'b', 'c'],
});
const popup = new ctx.Popup(html, ctx.POPUP_TYPE.DISPLAY);
await popup.show();
```

### renderExtensionTemplate（已棄用）

同步版本。請遷移到 async 版本——底層的載入器是非同步的，同步版本會阻塞事件迴圈。

## 訊息格式化

### messageFormatting

```ts
messageFormatting(
    mes: string,
    ch_name: string,
    isSystem: boolean,
    isUser: boolean,
    messageId: number,
    sanitizerOverrides?: object,
    isReasoning?: boolean,
): string
```

回傳訊息渲染後的 HTML，會應用：
- Markdown 渲染
- 自訂 CSS 類別注入
- 程式碼語法高亮
- 巨集替換
- 正則流水線（依 flag 走 `AI_OUTPUT` / `USER_INPUT` 位置）

當你在外掛 UI 中渲染類訊息內容（例如預覽彈窗）時用它，這樣風格能與聊天一致。

```js
const ctx = Luker.getContext();
const html = ctx.messageFormatting(
    rawText,
    'Preview',
    /* isSystem */ false,
    /* isUser */ false,
    /* messageId */ -1,
);
```

### markdownConverter

```ts
context.markdownConverter: showdown.Converter
```

Luker 全域 markdown 設定好的共享 `showdown.Converter` 實例（emoji、字中底線、表格、GitHub-flavored 擴充等）。用 `.makeHtml(source)` 渲染 markdown 跟 Luker 聊天管道一致，無需自建 converter 再鏡像它的 option 集。Live binding——每次存取取最新值（markdown 選項變更時底層 converter 會重建）。

```js
const ctx = Luker.getContext();
const html = ctx.markdownConverter.makeHtml('**hello**');
```

## 工具包裝

### ModuleWorkerWrapper

```ts
new ModuleWorkerWrapper(updateFn: () => Promise<void>): { update(): Promise<void> }
```

週期性 worker 函式的互斥鎖包裝——上一次 tick 還沒結束時，會避免 tick 重疊。典型用法：

```js
const ctx = Luker.getContext();

const worker = new ctx.ModuleWorkerWrapper(async () => {
    await doExpensiveTick();
});

// 週期性觸發；併發呼叫會被串行化
setInterval(() => worker.update(), 5000);
```

### Toasts

Toast 通知使用全域的 `toastr` 函式庫（見 [toastr.js 文件](https://github.com/CodeSeven/toastr)）。隨處可用——因為它已經是全域變數，所以不透過 `getContext()` 暴露：

```js
toastr.success('Imported successfully');
toastr.warning('Some entries skipped', 'Import Warning', { timeOut: 5000 });
toastr.error('Import failed: ' + error.message);
```

## 共享元件

用於常見擴充面板 / 彈窗 UI 模式的可重用 HTML 字串產生器。每個元件均在各層 API 上暴露。

### renderLukerTabs

```ts
renderLukerTabs(options: {
    id: string,
    scope: string,
    tabs: Array<{ key: string, label: string, contentHtml: string }>,
    defaultTab?: string,
    moduleName: string,
}): string
```

為擴充面板或彈窗 UI 渲染一個分頁面板。回傳完整的 HTML 字串；顯隱由模組載入時掛載的委派點擊處理器負責切換，呼叫方只需把回傳的標記插入 DOM 即可。分頁選擇會持久化到 `extension_settings[moduleName].tabState[scope]`——同一個模組下不同的 `scope` 各自保存獨立的選擇。

各層暴露同一個函式：

```js
// Layer 1 — ESM
import { renderLukerTabs } from '/scripts/lib/luker-tabs.js';

// Layer 2 — lukerContext
const { renderLukerTabs } = lukerContext;

// Layer 3 — getContext
const { renderLukerTabs } = Luker.getContext();
```

| 欄位 | 型別 | 說明 |
|------|------|------|
| `id` | `string` | 分頁根元素的唯一 DOM id |
| `scope` | `string` | 面板 scope 鍵；不同 scope 各自保存獨立的持久化選擇 |
| `tabs` | `Array<{key,label,contentHtml}>` | 依顯示順序排列的分頁定義 |
| `defaultTab` | `string?` | 無持久化狀態時的初始分頁 key |
| `moduleName` | `string` | `extension_settings` 的 bucket 鍵（如 `'memory_graph'`） |

```js
const ctx = Luker.getContext();

const html = ctx.renderLukerTabs({
    id: 'my_ext_tabs',
    scope: 'my-ext-drawer',
    moduleName: 'my_extension',
    defaultTab: 'general',
    tabs: [
        { key: 'general',  label: 'General',  contentHtml: '<div>…</div>' },
        { key: 'advanced', label: 'Advanced', contentHtml: '<div>…</div>' },
    ],
});
```

### renderFieldHelpButton

```ts
renderFieldHelpButton(options: {
    title: string,
    bodyHtml: string,
    targetSelectId?: string,
}): string
```

渲染一個小小的「?」圖示按鈕，點擊後彈出標題 + 內文的彈窗。用於掛在標籤或標題旁的通用欄位說明。

各層暴露同一個函式：

```js
// Layer 1 — ESM
import { renderFieldHelpButton } from '/scripts/lib/field-help.js';

// Layer 2 — lukerContext
const { renderFieldHelpButton } = lukerContext;

// Layer 3 — getContext
const { renderFieldHelpButton } = Luker.getContext();
```

| 欄位 | 型別 | 說明 |
|------|------|------|
| `title` | `string` | 彈窗標題 |
| `bodyHtml` | `string` | 彈窗內文 HTML——傳入前請對不受信任的內容做轉義 |
| `targetSelectId` | `string?` | 選用，鄰近 `<select>` 的 id，用於情境相關的說明 |

```js
const ctx = Luker.getContext();

const labelHtml = `<label>Query rewrite ${ctx.renderFieldHelpButton({
    title: 'About query rewrite',
    bodyHtml: escapeHtml('Rewrites the raw query for better vector search…'),
})}</label>`;
```

### showUndoToast

```ts
showUndoToast(options: {
    message: string,
    title?: string,
    timeoutMs?: number,
    onUndo?: () => Promise<void> | void,
    onCommit?: () => Promise<void> | void,
}): { dismiss: () => void }
```

顯示附帶復原按鈕的限時提示條。使用者於 `timeoutMs` 視窗內點擊復原時執行 `onUndo`，逾時未操作時執行 `onCommit`。Layer 1 由 `/scripts/undo-toast.js` 匯出，同時掛載在 `context.showUndoToast` 與 `context.ui.showUndoToast`。

### 選擇器與標籤輸入原語

```ts
createLukerSelect(options?: object): HTMLDivElement
enhanceLukerSelect(selectEl: HTMLSelectElement, options?: object): object
syncLukerSelect(selectEl: HTMLSelectElement, nextValue?: string | string[]): void
destroyLukerSelect(selectEl: HTMLSelectElement): void
isLukerSelectActive(targetEl?: Element | null, options?: { includeFocus?: boolean }): boolean
closeLukerSelectsIn(rootEl: Element | Document | null): void
destroyLukerSelectsIn(rootEl: Element | Document | null): void

enhanceLukerTagInput(selectEl: HTMLSelectElement, options?: object): object
syncLukerTagInput(selectEl: HTMLSelectElement): void
destroyLukerTagInput(selectEl: HTMLSelectElement): void
```

面向原生 `<select>` 下拉選單與多值標籤輸入的建立與漸進增強原語。Layer 1 由 `/scripts/lens-shared/select.js` 與 `/scripts/lens-shared/tag-input.js` 匯出，在 `lukerContext`、`getContext()` 頂層以及凍結命名空間 `context.ui` 中保持同一參照；`context.ui` 匯聚 `renderLukerTabs`、`renderFieldHelpButton`、`showUndoToast`、`createLukerSelect`、`enhanceLukerSelect`、`syncLukerSelect`、`destroyLukerSelect`、`isLukerSelectActive`、`closeLukerSelectsIn`、`destroyLukerSelectsIn`、`enhanceLukerTagInput`、`syncLukerTagInput` 與 `destroyLukerTagInput`。

### behaviorSummary

```ts
context.behaviorSummary: {
    createExternalFieldFocuser(): object,
    renderTemplateParts(template: string, tokens?: Record<string, any>): DocumentFragment,
    createBehaviorSummary(options: object): object,
    mountBehaviorSummary(options: object): { update: () => void, destroy: () => void },
    summaryModelToLines(model: object): string[],
}
```

渲染即時行為摘要卡片的共用輔助集合，用於工作台檢視、抽屜與彈窗。點擊摘要中的互動標記會自動展開摺疊區域、定位並高亮對應的表單控制項。Layer 1 由 `/scripts/lens-shared/behavior-summary.js` 匯出，與 `lukerContext.behaviorSummary` 及 `getContext().behaviorSummary` 保持同一參照。

## 主題

透過 `context.themes` 查詢主題清單、取得目前啟用主題並依名稱刪除使用者主題，無需操作 `#themes` DOM 元素或直接呼叫 `/api/themes/delete`。

### themes.list / themes.getActive

```ts
interface ThemeSummary {
    name: string;
    source: 'user' | 'builtin';
    builtin: boolean;
    key: string;
    active: boolean;
}

context.themes.list(): ThemeSummary[]
context.themes.getActive(): ThemeSummary | null
```

`themes.list()` 依顯示順序回傳用戶端已知的全部內建與使用者主題。當使用者主題與內建主題同名共存時，兩條記錄均會回傳，並分別攜帶 `source` 與偏好鍵 `key`：使用者主題為 `<name>`，內建主題為 `builtin:<name>`。`themes.getActive()` 回傳目前啟用的主題記錄，無啟用主題時回傳 `null`。

### themes.apply / themes.save / themes.patch

```ts
context.themes.apply(
    name: string,
    options?: { source?: 'user' | 'builtin', persist?: boolean, forceRefresh?: boolean },
): Promise<boolean>

context.themes.save(
    name: string,
    themeDoc?: Record<string, any>,
    options?: { apply?: boolean, saveSettings?: boolean },
): Promise<object | null>

context.themes.patch(
    name: string,
    patch: Record<string, any>,
    options?: { apply?: boolean },
): Promise<object>
```

`themes.apply()` 即時切換至指定的內建或使用者主題並同步主題選擇器，未將 `persist` 設為 `false` 時同步持久化 `power_user.theme`。`themes.save()` 透過 `POST /api/themes/save` 儲存使用者主題文件並依需要即時套用。`themes.patch()` 透過 `POST /api/themes/patch` 局部更新現有使用者主題文件，並在目標主題處於啟用狀態時重新套用樣式。

### themes.delete

```ts
interface DeleteUserThemeResult {
    deleted: true;
    name: string;
    wasActive: boolean;
    activeTheme: ThemeSummary | null;
    fallbackError: Error | null;
}

context.themes.delete(name: string): Promise<DeleteUserThemeResult>
```

依名稱呼叫 `POST /api/themes/delete` 刪除使用者主題，並同步重新整理主題選擇器、用戶端快取、本機主題樣式草稿、`power_user.theme_overrides` 覆寫設定與本機配色記錄。

- 刪除未啟用的使用者主題時維持目前主題不變，不切換也不重新套用樣式；若被刪除的使用者主題與目前啟用的內建主題同名，Luker 自動將該內建主題的覆寫設定與配色鍵從 `builtin:<name>` 遷回 `<name>`。
- 刪除目前啟用的使用者主題時，自動回退至同名內建主題或剩餘首套主題並重新套用樣式。
- `themes.delete()` 不彈出確認對話方塊，也不彈出通知提示，互動確認與回饋由呼叫方自行控制。
- 參數非法、嘗試刪除唯讀內建主題或伺服端刪除失敗時拋出帶 `code` 與 `status` 的 `Error`，`code` 取值為 `'invalid_args'`、`'builtin_theme_readonly'`、`'not_found'` 或 `'delete_failed'`，失敗時不更動本機快取與設定。

```js
const ctx = Luker.getContext();

const unusedUserThemes = ctx.themes.list().filter((entry) => !entry.builtin && !entry.active);
for (const entry of unusedUserThemes) {
    await ctx.themes.delete(entry.name);
}
```

### themes.rename

```ts
context.themes.rename(oldName: string, newName: string): Promise<object>
```

透過 `POST /api/themes/rename` 原子重新命名使用者主題，同步更新用戶端快取、`power_user.theme_overrides`、本機主題樣式草稿、配色偏好與主題選擇器。

### themes.deleteBatch / themes.restore

```ts
context.themes.deleteBatch(
    names: string[],
    options?: { undoable?: boolean },
): Promise<{
    removed: string[],
    failed: Array<{ name: string, error: Error }>,
    undoToken: string | null,
    expiresAt: number | null,
    wasActiveName: string | null,
    fallbackError: Error | null,
    activeTheme: ThemeSummary | null,
    localExtrasByName: Record<string, { cssDraft?: object | null, palettePref?: string | null }>,
}>

context.themes.restore(
    tokenId: string,
    context?: {
        deletedNames?: string[],
        wasActiveName?: string | null,
        localExtrasByName?: Record<string, { cssDraft?: object | null, palettePref?: string | null }>,
    },
): Promise<object>
```

`themes.deleteBatch()` 透過 `POST /api/themes/delete-batch` 在單次原子請求中刪除一個或多個使用者主題，`undoable` 未設為 `false` 時產生伺服端回收站權杖，並在刪除啟用主題時僅執行一次回退切換。`themes.restore()` 依據 `themes.deleteBatch()` 回傳的權杖還原主題並重新同步用戶端快取與本機覆寫設定。
