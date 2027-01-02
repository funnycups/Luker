# Server Plugin Development

Luker's plugin system supports both browser-based frontend extensions and Node.js server plugins. Server plugins run inside the Luker server process with access to the filesystem, native Node.js modules, external API proxying, and Luker's typed host context API.

This guide covers enabling server plugins, module interfaces, route registration, the `init(router, context)` host contract, security practices, and worked examples.

## What Are Server Plugins

Server plugins are Node.js modules loaded inside the Luker server process. Unlike frontend extensions that run in the browser via `manifest.json` and `index.js`, server plugins:

- Execute on the server with full Node.js runtime access
- Register API endpoints through an Express Router mounted automatically under `/api/plugins/{plugin-id}/`
- Read and write server data safely through `context` domain services or Node.js built-ins
- Install and consume npm packages
- Share the same process as the Luker server without sandbox isolation

A common architecture pairs a frontend extension with a server plugin: the frontend calls `/api/plugins/{plugin-id}/...` with `fetch`, and the server plugin performs server-side work and returns JSON responses.

## When to Use Server Plugins

| Scenario | Frontend Plugin | Server Plugin |
|----------|-----------------|---------------|
| Modify UI, add settings panel | ✅ | ❌ |
| Listen to browser chat events, intercept generation | ✅ | ❌ |
| Read/write the server filesystem | ❌ | ✅ |
| Proxy external API requests and hide API keys | ❌ | ✅ |
| Use native Node.js modules | ❌ | ✅ |
| Manage per-user secrets on the server | ❌ | ✅ |
| Run a WebSocket server | ❌ | ✅ |
| Run background tasks tied to server lifecycle | ❌ | ✅ |

Use a frontend extension for browser UI and client-side workflows; use a server plugin when server-side capabilities or secret isolation are required.

## Enabling Server Plugins

Server plugins are disabled by default. Turn on **Enable server plugins** under **User Settings → Admin Panel → Server → Config → Extensions & Plugins → Server Plugins** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)), or set it in `config.yaml`:

```yaml
enableServerPlugins: true
```

Restart Luker to apply the setting. When plugins load, the server logs initialization and the total loaded count:

```text
Initializing plugin from /path/to/luker/plugins/my-plugin/index.mjs
1 server plugin(s) are currently loaded. Make sure you know exactly what they do, and only install plugins from trusted sources!
```

## Plugin File Structure

Server plugins reside in the `plugins/` directory under the Luker root. Both single-file and directory layouts are supported.

### Single-File Plugin

```text
plugins/
├── my-plugin.js      # CommonJS
└── my-plugin.mjs     # ESM
```

### Directory Plugin

```text
plugins/
└── my-plugin/
    ├── package.json   # Includes the "main" entry field
    ├── index.js       # CommonJS entry when package.json main is absent
    ├── index.cjs      # Explicit CommonJS entry
    └── index.mjs      # ESM entry
```

Directory entry resolution order:

1. `package.json` `main` field
2. `index.js`
3. `index.cjs`
4. `index.mjs`

### CommonJS and ESM

Both module formats are supported:

**CommonJS** using `module.exports`:

```js
// plugins/my-plugin/index.js
async function init(router, context) {
  // Register routes and initialize resources
}

async function exit() {
  // Optional shutdown cleanup
}

const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};

module.exports = { init, exit, info };
```

> [!TIP]
> Because Luker's root `package.json` uses `"type": "module"`, a CommonJS directory plugin using `.js` files must include its own `package.json` with `"type": "commonjs"`, or use the `.cjs` extension.

**ESM** using `export`:

```js
// plugins/my-plugin/index.mjs
export const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};

export async function init(router, context) {
  // Register routes and initialize resources
}

export async function exit() {
  // Optional shutdown cleanup
}
```

## Module Interface

A server plugin exports `info`, `init`, and optionally `exit`:

```typescript
import type { Router } from 'express';
import type { ServerPluginContext, ServerPluginInfo } from '@funnycups/luker';

export interface ServerPluginModule {
  info: ServerPluginInfo;
  init: (router: Router, context: ServerPluginContext) => void | Promise<void>;
  exit?: () => void | Promise<void>;
}
```

### `info` Object

Required metadata object validated during loading:

```js
export const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};
```

- `id`: Unique plugin identifier used for `/api/plugins/{id}` mounting and deduplication
- `name`: Display name
- `description`: Short summary of the plugin's purpose

### `init(router, context)` Function

