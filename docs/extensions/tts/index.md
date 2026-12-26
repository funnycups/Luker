# TTS Setup & Voice Mapping

::: tip What Text-to-Speech Does
Text-to-speech reads character replies aloud using local engines, cloud voice APIs, or self-hosted servers, assigning distinct voices to each speaker through a voice map.
:::

::: quick
## Step 1: Open TTS Settings and Enable TTS {#quick-enable}

1. Open **Extensions** → **Text-to-speech** (or **Workbench** → **Extensions** → **Text-to-speech**).
2. Switch **Enable text-to-speech** on.

![TTS provider and common settings](/images/tts/01-tts-providers.png)

## Step 2: Pick a Provider (Choose Path A or Path B) {#quick-provider}

### Path A: Free Zero-Key Voice (Fastest Start) {#quick-path-free}

1. In **Select TTS Provider**, select **Kokoro** (runs a neural voice locally in your browser; first playback downloads the model automatically) or **System** (uses voices built into your operating system immediately).
2. Click **Reload** below the provider box to fetch the available voice list.

### Path B: Cloud Voice with OpenAI {#quick-path-cloud}

1. Save an OpenAI API key in **API Connections** (with API type set to **OpenAI**).
2. In **Extensions** → **Text-to-speech**, set **Select TTS Provider** to **OpenAI**.
3. Pick a model (for example `tts-1` or `gpt-4o-mini-tts`) and click **Reload** to validate credentials and load voices.

## Step 3: Assign a Voice in Voice Map {#quick-voicemap}

