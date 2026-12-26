# Backend Real-Time Storage

::: tip Server-First Persistence Against Crashes
Luker writes incoming edits and AI replies directly to disk on the server before acknowledging the frontend, closing the data-loss window caused by browser crashes, dropped tabs, or unstable networks.
:::

## Problem Background

When saving relies on frontend-triggered full-file uploads, unsaved changes remain vulnerable to:

- **Browser crashes** — unsaved edits disappear before a save request fires.
- **Network drops** — failed save requests lose in-flight modifications.
- **Generation interruptions** — disconnects mid-reply lose generated text.
- **Write races** — overlapping full saves overwrite earlier mutations.

## Real-Time Data Persistence

Every mutation reaching the backend through [Incremental Sync](/operations/architecture/incremental-sync) endpoints writes immediately to disk without delayed write-back caching. After each append, patch, or metadata update finishes, the backend updates the chat state file with a new integrity UUID and timestamp.

## Chat State File {#chat-state-file}

Each chat stores a companion state file in the same directory recording:

- **integrity** — the current integrity UUID used for [concurrent conflict detection](/operations/architecture/incremental-sync#integrity-hash-concurrent-conflict-detection).
- **updated_at** — timestamp of the latest write.

Separating sync metadata from the chat JSONL avoids rewriting the entire chat file solely to refresh an integrity value. Message records, sync metadata, and per-plugin namespace state live alongside each chat and move, back up, and restore together. When a migrated chat lacks a state file, Luker creates it automatically on the first write.

## Generation Acknowledge

In the Unified Generation Layer, the backend persists completed generation results on disk before confirming them in the response.

```d2
shape: sequence_diagram

FE: "Frontend"
BE: "Backend (unified generation layer)"
LLM: "Upstream LLM"
Disk: "Disk"

FE -> BE: "Initiate AI generation request"
BE -> LLM: "Forward request"
LLM -> BE: "Streaming response"
BE -> Disk: "Persist generation result in real-time"
Disk -> BE: "Write complete"
BE -> FE: "Return response + acknowledge"
FE -> FE: "Update local integrity state"

BE."Even if the frontend crashes after receiving ack, data is on disk"
```

Because persistence finishes prior to returning the response, a frontend crash immediately after receiving output leaves the reply safely on disk. The frontend updates its local integrity state upon receiving acknowledgment.

::: tip Comparison with Frontend-Triggered Saves
Moving persistence ahead of the backend response removes the window between receiving a reply in the browser and uploading a full chat save.
:::

## Serialized Chat Writes {#serialized-chat-writes}

To prevent overlapping client writes, the frontend serializes chat write tasks while the backend validates the integrity UUID on every mutation:

1. Frontend queues write tasks in arrival order.
2. Tasks execute sequentially against incremental endpoints.
3. After each committed write, the backend writes a new integrity UUID to the chat state file.
4. Any request carrying a stale integrity value receives `409 Conflict`.

## Collaboration with Incremental Sync

Backend real-time storage pairs with [Incremental Sync](/operations/architecture/incremental-sync):

- **Incremental Sync** narrows each transfer to changed lines and fields.
- **Backend Real-Time Storage** persists every received change immediately.
- **Chat State File** synchronizes frontend and backend baselines via the integrity UUID.

## Related Pages

- [Incremental Sync](/operations/architecture/incremental-sync)
- [Improvements Overview](/operations/architecture/overview)
