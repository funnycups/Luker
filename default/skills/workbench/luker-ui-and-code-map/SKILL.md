---
name: luker-ui-and-code-map
description: Live DOM selector map for Luker top-bar drawers, panels, popups, static display:none lifecycle behavior, page-reload warnings, user-only native browser dialogs, and /runtime/code source directory layout.
---

# Luker UI & Code Map

Use this skill before calling `wb_app_snapshot`, `wb_app_interact`, `wb_app_capture`, `wb_app_evaluate`, or searching source code under `/runtime/code/`.

## Top-Bar Drawers & Core Panel DOM Map

All main drawers live inside `#top-settings-holder`.

| Feature | Drawer Wrapper | Toggle Icon / Header | Content Panel (`drawer-content`) |
|---|---|---|---|
| AI Response Configuration (Presets) | `#ai-config-button` | `#leftNavDrawerIcon` | `#left-nav-panel` (`#openai_api-presets`) |
| API Connections | `#sys-settings-button` | `#API-status-top` | `#rm_api_block` (`#main_api`) |
| AI Response Formatting | `#advanced-formatting-button` | `.drawer-icon` | `#AdvancedFormatting` |
| World Info (Lorebooks) | `#WI-SP-button` | `#WIDrawerIcon` | `#WorldInfo` (`#world_popup`) |
| User Settings | `#user-settings-button` | `.drawer-icon` | `#user-settings-block` |
| Backgrounds | `#backgrounds-button` | `#backgrounds-drawer-toggle` | `#Backgrounds` |
| Extensions | `#extensions-settings-button` | `.drawer-icon` | `#rm_extensions_block` (`#extensions_settings`, `#extensions_settings2`) |
| Persona Management | `#persona-management-button` | `.drawer-icon` | `#PersonaManagement` |
| Character Management | `#rightNavHolder` | `#rightNavDrawerIcon` | `#right-nav-panel` (`#rm_button_characters`, `#rm_button_create`, `#rm_button_group_chats`, `#character_popup`) |
| Workbench Entry | `#workbench_topbar_holder` | `#workbench_topbar_drawer` | Extension wand item `#luker_workbench_wand_item`; native AI triggers `#workbench_card_ai_btn`, `#workbench_world_ai_btn`, `#workbench_preset_ai_btn` |

Core chat & overlay containers:
- Chat viewport & composer: `#sheld`, `#chat`, `#form_sheld`, `#send_form`, `#send_textarea`
- Modals & floating layers: `#shadow_popup`, `#dialogue_popup`, `#completion_prompt_manager_popup`, `#movingDivs`

## DOM Lifecycle & Live Interaction Rules

- **Static `display:none` lifecycle**: Luker drawers, settings blocks, and many popups are static DOM nodes toggled with CSS classes (`closedDrawer` / `openDrawer`) or `display:none`, not unmounted. A DOM selector matching an element does NOT mean it is visible; check visibility in `wb_app_snapshot` or open the parent drawer before interacting.
- **Self-exclusion guard**: `wb_app_interact` excludes `[data-luker-ai-ignore-interact="true"]` (Workbench AI transcript) from accidental self-clicks unless explicitly targeted.
- **Same-origin iframes**: to inspect or operate custom message/extension UI inside an iframe, find the iframe `ref` via `wb_app_snapshot`, then pass `root: <ref>` to subsequent `wb_app_snapshot` / `wb_app_interact` / `wb_app_capture` calls. Cross-origin frames are gray-masked in captures and unreadable by DOM policy.
- **Page-reload actions — warn first**: switching storage engines, applying server restarts/updates, changing UI locale with reload, or toggling certain core boot flags triggers a full page reload that drops the active Page Bridge socket and in-flight turn. Always warn the user before triggering a reload action.
- **Native browser dialogs — user-only**: OS file pickers (`<input type="file">`), native `window.confirm` / `alert` / `prompt`, and browser download/permission prompts cannot be completed by `wb_app_interact`. Guide the user to complete those native dialogs directly.

## `/runtime/code/` Layout for Source Inspection

Use `rg -n "<symbol>" /runtime/code/scripts`, `/runtime/code/public`, `/runtime/code/server` (admin/single-user), or `/runtime/code/user-extensions` instead of guessing internals.

| Path | Contents |
|---|---|
| `/runtime/code/public/style.css` & `css/` | Global stylesheets, theme CSS variables, component styling, responsive breakpoints |
| `/runtime/code/public/locales/` & `index.html` | UI i18n translations (exact user-facing labels) and root DOM markup |
| `/runtime/code/public/script.js` & `init.js` | Main chat lifecycle, character list loading, global frontend bootstrap |
| `/runtime/code/scripts/power-user.js` & `font-library.js` | Theme application/overrides, `power_user` UI bindings, custom `@font-face` loader |
| `/runtime/code/scripts/world-info.js` & `world-info/` | World Info scanning, entry templates, binding dialogs |
| `/runtime/code/scripts/openai.js` & `PromptManager.js` | Chat completion assembly, `oai_settings`, `prompt_order`, `INJECTION_POSITION` |
| `/runtime/code/scripts/floor-state.js` & `floor-state/` | Floor State `<ns>__floor_log` commit & replay engine |
| `/runtime/code/scripts/variable-op-log/` | Local variable macro scanner, `extra.var_ops`, rebuilder |
| `/runtime/code/scripts/macros/` & `macros.js` | Chevrotain macro engine & legacy compatibility bridge |
| `/runtime/code/scripts/ai-bridge/` | Page Bridge WS client, cache rehydration, `app-use` handlers |
| `/runtime/code/scripts/extensions/workbench/` | Unified Workbench UI, Ask sessions, context compaction, post-replace |
| `/runtime/code/scripts/extensions/card-app/` | CardApp runtime container, context API, and `studio/` IDE |
| `/runtime/code/scripts/extensions/memory-graph/` | Memory Graph store, extraction, recall, vector sync, settings |
| `/runtime/code/scripts/extensions/orchestrator/` | Multi-agent orchestration runtimes (`loop`/`director`/`agenda`/`spec`/`single`) |
| `/runtime/code/scripts/extensions/regex/` | Regex engine, allowlists, ReDoS timing/auto-pause, sandbox worker |
| `/runtime/code/scripts/extensions/stable-diffusion/` | Image Generation sources, ComfyUI workflows, presets |
| `/runtime/code/scripts/extensions/connection-manager/` | Chat/Embed/Rerank connection profiles, retry, throttling |
| `/runtime/code/server/` (admin/single-user) | Node.js backend `src/` (`ai/`, `characters/`, `chats/`, `worldinfo/`, `themes/`, `fonts/`, `settings/`, `storage/`, `endpoints/`, `trash/`, `config.js`) |
| `/runtime/code/user-extensions/` | User-installed third-party extensions (read-only live inspection) |

## Avoid

- Do not use `wb_app_interact` to click through UI forms for data edits that have a `[RW]` VFS path; edit through `LukerVfs` for atomic persistence, live rehydration, and `diff3` Undo.
- Do not assume an extension lives under a guessed folder name; run `ls /runtime/code/scripts` and `ls /runtime/code/scripts/extensions` or `rg -n` by hook/event name first.
