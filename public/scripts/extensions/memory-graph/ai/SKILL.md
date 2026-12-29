---
name: memory-graph
description: Memory Graph VFS mounts, memory_graph.json and memory_lens.json schemas (active tagFilter preset rule), persistentInjectionMaxSeqDistance horizon, node/edge shapes, and live getExtensionApi('memory-graph') usage.
---

# Memory Graph

Use this skill when inspecting, repairing, or configuring Memory Graph settings, tag filters, graph nodes/edges, persistent-vs-recall injection behavior, or live session queries.

## VFS Paths & Backing State

| Path | Mode | Purpose |
|---|---|---|
| `/memory-graph/overview.json` | RO | Active-chat node/edge counts by type, latest `seq`, persistent-vs-recall cutoff, `memory_graph__meta` summary |
| `/memory-graph/nodes/<node_id>.json` | RW | Single graph node; writes/deletes commit incremental revisions to `memory_graph__floor_log` preserving `nodeSeq` / `seqCounter` and trigger live store reload + vector sync |
| `/memory-graph/edges.json` | RW | Graph edges array; writes commit to `memory_graph__floor_log` |
| `/chats/by-character/<avatar>/<chat>/memory-graph/...` | RW | Headless per-chat Memory Graph mount (also under `/chats/by-group/<gid>/<chat>/memory-graph/...`) |
| `/settings/extensions/memory_graph.json` | RW | Core Memory Graph settings & `nodeTypeSchema` |
| `/settings/extensions/memory_lens.json` | RW | Tag filtering (`tagFilter`) shared across extraction and recall |

Underlying chat states: `memory_graph__floor_log` (Floor State commit log) and `memory_graph__meta` (plain Chat State holding metadata such as `lastRecallTrace`). Always edit graph nodes/edges via `/memory-graph/` (or `/chats/.../memory-graph/`) rather than hand-editing raw `memory_graph` state keys.

## Settings Schemas

### `memory_graph.json` (`extension_settings.memory_graph`)

- **Lifecycle**: `enabled`, `autoExtractionEnabled`, `autoCompressionEnabled`, `updateEvery` (default `2`), `extractBatchTurns` (`2`), `extractContextTurns` (`2`), `extractExcludeRecentTurns` (`0`), `extractMode` (`'oneshot' | 'crawl'`), `extractMaxContinuations` (`3`), `extractIncludeWorldInfo` (`true`), `managedByOrchestration`.
- **Recall & Injection**: `recallEnabled`, `recallMethod` (`'llm'` or RAG/hybrid), `recallInjectPosition` (`world_info_position`, default `4` `atDepth`), `recallInjectDepth` (`9999`), `recallInjectRole` (`0` `SYSTEM`), `recallMaxIterations` (`3`), `recallQueryMessages` (`2`), `recallIncludeWorldInfo` (`true`), `llmVisibleRecentMessages` (`5`; `0` disables hiding).
- **Embeddings & RAG**: `embeddingProfileId`, `rerankProfileId`, `vectorTopK` (`20`), `hybridMaxResults` (`15`), `ragDefaultPerTypeK` (`3`), `ragScoreThreshold` (`0`), `ragUseRerank`, `ragUseQueryRewrite`, `ragRewriteApiPresetName`, `ragRewriteLlmPresetName`.
- **Node Types (`nodeTypeSchema[]`)**: built-in types are `event` (`event_table`, `alwaysInject: true`, hierarchical compression), `character_sheet` (`character_table`, `latestOnly: true`), `location_state` (`location_table`, `latestOnly: true`), and `thread` (`thread_table`, `alwaysInject: true`, `latestOnly: true`).

### `memory_lens.json` (`extension_settings.memory_lens`) — Active `tagFilter` Preset Rule

`tagFilter` shape:

```json
{
  "enabled": true,
  "active": "default",
  "presets": [
    { "id": "default", "name": "Default", "black": "think, thinking", "white": "" }
  ],
  "mirrorPrompt": false
}
```

- Runtime reads `black` (comma-separated tags stripped before extraction/recall) and `white` (keep-only tags) **solely from the entry in `presets[]` whose `id` matches `active`**.
- Top-level `tagFilter.black` / `tagFilter.white` fields are ignored by runtime; always edit the active preset inside `presets[]`.
- `mirrorPrompt: true` mirrors main-prompt cleanup regexes into Memory Graph requests.

