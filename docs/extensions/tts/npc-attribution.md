# TTS NPC Dialogue Attribution

::: tip What Dialogue Attribution Does
When a single reply contains quoted dialogue from multiple characters, a background AI pass identifies the speaker of each quote so every NPC is read aloud in an individual voice.
:::

::: quick
## Step 1: Confirm TTS and a Saved Connection Profile {#quick-prereq}

1. Confirm TTS is already working by completing [TTS Setup & Voice Mapping](/extensions/tts/).
2. Open **API Connections** in the top bar, confirm your desired chat completion API and model are connected, click the **Create** button in the **Connection Profile** toolbar, enter a name such as `Fast Model — Plugins`, and click **Save** (see [Saving Connection Profiles](/core/connections#saving-connection-profiles)).

## Step 2: Enable NPC Dialogue Attribution {#quick-enable}

1. Open **Extensions** → **Text-to-speech** (or **Workbench** → **Extensions** → **Text-to-speech**) and confirm **Enable text-to-speech** is on.
2. Expand **NPC dialogue attribution** and switch **NPC dialogue attribution** on.
3. In **Attribution API connection**, select the saved Connection Profile from Step 1 (or keep **Follow Background Helper API**).
4. Leave **Attribution completion preset** on **Default (Built-in plugin-only)** (switch to **Follow active main preset** or click **Derive from an existing preset** only when the model needs custom main-chat prompt rules).
5. Leave **Attribution retry count** at `2`.

![NPC dialogue attribution settings with connection profile and built-in plugin-only preset](/images/tts/04-tts-npc-attribution.png)

## Step 3: Assign Voices to NPCs {#quick-npc-voices}

1. Scroll up to **Voice map** and click **Manage voices**.
2. Type an NPC's name (for example `Elder Rowan`) into the top input box and click **Add**.
3. Pick a voice on the newly added NPC row and click **Done**.

![Voice map popup with an NPC row](/images/tts-npc-attribution/04-voice-map.png)

## Step 4: Sync `Alter Outgoing Prompt` Cleanup Regex Rules to Plugin Requests {#quick-regex-sync}

If your status-bar or thinking-tag cleanup regex leaves **Ephemerality** unchecked, it already rewrites the saved chat message permanently—leave **Plugin Requests** unchecked on that rule. Only when your cleanup rule checks **Alter Outgoing Prompt** (keeping saved chat messages intact while hiding tags from the main model) do you also enable **Plugin Requests** so attribution reads clean dialogue:

1. Open **Extensions** → **Regex**.
2. Click the edit icon on your **Alter Outgoing Prompt** cleanup script.
3. Under **Affects** check **AI Output**, under **Plugin Messages** check **Plugin Requests**, and confirm **Alter Outgoing Prompt** is checked under **Ephemerality** (leaving **Alter Chat Display** unchecked keeps visual status cards visible in chat).
4. Click **Save** (see [Regex Rule Scope](/extensions/regex/scope) for more combinations).

![Regex Editor scope and ephemerality checkboxes](/images/regex/03-regex-scope-options.png)

## Step 5: Verify Per-Line Playback {#quick-verify}

Send a roleplay message where a named NPC speaks a quoted line (for example `"Follow the lantern light."`). A small speaker icon appears at the end of each quote; click it to play that line in the NPC's assigned voice.

![Quote play buttons in a message](/images/tts-npc-attribution/03-inline-buttons-zoom.png)
:::

::: full
## Prerequisites and Enabling

Complete basic provider and voice configuration in [TTS Setup & Voice Mapping](/extensions/tts/) first. Dialogue attribution runs only while TTS is enabled.

1. Open **Extensions** → **Text-to-speech** and verify that a TTS provider is active.

   ![TTS settings panel](/images/tts-npc-attribution/01-settings.png)

2. Expand **NPC dialogue attribution** and enable **NPC dialogue attribution**.

   ![NPC dialogue attribution settings with connection profile and built-in plugin-only preset](/images/tts/04-tts-npc-attribution.png)

3. Configure the background AI pass:

   - **Attribution API connection** — Selects which saved connection profile runs the attribution pass, or uses **Follow Background Helper API**. Only profiles created in [Saving Connection Profiles](/core/connections#saving-connection-profiles) appear in this list.
   - **Attribution completion preset** — Defaults to **Default (Built-in plugin-only)**, or switches to **Follow active main preset** or a saved chat completion preset. Click **View built-in plugin-only** to inspect or copy an editable preset, or click **Derive from an existing preset** to open **Workbench → AI Assistant** with a derivation prompt based on **Built-in · plugin-only**.
   - **Attribution retry count** — Number of retries when the model returns an invalid tool payload. Default is `2`.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save a dedicated profile in [API Connections](/core/connections#saving-connection-profiles) to pick a fast, low-cost model for attribution independently of the main chat model.
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for reliable structured output; switch presets or derive one only when the target model requires custom prompt rules.
- **Regex Scope**: Regex rules without **Ephemerality** checked already rewrite the saved chat file permanently and require no **Plugin Requests** tick. When a cleanup rule checks **Alter Outgoing Prompt** to keep saved messages intact while stripping status bars or thinking blocks from outgoing prompts, also check **Plugin Requests** alongside **AI Output** in [Regex Rule Scope](/extensions/regex/scope) so attribution reads cleaned dialogue.

## Playing Individual Quoted Lines

Both English and CJK quotation styles are recognized as dialogue (`"…"`, `“…”`, `«…»`, `「…」`, `『…』`, `＂…＂`). Each quoted line renders with a speaker button at its end; clicking it plays that line in the attributed speaker's voice.

![Quote play buttons in a message](/images/tts-npc-attribution/03-inline-buttons-zoom.png)

- Clicking an inline quote button plays the raw quoted line directly. Global narration filters under **What gets narrated** apply to whole-message narration.
- Clicking a quote button on an older uncached message displays a loading spinner while the attribution pass runs on demand, then plays immediately. If attribution fails after retries, playback falls back to the message author's voice.
- Inline quote buttons are hidden on mobile screens to prevent accidental taps while scrolling.

## Assigning Voices to NPCs

Click **Manage voices** under **Voice map** to open the speaker popup. Every chat participant (the character card, group members, your persona) and every configured NPC is listed with its own voice dropdown; non-participant speakers display an NPC tag.

![Voice map popup with an NPC row](/images/tts-npc-attribution/04-voice-map.png)

NPCs enter the voice map in two ways:

1. **Automatic discovery**: When attribution identifies a new speaker in quoted dialogue, the name is added to the voice map inheriting `[Default Voice]`. Open **Manage voices** to assign a dedicated voice; assignments persist across chats for that TTS provider.
2. **Manual pre-registration**: Type an NPC name in the top input field of **Manage voices** and click **Add**. Pre-registered names are supplied to the attribution pass as known speaker candidates so lines are recognized and voiced from the first playback.

![Adding a speaker name in the voice map popup](/images/tts-npc-attribution/05-voice-map-add.png)

Remove custom NPC rows with the `✕` button at the end of the row. Click **Done** to save changes.

Whole-message narration uses the attributed voices once the background pass completes; subsequent playbacks of a message voice every quote with its assigned speaker.

When **Different voices for quotes and text inside asterisks** is enabled under **What gets narrated**, attributed NPCs receive the same `("Quotes")`, `(*Text inside asterisks*)`, and `(Other text)` slots. Assign the `("Quotes")` slot to control spoken dialogue independently.

## FAQ

**An NPC produces no audio on playback.** Check that the background attribution pass has completed and inspect the NPC's row in **Manage voices**. Newly discovered names inherit `[Default Voice]`, which defaults to `disabled`; assign a voice to the NPC row or to `[Default Voice]`.

**Inline quote buttons are missing on older messages.** Buttons attach when messages render or when switching chats while **NPC dialogue attribution** is enabled. Reload the page or switch to another chat and back.

**Which messages trigger an AI request?** Only character messages containing quoted dialogue trigger attribution. Messages without quotes are skipped, and results stay cached until the message text changes.

## Technical Details

<details>
<summary>Execution timing, caching, and quote extraction</summary>

### Execution Timing and Input

After a character reply completes, Luker sends a background tool-calling request instructing the model to assign a speaker to each quoted line. Input includes the message text, the preceding two messages, and the speaker roster built from chat participants plus all names already present in the active provider's voice map. Unlisted speakers can be named directly by the model.

Clicking an inline play button on an older uncached message triggers the same pass on demand.

### Caching and Invalidation

Attribution results are stored per message in the chat floor state, verified by a hash of the message text. Editing a message or switching swipes invalidates the entry so the next playback re-runs attribution. Message text and chat history remain unaltered.

Failed passes remain uncached; after configured retries are exhausted, playback falls back to the message author's voice and logs a warning to the browser console.

### Quote Extraction

Extraction shares the same delimiter rules as rendered quote highlighting: `"…"`, `“…”`, `«…»`, `「…」`, `『…』`, and `＂…＂`. Quotes inside fenced code blocks or inline code are excluded.

</details>

## Related Pages

- [TTS Setup & Voice Mapping](/extensions/tts/) — Enable TTS, select providers, and configure global voice mapping
- [API Connections](/core/connections#saving-connection-profiles) — Save API connection profiles for plugin requests
- [Regex Rule Scope](/extensions/regex/scope) — Apply cleanup regex scripts to **Plugin Requests**
:::
