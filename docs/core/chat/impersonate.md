# Impersonate

::: tip What Impersonate Does
Impersonate drafts the next chat reply from the user character's perspective using the current chat transcript, active World Info, and persistent Memory Graph context, returning either a single reply or multiple selectable drafts.
:::

::: quick

## Step 1: Save an API Connection Profile (If Using a Dedicated Model) {#quick-profile}

1. Click **API Connections** in the top bar, connect your Chat Completion provider and model, scroll to **Connection Profile → Chat**, click **Create a new connection profile**, enter a name such as `Auxiliary Draft`, and save.
2. Only saved profiles appear in plugin model dropdowns; see [Saving Connection Profiles](/core/connections#saving-connection-profiles). To reuse the active chat API instead, leave the profile unset in Step 2.

## Step 2: Configure Impersonate Settings {#quick-setup}

1. Open **User Settings → Chat & Input → Impersonate**, or click **Impersonate settings** beside **Impersonate** in the chat options menu.
2. In **Connection profile**, pick your saved profile or leave it on the active Chat Completion API.
3. Keep **Chat completion preset** on **Default (Built-in plugin-only)** for reliable structured multi-draft output. Switch to **Follow active main preset** or click **Derive from an existing preset** only when you need main-chat writing instructions.
4. Check **Quick "Impersonate" button** to place a one-click shortcut beside the message composer.

![Impersonate settings dialog showing connection profile, built-in plugin-only preset, and prompt](/images/impersonate/02-impersonate-settings.png)

## Step 3: Sync Prompt-Only Cleanup Regex Rules to Plugin Requests (If You Use Regex) {#quick-regex}

If a cleanup regex rule leaves both **Alter Chat Display** and **Alter Outgoing Prompt** unchecked under **Ephemerality**, it already rewrites saved chat messages permanently, so Impersonate reads the cleaned text automatically—do not check **Plugin Requests** on such rules, as checking it disables saved-file rewriting.

Check **Plugin Requests** only on non-destructive rules that keep saved chat files untouched via **Alter Outgoing Prompt**:

1. Click **Extensions** in the top bar and open **Regex**.
2. Click the edit icon on a prompt-only cleanup script that has **Alter Outgoing Prompt** checked under **Ephemerality**.
3. Under **Affects**, confirm the relevant message type such as **AI Output** is checked, and under **Plugin Messages**, check **Plugin Requests**.
4. Click **Save**. See [Regex Rule Scope](/extensions/regex/scope) for the full scope matrix.

![Regex editor scope options showing Affects, Plugin Messages, and Ephemerality checkboxes](/images/regex/03-regex-scope-options.png)

## Step 4: Draft and Send a Reply {#quick-run}

1. Click the quick Impersonate button beside the composer, select **Impersonate** from the chat options menu, or run a guided slash command in the input box:

   ```text
   /impersonate Ask about the lantern oil before heading into the woods
   ```

2. When multiple candidates return in **Choose an Impersonate draft**, click **Fill input** to edit the chosen reply in the composer or click **Fill & send** to send immediately.

![Impersonate multi-draft picker dialog showing three in-character candidates](/images/impersonate/01-draft-picker.png)

## Verify {#quick-verify}

Triggering **Impersonate** either inserts a single reply straight into the input box or opens **Choose an Impersonate draft** with selectable candidate cards written from your persona's perspective.

:::

::: full
## Overview

Luker runs Impersonate through an isolated Chat Completion request with structured tool output. It drafts replies from the user character's perspective using the current chat transcript, active World Info, and persistent Memory Graph context, isolated from the active roleplay preset.

## Triggering Impersonate

- Open the chat options menu and click **Impersonate**.
- Enable **Quick "Impersonate" button** in Impersonate settings to place a shortcut button beside the message input box.
- Run `/impersonate` in the message input box, with an optional direction prompt such as `/impersonate Ask about the lantern oil`.

## Single Reply and Multi-Draft Picker

Impersonate submits drafted replies through a structured tool call.

- When the model returns a single reply, Luker writes it directly into the message input box.
- When the model returns multiple candidates, Luker opens the **Choose an Impersonate draft** dialog.

![Impersonate multi-draft picker dialog showing three in-character candidates](/images/impersonate/01-draft-picker.png)

Each card displays the full reply text along with any short angle or tone label returned by the model.

- Click **Fill input** to insert the draft into the message input box for review or editing.
- Click **Fill & send** to insert and send the draft immediately.
- Click **Cancel** or press `Esc` to close the dialog and keep the current input box text unchanged.

When `/impersonate await=true` is invoked inside a slash-command script, the dialog displays **Fill input** and **Cancel**, allowing the calling script to control sending after the draft is chosen.

## Configuration

Impersonate settings are global and accessible from **User Settings** → **Chat & Input** → **Impersonate**, or from the **Impersonate settings** button next to **Impersonate** in the chat options menu.

![Impersonate settings dialog showing connection profile, built-in plugin-only preset, and prompt](/images/impersonate/02-impersonate-settings.png)

- **Quick "Impersonate" button**: Shows or hides the quick Impersonate shortcut beside the input box.
- **Connection profile**: Uses the current Chat Completion API by default, or routes Impersonate to a saved Chat Completion connection profile from [Saving Connection Profiles](/core/connections#saving-connection-profiles).
- **Chat completion preset**: Defaults to **Default (Built-in plugin-only)** for clean instruction following. Switch to **Follow active main preset** or any preset in your library, inspect the built-in preset with **View built-in plugin-only**, or create a tailored copy via **Derive from an existing preset**.
- **Impersonation prompt**: Controls tone, length, and how many candidate drafts the model writes. The built-in default asks for multiple distinct candidates with optional short labels; edit this prompt to request a single reply or a specific writing style, or click **Restore default prompt** to return to the built-in default.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save profiles in [API Connections](/core/connections#saving-connection-profiles) before selecting them in **Connection profile**.
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for reliable structured output; switch to **Follow active main preset** or click **Derive from an existing preset** when main-chat style rules are needed.
- **Regex Scope**: Rules with neither **Alter Chat Display** nor **Alter Outgoing Prompt** checked already permanently rewrite saved chat history, so Impersonate receives cleaned messages without checking **Plugin Requests** (adding **Plugin Requests** disables saved-file rewriting). Check **Plugin Requests** together with the relevant message type such as **AI Output** only when **Alter Outgoing Prompt** is checked to preserve saved chat text while cleaning outgoing Impersonate requests. See [Regex Rule Scope](/extensions/regex/scope).

::: tip Models without native tool calling
Impersonate requires tool calling over a Chat Completion API. For endpoints or models without native function calling, enable **Plain-text Function Calling** in **API Connections** → **Connection Profile** for the connection used by Impersonate. See [Function-call runtime](/operations/architecture/function-call-runtime).
:::

## Related Pages

- [API Connections](/core/connections#saving-connection-profiles) — Save connection profiles for Impersonate
- [Regex Rule Scope](/extensions/regex/scope) — Sync cleanup regex rules to **Plugin Requests**
- [Function-call runtime](/operations/architecture/function-call-runtime)
- [Preset decoupling](/operations/architecture/preset-decoupling)
- [Improvements overview](/operations/architecture/overview)
:::