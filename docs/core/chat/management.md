# Chat Management

::: tip What Chat Management Does
Creates, switches, branches, edits, exports, and organizes independent conversation histories for each character or group, backed by real-time server storage and incremental sync.
:::

::: quick

## Step 1: Open Chat History to Switch, Create, or Import Chats {#quick-chats}

1. Click the chat options menu icon (lines icon) on the left of the message input bar.
2. Choose one of the two direct actions:
   - Click **Start new chat** to open a fresh chat from the character's opening message.
   - Click **Manage chat files** to open the **Chat History** popup for the active character or group:

![Chat History management popup with search, New Chat, Import Chat, Merge chats, and per-chat actions](/images/chat-management/01-chat-manage-popup.png)

3. Inside **Chat History**, click any row to load that conversation, click **New Chat** to start a new thread, click **Import Chat** to load a `.jsonl` or `.json` log, use row icons to rename, export, or delete (with an immediate undo toast), or click **Merge chats** ([Chat Merge and Split](/core/chat/merge-split)).

## Step 2: Use Everyday Message Controls {#quick-actions}

- **Edit any message**: click the pencil icon at the top-right of a user or AI message, edit the text, and click the checkmark to save.
- **Swipe between reply versions**: click the `<` / `>` arrows on the latest AI message (or swipe horizontally on mobile); clicking `>` past the last version generates a new alternative while keeping earlier versions.
- **Regenerate or Continue**: open the chat options menu beside the input bar and click **Regenerate** to replace the current reply or **Continue** to extend a cut-off reply.
- **Create a Branch or Checkpoint**: open the `...` menu on any earlier message and click **Create Branch** to fork an alternate storyline, or click **Save checkpoint** in the chat options menu and return later via **Back to parent chat**.

## Step 3: Verify {#quick-verify}

Reopen **Manage chat files** to confirm every chat and branch appears independently in the list, and refresh the browser tab to confirm all latest messages and swipes reload directly from the server.

:::

::: full

## Creating, Switching, and Managing Chat Files

Open the chat options menu beside the message input and select **Manage chat files** to view every saved conversation for the active character or group:

![Chat History management popup with search, New Chat, Import Chat, Merge chats, and per-chat actions](/images/chat-management/01-chat-manage-popup.png)

- **Start new chat** / **New Chat** — starts a fresh conversation from the character's first message while keeping previous chats separate.
- **Switch chats** — click any chat entry to load its independent history.
- **Rename & Export** — label conversations clearly or export complete histories as `.jsonl` files.
- **Import Chat** — import `.json` or `.jsonl` chat logs into the active character's list.
- **Delete with Undo** — deleting a chat shows an undo toast for immediate recovery.
- **Merge & Split** — combine multiple chats or cut one chat into segments. See [Chat Merge and Split](/core/chat/merge-split).

## Editing Messages, Swipes, and Regeneration

Every message exposes inline edit and deletion controls, alongside batch search, hide, delete, and insertion in **Current chat tools** (see [User Settings & Interface](/core/settings/user-settings)).

- **Edit messages** — modify any user or AI turn directly; trigger **Regenerate** manually when you want subsequent replies generated from the revised text.
- **Swipe** — cycles between all saved reply versions on the latest AI message with zero extra API calls. Swiping past the final version generates a new version while retaining earlier ones.
- **Regenerate** — replaces the active reply version with a fresh generation.
- **Continue** — appends to the latest AI message when a reply stops mid-sentence or hits a token limit.

## Branches, Checkpoints, and Group Chats

- **Create Branch** — forks a new conversation starting from any earlier message to explore an alternate storyline while keeping the original chat intact.
- **Save checkpoint** — snapshots the current point in the chat and provides a return entry via **Back to parent chat**.
- **Group Chats** — place multiple characters in one conversation via **Convert to group** or a new group entry; each character uses its own card fields, bound world info, and settings, with configurable speaking order and triggers.

## Chat Persona Lock

Lock any user persona to a specific conversation under **Persona Management → Connections → Chat** so switching back to that chat automatically restores the bound persona. See [Persona Management](/core/characters/personas).

## Incremental Sync and Real-Time Backend Storage

Luker persists chat updates on the server in real time using RFC 6902 incremental patches:

- **Delta-only saves** — sending a message, editing text, or toggling metadata transfers only the changed portion.
- **Immediate server persistence** — messages and edits write to disk as soon as they reach the backend.
- **Disconnection resilience** — during temporary Wi-Fi drops, tab reloads, or device sleep, in-progress generations continue on the backend and resynchronize automatically once the browser reconnects.

See [Incremental Sync](/operations/architecture/incremental-sync) and [Backend Real-Time Storage](/operations/architecture/backend-storage).

## Related Pages

- [Chat Merge and Split](/core/chat/merge-split)
- [AI Impersonation](/core/chat/impersonate)
- [Author's Note](/core/chat/authors-note)
- [Reasoning Formatting](/core/chat/reasoning-formatting)
- [Persona Management](/core/characters/personas)
- [Incremental Sync](/operations/architecture/incremental-sync)
- [Backend Real-Time Storage](/operations/architecture/backend-storage)

:::
