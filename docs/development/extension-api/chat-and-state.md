# Chat & State

APIs for reading chat data, sending and editing messages, persisting chat metadata, and storing per-chat / per-character / per-user global state.

## Chat Data (Read-Only)

The following properties provide read-only access to the current chat:

| Property | Type | Description |
|------|------|------|
| `context.chat` | `ChatMessage[]` | Current chat message array |
| `context.characters` | `Character[]` | Character list |
| `context.groups` | `Group[]` | Group list |
| `context.name1` | `string` | User name |
| `context.name2` | `string` | Character name |
| `context.characterId` | `number` | Current character ID |
| `context.groupId` | `string` | Current group ID |
| `context.chat_metadata` | `object` | Metadata of the current chat |
| `context.online_status` | `string` | API connection status |

## Reading Chat Floors in Plugin Requests

Plugins that drive their own LLM requests (orchestrator agents, memory-graph curation, iteration rebuilds, ...) need the chat history as prompt messages. Do not traverse `context.chat` manually:

- **Depth computation is error-prone.** Regex scripts authored with `minDepth` / `maxDepth` expect depth counted from the end of the usable chat (system floors skipped). Ad-hoc traversals usually derive depth from array position — a different number.
- **Raw `.mes` skips regex.** The main chat cooks every floor through the user's regex scripts before the text reaches the model. An ad-hoc traversal feeds raw text to the agents while the display shows rewritten text.

### readPluginFloors

```ts
context.readPluginFloors(options?: {
  fromSeq?: number,     // inclusive 1-based lower chat-position bound
  toSeq?: number,       // inclusive 1-based upper chat-position bound
  fromDepth?: number,   // inclusive lower bound on computed depth
  toDepth?: number,     // inclusive upper bound on computed depth
  roles?: string[],     // default ['user', 'assistant']
}): FloorRecord[]
```

Reads the current chat as prompt-ready floor records. Walks `context.chat` exactly once and routes every floor through the plugin regex pass with real depth-from-end, so a script's `maxDepth` means the same thing here as it does in the main chat.

Filters narrow which records come back; every returned record always carries all fields below. The default role whitelist excludes system floors, matching how the main chat treats them. Pass `roles: ['user', 'assistant', 'system']` to re-include them — such records have `depth: undefined` because system floors sit outside the depth numbering.

| Field | Type | Description |
|------|------|------|
| `seq` | `number` | 1-based position in the chat |
| `sourceIndex` | `number` | 0-based index into `chat` |
| `depth` | `number \| undefined` | 0-based depth from the chat tail, system floors skipped; `undefined` for system floors |
| `is_user` | `boolean` | Whether the floor was written by the user |
| `is_system` | `boolean` | Whether the floor is a system message |
| `mesRaw` | `string` | Raw `.mes` text, untouched |
| `mesCooked` | `string` | Text after the plugin regex pass |

`mesCooked` is the field to use in most cases: placement follows authorship (`is_user` → user input rules, otherwise AI output rules) and plugin-scoped regex scripts apply at read time with the floor's real chat depth.

### floorRecordToTaskMessage

```ts
context.floorRecordToTaskMessage(record: FloorRecord): {
  role: string,
  content: string,
  sourceFloorIndex: number,
}
```

Converts a record into a task message for arrays passed to [`generateTask`](/development/extension-api/generation). The role is derived from authorship flags (`is_user` → `'user'`, then `is_system` → `'system'`, otherwise `'assistant'`) and the content is `mesCooked`.

```js
const ctx = Luker.getContext();

const taskMessages = [
    { role: 'system', content: 'Summarize the conversation so far.' },
    ...ctx.readPluginFloors({ roles: ['user', 'assistant', 'system'] })
        .map(ctx.floorRecordToTaskMessage),
];

const result = await ctx.generateTask({ taskMessages });
```

### Floor provenance

The `sourceFloorIndex` field on converted messages is a provenance stamp: it tells the dispatch layer that this text was already cooked by `readPluginFloors`, so its own regex pass skips the message instead of applying scripts a second time.

The contract covers:

- The read API stamps every message it produces; the field is never computed or maintained by the caller
- The dispatcher recognizes the stamp, passes those messages through uncooked, and strips the marker before anything leaves for the network
- Plugin code only transports stamped messages (reordering, filtering, embedding in larger payloads); the stamp survives normal object handling

As a result, each floor is cooked exactly once regardless of how many times the array is dispatched.

### Tool payloads are exempt

The dispatch-layer regex pass only touches messages with `role: 'user'` or `'assistant'` and string content. Tool traffic (`tool_result` and friends) is never modified. Floor text embedded inside tool JSON therefore stays exactly as `readPluginFloors` cooked it at read time — no second application, and no risk of double-cooking when history is replayed through tools.

No action is required on the response side either: the assistant text a plugin request returns is cooked by core inside `generateTask` before it resolves, and sub-agent output that re-enters an LLM context through a tool result is cooked the same way. Plugin-side code never needs to apply regex itself.

### Which regex rules apply where

A rule selects message targets and ephemerality independently.

**Message targets**

- `placement` narrows which message types a rule processes. A rule with no placement runs only when it has the plugin reply lane.
- `pluginLanes: ['request']` rules apply to text going into a plugin request — floor text, plugin-composed messages, world info — and need at least one `placement`.
- `pluginLanes: ['reply']` rules apply to the assistant text a plugin request returns; `placement` does not gate this pass.
- The two plugin lanes are separate text streams, so a rule never fires twice on the same text.

**Ephemerality**

- `promptOnly` rules apply to the main chat's outgoing prompt.
- `markdownOnly` rules apply to the chat display.
- A rule with at least one placement, neither ephemerality flag, and no plugin lanes rewrites the stored chat history itself when messages are edited or saved. A rule with only plugin lanes does not.

Plugin lanes, `promptOnly`, and `markdownOnly` are independent; each selected option adds only its own pass.

For the user-facing picture, see [Regex rule scope](/extensions/regex/scope).

## Messages API

Luker provides a unified high-level message API. Every operation is a full pipeline: memory update + DOM rendering + event emission + persistence.

### addMessages

```ts
addMessages(
 messages: ChatMessage | ChatMessage[],
 options?: { scroll?: boolean, silent?: boolean }
): Promise<number | number[]>
```

Adds one or more messages to the chat.

- Automatically pushes to `chat[]`, renders DOM, emits `MESSAGE_SENT`/`MESSAGE_RECEIVED` and `MESSAGE_RENDERED` events, and persists to backend
- When an array is passed, operations are batched with a single persistence call
- Returns the index of the new message(s) (`number` for single, `number[]` for batch)

```js
// Add a single message
const index = await context.addMessages({
 name: 'System',
 mes: 'This is a system message',
 is_system: true,
});

// Batch add
const indices = await context.addMessages([
 { name: 'User', mes: 'Hello', is_user: true },
 { name: 'Assistant', mes: 'Hi! How can I help?', is_user: false },
]);
```

### updateMessages

```ts
updateMessages(
 updates: { index: number, patch: object } | { index: number, patch: object }[],
 options?: { rerender?: boolean, silent?: boolean }
): Promise<void>
```

Updates one or more messages and persists the changes.

