# Workbench API

The Workbench is a built-in extension (`public/scripts/extensions/workbench/`, `loading_order: 0`). It publishes a public, frozen API (`apiVersion: 1`) with `registerExtensionApi('workbench', api)`. Extensions register settings screens, embedded workspaces, AI iteration targets, Q&A read providers and local suggestion rules through it, without importing Workbench internals or touching each other. There is no `context.workbench` any more: Luker core does not know the Workbench exists.

In-tree reference implementations:

- `public/scripts/extensions/memory-graph/settings-def.js` and `orchestrator/settings-def.js` — full `registerSettings` declarations with `store`, `status`, `describe`, `quickTiers`
- `public/scripts/extensions/memory-graph/lens/index.js` — workspace (`'memory'`), Ask provider, SuggestRule provider and iterate targets
- `public/scripts/extensions/orchestrator/lens/index.js` — workspace (`'orch'`), Ask provider, SuggestRule provider and iterate target
- `public/scripts/extensions/stable-diffusion/lens/index.js` — workspace (`'sd'`), Ask provider, SuggestRule provider and iterate target
- `public/scripts/extensions/workbench/targets/{preset,card,world}.js` — built-in `'preset'`, `'card'`, `'world'` iterate targets

## Getting the API

The only way to reach the Workbench is the extension API registry. Do not import files from the Workbench folder.

```js
const wb = Luker.getContext().getExtensionApi?.('workbench') ?? null;
if (wb) {
    wb.registerWorkspace({ id: 'my-ext', title: 'My Workspace', mount() { /* ... */ } });
}
```