1. Under **Voice map**, click **Manage voices**.
2. On the `[Default Voice]` row (or the active character's row), change the dropdown from `disabled` to any loaded voice.
3. Click **Done** to save.

![TTS voice map management popup](/images/tts/02-tts-voice-map.png)

## Step 4: Filter Code Blocks or Narration (Optional) {#quick-filters}

1. Expand **What gets narrated**.
2. Turn on **Skip codeblocks** and **Skip tagged blocks** so markup tags are skipped during reading.
3. Turn on **Only narrate quotes** if you only want spoken dialogue inside quotation marks read aloud.

![TTS global narration filter toggles](/images/tts/03-tts-narration-filters.png)

## Step 5: Verify Playback {#quick-verify}

1. Leave **Auto Generation** on to read new character replies automatically.
2. To test immediately on an existing message, click **Message Actions** → **Narrate** on any character reply; audio playback starts with the voice selected in Step 3.
:::

::: full
## Enabling TTS and Choosing a Provider

Open **Extensions** → **Text-to-speech** and turn on **Enable text-to-speech**. When Workbench is enabled, the same settings panel is also mounted under **Workbench** → **Extensions** → **Text-to-speech**.

![TTS provider and common settings](/images/tts/01-tts-providers.png)

Select an engine from **Select TTS Provider**, fill in the required fields, and click **Reload** to save settings and load available voices. Click **Available voices** to inspect and preview every voice returned by the active provider.

### Built-in Providers

#### Free and Local Engines

| Provider | Requirement | Notes |
|---|---|---|
| **System** | Browser / OS built-in voices | Runs offline with zero setup; playback speed uses system voice settings. |
| **Kokoro** | Browser Web Worker | Runs the Kokoro-82M ONNX model locally via WASM or WebGPU after initial download. |
| **SpeechT5** | Local server Transformers | Synthesizes speech on the Luker host and supports uploading custom speaker embeddings. |
| **Edge** | Edge TTS server plugin | Uses Microsoft Edge neural voices through the Edge TTS server plugin. |
| **Google Translate** | Network access | Free endpoint requiring no API key. |
| **Pollinations** | Network access | Free endpoint requiring no API key. |

#### Cloud Voice APIs

| Provider | Credential Source | Notes |
|---|---|---|
| **OpenAI** | Saved OpenAI API key | Supports `tts-1`, `tts-1-hd`, and `gpt-4o-mini-tts`. |
| **Google Gemini TTS** | Saved Google AI Studio / Vertex AI key | Uses native Gemini speech generation models. |
| **ElevenLabs** | ElevenLabs API key | Supports studio voices, custom cloned voices, and multilingual models. |
| **MiniMax** | MiniMax API key | Supports international and mainland endpoints with voice cloning options. |
| **Fish Audio** | Fish Audio API key | Supports community and custom voice reference models. |
| **Volcengine** | Volcengine App ID & Access Token | Supports Volcengine speech synthesis models and custom voice IDs. |
| **Azure** | Azure Speech key & region | Supports Azure neural voice catalog and SSML styles. |
| **Novel** | Saved NovelAI API key | Synthesizes speech with NovelAI voice seeds. |
| **Electron Hub** | Electron Hub API key | Unified cloud TTS gateway. |
| **Chutes** | Chutes API key | Hosted TTS API service. |
| **OpenAI Compatible** | Custom endpoint & optional key | Connects to any `/v1/audio/speech` compatible cloud gateway or local proxy. |

#### Self-Hosted Engines

| Provider | Default Endpoint / Engine |
|---|---|
| **GPT-SoVITS-V2 (Unofficial)**, **GPT-SoVITS-Adapter**, **GSVI** | Local GPT-SoVITS inference servers |
| **CosyVoice (Unofficial)** | Local CosyVoice server |
| **AllTalk** | Local AllTalk TTS server |
| **XTTSv2** | Local XTTS v2 API server |
| **Chatterbox** | Local Chatterbox TTS server |
| **TTS WebUI** | Unified local TTS WebUI server |
| **SBVits2** | Local Style-Bert-VITS2 server |
| **VITS** | Local `vits-simple-api` server |
| **Silero** | Local Silero API server |
| **VoxSherpa** | Local VoxSherpa server |

### Common Playback Controls

| Control | Behavior |
|---|---|
| **Auto Generation** | Automatically narrates new incoming AI replies. |
| **Narrate user messages** | Includes user-sent messages in automatic narration. |
| **Audio Playback Speed** | Adjusts playback rate from `0` to `3.0` for non-System providers. |

## Voice Map Management

Click **Manage voices** under **Voice map** to open the speaker assignment popup. Voice maps are stored per TTS provider, allowing each provider to keep its own voice IDs.

![TTS voice map management popup](/images/tts/02-tts-voice-map.png)

- **`[Default Voice]`**: Fallback voice used for any speaker assigned to `[Default Voice]`. Out of the box, `[Default Voice]` is set to `disabled`; assign an active voice or pick voices per character to hear audio.
- **Chat participants**: The active character card, group chat members, and your user persona appear automatically.
- **Manual speaker rows**: Type a speaker name in the top input field and click **Add** to pre-register extra speakers before narration. Remove custom speaker rows with the `✕` button.
- Click **Done** to apply changes.

## TTS Processing Flow

```d2
direction: down

MSG: "Chat Reply" {
  style.fill: "#e1f5ff"
  style.font-size: 20
}

FILTER: "Narration Filters" {
  style.fill: "#fff3e0"
  style.font-size: 20
}

NPC: "NPC Attribution (Optional)" {
  style.fill: "#f3e5f5"
  style.font-size: 20
}

MAP: "Voice Map" {
  style.fill: "#e8f5e9"
  style.font-size: 20
}

PLAY: "TTS Provider → Audio Playback" {
  style.fill: "#fce4ec"
  style.font-size: 20
}

MSG -> FILTER
FILTER -> NPC: "Quoted lines"
FILTER -> MAP: "Author voice"
NPC -> MAP: "Speaker name"
MAP -> PLAY: "Voice ID + Text"
```

## Global Narration Filters

Expand **What gets narrated** to control which portions of a message reach the TTS engine:

![TTS global narration filter toggles](/images/tts/03-tts-narration-filters.png)

| Option | Behavior |
|---|---|
| **Narrate by paragraphs (when streaming)** | Streams finished paragraphs to TTS while generation is still in progress. Requires **Auto Generation**. |
| **Narrate by paragraphs (when not streaming)** | Splits completed replies into paragraphs and queues each paragraph sequentially. |
| **Only narrate quotes** | Extracts quoted dialogue (`"…"`, `“…”`, `「…」`, `『…』`, `«…»`) and skips surrounding narration. |
| **Ignore text, even quotes, inside asterisk** | Removes all `*asterisk*` segments before synthesis. |
| **Narrate only the translated text** | Reads the translated display text when a translation extension is active. |
| **Skip codeblocks** | Strips fenced code blocks wrapped in triple backticks or tildes. |
| **Skip tagged blocks** | Strips XML-like paired tag blocks such as `<tag>...</tag>`. |
| **Pass Asterisks to TTS Engine** | Preserves `*` markers in the text passed to downstream segmentation or providers. |
| **Different voices for quotes and text inside asterisks** | Expands each speaker in **Voice map** into three separate slots: `("Quotes")`, `(*Text inside asterisks*)`, and `(Other text)`. Enable **Pass Asterisks to TTS Engine** and keep **Only narrate quotes** and **Ignore text, even quotes, inside asterisk** off for full three-slot separation. |
| **Apply regex filter** | Strips matches of the custom **Regex Pattern** before sending text to TTS. |

## Multi-Speaker Dialogue in One Message

Standard voice mapping assigns one voice to the message author. When a single reply contains quoted lines spoken by multiple NPCs, enable [TTS NPC Dialogue Attribution](/extensions/tts/npc-attribution) so a background AI pass identifies each speaker and routes every quoted line to its own voice.

## Related Pages

- [TTS NPC Dialogue Attribution](/extensions/tts/npc-attribution) — Attribute quoted lines to distinct NPCs and play individual quotes
- [API Connections](/core/connections#saving-connection-profiles) — Save API connection profiles for background AI features
- [Regex Rule Scope](/extensions/regex/scope) — Strip status bars or custom markup before text enters chat or plugin pipelines
:::