- Fields from the `patch` object are merged into `chat[index]`
- Automatically re-renders DOM, emits `MESSAGE_EDITED` and `MESSAGE_UPDATED` events, and persists via RFC 6902 incremental patch
- Batch operations are merged into a single persistence call

```js
// Update a single message
await context.updateMessages({
 index: 4,
 patch: { mes: 'Updated content' },
});

// Batch update
await context.updateMessages([
 { index: 3, patch: { mes: 'New content A' } },
 { index: 5, patch: { mes: 'New content B', extra: { model: 'gpt-4o' } } },
]);
```

### deleteMessages

```ts
deleteMessages(
 index: number | number[],
 options?: { swipe?: number, silent?: boolean }
): Promise<ChatMessage | ChatMessage[]>
```

Deletes one or more messages.

- Automatically removes from `chat[]`, cleans up DOM, emits `MESSAGE_DELETED` event, and persists via RFC 6902 incremental patch
- Batch deletion automatically handles index shifting
- When the `swipe` option is specified, only that specific swipe is deleted rather than the entire message
- Returns the deleted message object(s)

```js
// Delete a single message
const deleted = await context.deleteMessages(5);

// Batch delete
const deletedList = await context.deleteMessages([3, 5, 7]);

// Delete only a specific swipe
await context.deleteMessages(5, { swipe: 2 });
```

### getMessage

```ts
getMessage(index: number): Readonly<ChatMessage> | null
```

Retrieves the message at the specified index (read-only). Returns a Proxy object that throws an error on write attempts, guiding developers to use `updateMessages()`.

### getMessageCount

```ts
getMessageCount(): number
```

Returns the total number of messages in the current chat.

### sendTextareaMessage

```ts
sendTextareaMessage(): Promise<void>
```

Programmatically triggers the user-send pipeline as if the user typed in the message textarea and pressed the send button. Sends whatever is currently in the textarea (seed it first with `$('#send_textarea').val(...)`), then runs the standard generation flow. Resolves once the send completes.

---

::: warning Deprecated Low-Level APIs
The following functions are still available but marked as deprecated. Plugin developers should use the unified API above:

- `addOneMessage()` → Use `addMessages()`
- `deleteLastMessage()` → Use `deleteMessages(chat.length - 1)`
- `deleteMessage()` → Use `deleteMessages()`
- `updateMessageBlock()` → Use `updateMessages()`
- `patchChatMessages()` → Low-level RFC 6902 transport, use `updateMessages()` / `deleteMessages()`
- `appendChatMessages()` → Low-level append transport, use `addMessages()`
:::

## Chat Persistence

### saveChatMetadata

```ts
saveChatMetadata(withMetadata?: object): Promise<boolean>
```

Saves chat metadata. If `withMetadata` is provided, it is merged into `chat_metadata` before saving.

## Chat State

Chat State is a new chat-bound state mechanism introduced by Luker, allowing plugins to bind structured data to a specific chat instead of stuffing it into `chat_metadata`.

### getChatState

```ts
getChatState(
  namespace: string,
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, state: object | null }
  | { ok: false, state: null, reason: string, hint: string }
>
```