## Persistent Injection Horizon (`persistentInjectionMaxSeqDistance`)

- Types with `alwaysInject: true` in `nodeTypeSchema` and hardcoded `event_table` inject persistently and are excluded from the recall candidate pool.
- Default `persistentInjectionMaxSeqDistance` is `0` (unlimited horizon: all non-archived persistent nodes stay persistently injected).
- When `K = persistentInjectionMaxSeqDistance > 0`, older nodes with `seqTo < latestSeq - K + 1` drop out of persistent injection and automatically fall back into the recall candidate pool. Sync and recall compute the same cutoff (`computePersistentInjectionSeqCutoff`).

## Node & Edge Snapshot Shapes

- **Node**: `{ id, type, level ('semantic'), title, parentId, childrenIds[], fields: Record<string, string>, semanticDepth, semanticRollup, seqTo, archived }`.
- **Edge**: `{ from, to, type, seqTo? }`. Symmetric relations (`allied_with`, `hostile_to`, `family_of`, `partner_of`, `related`) canonicalize direction; other canonical relations include `involved_in`, `occurred_at`, `mentions`, `evidence`, `updates`, `advances`, `mentor_of`, `sworn_to`, `debt_owed_to`, `deceiving`.

## Live Browser API (`getExtensionApi('memory-graph')`)

Reserve `wb_app_evaluate` for live session queries, injection inspection, or imperative store/vector actions. Verified methods on `Luker.getContext().getExtensionApi('memory-graph')`:

- **Session & store**: `openSession(context)`, `reloadActiveStore()`, `syncVectorsForMutation({ upsertedNodeIds, deletedNodeIds })`
  - `openSession(context)` returns a frozen object with:
    - Read: `listVisibleCandidates(opts)`, `getEdgeSummary(id, opts)`, `getNodeBrief(id, opts)`, `expandFromSeeds(ids, opts)`, `getSchema()`, `keywordSearch({ query, types, k })`, `vectorSearch({ query, types, k })`, `findByName({ query, types })`, `compactionCandidates({ type, depth })`
    - Write (requires Memory Graph enabled): `createNode({ type, title, fields, links, ref })`, `editNode({ id, setFields, clearFields, title })`, `deleteNode({ id })`, `upsertLinks({ source, links })`, `deleteLinks({ source, target, relation, direction })`, `compactNodes({ type, childIds, summary })`, `applyExtractionBatch({ ops, maxSeq })`
- **Status & orchestration handoff**: `isEnabled()`, `isManagedByOrchestration()`, `setManagedByOrchestration(managed, { silent, ensureEnabled })`, `getAutoTaskState()`
- **Per-character overrides**: `getSchemaScopeInfo(context, settings)`, `getAdvancedScopeInfo(context, settings)`, `persistCharacterSchemaOverride(context, avatar, schema, options)`, `removeCharacterSchemaOverride(context, avatar, options)`, `persistCharacterAdvancedOverride(context, avatar, advancedSettings)`, `removeCharacterAdvancedOverride(context, avatar)`
- **Point lookups & injection state**: `getNodeById(context, id)`, `getNodesByIds(context, ids)`, `findEventBySeq(context, seq)`, `findEventBundleBySeq(context, seq)`, `getAssistantSeqForMessageIndex(context, messageIndex)`, `getCurrentInjection(context)`, `getLastRecallProjection(context)`
- **Subscriptions**: `onStoreCommit(cb)`, `offStoreCommit(cb)`, `onInjectionChanged(cb)`

Example (`wb_app_evaluate` body):

```js
const ctx = Luker.getContext();
const mg = ctx.getExtensionApi('memory-graph');
if (!mg) return { available: false };
const session = await mg.openSession(ctx);
return {
    autoTasks: mg.getAutoTaskState(),
    managedByOrchestration: mg.isManagedByOrchestration(),
    currentInjection: mg.getCurrentInjection(ctx),
    lastRecallProjection: await mg.getLastRecallProjection(ctx),
    candidateCount: session ? session.listVisibleCandidates().length : 0,
};
```