- `getExtensionApi('workbench')` returns `undefined`/`null` when the Workbench is not installed or is disabled. Always use optional chaining and keep a fallback (see [Fallback convention](#fallback-convention)).
- The returned object is frozen. `wb.apiVersion` is `1`; `wb.settingsApiVersion` is the highest settings declaration version it understands. Members may be added in later versions, existing ones keep their behaviour.
- The Workbench activates first (`loading_order: 0`), so its API exists by the time other extensions run `activate`.
- Inside Luker's own extensions you can use `getWorkbenchApi(ctx, minApiVersion = 1)` from `public/scripts/lens-shared/workbench-api.js`; it returns `null` when the API is missing or older than `minApiVersion`.

All `register*` methods are order-independent and idempotent by `id` (re-registering the same `id` replaces the previous definition while keeping its slot order), except `registerSettings`, which refuses a duplicate `id`. Workspace, iterate, Ask and SuggestRule registrations return an `unregister()` cleanup function.

## Opening and navigating

```ts
wb.open(opts?: {
    page?: 'home' | 'ask' | 'ai' | 'hist' | 'settings' | `ws:${string}`;
    ws?: string;       // workspace id (navigates to ws:<id>) or iterate target id when page === 'ai'
    subview?: string;  // workspace-specific view, e.g. 'run', 'graph', 'schema'
    runKey?: string;   // e.g. 'orchestrator:<runId>' when jumping to a specific run
    scope?: string;    // e.g. 'global' | 'character' | 'preset' | 'chat'
    scopeOwner?: { scope: 'character'; avatar: string };
    waitForClose?: boolean;
    onCancelWithoutApply?: () => void | Promise<void>;
    draft?: string;    // pre-filled prompt when opening page: 'ai'
}): Promise<WorkbenchHandle | null>
```

Calls issued before Workbench mounts its UI are queued automatically and flushed once `setOpenHandler` runs at startup.

Use `scopeOwner` to bind an AI-page launch to a character. If that owner changes during initialization, Workbench stops the automatic request, reports the target change, and performs cancellation cleanup.

On the AI page, `waitForClose` waits for folding and cancellation cleanup. `onCancelWithoutApply` runs if the launch's review has not saved changes.

## Registering an embedded workspace

`registerWorkspace(def)` adds a left-rail tab below Workbench's built-in tabs.

```js
const unregister = wb.registerWorkspace({
    id: 'my-ext',
    title: 'My Workspace',
    icon: 'mark',        // Workbench icon name or DOM Node
    order: 30,           // ascending rail order
    tone: 'other',       // accent token
    flush: true,         // opt out of outer page padding when owning full height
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

`mount()` runs lazily the first time the workspace tab is opened, and `destroy()` runs when the workspace is unregistered or Workbench unmounts.

## Registering an AI iteration target

`registerIterateTarget(def)` adds a target to the **AI iteration** tab (`page: 'ai'`).

Key fields on `targetDef`:

| Field | Purpose |
| --- | --- |
| `id` | Unique target id (`'memory'`, `'orch'`, `'preset'`, `'card'`, `'world'`, ...) |
| `label` | Display label (string or `() => string`) in the target switcher |
| `order` / `tone` | Ordering and badge color |
| `chips` | Optional starter prompt array or `() => string[]` shown in empty sessions |
| `scopes?(ctx)` | Async `{ global?, character?, preset?, chat? }` availability flags |
| `scopeNotes` | Function `(scope, ctx) => string` or map `{ [scope]: string \| (() => string) }` shown under the scope picker |
| `isEnabled?(ctx)` | Optional availability check |
| `getNativeAi?(ctx)` | Returns `{ connection, preset }` when Workbench AI settings use **Follow plugin setting** |
| `promptInfo?(ctx)` | Async `{ from, custom, text }` shown under **Settings → Prompts** |
| `load(scope, ctx)` | Loads the live artifact `{ live, target, title }` |
| `tools(live, scope, ctx, { target })` | Returns OpenAI-style function tool definitions (or a Promise resolving to them) |
| `systemPrompt?(scope, live, { wrapper, ctx, target })` / `prompt?(live, scope, ctx, { wrapper, target })` | Target-specific instructions (`systemPrompt` owns the full system message; `prompt` is automatically prefixed with `wrapper` when enabled) |
| `isRead(name)` | Returns `true` for read-only tools, `false` for edit tools |
| `runRead(call, live, helpers)` | Executes a read tool (`call` has `{ id, name, args }`) |
| `runEdit(call, live, helpers)` | Executes an edit tool; returns updated `live` or `{ live, proposals }`, or stages proposals via `helpers.propose(...)` |
| `proposalKinds` | Optional `ProposalBus` adapters (or built-in kind names `'profile-edit'`, `'lorebook-write'`, `'skill-author'`, `'preset-clone'`, `'custom-tool-author'`) |
| `units(data, targetRef)` | Projects artifact state into diffable units for the **Change list** |
| `rebuild(base, ai, fieldKeys, targetRef)` | Rebuilds `next` from `base` + the user-selected `fieldKeys` in `ai` |
| `commit(targetRef, base, next, fieldKeys)` | Persists approved changes back to Luker and returns `{ applied?, skipped?, failure?, undo() }` |
| `renderControls?({ live, scope, settings, onReload })` | Optional toolbar controls Node above the chat |
| `renderPreview?({ base, ai, target })` | Optional right-hand preview pane Node |

Every `runEdit` handler operates on a cloned working copy (`live`) or stages non-field proposals on the `ProposalBus` via `helpers.propose(...)`. When a round produces zero tool calls, the iteration loop stops and hands control back to the user.

## Registering a Q&A provider

`registerAskProvider(def)` exposes a plugin's overview metrics, snapshot cards, and read-only tools to **Overview** and **Q&A**:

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

Q&A tools in `tools` / `readers` must be strictly read-only.

## Registering local suggestion rules

`registerSuggestRuleProvider(def)` contributes zero-AI local health checks shown on **Overview** and configurable under **Settings → Suggestions**:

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

Supported action shapes in `actions`:

- `{ kind: 'ai', label, ws, prompt, primary? }` — opens **AI iteration** on target `ws` with `prompt` pre-filled
- `{ kind: 'ask', label, question, primary? }` — opens **Q&A** with `question` pre-filled
- `{ kind: 'session', label, sessionId, primary? }` — opens an existing **AI iteration** session
- `{ kind: 'setHorizon', label, value, primary? }` — updates the memory persistent-injection lookback horizon
- `{ label, run: async (app) => { ... }, primary? }` — runs a custom async handler receiving the Workbench `app` handle

## Registering a settings screen

`registerSettings(def)` puts one extension settings declaration into the Workbench plugin settings page, the Simple home page and the Ask assistant. One declaration, two renderers: the Workbench renders it with its own components, and `lens-shared/settings-schema/native.js` renders the same declaration in Luker's native extension drawer. Both share the same validation, state and visibility logic.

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

`registerSettings` never throws. It returns `null` when:

- the declaration is not an object, `apiVersion` is missing, not a positive integer, or higher than `wb.settingsApiVersion`;
- `id`, `title`, `store.get`, `store.set` or `groups` are missing or malformed, a group or field id is duplicated, a field type is unknown, or a `quickTiers` / `hooks` block is invalid (the reasons are logged with `console.warn`);
- the `id` is already registered by a different declaration object.

The handle is `{ id, unregister(), refresh(), open(opts?) }`. `open()` opens the Workbench plugin page on this declaration.

### Schema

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

Field types: `toggle`, `segment`, `select`, `number`, `slider`, `text`, `textarea`, `preset-ref`, `connection-profile`, `button` and `custom`. `button` takes `run({ store, state })`; `custom` takes `mount(host, { store, state, renderer })` and may return an unmount function or `{ update(state), destroy() }`.

Common field properties:

| Property | Purpose |
| --- | --- |
| `key` | Dotted store path (not used by `button` / `custom`) |
| `label` | Text: a string (passed through `translate`, so i18n keys work) or `() => string` |
| `help` | Explanation shown in the `?` popup, never as small text under the control |
| `describe(state)` | Live one-line description that changes with the settings (for example "Currently every 2 turns"). Shown on the label row and in the `?` popup, in both renderers. Groups accept `describe` too |
| `visibleWhen(state)` / `disabledWhen(state)` | Conditional display / disabling |
| `simple` | `true` to also show the field in the Workbench Simple edition |
| `options` | Array or `(state) => array` of `{ value, label }` for `segment` / `select` |
| `min`, `max`, `step`, `placeholder`, `rows` | Control parameters |
| `profileKind` | `'chat'` (default), `'embedding'` or `'rerank'` for `connection-profile` |
| `builtin`, `inheritLabel`, `allowEmpty`, `emptyLabel` | `preset-ref` options for plugin preset slots |
| `parse(value)` | Normalizes the control value before `store.set` |

`state` is a flat snapshot: every declared field key (and the master key) maps to its current value, and `state.get(path)` reads any other store path.

`status(state)` (top level) is the one-line live status shown on the extension row in the native drawer and on the Workbench card, for example "Every 2 turns · Balanced". `master` is the on/off switch: either `{ key, label }` or `{ label, get(store), set(store, value) }`.

`links` entries are `{ label, icon?, workspace?, open?, run? }`: the Workbench opens the workspace registered with `registerWorkspace`; the native renderer shows a button that calls `run` (or opens the Workbench workspace when available).

`hooks` is an optional object for deeper Workbench integration: `wasConfiguredAtStartup()`, `runPanelProducer()`, `askSnapshot()`, `isActive(store)` (whether the feature runs at all when that is more than the master switch), `aiSlots` (AI connection / preset slots), `backup` and `presetPack`. Unknown top-level properties are ignored.

### The store adapter

The data always belongs to the extension. The Workbench never writes `extension_settings` by path; every read and write goes through `store`:

```ts
store: {
    get(path: string): any;
    set(path: string, value: any): void | Promise<void>;   // persist + run side effects here
    subscribe?(listener: () => void): () => void;           // call listener after any change; return unsubscribe
}
```

`createObjectStore({ root, save?, write?, read? })` (exported from `lens-shared/settings-schema/core.js` and `index.js`) builds such a store over a plain settings object you own. `write(path, value, root)` can intercept a path to run your own side effects (return `true` when handled); `read(path, root)` can answer computed paths (return `undefined` to fall through). The returned store also has `emit()`.

## Simple edition quick tiers

`def.quickTiers` lets the Workbench Simple home page, the onboarding scheme, the Ask assistant's "change tier" action and the scheme self check work with your extension without knowing its setting keys.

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

Rules:

- At least two tiers. Each has `id`, `label` and `apply(store)`; optional `status`, `hidden`, `requires` (ids of other declarations the tier relies on).
- `detect(store)` must be the inverse of `apply`: after `apply(store)` of a tier, `detect(store)` returns that tier's id. It returns `''` when the settings match no tier (shown as "Custom").
- `offTier` names the "off" tier (default `'off'` if declared).
- Optional: `describe`, `facets` (extra dimensions with their own `apply` / `detect`), `capture` + `restore` (must be declared together), `check`, `alerts`, `needsFunctionCalling`, `help`, `openLabel`, `actions`.
- Helpers in `core.js`: `detectQuickTier(def)`, `applyQuickTier(def, tierId)`, `describeQuickTiers(def)`.

## Fallback convention

The Workbench can be absent (not installed, disabled, older API, or it rejected the declaration). An extension must stay fully usable then:

1. Reach the Workbench only through `getExtensionApi('workbench')?.…` and treat `null` / `undefined` / a `null` handle as "no Workbench".
2. Keep the settings declaration in your own extension and render it natively when registration fails: `renderNativeSettings(def, host)`, or `mountExtensionSettings(def, { host })` which does the whole decision.
3. When registration succeeds, the native drawer keeps a single "Open in Workbench" line instead of duplicating the settings.
4. Never import files from the Workbench extension folder; never read or write `getContext().workbench` (it does not exist).
5. Call `unregister()` / `destroy()` when your extension is torn down. Re-run your mount when the Workbench appears or disappears if you need to react to that at runtime.

## Inspection, subscriptions and preferences

- `wb.getWorkspaces({ enabledOnly? })`, `wb.getIterateTargets()`, `wb.getAskProviders()`, `wb.getSuggestRuleProviders()`
- `wb.getSettingsDefs({ withQuickTiers?, withHook? })` — registered settings declarations sorted by `order`; `wb.getSettingsDef(id)` — one declaration or `null`
- `wb.subscribe(listener)` — fires whenever registrations or settings change; returns `unsubscribe()`. `wb.notify()` asks the Workbench to re-read everything.
- `wb.getUiMode()` / `wb.setUiMode(mode)` / `wb.onUiModeChange(fn)` — `'simple'` or `'advanced'`
- `wb.getEntryMode()` / `wb.setEntryMode(mode)` — `'topbar'`, `'pill'` or `'menu'`
- `wb.getAiAssignment(role)` — `{ connection, preset, defaultConnection, defaultPreset }` the user assigned to a Workbench role (`'memory'`, `'orch'`, `'sd'`, ...)
- `wb.presetPacks` — `{ CHANGED_EVENT, renderCustomSection(opts), clearActive(kind, ctx?) }` for saved feature-preset packs

## Complete example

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
