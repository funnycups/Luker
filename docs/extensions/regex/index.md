# Regex Basics

::: tip What Regex Scripts Do
Regex scripts automatically find and rewrite text patterns across chat display, outgoing prompts, saved messages, and plugin pipelines—for formatting status panels, stripping custom tags, or normalizing roleplay markup.
:::

::: quick
## Step 1: Open the Regex Panel and Create a Rule {#quick-open}

1. Open **Extensions** → **Regex**.
2. Click **+ Global** to apply the rule across all characters (or click **+ Scoped** for the current character card, or **+ Preset** for the active preset).

![Regex Manager panel showing Global, Preset, and Scoped groups](/images/regex/01-regex-panel.png)

## Step 2: Fill In a Working Status-Block Cleanup Rule {#quick-fields}

Try this example rule that removes `<status>...</status>` blocks before text is sent to the model:

1. In **Script Name**, enter:

   ```text
   Strip Status Block
   ```

2. In **Find Regex**, paste:

   ```regex
   /<status>[\s\S]*?<\/status>/gi
   ```

3. Leave **Replace With** empty to delete the matched text; to wrap or rewrite matched text, reference <span v-pre>`{{match}}`</span> or `$1`.

## Step 3: Verify Live in Test Mode {#quick-test}

1. Click **Test Mode** in the **Regex Editor** header.
2. Paste this sample into **Input**:

   ```text
   Seraphina raises her lantern along the misty path.
   <status>Location: Eldoria Glade | Stamina: 85/100</status>
   ```

3. Confirm **Output** shows only:

   ```text
   Seraphina raises her lantern along the misty path.
   ```

![Regex Editor with Test Mode and AI Optimize](/images/regex/02-regex-editor.png)

## Step 4: Set Scope and Save {#quick-save}

1. Under **Affects**, check **AI Output**.
2. Under **Ephemerality**, check **Alter Outgoing Prompt** (leaving **Alter Chat Display** unchecked keeps saved chat messages intact so status blocks remain visible on screen while stripping them from outgoing main prompts).
3. Under **Plugin Messages**, check **Plugin Requests** so Memory Graph, Multi-Agent Orchestrator, and TTS Attribution also receive the cleaned text despite the saved chat remaining untouched (see [Regex Rule Scope](/extensions/regex/scope) for all combinations).
4. Click **Save**.

## Step 5: Verify or Author Rules with AI {#quick-verify}

- `Strip Status Block` appears under **Global Scripts** in **Extensions** → **Regex**, and future outgoing prompts and plugin requests strip `<status>...</status>` automatically while chat messages keep displaying it.
- To draft, test, or fix complex regex rules in natural language with inline diffs and undo, open [AI Assistant](/advanced/workbench/ai-assistant).
:::

::: full
## Regex Manager Panel

Open **Extensions** → **Regex** to manage all regex scripts, presets, bulk actions, and debugging tools.

![Regex Manager panel showing Global, Preset, and Scoped groups](/images/regex/01-regex-panel.png)

### Script Scopes

Regex scripts are organized by storage location and lifetime:

| Section | Creation Button | Scope & Storage | Enable Switch |
|---|---|---|---|
| **Global Scripts** | **+ Global** | Active for all characters; stored in local user settings. | Always enabled per script |
| **Preset Scripts** | **+ Preset** | Bound to the active completion preset; saved and exported inside the preset. | Toggle switch on the **Preset Scripts** header |
| **Scoped Scripts** | **+ Scoped** | Bound to the current character card; saved and exported with the card. | Toggle switch on the **Scoped Scripts** header |
| **Plugin Scripts** | Registered by plugins | Read-only rules registered by extensions at runtime. See [Plugin-Registered Regex](/extensions/regex/provider). | Managed by the owning plugin |

Additional toolbar controls:

- **Regex Presets**: Save and switch named sets of enabled regex scripts from the **Regex Presets** section.
- **Bulk Edit**: Toggle selection checkboxes across scripts to batch **Enable**, **Disable**, **Move to global scripts**, **Move to preset scripts**, **Move to scoped scripts**, **Export**, or **Delete**.
- **Performance detection**: Automatically pauses excessively slow regex scripts and surfaces a warning dialog with direct access to **AI Optimize**.

## Creating and Editing a Rule

