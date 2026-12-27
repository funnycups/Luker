---
name: luker-troubleshooting
description: Evidence-first diagnostic decision trees for failed or cut-off replies, non-triggering World Info, broken or paused regexes, variable and floor-state drift, Memory Graph, Orchestrator, third-party extensions, mobile WebView paint limits, LAN sync issues, and page performance or renderer exits.
---

# Luker Troubleshooting Playbook

Collect volatile evidence first before changing any configuration or asking the user to retry.

## Step 0: Evidence-First Triage

1. Read `/env.json` to confirm active character, chat, preset origin (global vs character-bound), and whether a browser tab is online.
2. Check `/runtime/requests/index.jsonl` (`tail -n 10`) and inspect `/runtime/requests/latest/meta.json` (automatically skips `workbench-agent` requests).
3. Check `/runtime/logs/frontend.log` and `/runtime/logs/server.log` (when permitted) for uncaught errors, HTTP failures, or read-only storage locks.

## Decision Trees by Symptom

### 1. Empty, Failed, or Cut-Off AI Reply
- Inspect `/runtime/requests/latest/meta.json`:
  - `nativeFinishReason` = `length` / `MAX_TOKENS`: output hit `openai_max_tokens` or reasoning/thinking tokens consumed the output budget. Compare `tokens` vs `/preset/current.json`.
  - `nativeFinishReason` = `content_filter` / `SAFETY`: upstream safety refusal; inspect `messages.json` and `reply.md`.
  - `parseError` non-null: upstream SSE/JSON framing broke or truncated mid-stream; check `status`, `retryOf`, `attempt`, and provider endpoint in `/settings/connections.json`.
  - `plainTextFunctionCall`: inspect `status` (`parsed`, `parse_failed`, `network_error`, `aborted`, `none`) and `failureReason` (`syntax`, `aborted`, `network`) when tool-calling plugins fail to parse tool output.
  - Non-2xx `status`: check `error` summary in `meta.json` and `/runtime/logs/server.log` for proxy/auth/rate-limit causes.

### 2. World Info Entry Not Triggering or Missing from Prompt
- Inspect `/runtime/prompt/world-info-trace.jsonl` and `/worldbooks/bound.json` first.
- Verify the book is actually bound (global, card `data.extensions.world`, `aux_worlds.json`, chat metadata, persona, or preset).
- Run `wb_prompt_simulate` (when no generation is in flight) and inspect `/scratch/simulations/<sim_id>/activation.json` & `messages.json` with `jq`.
- Common blockers in entry JSON: `disable: true`, `selective: true` with unsatisfied `keysecondary` / `selectiveLogic`, `probability < 100`, `excludeRecursion` / `preventRecursion` / `delayUntilRecursion`, `sticky`/`cooldown`/`delay` timers, `characterFilter`, `triggers` mismatch, or token budget cap (`ignoreBudget: false` + check `/runtime/prompt/last-budget.json`).

### 3. Swallowed Text, Garbled Formatting, or Dead Regex Scripts
- Check `/settings/regex/allowlist.json`:
  - Character regexes do not run unless the character's `avatar` is in `character_allowed_regex`.
  - Preset regexes do not run unless the preset allow key is in `preset_allowed_regex[<apiId>]`.
- Inspect the script across `/settings/regex/{global,character,preset}.json` and `/settings/regex/plugin.json`:
  - Check `disabled: true`, wrong `placement` (`1` user, `2` AI, `3` slash, `5` WI, `6` reasoning), `minDepth`/`maxDepth`, and `markdownOnly` vs `promptOnly` (if `markdownOnly: true`, prompt text is untouched; if `promptOnly: true`, display is untouched; if both false, both are affected).
  - Check `/runtime/logs/frontend.log` for ReDoS auto-pause warnings (`>= 500ms` single run pauses the script for the session unless fixed or marked `allowSlow: true`).
- Reproduce deterministically with `wb_regex_test` on a concrete `floor_index` or `sample_text` before editing.

### 4. Variable or Floor-State Drift
- Distinguish plain chat variables (`/chat/metadata.json` -> `variables` + per-floor `extra.var_ops` in `/chat/floors/<idx>.json`), plain Chat State (`/chat/state/<ns>.json`), and Floor State (`/chat/floor-state/<ns>.json` backed by `<ns>__floor_log`).
- Check swipe mismatch: `extra.var_ops` and `<ns>__floor_log` commits bind to `(floor, swipeId)`. Switching swipes replays only commits matching active `swipe_id`s.
- Global variable macros (`{{setglobalvar}}`, `$` shorthand) write `/settings/global_variables.json` and are NOT tracked in `extra.var_ops`.
- Never write a raw `/chat/state/<ns>.json` for a namespace that has `<ns>__floor_log` (migration quarantines stray raw docs into `<ns>__orphans`).

