# Workbench API

The Workbench is a built-in extension (`public/scripts/extensions/workbench/`, `loading_order: 0`). It publishes a public, frozen API (`apiVersion: 1`) with `registerExtensionApi('workbench', api)`. Extensions register settings screens, embedded workspaces, AI iteration targets, Q&A read providers and local suggestion rules through it, without importing Workbench internals or touching each other. Luker core does not expose a built-in workbench namespace; access it solely through the extension API registry.

In-tree reference implementations:

- `public/scripts/extensions/memory-graph/settings-def.js` and `orchestrator/settings-def.js` — full `registerSettings` declarations with `store`, `status`, `describe`
- `public/scripts/extensions/memory-graph/quick-tiers.js`, `orchestrator/quick-tiers.js`, `search-tools/quick-tiers.js`, `stable-diffusion/illustration/quick-tiers.js` — `quickTiers` and `hooks.wasConfiguredAtStartup` declarations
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

- All `register*` methods are order-independent and idempotent by `id` (re-registering the same `id` replaces the previous definition while keeping its slot order), except `registerSettings`, which refuses a duplicate `id`. Workspace, iterate, Ask and SuggestRule registrations return an `unregister()` cleanup function, and accept `advancedOnly?: boolean` (entries marked `advancedOnly: true` without an `isEnabled(ctx)` predicate stay hidden in `'simple'` UI mode).

## Opening and navigating

```ts
wb.open(opts?: {
    page?: 'simple' | 'home' | 'ask' | 'ai' | 'hist' | 'api' | 'plugins' | 'settings' | `ws:${string}`;
    ws?: string;       // workspace id (navigates to ws:<id>) or iterate target id when page === 'ai'
    settings?: string; // extension settings declaration id to expand and scroll to on page: 'plugins'
    chrome?: 'full' | 'focused'; // window chrome mode ('focused' hides the left rail for a workspace or AI view)
    returnTo?: { label?: string; page?: string; ws?: string; chrome?: 'full' | 'focused'; keepOpen?: boolean; onReturn?: () => void };
    subview?: string;  // workspace-specific view, e.g. 'run', 'graph', 'schema'
    runKey?: string;   // e.g. 'orchestrator:<runId>' when jumping to a specific run
    scope?: string;    // e.g. 'global' | 'character' | 'preset' | 'chat'
    scopeOwner?: { scope: 'character'; avatar: string };
    waitForClose?: boolean;
    onCancelWithoutApply?: () => void | Promise<void>;
    draft?: string;    // pre-filled prompt when opening page: 'ai'
}): Promise<WorkbenchHandle | null>

wb.collapse(): boolean
```

Calls issued before Workbench mounts its UI are queued automatically and flushed once `setOpenHandler` runs at startup. `wb.collapse()` collapses the Workbench window when it is currently open and returns `true` if a collapse occurred (or `false` when already collapsed or unmounted).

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

`registerSettings(def)` puts one extension settings declaration into the Workbench **Extensions** (`page: 'plugins'`) settings page. One declaration, two renderers: the Workbench renders it with its own components, and `lens-shared/settings-schema/native.js` renders the same declaration in Luker's native extension drawer. Both share the same validation, state and visibility logic.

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
- `id`, `title`, `store.get`, `store.set` or `groups` are missing or malformed, a group or field id is duplicated, a field type is unknown, or a `hooks` block is invalid (the reasons are logged with `console.warn`);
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
| `options` | Array or `(state) => array` of `{ value, label }` for `segment` / `select` |
| `min`, `max`, `step`, `placeholder`, `rows` | Control parameters |
| `profileKind` | `'chat'` (default), `'embedding'` or `'rerank'` for `connection-profile` |
| `builtin`, `inheritLabel`, `allowEmpty`, `emptyLabel` | `preset-ref` options for plugin preset slots |
| `parse(value)` | Normalizes the control value before `store.set` |

`state` is a flat snapshot: every declared field key (and the master key) maps to its current value, and `state.get(path)` reads any other store path.

`status(state)` (top level) is the one-line live status shown on the extension row in the native drawer and on the Workbench card, for example "Every 2 turns · Balanced". `master` is the on/off switch: either `{ key, label }` or `{ label, get(store), set(store, value) }`.

`links` entries are `{ label, icon?, workspace?, open?, run? }`: the Workbench opens the workspace registered with `registerWorkspace`; the native renderer shows a button that calls `run` (or opens the Workbench workspace when available).

`hooks` is an optional object for deeper Workbench integration: `wasConfiguredAtStartup()`, `runPanelProducer()`, `askSnapshot()`, `isActive(store)` (whether the feature runs at all when that is more than the master switch), and `aiSlots` (AI connection / preset slots). Unknown top-level properties are ignored.

