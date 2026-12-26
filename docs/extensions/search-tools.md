# Search Tools

::: tip What Search Tools Does
Search Tools connects web search, webpage extraction, and image search to your chats—either as callable tools for the main model or through an independent pre-request search agent that stores findings in World Info.
:::

::: quick
## Step 1: Open Search Tools and Keep Free DuckDuckGo {#quick-provider}

1. Open **Extensions** → **Search Tools**.
2. Keep **Search provider** on `DuckDuckGo (no login)` for zero-key web and image search out of the box (to use **Brave Search**, **Tavily**, **Exa**, **Serper**, **SerpApi**, **Z.AI**, **DeepSeek**, or **SearXNG**, select it and enter its API key or instance URL).

![Search Tools settings panel](/images/search-tools/search-tools-settings.png)

## Step 2: Enable Tool Mode or Pre-Request Agent Mode {#quick-modes}

### Option A: Tool Mode (Main Model Calls Search Directly) {#quick-tool-mode}

1. Turn on **Expose tools to main model**.
2. Ensure your active chat completion model supports tool calling (or enable **Plain-text Function Calling** in **API Connections**).

### Option B: Pre-Request Agent Mode (Dedicated Background Search Agent) {#quick-agent-mode}

1. First confirm a saved profile exists in **API Connections** → **Connection Profile** (click **Create**, name it e.g. `Gemini Flash — Background Plugins`, and click **Save**; see [Saving Connection Profiles](/core/connections#saving-connection-profiles)).
2. In **Extensions** → **Search Tools**, turn on **Run pre-request search agent**.
3. Select your saved profile in **Agent API preset** (leave empty to follow the main connection).
4. Leave **Agent preset** on **Default (Built-in plugin-only)** (switch to **Follow active main preset** or click **Derive from an existing preset** only when main-chat prompt rules are required).

## Step 3: Sync `Alter Outgoing Prompt` Cleanup Regex Rules to Plugin Requests {#quick-regex-sync}

When using **Run pre-request search agent**, cleanup rules without **Ephemerality** checked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules. Only when a cleanup rule checks **Alter Outgoing Prompt** (keeping saved chat messages intact while hiding tags from the main model) do you also enable **Plugin Requests**:

1. Open **Extensions** → **Regex**.
2. Click the edit button on your **Alter Outgoing Prompt** cleanup script.
3. Under **Affects** check **AI Output**, under **Plugin Messages** check **Plugin Requests**, and confirm **Alter Outgoing Prompt** is checked under **Ephemerality**.
4. Click **Save** (see [Regex Rule Scope](/extensions/regex/scope) for all combinations).

![Regex Editor scope and ephemerality checkboxes](/images/regex/03-regex-scope-options.png)

## Step 4: Verify Live Search {#quick-verify}

Ask a real-time lookup question in chat (for example `Look up today's weather in Kyoto`). In Tool Mode, the main model calls web search directly; in Pre-request Agent Mode, the floating **Run panel** opens and streams live search queries before writing findings into World Info and starting the reply.

![Pre-request search agent run in the run panel](/images/search-tools/run-panel.png)
:::

::: full
## Working Modes

```d2
direction: right

TOOL: "Tool mode" {
  T_USER: "User asks"
  T_LLM: "Creative LLM"
  T_DECIDE: "LLM decides:\nsearch needed?" {
    shape: diamond
  }
  T_TOOL: "Calls luker_web_search\n/ luker_web_visit" {
    style.fill: "#e1f5ff"
  }
  T_RESULT: "Result returned as tool-call output\ninjected into context"
  T_FINAL: "LLM produces final reply"

  T_USER -> T_LLM -> T_DECIDE
  T_DECIDE -> T_TOOL: "yes"
  T_TOOL -> T_RESULT
  T_RESULT -> T_LLM
  T_DECIDE -> T_FINAL: "no"
}

AGENT: "Pre-request agent mode" {
  A_USER: "User asks"
  A_AGENT: "Search agent\nindependent LLM preset"
  A_DECIDE: "Analyze conversation:\nsearch needed?" {
    shape: diamond
  }
  A_SEARCH: "Run search\nmulti-round if needed"
  A_WRITE: "Write results to World Info entries" {
    style.fill: "#fff3e0"
  }
  A_LLM: "Creative LLM"
  A_FINAL: "LLM produces final reply\nWorld Info entries injected as references"

  A_USER -> A_AGENT -> A_DECIDE
  A_DECIDE -> A_SEARCH: "yes"
  A_SEARCH -> A_WRITE -> A_LLM -> A_FINAL
  A_DECIDE -> A_LLM: "no"
}
```

### Tool Mode

Search capabilities register as callable tools for the creative LLM in the [Function Call Runtime](/operations/architecture/function-call-runtime), covering web search, page reading, image search, and webpage image extraction. When the AI needs external information or visual references, it issues a tool call and receives the results directly in context.

### Pre-request Agent Mode

Before the creative LLM generates a reply, an independent search Agent runs automatically, inspects the conversation, runs search queries as needed, and writes structured results into World Info entries:

- Enabled via **Run pre-request search agent**
- Uses its own prompt preset and API connection, separate from the creative model
- Runs a tool-call loop until it replies with plain text and no tool calls
- Reads back, updates, and deletes the entries it created to keep stored notes current
- Writes search results as World Info entries for the creative LLM to read during generation
- Streams live progress into the shared **Run panel** dock (opened automatically by default, or toggled in the dock menu with **Open automatically on run**)

![Pre-request search agent run in the run panel](/images/search-tools/run-panel.png)

::: tip Choosing Between Modes
**Tool Mode** suits chats where the main model decides on its own when to search—for example, when a user asks about recent news.

**Pre-request Agent Mode** searches automatically before generation while keeping search turns isolated from the main conversation.
:::

## Settings Panel

Search Tools configuration lives under **Extensions** → **Search Tools**:

![Search Tools settings panel](/images/search-tools/search-tools-settings.png)

The top toggles control the two modes (**Expose tools to main model** for Tool Mode, **Run pre-request search agent** for Pre-request Agent Mode); enable either independently or both together. Below them are engine selection, agent presets, and World Info entry injection parameters. Click **Show search run panel** to open the shared Run panel dock on demand.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save profiles in [API Connections](/core/connections#saving-connection-profiles) before selecting them in **Agent API preset**; leaving it empty follows the main connection.
- **Completion Preset**: **Agent preset** defaults to **Default (Built-in plugin-only)** for clean tool calling. Switch to **Follow active main preset** or click **Derive from an existing preset** only when specific prompt rules are required.
- **Regex Scope**: Regex rules without **Ephemerality** checked already rewrite saved chat messages permanently and require no **Plugin Requests** tick. When a cleanup rule checks **Alter Outgoing Prompt** to keep saved chat history intact while cleaning the main prompt, also check **Plugin Requests** alongside **AI Output** in [Regex Rule Scope](/extensions/regex/scope) so the pre-request search agent receives cleaned context.

## Supported Search Engines

| Search Engine | Description | Configuration Requirements |
|---------------|-------------|----------------------------|
| **DuckDuckGo** | Default search engine, no API key required | Works out of the box |
| **SearXNG** | Self-hosted meta search engine | Requires self-hosted instance URL |
| **Brave Search** | Search API provided by Brave | Requires API key |
| **Tavily** | LLM-oriented search API | Requires API key |
| **Exa** | Neural / semantic search API | Requires API key |
| **Serper** | Google results via serper.dev | Requires API key |
| **SerpApi** | Google results via SerpApi | Requires API key |
| **Z.AI** | Z.AI web search | Requires API key |
| **DeepSeek** | DeepSeek native web search | Requires DeepSeek API key |

Safe search is available for DuckDuckGo, SearXNG, Brave Search, Tavily, Exa, and SerpApi.

## Image Search and Webpage Image Extraction

DuckDuckGo, SearXNG, Brave Search, Tavily, Serper, and SerpApi support structured image search returning full-size image URLs, thumbnails, titles, source page URLs, and dimensions. Text-only engines such as Exa, Z.AI, and DeepSeek return an explicit unsupported error when image search is requested.

Webpage image extraction parses `og:image`, `twitter:image`, and content `<img>` candidates from a public URL while filtering tracking pixels and tiny icons.

## World Info Entry Management

In Pre-request Agent Mode, search results are created as World Info entries. Configure **Injection position**, **Injection depth**, **Injection role**, and **Injection order** directly in the Search Tools panel, and inspect or clear stored entries via **Manage stored search entries**.

## Use from Other Features

Search is also available to Image Generation character exploration, Workbench **AI Assistant** (via the built-in `web_search` custom tool), and CardApp Studio for looking up text and reference images online. The developer interface is documented in the [Extension API](/development/extension-api/).

## Result Reuse

Search Tools reuses the previous search Agent result when all of the following match:

1. The current chat matches the previous snapshot's chat
2. The last user message matches the previous snapshot
3. The current generation type supports reuse (such as regenerate or continue)

When results are reused, the Run panel marks the run as reused.

## Impact of Message Operations

The plugin keeps the shared lorebook aligned with stored search results as the chat changes:

- **Deleting a message** — search results for the deleted turn and every later turn are dropped
- **Swiping a message** — search results for the swiped turn are dropped
- **Editing a message** — stored results stay; editing the turn a search ran for triggers a fresh search on the next generation

## Configuration Reference

| Setting | Description |
|---------|-------------|
| **Expose tools to main model** | Enable Tool Mode so the model can call web search during conversation |
| **Run pre-request search agent** | Enable Pre-request Agent Mode for automatic search before generation |
| **Search provider** | Select the search engine |
| **Default max search results** | Number of results returned per search |
| **Default page excerpt max chars** | Maximum text length extracted when visiting web pages (`0` = full extract) |
| **Safe Search** | Safety filtering level for search results |
| **Agent API preset** | Saved API connection profile for the pre-request Agent (empty uses main connection) |
| **Agent preset** | Generation preset for the pre-request Agent; defaults to **Default (Built-in plugin-only)**, with options for **Follow active main preset** or a user preset. Below the dropdown, **View built-in plugin-only** opens the read-only viewer and **Derive from an existing preset** opens **Workbench → AI Assistant** with a preset derivation prompt referencing **Built-in · plugin-only** |

::: info Related Pages
- [API Connections](/core/connections#saving-connection-profiles) — Save connection profiles for the pre-request search agent
- [Regex Rule Scope](/extensions/regex/scope) — Sync status-bar and markup cleanup rules to **Plugin Requests**
- [Image Generation & AI Illustration](/extensions/image-generation) — Character visual exploration with image search
- [AI Assistant](/advanced/workbench/ai-assistant) — Web search and webpage reading inside AI Assistant
- [CardApp Studio](/advanced/cardapp/studio) — Web search inside Studio
- [Run Panel API](/development/extension-api/run-panel) — Shared Run Dock developer reference
:::
:::