Required initialization function. Receives:

- `router`: An Express `Router` instance mounted at `/api/plugins/{id}` when at least one route or middleware is registered
- `context`: Frozen `ServerPluginContext` (`apiVersion: 1`) exposing host metadata, lifecycle hooks, user lookup, domain services, short-term trash, sync-gated storage, secrets, skills, and sync locks

`context` is an optional second parameter for plugin authors; plugins declaring only `init(router)` are supported without modification.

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

### `exit()` Function and `context.onExit(fn)`

Both module-level `exit()` and dynamic `context.onExit(fn)` registration are supported:

```js
export async function init(router, context) {
  const timer = setInterval(() => {
    // Periodic background work
  }, 60_000);

  context.onExit(async () => {
    clearInterval(timer);
  });
}

export async function exit() {
  console.log('[my-plugin] Cleaning up resources...');
}
```

- On server shutdown, Luker executes `exit()` and all `context.onExit(fn)` hooks independently via `Promise.allSettled`, so a failure in one plugin never blocks cleanup of other plugins or server exit.
- If `init(router, context)` throws or rejects, any `context.onExit(fn)` callbacks already registered during that `init` call execute in reverse order to roll back partial setup, no routes are mounted, and the plugin ID remains available.

## Route Registration and Middleware

### Route Path Mapping

Routes attached to `router` are prefixed with `/api/plugins/{plugin-id}/`:

```js
router.get('/status', handler);
router.post('/config', handler);
router.put('/data/:id', handler);
```

| Route in plugin | Full URL |
|-----------------|----------|
| `GET /status` | `GET /api/plugins/my-plugin/status` |
| `POST /config` | `POST /api/plugins/my-plugin/config` |
| `PUT /data/:id` | `PUT /api/plugins/my-plugin/data/:id` |

### Asynchronous Setup and Background-Only Plugins

`loadPlugins` awaits `init(router, context)` to completion before inspecting `router.stack.length > 0` and mounting `/api/plugins/{id}` on the Express app:

```js
export async function init(router, context) {
  // Async initialization before route registration works cleanly
  const enabled = context.config.get('myPlugin.enabled', true, 'boolean');
  const data = await loadInitialState(context.plugin.dir);

  if (enabled) {
    router.get('/status', (_req, res) => {
      res.json({ loaded: Boolean(data) });
    });
  }
}
```

If a plugin registers zero routes or middleware on `router`, `router.stack.length` is `0` and Luker skips mounting an HTTP router while keeping the plugin loaded for event listeners (`context.events`) or background work.

### Global Middleware and Error Mapping

Luker's HTTP pipeline runs authentication, session/CSRF checks, and global body parsing before plugin routers execute:

- **Body parsing**: `bodyParser.json({ limit: '500mb' })` and `bodyParser.urlencoded({ extended: true, limit: '500mb' })` run globally ahead of `/api/plugins/*`. `req.body` is already parsed for JSON and URL-encoded requests, so plugin routes do not need to mount `express.json()`.
- **Authentication**: Plugin routes inherit Luker's configured authentication middleware (`requireLoginMiddleware`, Basic Auth, session cookies, CSRF protection). Use `context.users.fromRequest(req)` to read the authenticated user and `context.users.requireAdmin` for admin-only endpoints.
- **Storage error handling**: `storageErrorHandler` runs after `loadPlugins` and before the catch-all 404 handler. Forwarding storage errors with `next(err)` maps them automatically:
  - `StorageReadOnlyError` -> `503` `{ error: 'storage_read_only', message }`
  - `ConflictError` -> `409` `{ error: err.code, details }`
  - `NotFoundError` -> `404`

```js
export async function init(router, context) {
  router.use((req, _res, next) => {
    console.log(`[${context.plugin.id}] ${req.method} ${req.path}`);
    next();
  });

  router.post('/data', (req, res) => {
    // req.body is already parsed by Luker's global bodyParser middleware
    res.json({ received: req.body });
  });
}
```

## Host Context API (`apiVersion: 1`)

`context` is a deeply structured, frozen object (`Object.freeze`) providing access to Luker host metadata and services:

| Namespace | Purpose |
|-----------|---------|
| `context.host` | Authoritative host identity, versions, paths, storage mode, capability flags |
| `context.plugin` | Plugin `id`, `name`, `description`, `mountPath`, persistent physical `dir` |
| `context.onExit(fn)` | Register dynamic cleanup hook with rollback on failed `init` |
| `context.config` | Read-only `config.yaml` and environment variable lookup |
| `context.events` | Subscribe to server lifecycle events (`on`, `once`, `off`, `EVENT_NAMES`) |
| `context.users` | Sanitized user lookup (`fromRequest`, `byHandle`, `listHandles`) and `requireAdmin` |
| `context.chats` | Chat domain service and `errors` with sync gate and backups |
| `context.characters` | Character card and state domain service and `errors` |
| `context.trash` | Short-term recoverable trash and undo service (`stageTrashEntry`, `restoreTrashEntry`, `commitTrashEntry`, `purgeUserTrash`, `errors`) |
| `context.worldInfo` | World Info domain service and `errors` with reference locking, atomic rename, batch undo, and settings cleanup |
| `context.presets` | Preset domain service and `errors` with default template lookup/restore, state management, skill-scope cascade, and atomic rename/batch delete |
| `context.themes` | Theme domain service and `errors` with built-in read-only protection, atomic rename, settings assembly, and batch undo |
| `context.fonts` | Synced custom font library domain service and `errors` supporting local font binary uploads, sanitized online `@font-face` imports, rename, and safe ID cleanup |
| `context.settings` | Curated settings domain service and `errors` covering read/init/save/patch/reset, response assembly, and snapshot operations |
| `context.groups` | Group domain service and `errors` with atomic chat registration, group chat import, conversion, and undoable deletion |
| `context.storage` | Lazy, sync-gated repositories (`worldInfo`, `groups`, `presets`, `settings`, `namedDocs`, `pluginState`, `listGlobalStateNamespaces`, `errors`) |
| `context.secrets` | Async, sync-gated per-user secret management, strict secret resolution helpers, and `SECRET_KEYS` |
| `context.skills` | Per-owner sync-gated skill repository factory `forOwner(owner)` (scopes: `global`, `workbench`, `preset`, `orch-preset`, `character`) and `SKILL_REFUSAL_CODES` |
| `context.sync` | Direct access to `runGatedWrite(owner, fn, options?)` |
| `context.ai` | Frozen server-authoritative AI VFS, Turn Ledger, 3-way revert, and browser Page Bridge RPC API |

### `context.host`, `context.plugin`, `context.config`, and `context.events`

- `context.host`:
  - `apiVersion`: `1`
  - `name`: `'luker'`
  - `version`: Luker version string
  - `compatVersion`: Upstream compatibility version string
  - `packageName`: Package name from `package.json`, e.g. `'@funnycups/luker'`, or `null`
  - `gitRevision`, `gitBranch`, `isDocker`, `isNpmPackage`, `serverDirectory`
  - `dataRoot`: Dynamic getter returning active `DATA_ROOT` or `null`
  - `storageMode`: Dynamic getter returning `'fs' | 'sqlite' | 'mysql' | 'postgres' | null`
  - `isReadOnly()`: Returns whether storage is currently frozen read-only
  - `capabilities`: `{ hasWasm, isMobileRuntime, accountsEnabled }`
- `context.plugin`:
  - `id`, `name`, `description`, `mountPath` (`/api/plugins/${id}`)
  - `dir`: Persistent physical plugin path resolved against the real plugins directory, unaffected by mobile load-path symlinks, or `null` if unspecified
- `context.config.get(key, defaultValue = null, typeConverter = null)`:
  - Reads `config.yaml` with `LUKER_*` / `SILLYTAVERN_*` environment variable overrides. `typeConverter` accepts `'number'`, `'boolean'`, or `null`.
- `context.events`:
  - Exposes `EVENT_NAMES` (`SERVER_STARTED: 'server-started'`), `on`, `once`, and `off` (omits `emit` and `removeAllListeners`).

### `context.users`

Provides sanitized user owners without exposing `password` or `salt` fields:

- `accountsEnabled`: Boolean matching `enableUserAccounts`
- `fromRequest(req)`: Returns `{ handle, directories, profile }` with sanitized `PublicUserProfile` (`{ handle, name, created, enabled, admin }`), or `null` when unauthenticated
- `byHandle(handle)`: Async lookup returning `{ handle, directories, profile }` when the user exists and `enabled !== false`, or `null` (`directories` is `null` if `DATA_ROOT` is unset)
- `listHandles()`: Async array of enabled user handles (returns `['default-user']` in single-user mode)
- `requireAdmin`: Express middleware enforcing authenticated admin access (responds `403` otherwise)

