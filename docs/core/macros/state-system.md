# State System

::: tip What the State System Does
Stores isolated, namespace-scoped state attached to accounts, character cards, chats, or presets for CardApps and extensions, with automatic lifecycle tracking and optional per-floor rewind.
:::

::: quick

## Step 1: Pick the Matching State Scope {#quick-scopes}

| Scope | Attached To | Typical Use |
|---|---|---|
| **Global state** | User account | Cross-character extension preferences |
| **Character state** | Character card | Long-term summaries or cross-chat progress |
| **Chat state** | Single chat file | Per-conversation extension snapshot |
| **Floor state** | Chat floor + swipe | CardApp or plugin state that rewinds on delete/swipe |
| **Preset state** | Chat completion preset | Preset-bound configuration or runtime metadata |

## Step 2: Read and Write State From a CardApp or Extension {#quick-code}

Choose **Floor State** when state must roll back automatically on message deletion or swipe switches, or **Chat State** for a single per-chat snapshot.

### Branch-Safe Floor State (Recommended for CardApps) {#quick-floor-state}

```js
const ctx = Luker.getContext();
const floorState = await ctx.createFloorState({ namespace: 'eldoria-status' });

// Write using a reducer; each write tags the active floor and swipe automatically
const writeRes = await floorState.update((current) => ({
  ...current,
  affinity: (current?.affinity ?? 0) + 5,
}));

// Read the materialized state for the active branch
const readRes = await floorState.get();
const affinity = readRes.ok ? (readRes.state?.affinity ?? 0) : 0;
```

### Snapshot Chat State {#quick-chat-state}

```js
const ctx = Luker.getContext();

// Atomic read-modify-write with automatic conflict retry
await ctx.updateChatState('my-extension', (current = {}) => ({
  ...current,
  visits: (current.visits || 0) + 1,
}));

const { ok, state } = await ctx.getChatState('my-extension');
```

See [Extension API — Chat & State](/development/extension-api/chat-and-state) for character, preset, and global state calls.

## Step 3: Manage Lifecycle Through the UI {#quick-lifecycle}

Rename, back up, or delete characters, chats, and presets through the Luker interface rather than editing raw state files on disk so attached state moves, backs up, or deletes together with its owner.

## Verify {#quick-verify}

Reload the page and call `floorState.get()` or `ctx.getChatState(...)` to confirm persisted values return intact; for floor state, delete or swipe the latest message and confirm the state rolls back to the prior floor.

:::

::: full

Character cards, chats, and presets carry custom state for CardApps (affinity, quest progress, inventory) and extensions (per-chat data) in isolated storage separate from card definitions and chat transcripts.

State is isolated by namespace so each extension or CardApp reads and writes its own data. State initializes on first write, follows its owner across renames and deletions, and persists across server restarts.

```d2
direction: right

OBJ: "Character card, chat or preset" {
  MAIN: "The object's own data" {
    style.fill: "#e1f5ff"
  }
  NS1: "Namespace A\nstate of one extension"
  NS2: "Namespace B\nstate of one CardApp"
}

READ: "Each extension touches only its namespace"
LIFE: "Renaming or deleting the object\nmoves or removes the state with it"

OBJ -> READ
OBJ -> LIFE
```

## State Scopes

| Scope | Attached to | Typical Use |
|---|---|---|
| Global state | The user account | Cross-character extension settings or shared data |
| Character state | A character card | Memory summaries, game progress |
| Chat state | A chat | Generation acknowledgements, per-chat extension data |
| Preset state | A preset | Preset-level configuration or runtime data |

Luker manages the on-disk storage layout for state files automatically; leave state files unmanaged by hand to keep them aligned with the active storage format.

## Floor State

Plain chat state overwrites as a single snapshot. Floor state tags every write with its message floor and swipe index. When messages are deleted, edited, or swiped, Luker replays surviving commits so plugin and CardApp state matches the active branch.

## Related Pages

- [CardApp](/advanced/cardapp/) — in-card application system
- [Extension API](/development/extension-api/) — extension development interface
- [Floor state](/development/extension-api/chat-and-state#floor-state) — developer reference for chat state with automatic rewind
- [Incremental Sync](/operations/architecture/incremental-sync) — incremental saving for chat data

:::
