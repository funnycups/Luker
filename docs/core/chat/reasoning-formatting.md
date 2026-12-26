# Reasoning Formatting

::: tip Parse, Display, and Reuse Model Thinking Blocks
**Reasoning** and **Reasoning Formatting** control how native thinking payloads and plain-text thinking tags such as `<think>...</think>` are parsed, displayed in collapsible blocks, edited on individual messages, and optionally re-injected into outgoing prompts.
:::

## Displaying Collapsible Model Reasoning

1. Open the **Presets** drawer on the top bar, check **Show chain of thought**, and select a **Reasoning Effort** level if your model supports reasoning tiers.
2. Open **AI Response Formatting** on the top bar and scroll down to **Reasoning**.
3. If your model writes thinking inside plain-text tags rather than a native reasoning API field, check **Auto-Parse**, expand **Reasoning Formatting**, select the `Think XML` template, and confirm **Prefix** is `<think>` and **Suffix** is `</think>`.
4. Optional: check **Auto-Expand** to render reasoning blocks open by default instead of collapsed.

![Reasoning formatting controls inside AI Response Formatting](/images/authors-note-formatting/02-reasoning-formatting.png)

Send a new message to verify that the model's thinking renders inside a collapsible **Thought for some time** block directly above the reply body.

Models that expose native thinking payloads (such as Claude, Gemini, DeepSeek, OpenAI Responses, and OpenRouter reasoning models) populate reasoning blocks automatically once **Show chain of thought** is enabled.

## Reasoning Options

| Option | Behavior |
|---|---|
| **Auto-Parse** | Extracts reasoning blocks enclosed between the template's **Prefix** and **Suffix** from plain reply text (both fields must be filled) |
| **Auto-Expand** | Opens collapsible reasoning blocks automatically when replies render |
| **Show Hidden** | Shows the reasoning duration header for models whose thinking text stays hidden on the provider side |
| **Add to Prompts** | Includes existing message reasoning blocks when assembling outgoing prompts |
| **Max** | Limits how many recent messages include reasoning blocks when **Add to Prompts** is enabled |

## Reasoning Formatting Templates

Expand **Reasoning Formatting** to switch, update, rename, save-as, restore, or delete templates (default: `Think XML`):

- **Prefix** — opening delimiter before reasoning text, such as `<think>`.
- **Suffix** — closing delimiter after reasoning text, such as `</think>`.
- **Separator** — delimiter placed between the reasoning block and the main reply body.

## Message Reasoning Block Controls

Each rendered reasoning block displays a collapsible **Thought for some time** header with inline buttons:

- **Edit reasoning** — modify or add reasoning text on that message.
- **Copy reasoning** — copy the reasoning text to the clipboard.
- **Remove reasoning** — delete the reasoning block from the message.
- **Collapse all reasoning blocks** — close every expanded reasoning block in the chat view.

To transform or filter reasoning text with regular expressions, target the **Reasoning** message type under [Regex Rule Scope](/extensions/regex/scope).

## Related Pages

- [Author's Note](/core/chat/authors-note)
- [Regex Rule Scope](/extensions/regex/scope)
- [Preset System](/core/presets/)