### `context.chats` and `context.characters`

Both namespaces expose the decoupled domain services directly, requiring a `PluginUserOwner` (`{ handle, directories? }`) instead of an Express `Request`. When `directories` is omitted, the user directories and user root are resolved automatically from `handle` so `syncGate: true` acquires `runGatedWrite` and emits dirty notifications consistently. Writes handle file/world-reference locks, enforce per-user storage quotas (`QuotaExceededError`, HTTP 413), schedule backups, and refresh caches and recent-chat indexes.

- `context.chats`: `resolveChatTarget`, `getChat`, `getChatSummary`, `searchChats`, `getRecentChats`, `exportChat`, `getChatState`, `getChatStateBatch`, `listChatStateNamespaces`, `saveChat`, `appendMessages`, `patchMessages`, `updateMetadata`, `patchMetadata`, `mergeChats`, `splitChat`, `renameChat`, `renameChatAtomic`, `renameCharacterChats`, `deleteChat`, `deleteChatAtomic`, `deleteGroupAtomic`, `listGroupChats`, `branchChatAtomic`, `convertSoloChatToGroup`, `importCharacterChats`, `importGroupChat`, `patchChatState`, `setChatState`, `deleteChatState`, and `errors` (`ChatIntegrityConflictError`, `ChatPatchValidationError`, `ChatPatchConflictError`, `ChatValidationError`, `classifyChatPatchError`).
- `context.characters`: `resolveUniqueCharacterName`, `writeCharacterCard`, `getCharactersSnapshot`, `getCharacter`, `getCharacterResourceView`, `getCharacterRuntimeMeta`, `getCharacterSnapshot`, `listCharacterChats`, `getCharacterState`, `getCharacterStateBatch`, `listCharacterStateNamespaces`, `exportCharacter`, `createCharacter`, `renameCharacter`, `renameCharacterAtomic`, `patchCharacter`, `editCharacter`, `editCharacterAvatar`, `editCharacterAttribute`, `mergeCharacterAttributes`, `bulkMergeCharacterAttributes`, `deleteCharacter`, `deleteCharactersBatch`, `duplicateCharacter`, `batchDuplicateCharacters`, `importCharacter`, `setCharacterState`, `patchCharacterState`, `deleteCharacterState`, and `errors` (`CharacterDomainError`, `CharacterValidationError`, `CharacterNotFoundError`, `CharacterInvalidResourceError`, `CharacterForbiddenError`). `exportCharacter` accepts `cardSpec` (`'v3'` default, `'v3-compat'` for PNG only, or `'v2'`).

### `context.trash`

Provides short-term recoverable trash staging, restoration, and purge operations. Every method fails closed with `StorageReadOnlyError` when storage is read-only:

- `stageTrashEntry(owner, spec, options?)`: Moves files under the user root into the user trash staging directory and records repository snapshots and settings rollback rules. Defaults to `syncGate: true` and signals the sync dirty listener only when `spec.fsMoves` is non-empty.
- `restoreTrashEntry(owner, tokenId, options?)`: Checks target collisions before restoring staged files, repository records, chat states, group memberships, and settings in dependency order, then removes the staged entry. Defaults to `syncGate: true`.
- `commitTrashEntry(owner, tokenId)`: Permanently deletes a staged trash entry directory; idempotent across repeated calls or missing tokens.
- `purgeUserTrash(ownerOrRoot, handle?)`: Purges all staged trash entries belonging to the target user.
- `errors`: Exposes `TrashError`, `TrashNotFoundError`, `TrashValidationError`, and `TrashConflictError`.

### `context.worldInfo`, `context.presets`, `context.themes`, `context.settings`, and `context.groups`

All five namespaces expose request-free domain services accepting a `PluginUserOwner` object `{ handle, directories? }`. Write operations default to `syncGate: true`, resolve the user root from `handle` when `directories` is omitted, respect read-only storage mode with `StorageReadOnlyError`, and keep HTTP and plugin behavior consistent:

- `context.worldInfo`:
  - Methods: `normalizeWorldInfoFile`, `sanitizeImportedWorldInfoFilename`, `findMatchingWorldInfoFilename`, `listWorldInfo`, `listWorldInfoWithMetadata`, `getWorldInfoListWithMetadata`, `getWorldInfo`, `getWorldInfoBatch`, `saveWorldInfo`, `patchWorldInfo`, `importWorldInfo`, `renameWorldInfo`, `deleteWorldInfo`, `deleteWorldInfoBatch`.
  - Behavior: Normalizes legacy World Info shapes on read and acquires the sync write gate only when saving repaired data; `renameWorldInfo` coordinates character bindings, settings references, active chat metadata, and rollback; `deleteWorldInfo` and `deleteWorldInfoBatch` clean matching settings references inside the composite world mutation lock, with `deleteWorldInfoBatch` also staging trash undo and rolling back on failure. `getWorldInfoListWithMetadata` is an alias for `listWorldInfoWithMetadata`.
  - `errors`: `WorldInfoDomainError`, `WorldInfoValidationError`, `WorldInfoNotFoundError`, `WorldInfoConflictError`, `WorldInfoBoundError`.
- `context.presets`:
  - Methods: `listPresets`, `getPreset`, `getPresetEnvelope`, `getPresetExtension`, `savePreset`, `patchPreset`, `renamePreset`, `deletePreset`, `deletePresetsBatch`, `getDefaultPreset`, `restoreDefaultPreset`, `getPresetState`, `getPresetStatesBatch`, `setPresetState`, `patchPresetState`, `deletePresetState`, `deleteAllPresetStates`, `renamePresetStates`, `listPresetStateNamespaces`.
  - Behavior: `deletePreset`, `renamePreset`, and `deletePresetsBatch` cascade exclusive preset skill scopes and update settings references; `patchPresetState` runs inside a single repository transaction; `restoreDefaultPreset` overwrites a default preset document in-place while preserving preset states, skill scopes, and group membership.
  - `errors`: `PresetDomainError`, `PresetValidationError`, `PresetNotFoundError`, `PresetConflictError`.
- `context.themes`:
  - Methods: `getThemeDirectory`, `listThemes`, `getTheme`, `loadThemesForSettings`, `saveTheme`, `patchTheme`, `renameTheme`, `deleteTheme`, `deleteThemesBatch`.
  - Behavior: Protects built-in themes with `ThemeReadOnlyError`, strips server-managed internal fields from user theme writes, runs legacy migration cleanly, atomically renames user themes via `renameTheme` while cascading `power_user.theme`, `power_user.theme_overrides`, and UI or character theme bindings and rejecting collisions with `ThemeConflictError`, and removes matching `power_user.theme_overrides` entries during batch deletion.
  - `errors`: `ThemeDomainError`, `ThemeValidationError`, `ThemeNotFoundError`, `ThemeReadOnlyError`, `ThemeConflictError`.
- `context.fonts`:
  - Methods: `listFonts`, `uploadFont`, `importRemoteFont`, `renameFont`, `deleteFont`.
  - Behavior: Stores per-font manifests and local binaries under `user/fonts/` synchronized via the `fonts` sync category; `uploadFont` validates `.woff2`, `.woff`, `.ttf`, and `.otf` extensions against binary magic bytes; `importRemoteFont` probes direct font URLs and fetches CSS stylesheets through `getUntrustedRequestAgent()`, keeping only whitelisted `@font-face` descriptors and discarding arbitrary selectors or private-IP URLs; `listFonts` reports corrupt manifests or missing local binaries as `valid: false` entries with actionable `error` strings without failing the listing, and `deleteFont` cleans up entries strictly by validated ID without requiring JSON parsing.
  - `errors`: `FontDomainError`, `FontValidationError`, `FontNotFoundError`, `FontImportError`.
- `context.settings`:
  - Methods: `getSettings`, `loadOrInitializeSettings`, `saveSettings`, `patchSettings`, `resetSettings`, `buildSettingsResponse`, `listSettingsSnapshots`, `makeSettingsSnapshot`, `loadSettingsSnapshot`, `restoreSettingsSnapshot`.
  - Behavior: Seeds missing settings documents under the sync write gate on `loadOrInitializeSettings` and `patchSettings`, schedules debounced backups on saves and patches, resets settings to canonical defaults across every storage engine, and manages disk-persisted snapshots. Server-lifecycle and internal HTTP helpers (`initSettingsBackups`, `flushSettingsBackups`, `getSettingsBackupFilePrefix`, `getRequestCompressionConfig`, `loadOrInitializeSettingsReadEntry`) are intentionally omitted from plugin context.
  - `errors`: `SettingsDomainError`, `SettingsValidationError`, `SettingsNotFoundError`.
