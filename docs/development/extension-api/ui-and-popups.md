# UI & Popups

APIs for showing dialogs, blocking the UI during long operations, rendering plugin templates, and formatting message content.

## Popups

### Popup class

```ts
new Popup(content: string | HTMLElement | JQuery, type: POPUP_TYPE, inputValue?: string, options?: PopupOptions): Popup
```

The full-control popup primitive. Use this when you need a result, custom buttons, or input controls.

| `PopupOptions` field | Description |
|------|------|
| `okButton` / `cancelButton` | Custom button text. Pass `false` to hide |
| `rows` | Input rows (INPUT type) |
| `placeholder` | Input placeholder |
| `tooltip` | Tooltip on the popup body |
| `wide` / `wider` / `large` | Size presets |
| `transparent` | Transparent background |
| `defaultResult` | Default `POPUP_RESULT` when escape-closed |
| `customButtons` | Array of `{ text, tooltip?, result?, classes?, icon?, action?, appendAtEnd? }` |
| `customInputs` | Array of `{ id, label, tooltip?, defaultState?, type?, rows?, min?, max?, step?, disabled? }` |
| `allowEscapeClose` | Allow Esc to dismiss |
| `closeOnBackdropClick` | Cancel the popup when clicking the dimmed backdrop |
| `danger` | Style the affirmative button for destructive actions |
| `flush` | Render full-bleed custom content without default inner padding |
| `className` | Space-separated CSS classes added to the dialog element |
| `ariaLabel` | Accessible label assigned to the dialog element |
| `onOpen(popup)` / `onClosing(popup)` / `onClose(popup)` | Lifecycle hooks |
| `cropAspect` / `cropImage` | CROP type configuration |

### Popup instance methods

| Method | Returns | Notes |
|------|------|------|
| `await popup.show()` | `Promise<string \| number \| boolean \| null>` | Append + display. Resolves with the result value |
| `await popup.complete(result)` | `Promise<void>` | Programmatic close. Returns `undefined` if `onClosing` cancelled |
| `popup.completeAffirmative()` | — | Shortcut for OK |
| `popup.completeNegative()` | — | Shortcut for Cancel |
| `popup.completeCancelled()` | — | Shortcut for Esc |

`popup.value` holds the input string for INPUT type; `popup.cropData` holds the data URL for CROP type.

### POPUP_TYPE

```ts
context.POPUP_TYPE: {
    TEXT: 1,        // content + buttons
    CONFIRM: 2,     // Yes / No focus
    INPUT: 3,       // text input, returns value
    DISPLAY: 4,     // content only, X-close
    CROP: 5,        // image crop, returns data URL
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

Custom buttons that omit a `result` field receive auto-assigned `CUSTOM1`–`CUSTOM9` values.

### callGenericPopup

```ts
callGenericPopup(
    content: string | HTMLElement | JQuery,
    type: POPUP_TYPE,
    inputValue?: string,
    popupOptions?: PopupOptions,
): Promise<POPUP_RESULT | string | boolean | null>
```

Function-style shortcut equivalent to `new Popup(...).show()`. Use this when you don't need to hold a reference to the popup instance.

```js
const ctx = Luker.getContext();

// Confirm
const result = await ctx.callGenericPopup(
    'Delete this conversation?',
    ctx.POPUP_TYPE.CONFIRM,
);
if (result === ctx.POPUP_RESULT.AFFIRMATIVE) {
    // ...
}

// Input
const userInput = await ctx.callGenericPopup(
    'Enter your name:',
    ctx.POPUP_TYPE.INPUT,
    'Anonymous',
    { rows: 1 },
);