Clicking **+ Global**, **+ Preset**, **+ Scoped**, or the edit button on an existing rule opens **Regex Editor**.

![Regex Editor with Test Mode and AI Optimize](/images/regex/02-regex-editor.png)

### Core Fields

| Field | Behavior |
|---|---|
| **Script Name** | Display label for the rule in the manager and debugger. |
| **Find Regex** | JavaScript regular expression pattern. Supports `/pattern/flags` syntax with flags `g`, `i`, `m`, `s`, `u`, or a plain pattern. |
| **Replace With** | Replacement string. Use <span v-pre>`{{match}}`</span> for the full matched string, `$1` / `$2` for numbered capture groups, or `$<name>` for named capture groups. Leave blank to delete matched text. |
| **Trim Out** | Substrings removed globally from the match before replacement runs. Enter one substring per line. |

### Other Options

| Option | Behavior |
|---|---|
| **Disabled** | Stores the rule while skipping execution. |
| **Run On Edit** | Runs the rule again whenever a matching message is manually edited. |
| **Macros in Find Regex** | Controls whether <span v-pre>`{{macros}}`</span> inside **Find Regex** are expanded before matching: **Don't substitute**, **Substitute (raw)**, or **Substitute (escaped)** to escape regex metacharacters automatically. |

The **Affects**, **Plugin Messages**, **Min Depth** / **Max Depth**, and **Ephemerality** controls at the bottom of the editor determine which pipelines a rule rewrites. See [Regex Rule Scope](/extensions/regex/scope) for the full interaction model and interactive simulator.

## Test Mode and Debugger

### Inline Test Mode

Click **Test Mode** in the **Regex Editor** header to expand live **Input** and **Output** panes. Paste a real message excerpt into **Input** to inspect the exact replacement result immediately while editing **Find Regex**, **Replace With**, and **Trim Out**.

### Multi-Rule Debugger

Click **Debugger** in the **Extensions** → **Regex** toolbar to test all active scripts sequentially:

1. Paste text into **Raw Input** and click **Run Test**.
2. Inspect **Step-by-step Transformation** and **Final Output**, switching between **Replace** / **Highlight** and **Render as Text** / **Render as Message**.
3. Drag rules in **Active Rules** to adjust execution order and click **Save Order** to persist.

## Slow-Rule Performance Diagnostics and AI Optimize

Performance monitoring, automatic pausing of excessively slow rules, and **AI Optimize** apply across **all regex scopes**—**Global Scripts**, **Preset Scripts**, **Scoped Scripts**, and read-only **Plugin Scripts**.

Click **AI Optimize** in the **Regex Editor** header—or from a slow-script warning dialog—to open **AI Diagnose & Optimize**:

1. Pick a saved **Connection Profile** (configured in [API Connections](/core/connections#saving-connection-profiles)).
2. Keep **Include recent chat samples** checked to profile against real messages from the current chat, and keep **Keep disabled backup copy** checked to preserve the original rule disabled alongside the update.
3. AI analyzes performance bottlenecks or catastrophic backtracking, verifies the candidate pattern inside an isolated Web Worker sandbox, and compares outputs against the original rule.
4. For editable rules (**Global**, **Preset**, **Scoped**), click **Fill into editor** to fine-tune or **Apply & reload** to save directly. For read-only **Plugin Scripts**, click **Copy fixed regex** to share the verified pattern with the plugin author.

You can also draft, benchmark, and repair regex rules across scopes conversationally in [AI Assistant](/advanced/workbench/ai-assistant).

## Import and Export

- **Export**: Click the export button on an individual script row, or enable **Bulk Edit**, select multiple scripts, and click **Export** to save JSON files.
- **Import**: Click **Import**, select one or more `.json` script files, and choose the destination under **Import To:** (**Global Scripts**, **Preset Scripts**, or **Scoped Scripts**).

## Related Pages

- [Regex Rule Scope](/extensions/regex/scope) — Combine message types, **Plugin Requests**, **Plugin Replies**, and **Ephemerality** with an interactive simulator
- [Plugin-Registered Regex](/extensions/regex/provider) — Register read-only runtime regex scripts from plugins
- [API Connections](/core/connections#saving-connection-profiles) — Save a connection profile for **AI Optimize**
- [Macros](/core/macros/) — Reference for <span v-pre>`{{macro}}`</span> syntax usable inside **Find Regex**
:::