- `context.groups`:
  - Methods: `listGroups`, `getGroupsSnapshot`, `getGroup`, `createGroup`, `editGroup`, `deleteGroup`, `saveGroupChatAndRegister`, `convertSoloChatToGroup`, `deleteGroupAtomic`, `importGroupChat`, `listGroupChats`.
  - Behavior: `deleteGroup` refreshes the recent-chat index when member chats are deleted; `saveGroupChatAndRegister` and `importGroupChat` with `groupId` save the group chat and register it in `group.chats` atomically inside one sync write gate with rollback on failure.
  - `errors`: `GroupDomainError`, `GroupValidationError`, `GroupNotFoundError`.

### `context.storage`, `context.secrets`, `context.skills`, `context.sync`, and `context.ai`

- `context.storage`:
  - Status helpers: `isInitialized()`, `isReadOnly()`, `getMode()`.
  - Global state enumeration: `listGlobalStateNamespaces(ownerOrHandle)` returns a sorted `Promise<string[]>` of existing global state namespaces for that user.
  - Repositories resolve lazily on method invocation and accept either a `PluginUserOwner` object or a bare `handle` string (`PluginOwnerOrHandle`). All write methods run through `runGatedWrite` when a user root directory is available:
    - `worldInfo`: read (`get`, `read`, `getVersion`, `exists`, `captureIdentity`, `list`, `listNames`, `resolveName`), write (`save`, `delete`, `patch`)
    - `groups`: read (`get`, `list`, `listWithChatStats`), write (`save`, `delete`)
    - `presets`: read (`get`, `read`, `exists`, `getState`, `getStatesBatch`, `list`, `listWithDocs`, `listStateNamespaces`, `listStateRecords`), write (`save`, `delete`, `patch`, `setState`, `patchState`, `deleteState`, `deleteAllStates`, `renameStates`), plus `PRESET_FOLDER_BY_API_ID`
    - `settings`: read (`get`, `read`, `getField`, `getFieldType`), write (`save`, `patch`)
    - `namedDocs`: read (`get`, `read`, `list`, `listWithDocs`), write (`save`, `delete`, `patch`), plus `BUCKET_TO_DIR`
    - `pluginState`: convenience facade over `namedDocs` bucket `'globalStates'` locked to namespace `plugin.${id}` (optional `subKey` maps to `plugin.${id}.${subKey}`): `get(ownerOrHandle, subKey?)`, `save(ownerOrHandle, doc, subKey?)`, `patch(ownerOrHandle, ops, subKey?)`, `delete(ownerOrHandle, subKey?)`, `listKeys(ownerOrHandle)`
    - `errors`: `ConflictError`, `NotFoundError`, `PatchTestFailedError`, `PatchMissingParentError`, `UnsupportedPatchOpError`, `UnsafePatchPathError`, `StorageReadOnlyError`, `InvalidArgumentError`, `RestoreDumpInvalidError`, `UnreadableResourceError`
- `context.secrets`:
  - Exposes `SECRET_KEYS`, `HOST_SECRET_PREFIX`, `getHostSecretKey(host)`, `SecretResolutionError`, strict resolution helpers `parseRequestedSecretId(request)`, `resolveSecretValue({ directories, key, secretId?, fallbackKeys?, required?, strictSecretId? })`, `resolveRequestSecret(request, key, options?)`, and Express middleware `requireRequestSecret(key, options?)`, alongside `async` storage methods requiring an `owner` with `directories.root`: `read(owner, key, id?)`, `write(owner, key, value, label?, options?)`, `delete(owner, key, id?)`, `deleteMany(owner, items)`, `rotate(owner, key, id)`, `rename(owner, key, id, label)`, `getState(owner)`. All write methods execute inside `runGatedWrite`. `getState` checks `secrets.json` presence asynchronously via `fs.promises.access` and returns an all-`null` masked map when absent without creating files on disk.
- `context.skills`:
  - Exposes `SKILL_REFUSAL_CODES` (`SHA256_MISMATCH`, `INSTALLED_HASH_MISMATCH`, `FILE_EXISTS`, `SKILL_EXISTS`) and `forOwner(owner)`. `forOwner(owner)` validates `owner.directories.root` and returns a frozen repository supporting all five `SkillScope` kinds (`{ kind: 'global' }`, `{ kind: 'workbench' }`, `{ kind: 'preset', name }`, `{ kind: 'orch-preset', mode, name }`, `{ kind: 'character', characterFile }`) with read methods (`list`, `inspect`, `get`, `previewInstall`, `readFile`, `listFiles`, `listFileStats`, `search`) and sync-gated write methods (`install`, `delete`, `rename`, `moveScope`, `writeFile`, `editFile`, `deleteFile`, `renameFile`, `deleteScope`, `renameScope`, `copyScope`) that automatically invalidate the user's skill memory index.
