# tests/e2e/_lib

Shared fixtures and browser helpers for specs under `tests/e2e/`.

Server lifecycle and port allocation live in `tests/harness/server.js` and
`tests/harness/resources/`.

## Core Modules

- `page.js` — `awaitMainUI`, drawer toggles, chat send/edit/swipe/branch helpers,
  character/preset/theme selectors, and restart-then-reopen flows.
- `fixtures.js` — filesystem fixture builders for onboarding state, backend configs,
  connection profiles, characters, presets, world books, and Memory Graph schemas.
- `mockLLM.js` — programmable mock chat/embedding/rerank upstream server with request capture.
- `account-window.js` — helpers for driving the Account Window dialog (`dialog.dw-layer`).
- `code-editor.js` — helpers for reading and editing CodeMirror editors.
- `desktop.js` & `desktop-artifact.js` — Electron desktop launch and packaged artifact resolution.
- `sync.js`, `sync-s3.js`, `s3-container.js`, `s3-chat.js`, `s3-proxy.js` — LAN and S3 sync helpers.
- `ui-*.js` — domain-specific UI interaction helpers (`ui-character`, `ui-worldinfo`, `ui-preset`,
  `ui-orchestrator`, `ui-mg`, `ui-persona`, `ui-extensions`, `ui-cardapp`).
