# tests/e2e — Playwright End-to-End Suite

This directory holds real-browser end-to-end specs covering Luker's user-facing
workflows. It complements the shared-server browser suite under `tests/frontend/`.

## Layout

```
tests/e2e/
├── _lib/                       Shared fixtures and browser helpers
├── _smoke/                     Harness sanity smoke test
├── browser-storage-inspector/  Browser storage enumeration and deletion
├── character/                  Character import, CRUD, replace bindings, card-app skills
├── chat/                       Chat turns, streaming, edits, branching, merge/split
├── connection-proxy/           Network proxy routing for profiles, plugins, inspector
├── desktop/                    Electron desktop shell and packaged smoke tests
├── extensions/                 Chat extensions, media pipelines, search providers
├── generation-basic/           WebSocket delivery, reconnect, recovery, iframe/plugin proxy
├── generation-timeout/         Stream/non-stream request timeouts and retry
├── groups/                     Group chat lifecycle and rotation
├── image-generation/           Image generation presets, sizing, LoRAs, references
├── image-illustration/         Auto-illustration, actions, studio, character builder
├── iterstudio/                 Iter-studio closed loops
├── media-gc/                   Chat and character media deletion prompts
├── memorygraph/                Memory Graph extraction, recall, crawl, compression
├── orchestrator/               Director, Run Panel, skills routing, Orchestra Lens
├── personas/                   Persona CRUD/binding, settings persistence, i18n, OAuth
├── preset/                     Presets, card-bound presets, Prompt Manager interactions
├── regression/                 Targeted end-to-end regression locks
├── resource-read-cache/        Validated client resource caching and lazy hydration
├── select2-bulk-delete/        Multi-select bulk delete controls
├── server/                     Connection profiles, auth, uploads, backup, update center
├── storage/                    Storage mode migration and local backup recovery
├── storage-inspector/          Server storage inspector drilldown and admin views
├── sync/                       LAN pairing, conflicts, auto-triggers, S3 sync
├── themes/                     Built-in themes and palette persistence
├── toast/                      Notification deck, drag, persistent capsules, dialog interop
├── user-settings/              User Settings navigation, search, Custom CSS
├── varops/                     Variable operations inspector and rollback
├── workbench/                  Workbench workspace navigation and dialogs
└── worldinfo/                  World Info activation, bindings, CRUD, bulk edit
```

## Running

Run through the unified test harness from the repository root:

```sh
node tests/harness/run.js --profile e2e
```

Run a single directory or spec:

```sh
node tests/harness/run.js --profile e2e -- tests/e2e/chat/
node tests/harness/run.js --profile e2e -- tests/e2e/_smoke/sanity.e2e.js
```

Run desktop Electron specs:

```sh
node tests/harness/run.js --profile desktop
```

## Authoring conventions

1. Spawn an isolated Luker server per scenario via `startServer({ scope, batchKey, scenarioId })`
   from `tests/harness/server.js`.
2. Use `tests/e2e/_lib/mockLLM.js` for deterministic upstream completions; verify
   recorded payloads via `mock.requests`.
3. Group tests sharing a server inside `test.describe.serial` (or isolate per-test
   servers via the `resources` fixture) because `fullyParallel: true` is enabled.
4. Exercise real UI interactions and verify durable persistence across reloads or
   `server.restart()`.
5. Report failing tests directly instead of masking regressions with skips or expected-failure markers.