// Display only
await ctx.callGenericPopup(
    '<h3>Done</h3><p>Plugin initialized.</p>',
    ctx.POPUP_TYPE.DISPLAY,
);
```

### callPopup (deprecated)

```ts
callPopup(text: string, type: string, ...): Promise<any>
```

Legacy popup helper using string-keyed types (`'text'`, `'confirm'`, `'input'`, etc.). Migrate to `callGenericPopup` with the numeric `POPUP_TYPE` values.

### openRequestInspector

```ts
openRequestInspector(requestId?: string): Promise<void>
```

Opens Luker's Request Inspector popup. When a non-empty `requestId` is provided, opens that request's detail view directly; if the record cannot be found or has expired, falls back to the request list view and shows a notification.

```js
const ctx = Luker.getContext();
await ctx.openRequestInspector('req_abc123');
```

## Loader

### loader.show / loader.hide

```ts
loader.show(options?: ActionLoaderOptions): ActionLoaderHandle
loader.hide(handle?: ActionLoaderHandle): Promise<void>
```

Recommended API for blocking the UI during a long operation. `loader.show()` returns a handle; pass it back to `loader.hide(handle)` to dismiss specifically that loader. `loader.hide()` with no argument hides all loaders.

| `ActionLoaderOptions` field | Default | Description |
|------|------|------|
| `blocking` | `true` | Whether the overlay blocks input |
| `toastMode` | `'stoppable'` | `'none'` / `'static'` / `'stoppable'` |
| `slug` | `null` | Optional ID for handle lookup |
| `message` | `'Generating...'` | Text shown in the overlay |
| `title` | `''` | Optional title above the message |
| `stopTooltip` | `'Stop'` | Tooltip on the stop button |
| `overlayContent` | `null` | Custom DOM content |
| `onStop` | `null` | Called when user clicks Stop |
| `onHide` | `null` | Called when the loader is hidden |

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

### loader namespace utilities

| Method | Description |
|------|------|
| `loader.active()` | All currently-active handles |
| `loader.get(id)` | Lookup a handle by id |
| `loader.isBlocking()` | Whether any blocking loader is active |
| `loader.ToastMode` | Enum of toast modes |
| `loader.Handle` | The `ActionLoaderHandle` class |
| `loader.createOverlay()` | Build a default overlay element |

### showLoader / hideLoader (deprecated)

Older entry points. Migrate to `loader.show` / `loader.hide`. The legacy `showLoader()` is now a thin wrapper that delegates to the modern API.

## Templates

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

Loads an HTML template from `scripts/extensions/${extensionName}/${templateId}.html` and returns the rendered HTML. Sanitization (DOMPurify) and localization (i18n auto-translation) are applied.

For a third-party extension at `scripts/extensions/third-party/MyExt/dialog.html`:

```js
const ctx = Luker.getContext();
const html = await ctx.renderExtensionTemplateAsync('third-party/MyExt', 'dialog', {
    title: 'Settings',
    items: ['a', 'b', 'c'],
});
const popup = new ctx.Popup(html, ctx.POPUP_TYPE.DISPLAY);
await popup.show();
```

### renderExtensionTemplate (deprecated)

Synchronous variant. Migrate to the async version — the underlying loader is async and the sync version blocks the event loop.

## Message Formatting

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

Returns the rendered HTML for a message, applying:
- Markdown rendering
- Custom CSS class injection
- Code syntax highlighting
- Macro substitution
- Regex pipeline (with placement `AI_OUTPUT` / `USER_INPUT` based on flags)

Use this when rendering message-like content in plugin UI (e.g., a preview popup) so it matches the styling of the chat.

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

The shared `showdown.Converter` instance configured with Luker's project-wide markdown rules (emoji, mid-word underscores, tables, GitHub-flavored extensions, etc.). Use `.makeHtml(source)` to render markdown the same way Luker's chat pipeline does, without rebuilding a converter and having to mirror its option set. Live binding — read fresh each access (the underlying converter is rebuilt when markdown options change).

```js
const ctx = Luker.getContext();
const html = ctx.markdownConverter.makeHtml('**hello**');
```

## Utility Wrappers

### ModuleWorkerWrapper

```ts
new ModuleWorkerWrapper(updateFn: () => Promise<void>): { update(): Promise<void> }
```

Mutex wrapper for periodic worker functions — prevents overlapping ticks when the previous run hasn't finished. Typical pattern:

```js
const ctx = Luker.getContext();

const worker = new ctx.ModuleWorkerWrapper(async () => {
    await doExpensiveTick();
});

// Trigger periodically; concurrent calls serialize
setInterval(() => worker.update(), 5000);
```

### Toasts

Toast notifications use the global `toastr` library (see [toastr.js docs](https://github.com/CodeSeven/toastr)). Available everywhere — not exposed through `getContext()` because it's already a global:

```js
toastr.success('Imported successfully');
toastr.warning('Some entries skipped', 'Import Warning', { timeOut: 5000 });
toastr.error('Import failed: ' + error.message);
```

## Shared Components

Reusable HTML-string builders for common extension panel and popup UI patterns. Each is exposed on all API layers.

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

Renders a tabbed panel for extension panel or popup UIs. Returns a complete HTML string; visibility is toggled by a delegated click handler installed on module load, so callers only need to insert the returned markup. Tab selection persists to `extension_settings[moduleName].tabState[scope]` — distinct `scope` values get independent persisted selections within the same module.

All layers expose the same function:

```js
// Layer 1 — ESM
import { renderLukerTabs } from '/scripts/lib/luker-tabs.js';

// Layer 2 — lukerContext
const { renderLukerTabs } = lukerContext;

