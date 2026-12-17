# Impersonate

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

Each card shows the full reply text along with any short angle or tone label returned by the model.

- Click **Fill input** to insert the draft into the message input box for review or editing.
- Click **Fill & send** to insert and send the draft immediately.
- Click **Cancel** or press `Esc` to close the dialog and keep the current input box text unchanged.

When `/impersonate await=true` is invoked inside a slash-command script, the dialog shows **Fill input** and **Cancel**, allowing the calling script to control sending after the draft is chosen.

## Configuration

Impersonate settings are global and accessible from either **User Settings** → **Chat/Message Handling** → **Impersonate**, or the **Impersonate settings** gear button next to **Impersonate** in the chat options menu.

![Impersonate settings dialog showing connection profile, built-in plugin-only preset, and prompt](/images/impersonate/02-impersonate-settings.png)

- **Quick "Impersonate" button**: Shows or hides the quick Impersonate shortcut beside the input box.
- **Connection profile**: Uses the current Chat Completion API by default, or routes Impersonate to a dedicated Chat Completion connection profile.
- **Chat completion preset**: Defaults to the built-in `plugin-only` preset for clean instruction following. You can switch to **Follow active main preset** or any preset in your library, inspect the built-in preset with **View built-in plugin-only**, or create a tailored copy via **Derive from an existing preset**.
- **Impersonation prompt**: Controls tone, length, and how many candidate drafts the model writes. The built-in default asks for multiple distinct candidates with optional short labels; edit this prompt to request a single reply or a specific writing style, or click **Restore default prompt** to return to the built-in default.

::: tip Models without native tool calling
Impersonate requires tool calling over a Chat Completion API. For endpoints or models without native function calling, enable **Plain-text Function Calling** in **API Connections** → **Connection Profile** for the connection used by Impersonate. See [Function-call runtime](/improvements/function-call-runtime).
:::

## Related Pages

- [Function-call runtime](/improvements/function-call-runtime)
- [Preset decoupling](/improvements/preset-decoupling)
- [Improvements overview](/improvements/overview)
