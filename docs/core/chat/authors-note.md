# Author's Note

::: tip Per-Chat and Per-Character Writing Direction
**Author's Note** injects concise writing instructions, tone guidance, or scene constraints at a chosen prompt position and chat depth without editing the character card or main preset.
:::

## Adding an Author's Note to the Current Chat

1. Open any character or group chat.
2. Click the chat options menu beside the message input box and select **Author's Note**.
3. Type or paste your writing direction into the **Author's Note** text box, for example:

   ```text
   [Scene direction: Keep replies grounded in third-person past tense with crisp sensory details and concise dialogue. Avoid summarizing the user's actions.]
   ```

4. Under **Insertion Position**, select **In-chat @ Depth**, set **Depth** to `4`, and set **Role** to **System**.
5. Set **Insertion Frequency** to `1` so the note injects on every turn; changes save automatically.

![Author's Note panel with prompt, injection position, depth, role, and frequency](/images/authors-note-formatting/01-authors-note.png)

Send a new message to verify that replies follow the added direction.

## Note Scopes

The Author's Note panel organizes scopes into collapsible drawers:

- **Author's Note** — saved with the current chat. Checkpoints inherit the parent chat's note and can be modified independently afterward.
- **Character Author's Note (Private)** — saved locally per character and excluded when exporting the character card. Check **Use character author's note** and choose **Replace Author's Note**, **Top of Author's Note**, or **Bottom of Author's Note** to combine it with the active chat note.
- **Default Author's Note** — automatically copied as the initial note, position, depth, role, and frequency for every new chat.

## Injection Position, Depth, Role, and Frequency

| Setting | Behavior |
|---|---|
| **Before Main Prompt / Story String** | Inserts ahead of the main system prompt or story string |
| **After Main Prompt / Story String** | Inserts directly after the main system prompt or story string |
| **In-chat @ Depth** | Injects inside message history at the specified depth (`0` = after the latest message; default `4`) with role **System**, **User**, or **Assistant** |
| **Insertion Frequency** | `0` disables injection; `1` injects on every turn; `N` injects every `N` user messages, tracked by <strong>User inputs until next insertion:</strong> |
| **Include in World Info Scanning** | Allows text inside the active Author's Note to trigger [World Info](/core/world-info/) keywords |

## Macros and Slash Commands

Read the active notes inside templates or prompts with <span v-pre>`{{authorsNote}}`</span>, <span v-pre>`{{charAuthorsNote}}`</span>, and <span v-pre>`{{defaultAuthorsNote}}`</span>.

Manage the current chat's note from the input bar or Quick Replies with slash commands:

| Command | Aliases | Action |
|---|---|---|
| `/note [text]` | — | Read or replace the active chat's Author's Note |
| `/note-depth [number]` | `/depth` | Read or set in-chat injection depth |
| `/note-frequency [number]` | `/freq`, `/note-freq` | Read or set insertion frequency |
| `/note-position [position]` | `/pos`, `/note-pos` | Read or set injection position (`before`, `after`, `chat`) |
| `/note-role [role]` | — | Read or set in-chat role (`system`, `user`, `assistant`) |

## Related Pages

- [Reasoning Formatting](/core/chat/reasoning-formatting)
- [Persona Management](/core/characters/personas)
- [World Info Basics](/core/world-info/)
- [Preset System](/core/presets/)