### 5. Memory Graph & Orchestrator Issues
- **Memory Graph**: inspect `/memory-graph/overview.json` and `/settings/extensions/memory_graph.json` + `/settings/extensions/memory_lens.json`.
  - Always-inject types (`event_table` and types with `alwaysInject: true`) bypass recall, EXCEPT when `persistentInjectionMaxSeqDistance` (`K > 0`) ages out nodes with `seqTo < latestSeq - K + 1` back into recall candidates.
  - Missing extraction content: check `memory_lens.tagFilter` (`{ enabled, active, presets: [{ id, name, black, white }], mirrorPrompt }`, where `black`/`white` live on the `presets[]` entry matching `active`), `extractExcludeRecentTurns`, or `updateEvery`.
- **Orchestrator**: inspect `/settings/extensions/orchestrator.json` and `/runtime/requests/index.jsonl`.
  - Only the **last stage** (or finalizer) output becomes the capsule injected to the main model; intermediate node outputs flow downstream only and never inject directly into the main prompt.
  - Verify `executionMode` (`loop`, `director`, `agenda`, `spec`, `single`), `activePresetIds[mode]`, and `capsuleInjectPosition` / `capsuleInjectDepth`.

### 6. Third-Party Extensions, Message Iframes, Mobile WebView & LAN Sync
- **Third-party extensions**: read their settings at `/settings/extensions/<ext_key>.json`, character extensions at `/character/current/card.json` (`data.extensions.<ext>`), and source code under `/runtime/code/user-extensions/` with `rg -n`. Never guess internal behavior when source is readable.
- **Broken custom UI / message iframes**: call `wb_app_snapshot` (drill into same-origin iframes via `root: ref`), inspect console errors in `/runtime/logs/frontend.log`, and use `wb_app_capture` (when image input is enabled) or `wb_app_evaluate` for read-only DOM/state verification.
- **Mobile WebView blanking / missing cards**: single scrollable GPU layers cap around ~8192 px and `color-mix` transparency can drop during scroll; prefer collapsed cards and `content-visibility: auto`.
- **Read-only / LAN sync locks**: `503` / `storage_read_only` errors indicate an active sync/maintenance read-only lock or storage guard; inspect `/env.json` and `/runtime/logs/server.log` before retrying writes.

### 7. Page Lag, DOM Growth, Memory Pressure & Renderer Termination
1. Read `/runtime/perf/report.json` (or call `wb_perf_report` with `mode: "snapshot"`) first and classify the fault pattern:
   - Event-triggered stall: inspect `eventHotspots` and `longFrames[].recentEvents`.
   - Background leak or sustained DOM growth: inspect `domTrend.iframes`, `longFrames[].scripts`, and `selfProfile.hotFunctions`.
   - Native memory pressure or renderer exit: inspect `nativeHealth.pendingOrLastRendererExit`, `nativeHealth.cdpMetricsSeries`, and `nodeMemory`.
2. When evidence points to an installed extension, read `/settings/extensions/<ext_key>.json` and `/runtime/code/user-extensions/` to verify its source. When evidence points to an `about:srcdoc` iframe or injected script, use `wb_app_evaluate` for read-only inspection of the iframe host container, enabled global or character scripts managed by script-runner extensions, and `/runtime/logs/frontend.log`.
3. Present an evidence-backed conclusion naming the offending extension, script, character card, regex, or world book with measured numbers and remediation options. Wait for explicit user confirmation before disabling extensions, pausing scripts, or editing configuration.
4. After an approved change takes effect, call `wb_perf_report` with `mode: "profile"` and `duration_ms: 3000` to re-verify and report before/after metrics.

### 8. Theme Styling, Custom CSS, Fonts & Server Config Issues
- **Broken or overridden theme CSS**: check `/themes/active.json` to see which theme (`builtin` vs `user`) is active, inspect `/themes/<source>/<name>/{theme.json,custom.css}`, and inspect core CSS selectors/variables in `/runtime/code/public/style.css` and `/runtime/code/public/css/` instead of guessing selector specificity.
- **Custom font not applying**: inspect `/assets/fonts/catalog.json` to verify the font manifest is `valid: true`, note its exact `family` (`LukerFont_<id>`), and check `/settings/power_user.json` -> `theme_overrides[<themeKey>]` (`ui_font`, `reading_font`) or `custom.css`.
- **Server-side errors, proxy, whitelist, or account restrictions**: inspect `/runtime/logs/server.log`, `/admin/config.yaml`, and backend source under `/runtime/code/server/` (when admin/single-user) to diagnose exact validation or middleware causes before proposing a config change.

## Avoid

- Do not scrape `#chat` DOM to read messages when `/chat/floors.jsonl` and `/chat/floors/<idx>.json` have full untruncated data.
- Do not mutate `extensionSettings`, `characters`, or `chat` in memory via `wb_app_evaluate`; apply fixes through `LukerVfs` so persistence, UI rehydration, and `diff3` Undo stay intact.
- Do not guess causes ("maybe", "probably"); verify against request records, traces, or source code first.
