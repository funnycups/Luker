<a name="readme-top"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-dark.png">
  <img alt="Luker — Next-Generation Roleplay Chat Platform" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-light.png">
</picture>

<div align="center">

**English** | [Deutsch](readme-de_de.md) | [简体中文](readme-zh_cn.md) | [繁體中文](readme-zh_tw.md) | [日本語](readme-ja_jp.md) | [Русский](readme-ru_ru.md) | [한국어](readme-ko_kr.md)

[![GitHub Stars](https://img.shields.io/github/stars/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/forks)
[![GitHub Issues](https://img.shields.io/github/issues/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/issues)
[![License](https://img.shields.io/github/license/funnycups/Luker.svg?style=flat)](../LICENSE)
[![Docs](https://img.shields.io/badge/docs-luker.cups.moe-orange?style=flat)](https://luker.cups.moe)
[![Android APK](https://img.shields.io/badge/download-Android%20APK-3ddc84?style=flat&logo=android&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![HarmonyOS HAP](https://img.shields.io/badge/build-HarmonyOS%20HAP-000000?style=flat)](https://luker.cups.moe/getting-started/clients/harmonyos)
[![iOS IPA](https://img.shields.io/badge/download-iOS%20IPA-000000?style=flat&logo=apple&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![Desktop app](https://img.shields.io/badge/download-Windows%2C%20macOS%20%26%20Linux-0078d4?style=flat)](https://luker.cups.moe/getting-started/clients/desktop)

</div>

---

Luker is a next-generation roleplay chat platform.

- **Graph-scale memory** — distills roleplay into a living knowledge graph with LLM and RAG recall that keeps long-running arcs coherent
- **Multi-agent scene direction** — from fixed pipelines to a lead-writer director team that scouts context, plans scenes, reviews drafts, and loads reusable Skills on demand
- **AI-native workbench & MCP** — built-in AI Assistant plus a standalone CLI and MCP server for external coding agents, editing assets and diagnosing live requests with line-level diffs and cross-reload Undo
- **Interactive CardApps & multimodal immersion** — embed playable apps inside character cards, paired with two-tier auto-illustration, a global Character Archive, and multi-voice TTS with NPC dialogue attribution
- **Native apps & flexible deployment** — standalone desktop and mobile apps with a bundled server, or self-host via npm, Docker, and Node.js; generations continue on the backend with LAN and encrypted S3 sync, with full SillyTavern compatibility

## What is Luker

Luker is a purpose-built environment for roleplay with large language models. It ships with the adaptive **Lens** theme, a unified **Workbench** (`Alt+W`) with the built-in **AI Assistant**, graph-based long-term memory, a multi-agent scene orchestrator with a reusable skill library and live Run Panel, **CardApp Studio**, an image studio with automatic scene illustration, LAN and encrypted S3 sync, and native desktop and mobile apps that run the full backend locally — all in one install, with no third-party extensions required.

Luker is built on [SillyTavern](https://github.com/SillyTavern/SillyTavern) and stays **100% data-compatible** with it. Character cards, world info, presets, and chats move both ways with zero migration cost.

## Highlights

### Workbench — configure, inspect, and manage in one window

Open **Workbench** (`Alt+W`, the top bar button, or the wand menu) to switch between **Easy** mode (one-click starter setups and health checks) and **Expert** mode (prompt token breakdowns, local diagnostic suggestions, centralized API and preset management, config snapshot backups, cross-reload Undo, and embedded workspaces for Memory Graph, Orchestration, and Image Generation).

<img alt="Workbench Overview showing prompt token breakdown, suggestions, and embedded workspaces" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/01-overview.png" width="720">

→ [Workbench documentation](https://luker.cups.moe/advanced/workbench/)

### AI Assistant — diagnose live runs and edit any asset by talking

Built into **Workbench** and reachable directly from the **AI** button on Character Card, World Info, Preset, and Run Panel toolbars, **AI Assistant** inspects recent raw requests, frontend and server logs, prompt dry-runs, and live UI state. In the same conversation, it edits character cards, world books, chat-completion presets, regex scripts, Memory Graph, Orchestration profiles, and Skills — rendering expandable line-level unified diffs with non-destructive cross-reload **Undo**.

![AI Assistant demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ai-assistant-demo.gif)

→ [AI Assistant documentation](https://luker.cups.moe/advanced/workbench/ai-assistant)

### CLI & MCP — connect external AI agents to your live server

Available as the lightweight standalone `@funnycups/luker-cli` package with no server dependencies (`npm i -g @funnycups/luker-cli` or `npx -y @funnycups/luker-cli`), `luker-cli` and its built-in stdio MCP server (`luker-cli mcp`) connect directly to a running Luker server, sharing the same server-side virtual filesystem, browser page bridge, and three-way transactional **Undo** as the built-in **AI Assistant**. External AI agent harnesses such as Claude Code, Codex, and OpenCode — as well as any MCP client — operate under your current account permissions to read and edit character cards, world books, presets, Memory Graph, and chat state, run sandboxed server-side searches and two-way file sync, and inspect request logs and performance metrics.

Local single-user servers handle the loopback CSRF handshake automatically; remote and multi-user deployments support standard RFC 8628 browser device authorization so `luker-cli auth login` and third-party clients obtain personal access tokens with independent lifecycles via one-click browser approval, alongside manual management in account settings, while server logs and backend performance diagnostics remain restricted to administrators. Install the built-in harness skill via `luker-cli skill install` or `npx skills add funnycups/Luker`, and run `luker-cli mcp print-config` for a ready-to-paste `mcpServers` snippet.

→ [CLI & MCP documentation](https://luker.cups.moe/advanced/workbench/cli-and-mcp)

### Memory Graph — your characters actually remember

A knowledge-graph long-term memory. Chat content distills into typed nodes (characters, locations, events, plotlines) with links between them. Before a reply, LLM or RAG recall walks the graph and injects the most relevant memories — so when the protagonist returns to an earlier place, characters and details from long ago are recalled accurately.

![Memory Graph demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/memory-graph-demo.gif)

→ [Memory Graph documentation](https://luker.cups.moe/advanced/memory-graph)

### Multi-Agent Orchestrator — from fixed pipelines to a lead-writer director team

A configurable team of agents runs first and hands off or drafts directly: scouts check lore and recent threads, planners shape the scene, and critics review voice and continuity. Live progress streams into the floating **Run Panel** and saves full runtime traces in **Workbench → Orchestration**. Choose from **Pipeline (Spec)**, **Single Assistant**, **Dispatch (Agenda)**, **Research Loop**, or **Director Team**.

![Orchestrator demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/orchestrator-demo.gif)

→ [Orchestrator documentation](https://luker.cups.moe/advanced/orchestrator/)

### Skills — reusable knowledge packs, loaded on demand

Reusable knowledge packs an agent reads on demand: writing rules, voice conventions, anti-cliché checklists. The format is compatible with Anthropic's Claude Skills. The orchestrator's default Director profile and Workbench AI Assistant ship with bundled skills, and skills can be distributed with a character card or a preset.

<img alt="Skill manager with installed and bundled skills" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/skills/manager-installed-tab.png" width="720">

→ [Skills documentation](https://luker.cups.moe/advanced/skills/)

### CardApp Studio — build interactive character cards

Edit everyday character cards and world books directly inside **Workbench → AI Assistant**, or open **CardApp Studio** to build interactive **CardApps** embedded inside character cards — complete with a CodeMirror 6 code editor, AI assistant panel, file tree, live preview, git commit history, and item-by-item diff approval.

![CardApp Studio demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/cardapp-studio-demo.gif)

→ [CardApp overview](https://luker.cups.moe/advanced/cardapp/) · [CardApp Studio](https://luker.cups.moe/advanced/cardapp/studio)

### Image Generation & Studio — conversational image creation and auto-illustration

Generate scene illustrations automatically during roleplay or iterate freely inside **Workbench → Image Studio** with reference images, multi-turn editing, and a shared global **Character Archive** that keeps character appearances consistent across scenes.

<img alt="Image Studio inside Workbench" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/image-generation/03-workbench-studio-gallery.png" width="720">

→ [Image Generation documentation](https://luker.cups.moe/extensions/image-generation)

### Lens Theme & Reading Typography — designed for long reading sessions

Luker ships with the built-in **Lens** theme in **Night**, **Mist**, **Ink**, **Paper**, and **Auto** palettes, paired with per-role reading typography controls, live preview, and a synced custom local and online font library.

<img alt="Lens theme and reading typography settings" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/themes/01-theme-picker.png" width="720">

→ [Themes documentation](https://luker.cups.moe/core/settings/themes)

### Native Android APK — the full platform on your phone

The Luker backend runs *inside* an Android app. Install the APK, open it, and you get the full server plus UI on a single device — no Termux, no manual Node install, no port forwarding. Backup ZIP import in the first-run screen makes migration painless.

![Android APK demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/android-apk-demo.gif)

→ [Android app guide](https://luker.cups.moe/getting-started/clients/android)

### Native HarmonyOS app — the full platform on your device

The Luker backend also runs inside a HarmonyOS app. Build the HAP from source with DevEco Studio, sign it with your own Huawei developer account, and install it — the full server and UI run on a single device, with no terminal tools and no manual Node install.

![HarmonyOS demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/harmonyos-demo.gif)

→ [HarmonyOS app guide](https://luker.cups.moe/getting-started/clients/harmonyos)

### Native iOS app — the full platform on your iPhone and iPad

The Luker backend also runs *inside* an iOS app. Install the unsigned IPA, sign it with your own Apple ID through AltStore or SideStore, and the full server and UI run on a single device — no terminal, no manual Node install, no port forwarding.

![iOS demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ios-demo.gif)

→ [iOS app guide](https://luker.cups.moe/getting-started/clients/ios)

### Native desktop app — Windows, macOS, and Linux

The Luker backend also runs *inside* a packaged desktop app. Download the installer or archive for your platform from Releases, open it, and run the full server and UI in a native window — no terminal, no Node install, no port forwarding.

![Desktop app demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/desktop-app-demo.gif)

→ [Desktop app guide](https://luker.cups.moe/getting-started/clients/desktop)

### Search Tools — characters can search the web

Give the writer LLM a live web-search tool (DuckDuckGo, SearXNG, Brave), or run a pre-request search agent that writes results into world info before the reply starts. Backed by real search engines, not just a training-data lookup.

→ [Search Tools documentation](https://luker.cups.moe/extensions/search-tools)

### LAN & S3 Sync

Pair two Luker instances on the same local network or sync through encrypted S3-compatible object storage. Chats, cards, world info, and settings stay in step across desktop and mobile devices.

→ [Sync overview](https://luker.cups.moe/operations/sync/) · [LAN Sync](https://luker.cups.moe/operations/sync/lan-sync) · [S3 Sync](https://luker.cups.moe/operations/sync/s3-sync)

### Chat merge & split

Split a long chat at any turn or merge chats while keeping branch history consistent. Useful when a scene branches off and you want to separate arcs without losing earlier turns.

<img alt="Chat merge & split" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/chat-merge-split/07-split-dialog-three-segments.png" width="720">

→ [Chat merge & split](https://luker.cups.moe/core/chat/merge-split)

### TTS NPC dialogue attribution

With TTS enabled, quoted lines in a reply can play with their own speaker's voice. A background pass works out who says which quote — NPCs it discovers appear in the voice map automatically, and names you add in advance are recognized from the first playback.

<img alt="Per-quote play buttons in a chat message" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/tts-npc-attribution/03-inline-buttons-zoom.png" width="678">

→ [TTS NPC dialogue attribution](https://luker.cups.moe/extensions/tts/npc-attribution)

### Change the model, keep your prompt setup

In SillyTavern, API connections and chat-completion presets move together, so switching to a different model drags your prompt configuration along with it. Luker decouples the two: swap the model without rebuilding your prompt setup, swap the preset without touching your API keys.

→ [Preset decoupling](https://luker.cups.moe/operations/architecture/preset-decoupling)

### Close the tab — the reply keeps writing

Generation runs on the backend, streamed to the UI over WebSocket. Reload the tab, close the laptop lid, lose Wi-Fi — the reply keeps writing on the server and reconnects to your UI the moment you're back. Nothing is lost, nothing has to restart.

→ [Backend storage & lifecycle](https://luker.cups.moe/operations/architecture/backend-storage)

---

A long tail of smaller conveniences rounds it out — grouping for presets and prompts, personas and presets carried by Character Cards, undo toasts, a trace of which World Info entries fired and why, a live Request Inspector, and model lists fetched live from each provider. All of them are documented on the [docs site](https://luker.cups.moe).

## Screenshots

<table>
  <tr>
    <td width="50%"><img alt="Workbench AI Assistant with inline diff and Undo" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/02-ai-assistant.png"></td>
    <td width="50%"><img alt="Memory Graph inspector" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/memory-graph/memory-graph-view.png"></td>
  </tr>
  <tr>
    <td width="50%"><img alt="Orchestrator runtime trace in Workbench" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/orchestrator/orch-runtime-trace.png"></td>
    <td width="50%"><img alt="CardApp Studio workspace" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/cardapp-studio/studio-overview.png"></td>
  </tr>
</table>

## Getting Started

- **Desktop (Node.js)** — `git clone https://github.com/funnycups/Luker.git && cd Luker && npm install && node server.js`. Requires Node.js 24 or newer. → [Quick Start](https://luker.cups.moe/getting-started/quick-start)
- **Desktop app** — grab the installer or archive for your platform from the [Releases](https://github.com/funnycups/Luker/releases) page and install. → [Desktop app guide](https://luker.cups.moe/getting-started/clients/desktop)
- **Android APK** — grab the latest signed APK from the [Releases](https://github.com/funnycups/Luker/releases) page and install. → [Android app guide](https://luker.cups.moe/getting-started/clients/android)
- **iOS IPA** — grab the unsigned IPA from the [Releases](https://github.com/funnycups/Luker/releases) page and sign it with AltStore or SideStore. → [iOS app guide](https://luker.cups.moe/getting-started/clients/ios)
- **HarmonyOS HAP** — build the unsigned HAP from source, sign it with your Huawei developer account, and install it. → [HarmonyOS app guide](https://luker.cups.moe/getting-started/clients/harmonyos)
- **Docker** — `docker compose up` using the compose file in the repository root. → [Quick Start](https://luker.cups.moe/getting-started/quick-start)

## From SillyTavern?

Luker is 100% data-compatible with SillyTavern in both directions. Copy your `data/` folder over and you're done — cards, world info, presets, chats, personas, settings. Global third-party extensions are stored outside `data/`, in `public/scripts/extensions/third-party/`, so copy them separately. If you decide to go back, copy it in the other direction; Luker-exclusive data (memory graphs, orchestrator configs) sits in separate state files that SillyTavern ignores. **Back up before you migrate anyway.**

→ [Migration guide](https://luker.cups.moe/getting-started/migration/from-sillytavern)

## Community & Feedback

- Bug reports and feature requests: [GitHub Issues](https://github.com/funnycups/Luker/issues)
- Read the docs before opening an issue: [luker.cups.moe](https://luker.cups.moe)

## Contributing

Pull requests welcome. See [CONTRIBUTING.md](../CONTRIBUTING.md) and please search existing issues before filing a new one.

## License and Credits

Licensed under **AGPL-3.0**. This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; see the [GNU Affero General Public License](../LICENSE) for details.

- Built on **SillyTavern** by Cohee, RossAscends, Wolfsblvt, and 300+ contributors: <https://github.com/SillyTavern/SillyTavern>
- [TavernAI](https://github.com/TavernAI/TavernAI-v1) 1.2.8 by Humi (MIT License)
- Portions of CncAnon's TavernAITurbo mod used with permission
- Visual Novel Mode inspired by [PepperTaco](https://github.com/peppertaco/Tavern/)
- Noto Sans font by Google (OFL license)
- Lexer/Parser by [Chevrotain](https://github.com/chevrotain/chevrotain) (Apache-2.0)
- Icon theme by [Font Awesome](https://fontawesome.com) (Icons CC BY 4.0, Fonts SIL OFL 1.1, Code MIT)
- Default character content by @OtisAlejandro (Seraphina) and @kallmeflocc
- Docker guide by [@mrguymiah](https://github.com/mrguymiah) and [@Bronya-Rand](https://github.com/Bronya-Rand)
- kokoro-js library by [@hexgrad](https://github.com/hexgrad) (Apache-2.0)

## Top Contributors

[![Contributors](https://contrib.rocks/image?repo=funnycups/Luker)](https://github.com/funnycups/Luker/graphs/contributors)