- `context.sync`:
  - `runGatedWrite(owner, fn, options?)` validates `owner.directories.root`, executes custom filesystem or database mutations under the per-user reader/writer sync lock, and notifies the sync dirty listener unless `{ dirty: false }` is passed.
- `context.ai`:
  - Frozen server-authoritative facade over Luker's AI virtual filesystem (`LukerVfs`), Turn Ledger, 3-way `diff3` revert engine, and WebSocket Browser Page Bridge. All methods require a `PluginUserOwner` (`{ handle, directories? }`) and honor `syncGate` and `isReadOnly()` invariants:
    - Turn lifecycle & undo: `beginTurn(owner, { sessionId?, turnId?, tabId?, source? })`, `listTurns(owner)` (returns indexed turn metadata, source, revert status, and lightweight change summaries), `getTurnSummary(owner, { turnId })`, `finalizeTurn(owner, { sessionId?, turnId })` (coalesces net `(T0, T1)` mutations, persists turn snapshots, and returns unified diffs), and `revertTurn(owner, { turnId, resourceIds?, tabId? })` (performs non-destructive 3-way merge revert, updates turn revert state, and broadcasts live browser updates). Persistent VFS write calls without an explicit `turnId` automatically create and finalize a single-step turn.
    - Sandboxed VFS execution & file ops: `execBash(owner, { sessionId?, turnId?, tabId?, callId?, command, cwd?, spill?, signal? })` (runs sandboxed `just-bash` strictly over mounted Luker VFS paths with zero host disk or network access, enabling sandboxed CPython `python3` when WebAssembly is available), `readFile(owner, { sessionId?, turnId?, tabId?, path, offset?, limit?, signal? })`, `editFile(owner, { sessionId?, turnId?, tabId?, path, old_string?, new_string?, replace_all?, edits?, signal? })`, `writeFile(owner, { sessionId?, turnId?, tabId?, path, content?, delete?, recursive?, force?, signal? })`, `statFile(owner, { sessionId?, turnId?, tabId?, path, signal? })`, `listDir(owner, { sessionId?, turnId?, tabId?, path?, recursive?, signal? })`, `moveFile(owner, { sessionId?, turnId?, tabId?, src, dest, signal? })`, `mkdir(owner, { sessionId?, turnId?, tabId?, path, recursive?, signal? })`, `removeFile(owner, { sessionId?, turnId?, tabId?, path, recursive?, force?, signal? })`, `readBinary(owner, { sessionId?, turnId?, tabId?, path, signal? })`, `writeBinary(owner, { sessionId?, turnId?, tabId?, path, content, signal? })`, and `deleteSession(owner, { sessionId })` (evicts the ephemeral `/scratch` workspace for `sessionId`).
    - Live Browser Page Bridge: `requestPageAction(owner, { sessionId?, tabId?, action, params?, signal? })` routes page RPC actions (`app_snapshot`, `app_interact`, `app_capture`, `app_evaluate`, `prompt_simulate`, `regex_test`, etc.) to a connected browser tab, and `getActivePageContext(owner, { tabId? }?)` returns the tab's active character, group, chat, and preset pointers or `null` when offline.

### TypeScript and JSDoc Declarations

All host types are exported from `@funnycups/luker` (`index.d.ts` re-exports `src/types/server-plugin.d.ts`).

In TypeScript:

```ts
import type { Router } from 'express';
import type { ServerPluginContext, ServerPluginInfo } from '@funnycups/luker';

export const info: ServerPluginInfo = {
  id: 'typed-plugin',
  name: 'Typed Plugin',
  description: 'Server plugin with full TypeScript support',
};

export async function init(router: Router, context: ServerPluginContext): Promise<void> {
  // Fully typed context namespaces
}
```

In JavaScript with JSDoc:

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
  // Autocomplete and type checking via JSDoc
}
```

## Plugin ID Rules

Plugin IDs must follow these rules:

- Only lowercase letters (`a-z`), digits (`0-9`), hyphens (`-`), and underscores (`_`) are allowed
- Must match `/^[a-z0-9_-]+$/`
- IDs must be unique; duplicate IDs are rejected with an error logged to the console

```js
// Valid IDs
id: 'my-plugin'
id: 'llm_proxy'
id: 'image-cache-v2'