Reads the chat state for a given namespace. On success returns `{ok: true, state}` where `state` is the stored value or `null` if no data exists for that namespace. On failure returns `{ok: false, state: null, reason, hint}` — see [Error reasons](#error-reasons) below.

- `namespace`: A unique identifier for the plugin; using the plugin name is recommended
- `target`: Optional; specifies the target chat (for cross-chat reads, e.g., branching scenarios)

### getChatStateBatch

```ts
getChatStateBatch(
  namespaces: string[],
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, results: Map<string, { ok: true, state: object | null }> }
  | { ok: false, results: Map<string, never>, reason: string, hint: string }
>
```

Reads chat state for multiple namespaces in batch. On success returns `{ok: true, results}` where `results` is a `Map` keyed by namespace; each entry is itself `{ok: true, state}` and missing namespaces map to `{ok: true, state: null}`. On failure (no active chat, transport error, HTTP error) the call returns `{ok: false, results: <empty Map>, reason, hint}`.

### updateChatState

```ts
updateChatState(
  namespace: string,
  updater: (current: any) => any,
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, state: object | null, updated: boolean }
  | { ok: false, reason: string, hint: string }
>
```

**Recommended read-modify-write approach.** The `updater` function receives the current state and returns the new state. The system automatically handles concurrency conflicts (one retry on `CONFLICT` by default). On success returns `{ok: true, state, updated}` where `updated` is `false` if the reducer returned `null`/`undefined` or produced no diff. On failure returns `{ok: false, reason, hint}` — see [Error reasons](#error-reasons) below. This function never throws; exceptions inside the reducer are caught and surfaced as `reason: 'VALIDATION_ARGS'`.

```js
await context.updateChatState('my-plugin', (current = {}) => ({
  ...current,
  counter: (current.counter || 0) + 1,
  lastUpdated: Date.now(),
}));
```

### deleteChatState

```ts
deleteChatState(
  namespace: string,
  options?: { target?: ChatTarget }
): Promise<{ ok: true } | { ok: false, reason: string, hint: string }>
```

Deletes the chat state for a given namespace. On success returns `{ok: true}`; on failure returns `{ok: false, reason, hint}` — see [Error reasons](#error-reasons) below.

### listChatStateNamespaces

```ts
listChatStateNamespaces(
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, namespaces: string[] }
  | { ok: false, namespaces: [], reason: string, hint: string }
>
```

Lists all persisted state namespaces stored on the active (or specified) chat via `POST /api/chats/state/list`. Returns a sorted `namespaces` array on success, or `{ ok: false, namespaces: [], reason, hint }` on failure.

### invalidateChatStateCache

```ts
invalidateChatStateCache(
  options?: { target?: ChatTarget | null, namespaces?: string[] | null }
): Promise<void>
```

Drops cached chat-state reads and increments their in-flight request generations so the next `getChatState()` / `getChatStateBatch()` fetches fresh data from `/api/chats/state/get`. When `target` is omitted, targets the active chat; when both `target` and `namespaces` are omitted, clears every cached chat-state entry.

### Best Practices

- Use `updateChatState()` for read-modify-write instead of manually chaining `getChatState()` + `patchChatState()`
- Keep payloads as JSON-serializable plain objects
- Handle `ok: false` return values to keep your plugin UI resilient — switch on `reason` rather than translating `hint` (see [Error reasons](#error-reasons))
- For large plugin data, prefer Chat State over `chat_metadata`
- If your state needs to follow swipes, message deletes, and chat switches automatically, use [Floor State](#floor-state) instead of writing reconciliation logic on top of `updateChatState`

### Error reasons

Every write returns `{ok: false, reason, hint}` on failure. Possible `reason` values:

| Reason | When it fires | Suggested handling |
|---|---|---|
| `VALIDATION_ARGS` | Bad arguments (empty namespace, non-function updater, reducer threw) | Fix caller — this is a programmer bug |
| `VALIDATION_TARGET` | No active chat | Skip the write silently, retry once the user opens one |
| `VALIDATION_COMMIT` | floor-state only: override violates monotonicity, malformed commit, floor out of range | Caller's `floor` argument is wrong, recompute and re-issue |
| `INSTANCE_DESTROYED` | floor-state instance was destroyed | Reload the chat or rebuild the instance |
| `CONFLICT` | HTTP 409 even after retry | Re-read current state and try again |
| `HTTP_ERROR` | Other non-2xx response | Inspect `hint` for the status code, user-visible toast acceptable |
| `TRANSPORT_ERROR` | fetch threw (network, CORS, abort) | Retry or surface network error to user |
| `REPLAY_BROKEN` | floor-state log replay failed and recovery also failed | Data unrecoverable, advise user to Reset and rebuild |
| `LOG_WRITE_FAILED` | floor-state private log write rejected | Same as the underlying chat-state failure embedded in `hint` |

The `hint` field is English, no longer than 120 characters, and contains actionable diagnostic info. It is not localized — surface a localized message to users by switching on `reason`, not by translating `hint`.

Example:

```js
const result = await context.updateChatState('my-ext', (cur) => ({ ...cur, x: 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('Save conflicted with another writer, please retry.'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('Server unreachable, changes not saved.'));
            break;
        case 'VALIDATION_TARGET':
            // No active chat; silently skip.
            break;
        default:
            console.warn('[my-ext] save failed:', result.reason, result.hint);
    }
    return;
}
```

## Floor State

Floor State is a thin layer on top of Chat State that tracks every write at the chat tail (floor index + swipe id) and replays the surviving commits whenever the chat structure changes. Plugins and CardApps that need state to follow swipes, deletes, and chat switches without manual reconciliation should use this API instead of `updateChatState` directly.

### How it works

A floor state instance owns one chat-state namespace (`<ns>`) and a private commit log (`<ns>__floor_log`). Writes go through the instance's `update` method, which reads the current state, runs your reducer, computes the diff, applies it to the data namespace, and appends a commit. Each instance is registered into a module-level registry inside `floor-state.js`; whenever the chat structure changes, core code drives every registered instance through the matching handler **before** the corresponding `eventSource` event fires to plugin subscribers, guaranteeing that any plugin handler observes a fully settled floor state. The structural transitions are:

- `CHAT_CHANGED` — new chat opened; rebuild data from this chat's log
- `MESSAGE_SWIPED` — user switched swipes; rebuild data with the new active swipe
- `MESSAGE_DELETED` — chat truncated; drop commits at or beyond the new length, then rebuild
- `MESSAGE_SWIPE_DELETED` — a swipe was deleted on the chat tail; renumber the affected floor's commits, then rebuild

Each commit stores an incremental diff from the materialized state at commit time to the next state. Rebuild walks all commits in order, drops the ones whose `(floor, swipeId)` no longer matches the active swipe map, and applies the surviving patches sequentially against `{}`. Because deletions are tail-only — `MESSAGE_DELETED` truncates a suffix and `MESSAGE_SWIPE_DELETED` only fires on the chat tail — the surviving commits on the active path always form a contiguous chain, and incremental patches compose correctly.

### createFloorState

```ts
createFloorState(options: { namespace: string }): Promise<FloorStateInstance>
```

Use `getContext().createFloorState({ namespace })` from a plugin or CardApp. Each instance is bound to one namespace; create a separate instance per logical state slice.

All instance methods that perform writes (`update`, `patch`, `reset`, `destroy({ purge: true })`) and reads (`get`) return a result object — they never throw. Inspect `result.ok` and switch on `result.reason` for the failure modes listed in [Error reasons](#error-reasons-1).

```js
const ctx = Luker.getContext();
const fs = await ctx.createFloorState({ namespace: 'my-plugin' });

// Recommended: reducer-style writes. The reducer receives the current state
// and returns the next state; the diff is computed and committed for you.
// Returns {ok: true, updated} on success, {ok: false, reason, hint} on failure.
const writeResult = await fs.update((current) => ({ ...current, score: 10 }));
if (!writeResult.ok) {
    console.warn('[my-plugin] floor write failed:', writeResult.reason, writeResult.hint);
}
await fs.update((current) => ({ ...current, level: (current?.level ?? 0) + 1 }));
await fs.update((current) => {
    const { temp, ...rest } = current ?? {};
    return rest;
});

// Read current state. Returns {ok: true, state} on success, {ok: false, state: null, reason, hint} on failure.
const readResult = await fs.get();
const state = readResult.ok ? readResult.state : null;

// Wait for any in-flight rebuild or write to finish before reading:
await fs.ready();

// Detach from the registry (rarely needed; instances usually live for the page session):
fs.destroy();

// Wipe this namespace's state from disk and detach. Returns {ok, reason?, hint?}.
await fs.destroy({ purge: true });
```

::: warning
Reducers must return a plain object. Returning an array, primitive, `null`, or `undefined` is treated as "no change" and the call resolves with `{ok: true, updated: false}` (no write).
:::

::: warning Behavior change (2026-06-28)
Exceptions thrown from inside the `fs.update` reducer are caught and surfaced as `{ok: false, reason: 'VALIDATION_ARGS', hint: 'reducer threw: ...'}` instead of bubbling out. Plugin code that depended on the throw must switch to inspecting `result.ok` + `result.hint`.
:::

### readFloorStateSnapshot

```ts
readFloorStateSnapshot(options: { namespace: string }): Promise<
    | { ok: true, state: object | null }
    | { ok: false, state: null, reason: string, hint?: string }
>
```

Reads a pure read-only snapshot of a floor-state namespace for the active chat. It loads `<namespace>__floor_log` and replays surviving commits against the current chat's active swipes in memory, without registering a floor-state instance, running legacy migration, writing orphan backups, or modifying persisted chat state.

- Returns `{ ok: true, state: null }` when the commit log is empty.
- Returns `{ ok: false, state: null, reason, hint? }` using `STATE_ERROR_REASONS` (`VALIDATION_ARGS`, `VALIDATION_TARGET` when no chat is open or a chat was opened or reloaded during the read, `REPLAY_BROKEN`, `TRANSPORT_ERROR`, `HTTP_ERROR`).

```js
const ctx = Luker.getContext();
const snap = await ctx.readFloorStateSnapshot({ namespace: 'my-plugin' });
if (snap.ok) {
    console.log('Current floor state:', snap.state);
}
```

### Replacing the entire log (import / rebuild)

`update` and `patch` are append-only — every call adds one commit on top of the existing history. When you need to install a fresh history wholesale (import a backup, rebuild from chat, reset to a known baseline), use `reset(commits)`:

```js
// Atomically replace the log with this exact set of commits.
const result = await fs.reset([
    { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/intro', value: '...' }] },
    { floor: 3, swipeId: 0, patches: [{ op: 'add', path: '/scene', value: '...' }] },
]);
if (!result.ok) {
    // result.reason is one of VALIDATION_ARGS / VALIDATION_COMMIT / LOG_WRITE_FAILED / ...
    // Validation failed (malformed commit, floor out of chat range) or the
    // underlying write was rejected. The log is left in its prior state.
    console.warn('[my-plugin] reset rejected:', result.reason, result.hint);
}

// Empty list clears the log entirely.
await fs.reset([]);
```

Every commit is validated against the same structural checks `patch` uses (positive integer `floor` and `swipeId`, non-empty `patches` array), plus a chat-range check on `floor` (must be `< chat.length`). The whole batch is rejected if any commit fails — the log never lands in a partly-valid state. There is no separate data namespace to keep in sync; the next `get()` re-replays the new log and the in-memory cache is invalidated automatically.

### Attaching state to a non-tail floor

`update` accepts an optional second argument `{ floor, swipeId? }` that pins the commit to an explicit floor instead of the chat tail. The typical use case is a lagging write — e.g. a memory extension that summarizes at `chat.length - N` when the user has configured the last N floors to be excluded from generation.

```js
// floor only — swipeId is read from chat[floor].swipe_id
await fs.update(
    (current) => ({ ...current, summaries: { ...(current?.summaries ?? {}), 0: '...' } }),
    { floor: targetFloor },
);

// floor + swipeId pinned (e.g. backfilling state on a specific swipe)
await fs.update((current) => nextState, { floor: targetFloor, swipeId: 0 });
```

When `options` is omitted the chat tail is used. `floor` must be a valid index into the current `chat` (`0 <= floor < chat.length`); out-of-range, negative, non-integer, or negative `swipeId` overrides are rejected and the call returns `{ok: false, reason: 'VALIDATION_COMMIT', hint}`, so misuse fails fast instead of silently mis-attributing the commit.

::: tip
The override only changes what label this commit carries in the log — `MESSAGE_DELETED` still truncates by floor and `MESSAGE_SWIPE_DELETED` still renumbers by (floor, swipeId). Replay order is the log's insertion order; specifying a smaller `floor` does not move the commit earlier in the replay order.
:::

### Advanced: pre-computed patches

If you already have an incremental RFC 6902 diff against the current materialized state — for example, it was computed locally for performance reasons, or a one-shot migration is in progress — you can call `instance.patch(operations, options?)` to append it directly. The operations MUST be diffed against `await fs.get()`; a snapshot-from-empty patch (one that overwrites the whole state) is not a valid commit because rebuild assumes each commit's patches compose with the prior surviving commits' patches.

For all other cases, prefer `update`, which computes the required diff.

### buildObjectPatchOperationsAsync

```ts
context.buildObjectPatchOperationsAsync(
    previousState: object,
    nextState: object,
    options?: object,
): Promise<RFC6902Operation[]>
```

The diff engine that powers Luker's patch-first persistence. Returns the minimal RFC 6902 operations that transform `previousState` into `nextState`. Use this to construct the `operations` argument for `instance.patch()` when you want to commit a pre-computed diff. The same engine drives chat persistence, chat state, floor state, and preset state internally — calling it directly lets plugin code participate in the same incremental-save pipeline.

### When to await `ready()`

The structural transitions are settled by core synchronously before the matching `eventSource` event fires, so plugin handlers reading the floor state from inside `MESSAGE_DELETED` / `MESSAGE_SWIPED` / `MESSAGE_SWIPE_DELETED` / `CHAT_CHANGED` / `CHAT_BRANCH_CREATED` listeners always observe a settled state — no `ready()` is needed there.

`ready()` is still useful for serializing against in-flight `update` / `patch` calls when concurrent writes might overlap. The instance returns its currently-resolved promise when no rebuild or write is in flight, so the cost is minimal.

### Conventions

- One namespace, one owner. Don't mix `updateChatState(ns, ...)` and `floorState.update(...)` against the same namespace — the floor state rebuild will overwrite the raw write.
- Namespace strings ending in `__floor_log` are reserved for the private logs.
- Reducer return values must be plain objects; arrays, primitives, `null`, and `undefined` are ignored.

### Reference

- `createFloorState({ namespace })` — async factory; returns a frozen instance.
- `instance.update(reducer, options?): Promise<{ok: true, updated: boolean} | {ok: false, reason, hint}>` — read-modify-write; reducer receives the current state and returns the next, the diff is computed and committed automatically. Optional `options = { floor, swipeId? }` pins the commit to an explicit floor instead of the chat tail. **This is the recommended write API.**
- `instance.patch(operations, options?): Promise<{ok: true, updated: boolean} | {ok: false, reason, hint}>` — advanced: append a commit whose patches the caller has already computed. Operations must be an incremental RFC 6902 diff (`buildObjectPatchOperationsAsync(prev, next)` against `await instance.get()`); not for snapshot-style overwrites. Same `options` shape as `update`.
- `instance.reset(commits): Promise<{ok: true} | {ok: false, reason, hint}>` — atomically replace the log with a fresh commit list. Use for import / rebuild / reset workflows. Every commit is validated; the whole batch is rejected if any commit is malformed or its `floor` is out of chat range.
- `instance.get(): Promise<{ok: true, state} | {ok: false, state: null, reason, hint}>` — read the current materialized state. Derived on demand by replaying the log against the current swipe map; never reads a separate data namespace.
- `instance.ready(): Promise<void>` — resolves when no in-flight write is pending.
- `instance.destroy(options?): Promise<{ok: true} | {ok: false, reason, hint}>` — detach the instance from the registry. Pass `{ purge: true }` to additionally delete this namespace's state from disk (use for permanent reset / wipe workflows). When called without `purge`, the synchronous detach still returns a result object for consistency.
- `invalidateFloorStateCache(namespace?)` — non-destructively clears the in-memory replayed cache and matching chat-state read cache entries for one namespace (or all active floor-state instances when omitted) without touching disk logs, forcing the next `instance.get()` to re-read and replay from server storage.

### Error reasons

Every write returns `{ok: false, reason, hint}` on failure. Possible `reason` values:

| Reason | When it fires | Suggested handling |
|---|---|---|
| `VALIDATION_ARGS` | Bad arguments (empty namespace, non-function updater, reducer threw) | Fix caller — this is a programmer bug |
| `VALIDATION_TARGET` | No active chat, or a chat was opened or reloaded before the operation finished. A write that was already sent still completes in its own chat | Skip the write silently. Without an active chat, retry once the user opens one |
| `VALIDATION_COMMIT` | floor-state only: override violates monotonicity, malformed commit, floor out of range | Caller's `floor` argument is wrong, recompute and re-issue |
| `INSTANCE_DESTROYED` | floor-state instance was destroyed | Reload the chat or rebuild the instance |
| `CONFLICT` | HTTP 409 even after retry | Re-read current state and try again |
| `HTTP_ERROR` | Other non-2xx response | Inspect `hint` for the status code, user-visible toast acceptable |
| `TRANSPORT_ERROR` | fetch threw (network, CORS, abort) | Retry or surface network error to user |
| `REPLAY_BROKEN` | floor-state log replay failed and recovery also failed | Data unrecoverable, advise user to Reset and rebuild |
| `LOG_WRITE_FAILED` | floor-state private log write rejected | Same as the underlying chat-state failure embedded in `hint` |

The `hint` field is English, no longer than 120 characters, and contains actionable diagnostic info. It is not localized — surface a localized message to users by switching on `reason`, not by translating `hint`.

Example:

```js
const result = await fs.update((cur) => ({ ...cur, score: (cur?.score ?? 0) + 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('Save conflicted with another writer, please retry.'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('Server unreachable, changes not saved.'));
            break;
        case 'REPLAY_BROKEN':
            toastr.error(t('Floor state log is unrecoverable; please Reset and rebuild.'));
            break;
        case 'INSTANCE_DESTROYED':
            // Instance was destroyed; rebuild it via createFloorState() if you still need it.
            break;
        default:
            console.warn('[my-ext] floor write failed:', result.reason, result.hint);
    }
    return;
}
```

### resolveChatStateTarget

```ts
context.resolveChatStateTarget(target?: { chatId?: string, characterId?: number | string } | null): { chatId: string, characterId: number | string } | null
```

Normalizes a chat-state target descriptor against the currently active chat. Pass `null` (or omit) to get the current chat's `{ chatId, characterId }`; pass a partial object to override either field while filling in the other from active state. Returns `null` when no chat is active and the supplied target lacks `chatId`.

Use this when implementing storage layers that should follow the active chat by default but allow programmatic targeting (e.g., the floor-state and chat-state APIs).

## Character State

Character state is persistent storage bound to the Character Card itself, shared across all chats for that character. Unlike chat state (which is scoped to a single chat), character state is suitable for storing cross-chat, character-level configuration.

::: warning Behavior change (2026-06-28)
The character-state API stops throwing on HTTP failures and instead returns the `{ok, state, reason, hint}` result object (matching chat-state). If your plugin had `try { await ctx.getCharacterState(...) } catch (e) { ... }` blocks, migrate them to `if (!result.ok) { ... }`.
:::

### getCharacterState

```ts
getCharacterState(
  avatar: string,
  namespace: string,
): Promise<
  | { ok: true, state: any }
  | { ok: false, state: null, reason: string, hint: string }
>
```

Reads the character state for the specified avatar and namespace. On success returns `{ok: true, state}` where `state` is the stored value or `null` if no data has been stored for that namespace. On failure returns `{ok: false, state: null, reason, hint}` — see [Error reasons](#error-reasons-2) below.

| Parameter | Description |
|------|------|
| `avatar` | Character avatar filename (e.g. `'tavernkeeper.png'`) |
| `namespace` | Storage namespace, typically the plugin name (e.g., `'my-extension'`) |

### getCharacterStateBatch

```ts
getCharacterStateBatch(
  avatar: string,
  namespaces: string[],
): Promise<
  | { ok: true, results: Map<string, { ok: true, state: any }> }
  | { ok: false, results: Map<string, never>, reason: string, hint: string }
>
```

Reads multiple character state namespaces in a single request. On success returns `{ok: true, results}` where `results` is a `Map` keyed by namespace; each entry is itself `{ok: true, state}` and missing namespaces map to `{ok: true, state: null}`. On failure returns `{ok: false, results: <empty Map>, reason, hint}`.

### setCharacterState

```ts
setCharacterState(
  avatar: string,
  namespace: string,
  data: any,
): Promise<
  | { ok: true, state: any }
  | { ok: false, reason: string, hint: string }
>
```

Writes character state under the specified namespace as a whole-document overwrite. Pass `null` as `data` to delete the state for that namespace. For non-trivial payloads prefer `updateCharacterState` — `setCharacterState` ships the entire document on every call. On success returns `{ok: true, state}` echoing the stored value; on failure returns `{ok: false, reason, hint}`.

| Parameter | Description |
|------|------|
| `avatar` | Character avatar filename |
| `namespace` | Storage namespace |
| `data` | Data to store (any serializable object); pass `null` to delete |

### updateCharacterState

```ts
updateCharacterState(
  avatar: string,
  namespace: string,
  updater: (currentState: object, meta: { attempt: number, avatar: string, namespace: string })
    => object | null | undefined | Promise<object | null | undefined>,
  options?: { maxOperations?: number, maxRetries?: number, asyncDiff?: boolean },
): Promise<
  | { ok: true, state: object | null, updated: boolean, created?: boolean }
  | { ok: false, reason: string, hint: string }
>
```

**Recommended read-modify-write approach.** The `updater` function receives the current state (`{}` when none exists) and returns the new state. The system computes the minimal incremental patch internally, so only the changed slice is transmitted. Returning `null` / `undefined` is treated as "no change". 409 conflicts (concurrent edit) are retried automatically; the retry budget is controlled by `options.maxRetries` (default 1). This function never throws; reducer exceptions are caught and surfaced as `reason: 'VALIDATION_ARGS'`.

```js
await context.updateCharacterState(character.avatar, 'my-plugin', (current = {}) => ({
  ...current,
  counter: (current.counter || 0) + 1,
  lastUpdated: Date.now(),
}));
```

### deleteCharacterState

```ts
deleteCharacterState(
  avatar: string,
  namespace: string,
): Promise<{ ok: true } | { ok: false, reason: string, hint: string }>
```

Removes the character state for the given namespace. Idempotent — succeeds when no state exists. Equivalent to `setCharacterState(avatar, namespace, null)` for callers that prefer an explicit delete verb. Returns `{ok: true}` on success; `{ok: false, reason, hint}` on failure.

### listCharacterStateNamespaces

```ts
listCharacterStateNamespaces(
  avatar: string,
): Promise<
  | { ok: true, namespaces: string[] }
  | { ok: false, namespaces: [], reason: string, hint: string }
>
```

Lists all persisted state namespaces stored on the specified character via `POST /api/characters/state/list`. Returns a sorted `namespaces` array on success, or `{ ok: false, namespaces: [], reason, hint }` on failure.

### Best Practices

- Use `updateCharacterState()` for read-modify-write instead of manually chaining `getCharacterState()` + `setCharacterState()` — the helper transmits only the diff and handles the 409 retry.
- Use `setCharacterState()` only for first-time seeding or when you genuinely want to replace the whole state.
- Keep payloads as JSON-serializable plain objects; arrays and primitives at the top level are not supported.
- Inspect `result.ok` and switch on `result.reason` — these APIs no longer throw on HTTP failures (see the behavior change above and [Error reasons](#error-reasons-2)).

### Error reasons

Every write returns `{ok: false, reason, hint}` on failure. Possible `reason` values:

| Reason | When it fires | Suggested handling |
|---|---|---|
| `VALIDATION_ARGS` | Bad arguments (empty avatar / namespace, non-function updater, reducer threw) | Fix caller — this is a programmer bug |
| `VALIDATION_TARGET` | No active chat (chat-state only; character-state writes do not require an active chat) | Skip the write silently, retry once the user opens one |
| `VALIDATION_COMMIT` | floor-state only: override violates monotonicity, malformed commit, floor out of range | Caller's `floor` argument is wrong, recompute and re-issue |
| `INSTANCE_DESTROYED` | floor-state instance was destroyed | Reload the chat or rebuild the instance |
| `CONFLICT` | HTTP 409 even after retry | Re-read current state and try again |
| `HTTP_ERROR` | Other non-2xx response | Inspect `hint` for the status code, user-visible toast acceptable |
| `TRANSPORT_ERROR` | fetch threw (network, CORS, abort) | Retry or surface network error to user |
| `REPLAY_BROKEN` | floor-state log replay failed and recovery also failed | Data unrecoverable, advise user to Reset and rebuild |
| `LOG_WRITE_FAILED` | floor-state private log write rejected | Same as the underlying chat-state failure embedded in `hint` |

The `hint` field is English, no longer than 120 characters, and contains actionable diagnostic info. It is not localized — surface a localized message to users by switching on `reason`, not by translating `hint`.

Example:

```js
const result = await context.updateCharacterState(character.avatar, 'my-ext', (cur) => ({ ...cur, x: 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('Save conflicted with another writer, please retry.'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('Server unreachable, changes not saved.'));
            break;
        case 'VALIDATION_ARGS':
            // Programmer bug — empty avatar/namespace or reducer threw.
            console.error('[my-ext] bad arguments:', result.hint);
            break;
        default:
            console.warn('[my-ext] save failed:', result.reason, result.hint);
    }
    return;
}
```

### Character State vs Chat State

| | Character State | Chat State |
|------|------|------|
| Scope | Bound to Character Card, shared across all chats | Bound to a single chat |
| Typical Use | Character-level plugin config, CardApp application state | Temporary in-chat data, conversation context |
| API | `getCharacterState` / `getCharacterStateBatch` / `setCharacterState` / `updateCharacterState` / `deleteCharacterState` | `getChatState` / `getChatStateBatch` / `updateChatState` / `deleteChatState` |
| Storage Location | Character state file (next to the card) | Chat metadata |

## Global State

Global state is per-user persistent storage scoped to the authenticated user account and stored outside `settings.json`. Unlike chat state or character state, global state is shared across all characters and chats for that user, making it suited for plugin configuration, cross-character catalogs, workbench layouts, and large structured documents.

All six client helpers are exposed consistently across Layer 1 (`public/scripts/extensions.js`), Layer 2 (`globalThis.lukerContext`), and Layer 3 (`Luker.getContext()`).

### Namespace Rules

Global state namespaces are case-preserving, trimmed non-empty strings. Validation happens at two boundaries:

- **Client-side validation (`reason: 'VALIDATION_ARGS'`):** Rejects non-string values, empty strings after `.trim()`, `/`, `\`, `..`, `\0`, leading `.`, and ASCII control characters (`\x00-\x1f`, `\x7f`).
- **Server-side validation (`HTTP 400` → client `reason: 'HTTP_ERROR'`):** Applies the same checks and additionally rejects `.json` / `.jsonl` suffixes and filename-unsafe characters such as `<`, `>`, `:`, `"`, `|`, `?`, or `*` via `assertSafeRepoNameShape`. Write routes (`/api/state/set` and `/api/state/patch`) also enforce a 128-byte UTF-8 length limit via `assertSafeRepoName`, while read and delete routes accept longer existing names.

### getGlobalState

```ts
getGlobalState(
  namespace: string,
): Promise<
  | { ok: true, state: object | null }
  | { ok: false, state: null, reason: string, hint: string }
>
```

Reads the per-user global state for the specified namespace through the browser HTTP resource cache (`GET /api/state/get`). On success returns `{ok: true, state}` where `state` is the stored object, or `null` if no state exists for that namespace. On failure returns `{ok: false, state: null, reason, hint}` — see [Error reasons](#error-reasons-3) below.

| Parameter | Description |
|------|------|
| `namespace` | Case-preserving storage namespace, typically the plugin identifier (e.g. `'my-extension'`) |

### getGlobalStateBatch

```ts
getGlobalStateBatch(
  namespaces: string[],
): Promise<
  | { ok: true, results: Map<string, { ok: true, state: object | null }> }
  | { ok: false, results: Map<string, never>, reason: string, hint: string }
>
```

Reads multiple global state namespaces in parallel through the cached `GET /api/state/get` resource path. Trimmed namespaces are deduplicated; an empty array resolves locally to `{ok: true, results: new Map()}` without issuing HTTP requests (whereas `POST /api/state/get-batch` requires a non-empty array). If any entry fails client-side validation, the call fails fast with `reason: 'VALIDATION_ARGS'`. On success returns `{ok: true, results}` where `results` is a `Map` keyed by namespace; each entry is `{ok: true, state}` and missing namespaces map to `{ok: true, state: null}`. On failure returns `{ok: false, results: <empty Map>, reason, hint}`.

### setGlobalState

```ts
setGlobalState(
  namespace: string,
  data: object,
): Promise<
  | { ok: true, state: object }
  | { ok: false, reason: string, hint: string }
>
```

Writes global state under the specified namespace as a whole-document overwrite via `POST /api/state/set` and invalidates cached reads for that namespace. `data` must be a JSON-serializable plain object (`null` is rejected by `/api/state/set`; use `deleteGlobalState()` to remove an entry). For non-trivial payloads prefer `updateGlobalState()` — `setGlobalState()` transmits the entire document on every call. On success returns `{ok: true, state}` echoing `data`; on failure returns `{ok: false, reason, hint}`.

| Parameter | Description |
|------|------|
| `namespace` | Storage namespace |
| `data` | Plain object to store |

### patchGlobalState

```ts
patchGlobalState(
  namespace: string,
  operations: RFC6902Operation[],
): Promise<
  | { ok: true, applied: number, created: boolean }
  | { ok: false, reason: string, hint: string }
>
```

Applies a non-empty array of RFC 6902 JSON Patch operations atomically via `POST /api/state/patch` and invalidates cached reads for that namespace. When no state exists yet, the server seeds from `{}` and returns `created: true`. Returns `{ok: true, applied, created}` on success, `{ok: false, reason: 'CONFLICT', hint}` on HTTP 409 (patch `test` failure or missing parent path), or `{ok: false, reason, hint}` on validation, HTTP, or transport errors. Most callers should use `updateGlobalState()` instead of constructing patch operations manually.

| Parameter | Description |
|------|------|
| `namespace` | Storage namespace |
| `operations` | Non-empty array of RFC 6902 patch operations |

### updateGlobalState

```ts
updateGlobalState(
  namespace: string,
  updater: (currentState: object, meta: { attempt: number, namespace: string })
    => object | null | undefined | Promise<object | null | undefined>,
  options?: { maxOperations?: number, maxRetries?: number, asyncDiff?: boolean },
): Promise<
  | { ok: true, state: object | null, updated: boolean, created?: boolean }
  | { ok: false, reason: string, hint: string }
>
```

**Recommended read-modify-write approach.** Invalidates cached reads, fetches the current state, and passes a deep clone (`{}` when none exists) to `updater`. The system computes the minimal RFC 6902 diff internally via `buildObjectPatchOperationsAsync()` (or synchronously when `options.asyncDiff === false`) and ships only the changed slice through `patchGlobalState()`. Returning `null` or `undefined` from `updater`, or returning an unchanged object, resolves with `{ok: true, state, updated: false}` without issuing a write. 409 conflicts are retried automatically up to `options.maxRetries` (default `1`). `options.maxOperations` defaults to `2000`. This function never throws; reducer exceptions and non-plain-object return values surface as `reason: 'VALIDATION_ARGS'`.

```js
await context.updateGlobalState('my-plugin', (current = {}) => ({
  ...current,
  counter: (current.counter || 0) + 1,
  lastUpdated: Date.now(),
}));
```

### deleteGlobalState

```ts
deleteGlobalState(
  namespace: string,
): Promise<{ ok: true } | { ok: false, reason: string, hint: string }>
```

Deletes the global state entry for the given namespace via `POST /api/state/delete` and invalidates cached reads. Idempotent — succeeds even when no state exists. Returns `{ok: true}` on success; `{ok: false, reason, hint}` on failure.

### listGlobalStateNamespaces

```ts
listGlobalStateNamespaces(): Promise<
  | { ok: true, namespaces: string[] }
  | { ok: false, namespaces: [], reason: string, hint: string }
>
```

Lists all persisted global state namespaces for the active user via `POST /api/state/list`. Returns a sorted `namespaces` array on success, or `{ ok: false, namespaces: [], reason, hint }` on failure.

### Best Practices

- Use `updateGlobalState()` for read-modify-write instead of manually chaining `getGlobalState()` + `setGlobalState()` or `patchGlobalState()`.
- Use `setGlobalState()` only for initial seeding or intentional whole-document replacement, and `deleteGlobalState()` to remove a namespace.
- Keep payloads as JSON-serializable plain objects; top-level arrays and primitives are not supported.
- Check `result.ok` and switch on `result.reason` instead of translating `hint`.

### Error reasons

Every call returns `{ok: false, reason, hint}` on failure. Possible `reason` values:

| Reason | When it fires | Suggested handling |
|---|---|---|
| `VALIDATION_ARGS` | Client-side namespace validation failed, empty `operations`, non-function `updater`, reducer threw, or reducer returned a non-plain-object value | Fix caller arguments or reducer |
| `CONFLICT` | HTTP 409 from `patchGlobalState()`, or `updateGlobalState()` exhausted `maxRetries` | Re-read current state and retry |
| `HTTP_ERROR` | Other non-2xx HTTP response, including HTTP 400 from server-side namespace or payload validation | Inspect `hint` for status details; surface an error notice to the user |
| `TRANSPORT_ERROR` | `fetch` threw (network error, CORS, abort) | Retry or surface network error to the user |

The `hint` field is English, no longer than 120 characters, and contains actionable diagnostic info. Switch on `reason` to render localized user messages rather than translating `hint`.

Example:

```js
const result = await context.updateGlobalState('my-ext', (cur) => ({ ...cur, x: 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('Save conflicted with another writer, please retry.'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('Server unreachable, changes not saved.'));
            break;
        case 'VALIDATION_ARGS':
            console.error('[my-ext] bad arguments:', result.hint);
            break;
        default:
            console.warn('[my-ext] save failed:', result.reason, result.hint);
    }
    return;
}
```

### HTTP Endpoints (`/api/state/*`)

Global state is persisted per user in the `globalStates` repository bucket (`states/` directory on the filesystem backend, `named_docs` table on SQLite / Postgres / MySQL). Server routes under `/api/state`:

| Method | Path | Request | Response |
|------|------|---------|----------|
| `GET` | `/api/state/get` | Query: `namespace`, `account` | `{ ok: true, data: object \| null }` with `ETag` and `Cache-Control: private, no-cache, max-age=1` (`304` on match; `400` / `403` / `500` `{ code, resource, detail }`) |
| `POST` | `/api/state/get` | Body: `{ namespace }` | `{ ok: true, data: object \| null }` |
| `POST` | `/api/state/get-batch` | Body: `{ namespaces: string[] }` | `{ ok: true, data: Record<string, object \| null> }` (non-empty array; deduplicated server-side) |
| `POST` | `/api/state/set` | Body: `{ namespace, data }` | `{ ok: true }` (`data` must be a plain object) |
| `POST` | `/api/state/patch` | Body: `{ namespace, operations }` or `{ namespace, operation }` | `{ ok: true, applied: number, created: boolean }` (`409` `{ error, code }` on patch conflict; `400` on invalid operations) |
| `POST` | `/api/state/delete` | Body: `{ namespace }` | `{ ok: true, deleted: boolean }` (idempotent) |
| `GET` / `POST` | `/api/state/list` | — | `{ ok: true, namespaces: string[] }` (sorted ascending) |

## Chat Lifecycle

### getCurrentChatId

```ts
getCurrentChatId(): string | undefined
```

Returns the current chat's filename (without `.jsonl`). Returns the group's `chat_id` for groups, or `characters[characterId].chat` for solo. `undefined` when no character or group is selected.

### reloadCurrentChat

```ts
reloadCurrentChat(): Promise<void>
```

Reloads the current chat from disk. Mutex-bound — concurrent calls serialize, so it's safe to call from multiple event handlers.

### renameChat

```ts
renameChat(oldFileName: string, newName: string): Promise<void>
```

Renames the chat file. `newName` should be passed without the `.jsonl` extension.

### openCharacterChat

```ts
openCharacterChat(fileName: string): Promise<void>
```

Switches to a different chat for the current character. Clears the current chat data first.

### closeCurrentChat

```ts
closeCurrentChat(): Promise<boolean>
```

Closes the active chat and returns the user to the character list. Returns `true` on success, `false` if a generation is in progress and the user declined to stop it.

### doNewChat

```ts
doNewChat(options?: { deleteCurrentChat?: boolean }): Promise<void>
```

Creates a fresh chat for the active character. With `deleteCurrentChat: true`, the previously active chat file is removed (use sparingly — destructive).

### getPastCharacterChats

```ts
getPastCharacterChats(characterId?: number): Promise<Array<{
    file_name: string,    // includes ".jsonl" — strip via path.parse(name).name if you want the chat id
    file_id: string,      // basename without ".jsonl"; this is the form openCharacterChat expects
    file_size: string,    // formatted size (e.g. "12.3 KB")
    mes: string,          // first message preview
    last_mes: number,     // last-modified timestamp (ms)
}>>
```

List all chats stored for a character. Defaults to the current character (`this_chid`) when `characterId` is omitted. The `file_id` field is the application-level chat identifier — pass it back into `openCharacterChat` / `deleteCharacterChat` / `renameChat` (those expect names without the `.jsonl` extension).

### deleteCharacterChat

```ts
deleteCharacterChat(characterId: string, fileName: string): Promise<void>
```

Permanently delete a past chat for the named character. `fileName` is the chat id (no extension); a trailing `.jsonl` is tolerated and stripped.

### openGroupChat

```ts
openGroupChat(groupId: string, chatId: string): Promise<void>
```

Switches to a specific chat within a group.

### context.chats

Unified namespace exposing solo and group chat lifecycle actions identically across `lukerContext` and `getContext()`:

```ts
context.chats: {
    rename(oldFileName: string, newName: string): Promise<void>,
    openCharacter(fileName: string): Promise<void>,
    openGroup(groupId: string, chatId: string, options?: { skipSwitchGuard?: boolean }): Promise<boolean>,
    close(): Promise<boolean>,
    createNew(options?: { deleteCurrentChat?: boolean }): Promise<void>,
    createNewGroup(groupId: string): Promise<void>,
    getPastCharacter(characterId?: number): Promise<ChatInfo[]>,
    getPastGroup(groupId: string): Promise<ChatInfo[]>,
    deleteCharacter(characterId: string, fileName: string, options?: object): Promise<void>,
    renameGroup(groupId: string, oldChatId: string, newChatId: string, updatedGroup?: object | null): Promise<void>,
    deleteGroup(groupId: string, chatId: string, options?: { jumpToNewChat?: boolean, mediaPrompt?: boolean, skipSwitchGuard?: boolean }): Promise<void>,
    deleteGroupByName(groupId: string, chatName: string, options?: { mediaPrompt?: boolean, skipSwitchGuard?: boolean }): Promise<void>,
    branch(mesId: number, options?: { swipeId?: number | null }): Promise<string | null>,
    convertSoloToGroup(): Promise<void>,
    merge(params: { isGroup: boolean, avatarUrl?: string, groupId?: string, segments: object[], targetName: string }): Promise<string>,
    split(params: { isGroup: boolean, avatarUrl?: string, groupId?: string, sourceFileName: string, splitPoints: number[], targetNames: string[] }): Promise<string[]>,
}
```

- `branch` creates a branch chat from `mesId` and opens it.
- `convertSoloToGroup` converts the active solo chat into a group chat.
- `merge` and `split` call the atomic `/api/chats/merge`, `/api/chats/group/merge`, `/api/chats/split`, and `/api/chats/group/split` endpoints and return the created chat names.

### saveChat

```ts
saveChat(): Promise<void>
```

Writes the current chat to disk if it's not already being saved. Waits up to a short window for any in-progress save to complete before triggering its own. Most plugins should not need to call this — the [Messages API](#messages-api) persists automatically.

### saveChatDebounced

```ts
saveChatDebounced(): void
```

Schedules a chat save after 1 second of inactivity. Repeated calls within the window collapse into a single save, so it's the preferred choice when persisting a burst of edits (e.g. one save per image as a batch of generated images is inserted into a message). Returns synchronously; the actual save runs in the background via [`saveChat`](#savechat).

### printMessages

```ts
printMessages(options?: { clear?: boolean }): Promise<void>
```

Re-renders the chat DOM from the in-memory `chat` array. Use after large chat mutations performed outside the Messages API.

### clearChat

```ts
clearChat(options?: { clearData?: boolean }): Promise<void>
```

Clears the rendered messages. With `clearData: true`, also empties the in-memory `chat` array and resets `extensionPrompts`.

### sendSystemMessage

```ts
sendSystemMessage(type: string, text?: string, extra?: object): void
```

Inserts a system message into the chat. `type` must be one of the system message types (`HELP`, `WELCOME`, `EMPTY`, `GENERIC`, `NARRATOR`, `COMMENT`, `SLASH_COMMANDS`, `FORMATTING`, `HOTKEYS`, `MACROS`, `WELCOME_PROMPT`, `ASSISTANT_NOTE`, `ASSISTANT_MESSAGE`).

```js
ctx.sendSystemMessage('GENERIC', 'Plugin loaded successfully.');
```

## Extension Prompts (Depth Injection)

Extension prompts let plugins inject text into the prompt at a specific position and depth. These are evaluated during prompt assembly and apply to every generation request.

### setExtensionPrompt

```ts
setExtensionPrompt(
    key: string,
    value: string,
    position: number,
    depth: number,
    scan?: boolean,
    role?: number,
    filter?: () => boolean | Promise<boolean>,
): void
```

| Parameter | Description |
|------|------|
| `key` | Unique identifier for this prompt slot. Re-using the key overwrites |
| `value` | The text to inject. Pass `''` to remove |
| `position` | `0` = after story string (BEFORE_PROMPT), `1` = in-chat at `depth` (IN_CHAT), `2` = after chat (IN_PROMPT) |
| `depth` | When `position === 1`, distance from the chat tail. `0` = after the last message |
| `scan` | When `true`, the prompt's text contributes to the World Info scan |
| `role` | Speaker role (`0` = system, `1` = user, `2` = assistant) |
| `filter` | Optional gate; when present and resolves falsy, the prompt is skipped |

```js
const ctx = Luker.getContext();

ctx.setExtensionPrompt(
    'my-plugin-context',
    'You have access to a calculator tool.',
    1,                  // IN_CHAT
    0,                  // depth: insert after the last message
    false,              // do not scan as WI source
    0,                  // SYSTEM role
);

// Remove the prompt
ctx.setExtensionPrompt('my-plugin-context', '');
```

### extensionPrompts

```ts
context.extensionPrompts: Record<string, ExtensionPrompt>
```

Read-only view of currently registered extension prompts. The map is reset to `{}` on every `clearChat` call.

## Swipe API

Plugins can drive swipe navigation programmatically and inspect swipe state.

```ts
context.swipe.left(event?, options?): Promise<void>
context.swipe.right(event?, options?): Promise<void>
context.swipe.to(event, direction, options?): Promise<void>
context.swipe.show(): void
context.swipe.hide(options?: { hideCounters?: boolean }): void
context.swipe.refresh(updateCounters?: boolean, fade?: boolean): void
context.swipe.isAllowed(): boolean
context.swipe.state(): SwipeState
```

| Method | Description |
|------|------|
| `left` / `right` | Swipe in the named direction (event arg is optional and only matters for UI integration) |
| `to` | General swipe; `direction` is `SWIPE_DIRECTION.LEFT` / `RIGHT`. Supports `forceMesId`, `forceSwipeId`, `forceDuration` overrides |
| `show` / `hide` | Toggle swipe button visibility |
| `refresh` | Recompute per-message swipe controls |
| `isAllowed` | Whether swipes are currently permitted (chat exists, not generating, not animating) |
| `state` | Current `SWIPE_STATE` (`NONE`, plus animating states) |

```js
const ctx = Luker.getContext();

if (ctx.swipe.isAllowed()) {
    await ctx.swipe.right();
}
```

## Message Media Helpers

Helpers for managing image/file attachments on messages. These operate on the `extra.media` and `extra.files` arrays of a message object.

### appendMediaToMessage

```ts
appendMediaToMessage(messageObj: ChatMessage, messageElement: JQuery, scrollBehavior?: string): void
```

Renders all media referenced in `messageObj.extra.media[]` and `messageObj.extra.files[]` into the given message element. Honors `media_display` and `inline_image` flags. Useful when re-rendering a message that has had media added.

### ensureMessageMediaIsArray

```ts
ensureMessageMediaIsArray(messageObj: ChatMessage): void
```

Migrates legacy single-item `extra.media` / `extra.image` properties to arrays in-place. Call before reading `extra.media` if you need to handle messages that may have been written by older code.

### getMediaDisplay

```ts
getMediaDisplay(messageObj: ChatMessage): string
```

Returns the active `MEDIA_DISPLAY` mode for the message (defaults to the global setting).

### getMediaIndex

```ts
getMediaIndex(messageObj: ChatMessage): number
```

Returns the currently selected media index, clamped to a valid `0..media.length-1` range. Returns `0` when the index is out of range.

### scrollChatToBottom

```ts
scrollChatToBottom(options?: { waitForFrame?: boolean }): void
```

Scrolls the chat to the bottom. No-op when the user has scrolled up and `auto_scroll_chat_to_bottom` is off. With `waitForFrame: true`, waits for `requestAnimationFrame` first to let layout settle.

### scrollOnMediaLoad

```ts
scrollOnMediaLoad(): Promise<void>
```

Awaits the load events of all chat `<img>`/`<video>`/`<audio>` elements (with a timeout) and re-anchors scroll position once they finalize layout. Call after appending media so the chat doesn't jump.