`hooks.aiSlots` declares per-feature AI connection and preset slots rendered under **Per-feature overrides** on the **API & Presets** page (`page: 'api'`):

```ts
hooks: {
    aiSlots?: Array<{
        id: string;                             // /^[a-z][a-zA-Z0-9_-]{0,47}$/, unique in this declaration
        label: string | (() => string);
        note?: string | (() => string);
        connection?: {
            key: string;                        // store path for profile name (chat) or id (embedding / rerank)
            kind?: 'chat' | 'embedding' | 'rerank'; // default: 'chat'
        };
        preset?: {
            key: string;                        // store path for preset name or built-in ref
            builtinDefault?: 'plugin-only' | 'agent-director'; // default: 'plugin-only'
        };
    }>;
}
```

Each slot must specify `id`, `label`, and at least one of `connection` or `preset`. Workbench reads and writes each field through the declaration's `store` and clears matching `connection` values when a referenced connection profile is deleted from Workbench.

`hooks.wasConfiguredAtStartup?(): boolean` tells the first-launch Quick Setup onboarding prompt that the user has already configured this extension before onboarding ran, keeping the modal hidden when any quick-tier extension returns `true`.

### `quickTiers` schema

Extensions opt into Easy mode's **Quick Setup** cards and scenario bundles by attaching `quickTiers` to their `registerSettings(def)` declaration:

```ts
quickTiers?: {
    label?: Text;                   // defaults to def.title
    offTier?: string;               // tier ID meaning disabled (defaults to 'off' when present)
    help?: Text;                    // shown in the card's ? popover
    openLabel?: Text;               // label for opening def.workspace
    tiers: Array<{                  // at least two tiers
        id: string;                 // /^[a-z0-9][a-z0-9_.-]{0,63}$/i
        label: Text;
        status?: Text;
        hidden?: boolean;           // omitted from quick-pick buttons (e.g. 'managed')
        requires?: string[];        // dependent settings declaration IDs
        apply(store): void | Promise<void>;
    }>;
    detect(store): string;          // returns active tier ID or '' for custom (never throws)
    describe?(store): Text;         // live status text shown on card pill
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
    restore?(store, patch): void | Promise<void>; // must be declared together with capture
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

`capture` and `restore` are validated as a pair and power transactional rollback and cross-reload undo for scenario bundles, feature quick tiers, and Q&A approved proposals. `actions` expose parameterized quick actions (such as adding tag-filter exclusions) to Q&A modification proposals.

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

## Fallback convention

The Workbench can be absent (not installed, disabled, older API, or it rejected the declaration). An extension must stay fully usable then:

1. Reach the Workbench only through `getExtensionApi('workbench')?.…` and treat `null` / `undefined` / a `null` handle as "no Workbench".
2. Keep the settings declaration in your own extension and render it natively when registration fails: `renderNativeSettings(def, host)`, or `mountExtensionSettings(def, { host })` which does the whole decision.
3. When registration succeeds, the native drawer keeps a single "Open in Workbench" line instead of duplicating the settings.
4. Never import files from the Workbench extension folder; always reach the Workbench through `getExtensionApi('workbench')`.
5. Call `unregister()` / `destroy()` when your extension is torn down. Re-run your mount when the Workbench appears or disappears if you need to react to that at runtime.

## Inspection, subscriptions and preferences

- `wb.getWorkspaces({ enabledOnly? })`, `wb.getIterateTargets()`, `wb.getAskProviders()`, `wb.getSuggestRuleProviders()`
- `wb.getSettingsDefs({ withHook? })` — registered settings declarations sorted by `order`; `wb.getSettingsDef(id)` — one declaration or `null`
- `wb.collapse()` — collapses the Workbench window when open (returns `boolean`)
- `wb.subscribe(listener)` — fires whenever registrations or settings change; returns `unsubscribe()`. `wb.notify()` asks the Workbench to re-read everything.
- `wb.getUiMode()` — returns `'simple'` or `'advanced'`
- `wb.setUiMode(mode)` — asynchronously switches between `'simple'` and `'advanced'`, persists `workbench.uiMode` via `saveSettings()`, emits `onUiModeChange` and `subscribe` updates, rolls back on save failure, and resolves to `'simple' | 'advanced'` without altering extension, preset, character, or chat settings
- `wb.onUiModeChange(listener)` — subscribes `(next, prev) => void` to UI mode transitions and returns an `unsubscribe()` callback
- `wb.getEntryMode()` / `wb.setEntryMode(mode)` — `'topbar'`, `'pill'` or `'menu'`
- `wb.getAiAssignment(role)` — `{ connection, preset, defaultConnection, defaultPreset }` the user assigned to a Workbench role (`'memory'`, `'orch'`, `'sd'`, ...)

## Connection Manager API

The Connection Manager extension publishes a public extension API via `registerExtensionApi('connection-manager', api)` that Workbench and other extensions can consume without importing its internals:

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

- `getState()` returns sanitized profile summaries without exposing plaintext API keys or secret identifiers.
- `openPlugDrawer(mode)` opens the top-bar Connection Manager drawer on the requested tab (`'chat'`, `'embed'`, or `'rerank'`) and returns `false` if the drawer DOM is unavailable.
- `getQuickProviderCatalog(mode)` returns quick-add provider descriptors (`id`, `label`, `secretKey`, `supportsUrlOverride`, `requiresUrl`, `defaultUrl`, `requiresKey`, `supportsModelList`, `defaultModel`, `needsModel`).
- `selectMainProfile(profileId)`, `setAuxiliaryConfig(config)`, and `createQuickProfile(spec)` persist through `saveSettings()` and roll back in-memory mutations if saving fails. When `createQuickProfile` stores an API key in the secret store, it writes non-active secrets unless `assignAs === 'main'`; custom-URL Embedding and Rerank profiles store credentials on the profile directly without touching active secrets.
- `deleteProfile({ mode, id })` removes a saved profile without prompting and emits profile and settings update events.
- `listModelsForDraft(spec, { signal })` probes available models for an unsaved draft with `AbortSignal` cancellation without writing secrets or changing active settings.

## Core Startup Onboarding API

Luker core exposes startup onboarding coordination methods on `Luker.getContext()`, plus `SETTINGS_ONBOARDING_IDS` from `public/scripts/lib/settings-onboarding-state.js`:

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

- `wasFirstRunAtBoot()` reports whether Luker booted on a fresh install (`settings.firstRun === true` at initial load), captured before built-in startup onboarding clears `firstRun`.
- `registerStartupOnboardingPrompt(promptDef)` queues extension startup prompts sequentially after Luker's built-in prompts (`message_notification`, notification permission, and per-platform mobile keep-alive). Duplicate or built-in IDs return a no-op cleanup callback. If startup onboarding has already drained, newly registered prompts run asynchronously in registration order. Returns an `unregister()` callback.
- `completeOnboardingPrompt(id)` appends `id` to `power_user.luker_onboarding_completed`, persists via `saveSettings()`, and rolls back the completion flag if persistence fails. Workbench uses `SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP` (`'workbench_quick_setup'`).

## Memory Graph Handoff API

Orchestrator and Quick Setup coordinate background memory ownership through `Luker.getContext().getExtensionApi('memory-graph')`:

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

- `isManagedByOrchestration()` returns `true` when Orchestrator owns Memory Graph's extraction, compression, and recall tasks.
- `setManagedByOrchestration(true, { ensureEnabled })` snapshots `{ enabled, autoExtractionEnabled, autoCompressionEnabled, recallEnabled }`, switches off standalone auto-extraction, compression, and recall, enables `memory_graph.enabled` when `ensureEnabled` is `true`, invalidates cached recall snapshots, emits settings-changed events, and persists via `saveSettings()` with in-memory rollback if saving fails. Calling `setManagedByOrchestration(false)` restores the snapshotted switches losslessly.

## Preset Packs & Config Snapshot Backup Hooks

Extensions registered with `registerSettings(def)` can participate in Workbench **Preset Packs** (`luker-preset-pack` v1) and server-backed **Config snapshot backups** by declaring `hooks.backup` and `hooks.presetPack`, and open the unified Preset Pack modal scoped to their own `kind` through `workbench.openPresetPackModal({ kind, mode })`:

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
        kind: string; // e.g. 'memory' | 'orchestrator' | 'search' | 'image'; never 'bundle'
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

- Calling `Luker.getContext().getExtensionApi('workbench')?.openPresetPackModal?.({ kind: 'memory', mode: 'library' })` opens the Preset Pack modal even when the Workbench window is collapsed.
- See [Preset Pack Spec (v1)](/development/extension-api/preset-pack-spec) for the envelope format, sanitization rules, and scoped `featurePresets` bundling contract.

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

The same declaration also works without the helper:

```js
import { renderNativeSettings } from '../../lens-shared/settings-schema/native.js';

const handle = Luker.getContext().getExtensionApi?.('workbench')?.registerSettings?.(SETTINGS_DEF) ?? null;
if (!handle) renderNativeSettings(SETTINGS_DEF, '#extensions_settings2');
```
