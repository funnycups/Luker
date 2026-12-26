# Incremental Sync

::: tip How Incremental Sync Cuts Traffic and Conflicts
Luker transmits only appended messages, edited lines, and changed metadata fields—verified on every write with an integrity UUID—so long chats save quickly and concurrent tabs or devices avoid overwriting each other.
:::

## Problem Background

SillyTavern saves data via full-file transmission: editing a single character serializes the entire chat history and overwrites the file on the server. That model creates four bottlenecks:

- **Bandwidth waste** — a chat with hundreds of messages or heavy extension metadata can reach hundreds of megabytes per save.
- **Write conflicts** — concurrent edits across tabs or devices silently overwrite earlier changes.
- **Performance bottleneck** — serializing and transferring full histories adds CPU and network overhead.
- **Save latency** — full-file I/O delays persistence.

```d2
direction: right

LK: "Luker: incremental patch" {
  style.fill: "#e8f5e9"
  edit: "User edits one char"
  diff: "Diff changed fields"
  patch: "Send 1-2 KB patch"
  apply: "Patch by line index"
  edit -> diff -> patch -> apply
}

ST: "SillyTavern: full overwrite" {
  style.fill: "#fff3e0"
  edit: "User edits one char"
  full: "Serialize whole chat (hundreds of MB)"
  overwrite: "Overwrite full file"
  edit -> full -> overwrite
}
```

## Incremental Endpoints

Luker splits chat writes into targeted incremental endpoints:

### Append Messages (`append`)

Sending a user message or receiving a new AI reply appends only the new line to the end of the chat file in O(1) time, independent of chat length. The backend deduplicates against the final stored entry to guard against network retries.

### Patch Messages (`patch`)

Editing an existing message, switching swipes, or updating message metadata patches specific lines by message index. A single request supports batched message patches with idempotent duplicate detection.

### Update Metadata (`patch-metadata`)

Updating chat metadata such as title, tags, or chat settings applies a deep merge: only fields included in the request change while unmentioned extension metadata stays intact.

## Integrity Hash Concurrent Conflict Detection

After each write completes, the backend generates a new UUID, stores it in the [chat state file](/operations/architecture/backend-storage#chat-state-file), and returns it in the response. The frontend caches the UUID and sends it with the next write:

1. **Match** — the write commits and returns a fresh integrity UUID.
2. **Mismatch** — the server returns `409 Conflict`, signaling that another source modified the file since the last read.

```d2
shape: sequence_diagram

FE: "Frontend"
BE: "Backend"
State: "Chat state file"

First write: integrity matches: {
  FE -> BE: "PATCH (carries integrity=A)"
  BE -> State: "Read current integrity=A"
  BE -> BE: "Match → apply patch"
  BE -> State: "Write new integrity=B"
  BE -> FE: "200 OK + integrity=B"
}

Concurrent: another source already wrote: {
  FE -> BE: "PATCH (carries integrity=B)"
  BE -> State: "Read current integrity=C\n(modified by another tab)"
  BE -> BE: "Mismatch B ≠ C"
  BE -> FE: "409 Conflict"
  FE -> FE: "Re-fetch latest data"
  FE -> BE: "Retry based on latest state\n(carries integrity=C)"
}
```

::: warning Conflict Handling
Upon receiving `409 Conflict`, the frontend fetches the latest server state and retries against that baseline to preserve consistency under concurrent edits.
:::

::: info Design Reference
The metadata update endpoint follows the structured patch concepts of [RFC 6902](https://datatracker.ietf.org/doc/html/rfc6902) (JSON Patch), while message patching uses line indexes suited to append-friendly JSONL chat storage.
:::

## Incremental Patch Saving for Settings Data

User preferences, extension configurations, and preset parameters use the same incremental deep-merge path with integrity hash conflict detection. Changing a single sampling parameter sends only the modified field.

## Debounce Mechanism

Rapid consecutive modifications are coalesced over a short window before sending:

- Multiple rapid edits combine into a single patch request.
- Continuous message edits wait for a short pause before transmitting.
- Continuous slider adjustments in settings merge into one update.

Once transmitted, [Backend Real-Time Storage](/operations/architecture/backend-storage) persists the patch immediately on receipt.

## Collaboration with Backend Real-Time Storage

Incremental Sync pairs with [Backend Real-Time Storage](/operations/architecture/backend-storage) end to end:

1. Frontend detects local changes.
2. Debounce coalesces closely spaced edits.
3. Frontend sends an incremental patch carrying the cached integrity UUID.
4. Local chat write tasks execute sequentially via the [serialized chat write flow](/operations/architecture/backend-storage#serialized-chat-writes).
5. Backend verifies integrity, applies the patch, persists to disk, and updates the chat state file.
6. Backend returns the new integrity UUID for the next write.

::: tip Transfer Size Reduction
In a 500-message chat, editing one message transfers roughly 2–5 MB under full overwrite versus roughly 1–2 KB under incremental patching.
:::

## Related Pages

- [Backend Real-Time Storage](/operations/architecture/backend-storage)
- [Improvements Overview](/operations/architecture/overview)
