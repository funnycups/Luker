# API Connections

::: tip What API Connections Do
Configure external or local LLM services for chat generation, and save named **Connection Profiles** so both main chat and background plugins can select them from dropdowns.
:::

::: quick

## Step 1: Obtain an API Key (or Start a Local Server) {#quick-prerequisites}

Prepare credentials from any supported provider before opening Luker:

- **OpenAI**: create a key at [platform.openai.com/api-keys](https://platform.openai.com/api-keys)
- **Anthropic (Claude)**: create a key at [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys)
- **Google Gemini**: create a key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey)
- **OpenRouter (multiple providers under one key)**: create a key at [openrouter.ai/keys](https://openrouter.ai/keys)
- **Custom OpenAI-compatible endpoint or local server (Ollama / llama.cpp)**: have the endpoint Base URL (for example `http://127.0.0.1:11434/v1`) and API key ready.

## Step 2: Connect Your Main Chat Model {#quick-connect}

1. Click **API Connections** (plug icon) in the top bar.
2. Set **API** to **Chat Completion** (standard for cloud APIs and OpenAI-compatible servers).
3. Select your provider under **Chat Completion Source** (for a generic OpenAI-format service or local server, select **Custom (OpenAI-compatible)**).
4. Paste your API key into the key field. Most official Chat Completion sources in Luker—including OpenAI, Claude, Google AI Studio, and OpenRouter—natively provide an **API Endpoint → Base URL** field when you need to point requests at a custom endpoint; leave it blank for the default official endpoint.
5. Click **Connect**, wait for the green connected status, and pick your target model from the model dropdown.

## Step 3: Save a Named Connection Profile {#quick-save-profile}

1. Scroll down to **Connection Profile → Chat** inside the **API Connections** drawer and click **Create a new connection profile**.

![Create a new connection profile inside API Connections](/images/connections/01-save-profile.png)

2. Enter a clear name (for example `Claude-Main` or `OpenRouter-Fast`) and confirm in the dialog.

![Naming and saving a new Connection Profile](/images/connections/01b-create-profile-dialog.png)

3. Confirm the new name is now selected in the **Connection Profile** dropdown.

## Step 4: Set Optional Global Auxiliary Defaults for Plugins {#quick-plugin-linkage}

Background plugins—including **Memory Graph**, **Orchestrator**, **AI Illustration**, **TTS NPC Dialogue Attribution**, **Search Tools**, and **Workbench**—can only pick from saved **Connection Profiles** in their model dropdowns:

![Plugin connection dropdown listing saved Connection Profiles](/images/connections/02-plugin-select-profile.png)

To share one fast profile across background features automatically:
1. Switch to **Connection Profile → Background auxiliary** in **API Connections**.
2. Select a saved profile for **Global auxiliary model** and choose `Default (Built-in plugin-only)` for **Global auxiliary feature preset**.

![Global auxiliary model and preset configuration](/images/connections/03-background-auxiliary.png)

## Step 5: Optional Reliability Settings for Unstable or Censored APIs {#quick-reliability}

If replies stop mid-sentence or fail with rate-limit errors, expand **Advanced** under **Connection Profile → Chat** and adjust these options, then click **Save current settings to this profile**:

- **Reply cut off by token limit or refusal filter**: check **Auto-continue when the response is truncated** and set **Max auto-continue attempts** (for example `3`).
- **Frequent `429` rate limits or `5xx` upstream errors**: set **Max request retries** (for example `3`) and **Retry status whitelist** to `429, 500-599`. Optionally set **Requests per minute (0 = unlimited)** and **Request timeout (seconds, 0 = disabled)** for slow endpoints.

## Step 6: Verify {#quick-verify}

1. Confirm **API Connections** displays the connected status and model name.
2. Confirm your saved profile name appears in the **Connection Profile** dropdown and inside plugin connection dropdowns.
3. Open a character chat and send a test message to confirm a reply streams back.

:::

::: full

## Supported API Types

### Chat Completion

| API Provider | Models |
|---|---|
| **OpenAI / OpenAI Responses** | GPT series models |
| **Claude** | Anthropic Claude series models |
| **Google AI Studio / Google Vertex AI** | Gemini series models |
| **OpenRouter** | Multi-provider routing endpoint |
| **Custom (OpenAI-compatible)** | Any service exposing the OpenAI Chat Completions format |

### Text Completion

| API Provider | Role |
|---|---|
| **KoboldAI / KoboldCpp** | Local open-source inference |
| **Ollama** | Local model management and inference |
| **llama.cpp / TabbyAPI** | Local inference backends |
| **Text Generation WebUI** | Local web inference backend |

Commercial cloud APIs use **Chat Completion**; local backends typically support both modes.

## Saving Connection Profiles {#saving-connection-profiles}

**Connection Profile** at the bottom of the **API Connections** drawer saves reusable snapshots of your API source, endpoint, credentials reference, model, and reliability options.

::: warning Plugins Only List Saved Connection Profiles
Background features—including **Memory Graph**, **Orchestrator**, **AI Illustration**, **TTS NPC Dialogue Attribution**, **Search Tools**, and **Workbench**—select models exclusively from saved **Connection Profiles**. An unsaved active connection is unavailable in plugin dropdowns until you save it as a profile.
:::

```d2
direction: right

PROFILES: "Saved Connection Profiles" {
  CHAT: "Chat Profile" {
    style.fill: "#e0f2f1"
    style.stroke: "#00695c"
    style.bold: true
    style.font-size: 18
  }
  AUX: "Background Auxiliary" {
    style.fill: "#e0f2f1"
    style.stroke: "#00695c"
    style.bold: true
    style.font-size: 18
  }
  VEC: "Embedding / Rerank" {
    style.fill: "#fff8e1"
    style.stroke: "#f57f17"
    style.bold: true
    style.font-size: 18
  }
}

MAIN: "Main Chat" {
  style.bold: true
  style.font-size: 18
}

PLUGINS: "Plugin Dropdowns" {
  grid-columns: 2
  MG: "Memory Graph" { style.font-size: 16 }
  ORCH: "Orchestrator" { style.font-size: 16 }
  IMG: "AI Illustration" { style.font-size: 16 }
  TTS: "TTS Attribution" { style.font-size: 16 }
  SEARCH: "Search Tools" { style.font-size: 16 }
  WB: "Workbench" { style.font-size: 16 }
}

PROFILES.CHAT -> MAIN
PROFILES.CHAT -> PLUGINS
PROFILES.AUX -> PLUGINS
PROFILES.VEC -> PLUGINS
```

### Saving and Managing Chat Profiles

Open **API Connections → Connection Profile → Chat**:

1. Configure your API type, source, key, Base URL, and model above.
2. Click **Create a new connection profile** to save the current connection under a name such as `Claude Sonnet — Main RP` or `Gemini Flash — Auxiliary`.
3. Use the toolbar actions alongside the profile dropdown as needed:
   - **View connection profile details** — inspect saved fields on the selected profile.
   - **Save current settings to this profile** — overwrite the selected profile with current fields.
   - **Rename connection profile** — change the display name.
   - **Restore saved settings from this profile** — discard unsaved form edits and reload the saved snapshot.
   - **Delete a connection profile** — remove the selected profile.

![Saving a Connection Profile in API Connections](/images/connections/01-save-profile.png)

![Creating a Connection Profile dialog with API, model, secret summary, and profile name](/images/connections/01b-create-profile-dialog.png)

Once saved, the profile becomes selectable across plugin connection dropdowns:

![Selecting a saved Connection Profile in a plugin dropdown](/images/connections/02-plugin-select-profile.png)

### Profile Tabs

**Connection Profile** contains four tabs:

- **Chat** — saves active Chat Completion and Text Completion profiles used for main chat and plugin LLM calls.
- **Embedding** — saves embedding model profiles used by Vector Storage and Memory Graph RAG recall.
- **Rerank** — saves reranker profiles used to re-score retrieval candidates after vector search.
- **Background auxiliary** — sets a **Global auxiliary model** and **Global auxiliary feature preset** inherited by Memory Graph, Orchestrator, Search Tools, TTS attribution, Image Generation, and Workbench whenever an individual plugin leaves its own model or preset empty.

![Background auxiliary tab setting the global auxiliary model and feature preset](/images/connections/03-background-auxiliary.png)

## API Keys and Endpoint Configuration

### Obtaining API Keys

- **OpenAI**: [platform.openai.com](https://platform.openai.com)
- **Anthropic**: [console.anthropic.com](https://console.anthropic.com)
- **Google AI Studio**: [aistudio.google.com](https://aistudio.google.com)
- **OpenRouter**: [openrouter.ai](https://openrouter.ai)

API keys are stored on the Luker server and managed via **Manage API keys**.

### Base URL and Network Proxy

- **API Endpoint → Base URL** — natively supported across most official Chat Completion sources (including OpenAI, Claude, Google AI Studio, and OpenRouter) as well as **Custom (OpenAI-compatible)**. Leave empty to use the official provider URL, or enter a custom compatible endpoint URL to send requests there with the configured key.
- **Connection Profile → Advanced → Network Proxy** — routes chat completion requests and model list fetches for that profile through the specified proxy URL (such as `http://127.0.0.1:7890`). Leave empty to use the server's global proxy.

### Profile Advanced Options

Under **Connection Profile → Chat → Advanced**, each profile stores per-profile execution and reliability controls (remember to click **Save current settings to this profile** after editing):

- **Output cut off by censorship or token limits** — check **Auto-continue when the response is truncated** and set **Max auto-continue attempts** (for example `3`) so Luker resumes generation automatically when a reply stops mid-sentence.
- **Unstable APIs, `429` rate limits, or `5xx` errors** — set **Max request retries** (for example `3`) and **Retry status whitelist** (for example `429, 500-599`; leave blank to retry `429` and all `5xx`). Pair with **Requests per minute (0 = unlimited)** to stay under provider rate caps and **Request timeout (seconds, 0 = disabled)** to abort hung connections.
- **Plain-text Function Calling**, **Retry malformed plain-text tool calls**, and **Plain-text retry attempts** — enables text-protocol tool calling for models lacking native tool calls. See [Function Call Runtime](/operations/architecture/function-call-runtime).

## Dynamic Model Lists and Custom Models

Luker fetches available models dynamically from supported providers—including OpenAI, Claude, Vertex AI, and OpenAI-compatible services—so newly released models appear without manual updates.

To add model IDs that a provider's list omits, expand **Custom Models** in the Chat Completion panel, enter one model ID per line, and click **Apply Custom Models**. Custom model entries are saved per connection profile.

## Prompt Caching

### Claude Prompt Caching

Available on Claude, OpenRouter, Electron Hub, and NanoGPT profiles under **Connection Profile → Advanced → Claude Prompt Caching**:

- **Cache system prompt** — marks the system prompt for caching.
- **Use 1h cache TTL (instead of 5m)** — requests extended cache lifetime where supported.
- **Cache message history at depth (-1 to disable)** — places a cache breakpoint at the specified history depth.

### OpenRouter Gemini Prompt Caching

Under **Connection Profile → Advanced → OpenRouter Gemini Prompt Caching**, enable **Cache stable chat history** to explicitly cache a prefix containing the system prompt, summaries, and older conversation turns on OpenRouter Gemini models that support explicit caching.

**Keep recent turns uncached** defaults to `2` completed turns, excluding the current user input. Increase this value when regex rules or extensions rewrite older messages by depth. Consecutive user messages count as one turn, and tool results stay within the same turn.

Luker anchors one breakpoint at a fixed history boundary across requests and verifies the prefix before reuse. After five minutes, or when edits, swipes, summary updates, context trimming, system prompt changes, or tool changes alter the prefix, Luker selects a fresh boundary. **Cache system prompt** remains available for short chats; when history caching is active, Luker emits the single history breakpoint while honoring explicit markers supplied by extensions.

Settings save with the connection profile and can be read or updated via `/gemini-enable-history-cache` and `/gemini-cache-keep-recent-turns`, or configured as server defaults in **Admin Panel → Server → Config → AI Providers → Gemini** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)) or `config.yaml` (`gemini.enableHistoryCache` and `gemini.cacheKeepRecentTurns`).

To verify cache markers, inspect the outbound payload in [Request Inspector](/operations/diagnostics/request-inspector) for `cache_control: { "type": "ephemeral" }` on the last text block of the anchored history message, and review OpenRouter's `usage.prompt_tokens_details.cached_tokens` across turns. Explicit cache writes and storage incur provider charges; see [OpenRouter Gemini prompt caching documentation](https://openrouter.ai/docs/guides/best-practices/prompt-caching#google-gemini).

## Relationship with Preset Decoupling

Connection profiles and chat completion presets are decoupled:

- **Connection Profiles** store API type, endpoint, credentials, model, proxy, and caching rules.
- **Chat Completion Presets** store prompts and sampling parameters.

Switching a connection profile keeps your active prompt preset intact, and switching a prompt preset keeps your active connection intact. See [Preset System](/core/presets/) and [Preset Decoupling](/operations/architecture/preset-decoupling).

## Slash Commands

| Command | Description |
|---|---|
| `/profile [name]` | Switch to the specified connection profile, or show the active profile name |
| `/profile-list` | List all saved chat connection profiles |
| `/profile-create <name>` | Save current connection settings as a new profile |
| `/profile-update` | Update the active profile with current connection settings |

## Related Pages

- [Preset System](/core/presets/)
- [Preset Decoupling](/operations/architecture/preset-decoupling)
- [Request Inspector](/operations/diagnostics/request-inspector)
- [Function Call Runtime](/operations/architecture/function-call-runtime)

:::