// Layer 3 — getContext
const { renderLukerTabs } = Luker.getContext();
```

| Field | Type | Description |
|------|------|------|
| `id` | `string` | Unique DOM id for the tabs root element |
| `scope` | `string` | Panel scope key; distinct scopes get independent persisted selections |
| `tabs` | `Array<{key,label,contentHtml}>` | Tab definitions in display order |
| `defaultTab` | `string?` | Initial tab key when no persisted state exists |
| `moduleName` | `string` | `extension_settings` bucket key (e.g. `'memory_graph'`) |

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

Renders a small "?" icon button that opens a title + body popup on click. Use it for generic field explanations attached to labels or headings.

All layers expose the same function:

```js
// Layer 1 — ESM
import { renderFieldHelpButton } from '/scripts/lib/field-help.js';

// Layer 2 — lukerContext
const { renderFieldHelpButton } = lukerContext;

// Layer 3 — getContext
const { renderFieldHelpButton } = Luker.getContext();
```

| Field | Type | Description |
|------|------|------|
| `title` | `string` | Popup title |
| `bodyHtml` | `string` | Popup body HTML — sanitize untrusted content before passing |
| `targetSelectId` | `string?` | Optional id of a nearby `<select>` used for context-sensitive help |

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

Displays a short-lived toast with an Undo button. If the user clicks Undo before `timeoutMs` expires, `onUndo` runs; otherwise `onCommit` runs once the window elapses. Exposed at Layer 1 from `/scripts/undo-toast.js` and on both `context.showUndoToast` and `context.ui.showUndoToast`.

### Select and Tag Input Primitives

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

Progressive-enhancement and factory helpers for `<select>` dropdowns and multi-value tag inputs backed by native `<select>` elements. Each function is exposed identically at Layer 1 (`/scripts/lens-shared/select.js` and `/scripts/lens-shared/tag-input.js`), at the top level of `lukerContext` / `getContext()`, and inside the frozen `context.ui` namespace (`renderLukerTabs`, `renderFieldHelpButton`, `showUndoToast`, `createLukerSelect`, `enhanceLukerSelect`, `syncLukerSelect`, `destroyLukerSelect`, `isLukerSelectActive`, `closeLukerSelectsIn`, `destroyLukerSelectsIn`, `enhanceLukerTagInput`, `syncLukerTagInput`, `destroyLukerTagInput`).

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

Live behavioral summary card helpers shared by Lens surfaces and classic drawers/popups. Renders structured summary sentences whose interactive tokens jump to, expand, and highlight backing form controls without `innerHTML`. Exposed identically at Layer 1 from `/scripts/lens-shared/behavior-summary.js`, `lukerContext.behaviorSummary`, and `getContext().behaviorSummary`.

## Themes

Manage user themes and inspect the currently active theme through `context.themes` without touching the `#themes` DOM element or calling `/api/themes/delete` directly.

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

`themes.list()` returns every built-in and user theme known to the client in display order. When a user theme shares a name with a built-in theme, both entries appear with distinct `source` values and preference `key` values (`<name>` for the user entry and `builtin:<name>` for the built-in entry). `themes.getActive()` returns the currently active theme entry or `null`.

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

`themes.apply()` activates a built-in or user theme live and updates the theme selector, persisting `power_user.theme` unless `persist` is `false`. `themes.save()` writes a user theme document via `POST /api/themes/save` and optionally applies it live. `themes.patch()` partially updates an existing user theme document via `POST /api/themes/patch` and reapplies styles when the patched theme is active.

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

Deletes a user theme by name via `POST /api/themes/delete` and synchronizes the theme selector, client caches, local theme style draft, per-theme `power_user.theme_overrides`, and local palette preference storage.

- Deleting an inactive user theme keeps the current theme active without switching or reapplying styles. When the deleted user theme shared a name with the active built-in theme, Luker migrates the built-in theme's override and palette keys from `builtin:<name>` back to `<name>` automatically.
- Deleting the active user theme falls back to the colliding built-in theme or the first remaining theme and reapplies styles.
- `themes.delete()` displays no confirmation dialog or toast notification. Callers handle confirmation and notifications themselves.
- Rejects with an `Error` carrying `code` (`'invalid_args'`, `'builtin_theme_readonly'`, `'not_found'`, or `'delete_failed'`) and HTTP `status` when applicable, leaving local caches and settings untouched on failure.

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

Atomically renames a user theme via `POST /api/themes/rename` and synchronizes client caches, `power_user.theme_overrides`, local theme style drafts, palette preferences, and the theme selector.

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

`themes.deleteBatch()` deletes one or more user themes in a single atomic request via `POST /api/themes/delete-batch`, staging a server trash token when `undoable` is not `false` and applying at most one fallback theme switch. `themes.restore()` restores themes from a server trash token returned by `themes.deleteBatch()` and rehydrates client theme caches and local overrides.