// Invalid IDs
id: 'MyPlugin'      // Contains uppercase
id: 'my.plugin'     // Contains a dot
id: 'my plugin'     // Contains a space
```

## Security Considerations

### No Sandbox

Server plugins run in the same Node.js process as the Luker server without sandbox isolation. A plugin can access the filesystem, spawn processes via `child_process`, and mutate runtime state. Install server plugins only from trusted sources.

### Path Traversal Protection

Luker validates plugin directory resolution so plugins cannot escape `plugins/`. Route handlers accepting user-supplied paths must validate paths against an explicit base directory:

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

### Credential Storage

Keep API keys and credentials on the server via `context.secrets` or server-only config files under `context.plugin.dir`, never returning raw secrets to browser responses:

```js
// Store and read per-user credentials via context.secrets
const apiKey = await context.secrets.read(owner, context.secrets.SECRET_KEYS.OPENAI);

// Avoid exposing raw secrets to frontend routes
router.get('/key', (_req, res) => {
  res.status(403).json({ error: 'Forbidden' });
});
```

For local plugin configuration files, place `config.json` in the plugin directory, exclude it in `.gitignore`, and commit a `config.json.example` template:

```text
plugins/my-plugin/
├── config.json.example   # Example config committed to Git
├── config.json           # Local config (excluded by .gitignore)
└── index.js
```

## Frontend-Backend Communication

### Frontend Calls Backend

```js
// Code in a frontend extension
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

### Backend Returns Results

`req.body` is already populated by Luker's global `bodyParser.json` middleware:

```js
// Code in a server plugin
router.post('/process', (req, res) => {
  const { text } = req.body;
  if (!text) {
    return res.status(400).json({ error: 'Missing text field' });
  }

  const processed = doSomething(text);
  res.json({ result: processed });
});
```

### Error Handling Convention

Return consistent JSON errors for domain validation issues, and forward storage errors via `next(err)` so `storageErrorHandler` translates `StorageReadOnlyError`, `ConflictError`, and `NotFoundError` to `503`, `409`, and `404`:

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

## Plugin Installation and Updates

### Installing from the Admin Panel

Administrators can install a plugin from a Git URL under **User Settings → Admin Panel → Server → Server Plugins**. Luker clones the repository into the plugins directory and offers to install declared npm dependencies after installation or update.

### Manual Installation

Place the plugin file or directory into `plugins/`, then restart Luker.

### Git Auto-Update

If a plugin directory is a Git repository, Luker checks for updates on startup using `simple-git` (falling back to `isomorphic-git` when system Git is unavailable) when `enableServerPlugins` and `enableServerPluginsAutoUpdate` are enabled in `config.yaml`.

### npm Dependencies

Luker installs declared npm dependencies on demand across desktop and Android without requiring terminal access. A plugin row in the Server Plugins tab shows an **Install dependencies** button when declared dependencies are missing, and switches to the installed state once present.

Plugins can also import packages from Luker's root `node_modules` without redeclaring them. Declare only plugin-specific dependencies in the plugin's `package.json`.

## Worked Examples

### Hello World

Minimal server plugin with a single endpoint:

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

Visit `/api/plugins/hello-world/hello` after starting Luker to inspect the JSON response.

### Host Context Integration Example

Complete ESM example demonstrating host detection, persistent plugin directory paths, lifecycle cleanup, user lookup, domain services, sync-gated plugin state, secrets, skills, and `runGatedWrite`:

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

### API Proxy Plugin

CommonJS example proxying an external API while keeping credentials on the server:

```text
plugins/llm-proxy/
├── index.js
├── config.json.example
└── package.json
```

**package.json**:

```json
{
  "name": "llm-proxy",
  "version": "1.0.0",
  "type": "commonjs",
  "main": "index.js"
}
```

**config.json.example**:

```json
{
  "apiUrl": "https://api.example.com/v1/chat/completions",
  "apiKey": "your-api-key-here",
  "model": "gpt-4"
}
```

**index.js**:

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

Frontend extension calling this plugin:

```js
// Frontend extension code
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

## Related Pages

- [Frontend Plugin Development](/development/frontend-plugin) — Frontend extension development guide
- [Extension API Reference](/development/extension-api/) — Full frontend API list
- [Contributing](/development/contributing) — How to contribute code to Luker
