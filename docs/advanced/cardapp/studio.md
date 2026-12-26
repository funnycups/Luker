# CardApp Studio

::: tip What CardApp Studio Does
CardApp Studio is Luker's full-screen authoring environment for [CardApp](/advanced/cardapp/) character cards, combining an AI development assistant, live chat preview, multi-file code editor, and per-card version history.
:::

::: quick
## Step 1: Save a Connection Profile and Bind Studio AI {#quick-ai-config}

1. Open **API Connections**, connect a tool-calling Chat Completion model (such as Claude or GPT-5), click **Create** in the **Connection Profile** toolbar, enter a name such as `Claude Sonnet — Studio`, and click **Save** (see [Saving Connection Profiles](/core/connections#saving-connection-profiles)).
2. Open **Workbench** (`Alt+W`) → **API & Presets** → **CardApp Studio** (or **Extensions** → **CardApp**).
3. Select your saved Connection Profile and keep **Default (Built-in plugin-only)** as the generation preset so file-editing tool calls stay clean.

## Step 2: Launch CardApp Studio for the Active Character {#quick-open}

1. Select the character card you want to author or customize in **Character Management**.
2. Open **Workbench** → **Extensions** → **CardApp** (or **Extensions** → **CardApp**) and click **CardApp Studio**.

![Studio overview: AI chat on the left, live preview in the middle, code editor on the right](/images/cardapp-studio/studio-overview.png)

## Step 3: Request Changes in the Left AI Chat Pane {#quick-prompt}

1. Type your request in the left AI chat input (or attach a reference mockup via **Attach images**, paste, or drag-and-drop), for example:

   ```text
   Add a compact top status bar showing HP, MP, and Gold, and keep all AI instructions in the character's bound world book.
   ```

2. Send the prompt. Studio inspects the card and opens a line-by-line diff approval dialog before writing files.
3. Click approve to apply the batch of file edits.

![Studio AI chat panel](/images/cardapp-studio/studio-ai-chat.png)

## Step 4: Inspect the Live Preview, Code Editor, and Rollback History {#quick-verify}

1. Check the center preview pane; it reloads automatically to display your live CardApp.
2. On the right panel, switch files under **File list**, tweak code directly in **Code editor** and click **Save**, or use the rollback button under **Modification history** to restore any previous snapshot.

![Right panel: code editor, file list, version history](/images/cardapp-studio/studio-code-editor.png)
:::

::: full
::: tip First Time Using Studio
See [Build a CardApp from Scratch](/advanced/cardapp/walkthrough/) for an end-to-end build on a sample card with prompting tips.
:::

## How to Open and Configure AI

Open Studio with the **CardApp Studio** button under **Workbench** → **Extensions** → **CardApp** (or **Extensions** → **CardApp** when Workbench is disabled). Studio opens for the current character regardless of whether the card already contains a CardApp.

Configure Studio's AI model under **CardApp** settings or **Workbench** → **API & Presets** → **CardApp Studio**:

- **Connection Profile**: Select a saved profile created in [Saving Connection Profiles](/core/connections#saving-connection-profiles) (or inherit the shared auxiliary connection).
- **Completion Preset**: Defaults to **Default (Built-in plugin-only)** for reliable tool calling; inspect it with **View built-in plugin-only** or customize via **Derive from an existing preset**.

## Interface Layout

Studio uses a three-panel layout over Luker's main UI:

![Studio overview: AI chat on the left, live preview in the middle, code editor on the right](/images/cardapp-studio/studio-overview.png)

- **Left panel** — AI conversation for describing edits in natural language
- **Center area** — live chat interface and CardApp preview for immediate verification
- **Right panel** — code editor, file list, and version history

### Left: AI Chat and Sessions

The left panel hosts the Studio AI assistant. Attach UI mockups or screenshots via **Attach images**, clipboard paste, or drag-and-drop; attached images stay in multi-turn context and clean up automatically when clearing chat or deleting sessions:

![Studio AI chat panel](/images/cardapp-studio/studio-ai-chat.png)

Click **Sessions** at the top to create, switch, or delete Studio sessions for the current character:

![Studio sessions panel](/images/cardapp-studio/studio-sessions.png)

### Center: Live CardApp Preview

The center area renders the live chat UI with the active CardApp mounted inside it. Approving AI file edits reloads the preview automatically:

![Center panel: the abyss-walker CardApp running live](/images/cardapp-studio/studio-preview.png)

The screenshot above shows the sample character "Abyss Walker"'s CardApp running live—the status bar (HP/MP/Gold), action button bar, and custom action input are all rendered by the CardApp's HTML and JavaScript.

### Right: Code Editor, File Tree, and Version History

The right panel combines three panes:

![Right panel: code editor, file list, version history](/images/cardapp-studio/studio-code-editor.png)

- Top — **Code editor** with automatic syntax highlighting by file extension (HTML / JS / CSS / JSON), with save and reload controls
- Middle — **File list** displaying all CardApp files and their sizes; click a file to switch the editor target
- Bottom — **Modification history** listing version snapshots with notes, timestamps, and rollback controls

## Supported Operations

Studio AI operates across the active character card through structured tools:

**CardApp file operations:**
- List all files
- Read file contents
- Create or overwrite files
- Patch files with find and replace
- Delete files
- Rename or move files
- Enable or disable the CardApp

**Character card field operations:**
- Read all editable fields
- Update one or more fields

**World Info operations:**
- List visible world books with their scope (character, chat, or global)
- Get, create, update, delete, or replace entries inside a book
- List, replace, and create world books bound to the current chat

**Regex script operations** — list, create, update, and delete character-level or global regex scripts.

**Per-character orchestrator override** — read, replace, or clear the orchestrator override stored on the active card, scoped strictly to that character.

**Per-character memory-graph override** — read the effective memory-graph configuration, replace node types, or adjust advanced settings, scoped strictly to that character.

**Lookup** — inspect slash commands, runtime interfaces, and Luker documentation before generating code.

::: tip CardApp Authoring Convention
Under Luker's CardApp authoring convention, all AI-visible content belongs in the bound world book while leaving the card's main prompt clean. Studio AI follows this convention by default. See the [Card Developer Guide](/development/card-developers) for details.
:::

## Code Editor Details

- **Syntax highlighting** — Automatic detection by file extension (HTML / JS / CSS / JSON)
- **Multi-file switching** — Tabbed file switching at the top of the editor
- **New file** / **Save** / **Reload**
- **Manual edit tracking** — Direct manual saves are recorded in version history

## File Change Approval

Every AI file edit requires approval. Studio displays a complete line-by-line diff for individual or batch approval; approved edits write to disk and rejected edits are discarded.

## Session Management

- Multiple development sessions per character with create, switch, and delete actions
- Session history is stored persistently in character state

## Version History {#version-history-git}

Studio records file version history automatically:

- Every approved batch of edits creates a version entry
- Inspect diffs across historical versions
- Roll back to any prior version
- Version history exports with the character card so recipients can inspect the development history

::: info Where Version Data Lives
Version records are stored in Luker's extension data outside the card's standard fields. A CardApp requires Luker's runtime to execute.
:::

## Search Tools Integration

Studio integrates [Search Tools](/extensions/search-tools) so the AI can search online during development whenever the search extension is enabled.

## Related Pages

- [CardApp](/advanced/cardapp/) — Character-card-as-app overview
- [Build a CardApp from Scratch](/advanced/cardapp/walkthrough/) — End-to-end walkthroughs with sample cards
- [API Connections](/core/connections#saving-connection-profiles) — Save connection profiles for Studio AI
- [Workbench](/advanced/workbench/) — Unified workspace and Quick Setup
- [AI Assistant](/advanced/workbench/ai-assistant) — AI editing for character cards without CardApp
- [Card Developer Guide](/development/card-developers) — CardApp API reference and authoring conventions
:::