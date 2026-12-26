# Quick Reply

::: tip What Quick Reply Does
Quick Reply places one-click action buttons above the chat input box—and supports event-driven automation—for sending reusable roleplay prompts or running STscript slash commands.
:::

::: quick
## Step 1: Enable Quick Replies and Create a Set {#quick-enable}

1. Open **Extensions** → **Quick Reply** and check **Enable Quick Replies**.
2. Under **Edit Quick Replies**, click the **+** button (`Create new quick reply set`), type a set name such as `Eldoria Exploration`, and confirm.

![Quick Reply settings panel showing Global and Chat sets](/images/quick-reply/01-quick-reply-settings.png)

## Step 2: Add Your First Quick Reply Button {#quick-entry}

1. Beneath the **Edit Quick Replies** entry list, click **+** (`Add quick reply`) to add a row, then click its edit button to open the editor modal.
2. In **Label**, enter:

   ```text
   Inspect surroundings
   ```

3. In **Message / Command:**, enter a plain RP message (sends as a user message):

   ```text
   *I raise the lantern and scan the clearing, checking the stone pillars and treeline for fresh tracks.*
   ```

   Or start with `/` to run an STscript slash command (make sure **Disable send (insert into input field)** stays unchecked on the set):

   ```stscript
   /echo Lantern light flickers across the clearing.
   ```

4. Click **Execute** under **Testing** if you want to verify immediately, then close the editor modal.

![Quick Reply entry editor modal with Auto-Execute options](/images/quick-reply/02-quick-reply-editor.png)

## Step 3: Attach the Set to Show the Button Bar {#quick-attach}

1. Scroll up to **Global Quick Reply Sets** (active in all chats) or **Chat Quick Reply Sets** (current chat only).
2. Click **+** (`Add quick reply set`), select `Eldoria Exploration`, and confirm its visibility toggle is checked.

## Step 4: Click the Button in Chat to Verify {#quick-verify}

Close the drawer; the **Inspect surroundings** button appears directly above the chat input box. Click it to send the message or run the slash command in one click.

![Quick Reply button bar above the chat input box](/images/quick-reply/03-quick-reply-bar.png)
:::

::: full
## Enabling Quick Reply and Managing Sets

Open **Extensions** → **Quick Reply** and enable **Enable Quick Replies**.

![Quick Reply settings panel showing Global and Chat sets](/images/quick-reply/01-quick-reply-settings.png)

### Global Display Options

| Option | Behavior |
|---|---|
| **Enable Quick Replies** | Activates the Quick Reply bar and all auto-execute hooks. |
| **Combine Quick Replies** | Merges buttons from all active sets into a single bar row. |
| **Show Popout Button (on Desktop)** | Adds a popout button to detach the Quick Reply bar into a floating window on desktop. |

### Set Scopes

Sets are defined once under **Edit Quick Replies** and attached to one or more scopes:

| Scope | Availability |
|---|---|
| **Global Quick Reply Sets** | Active across every character and chat session. |
| **Chat Quick Reply Sets** | Active only inside the current chat session. |
| **Character Quick Reply Sets (Private)** | Bound locally to the active character card. |

Each attached set can be toggled visible or hidden on the chat bar while keeping its auto-execute entries active.

![Quick Reply button bar above the chat input box](/images/quick-reply/03-quick-reply-bar.png)

### Set-Level Options

Select a set in the **Edit Quick Replies** dropdown to rename, create, import, export, duplicate, or delete it, and configure set-wide behavior:

| Option | Behavior |
|---|---|
| **Disable send (insert into input field)** | Inserts the entry text into the chat input box for manual editing before sending. |
| **Place quick reply before input** | Places the quick reply text ahead of existing text in the input box when combining input. |
| **Inject user input automatically** | Automatically merges current input box text with the quick reply. When unchecked, insert <span v-pre>`{{input}}`</span> inside **Message / Command:** to position user input manually. |
| **Color** / **Only apply color as accent** | Applies a custom button background color or border accent color to every button in the set. |

## Creating Entries: Messages vs. STscript Commands

Click **+** beneath the set's entry list—or click the edit button on an existing entry—to open the entry editor.

![Quick Reply entry editor modal with Auto-Execute options](/images/quick-reply/02-quick-reply-editor.png)

### Labels and Message

- **Icon / Label / Title**: Assign an icon, button **Label** (check **Show** to display both icon and label), and hover tooltip **Title**.
- **Plain message text**: Enter regular text in **Message / Command:** to send it directly as a user message (or insert it into the input box when **Disable send** is checked).
- **STscript slash commands**: Start **Message / Command:** with `/` to run an STscript command or pipe-chained script (for example `/echo` or `/setvar`). Keep **Disable send (insert into input field)** unchecked to execute slash commands directly.
- **Testing**: Click **Execute** inside the **Testing** section to run the entry immediately with optional <span v-pre>`{{input}}`</span> test text, progress display, and step-through breakpoints (`Ctrl+Alt+Click` or `F9`).

### Context Menu

Under **Context Menu**, add nested Quick Reply sets to open as a right-click menu on the button. Check **Chaining:** to run the parent entry before the chosen submenu item.

## Auto-Execute Triggers

Configure event-driven triggers under **Auto-Execute** in the entry editor. Check **Invisible (auto-execute only)** to hide background scripts from the chat button bar, and check **Don't trigger auto-execute** to prevent an entry from recursively firing other auto-execute rules.

| Trigger | Fires When |
|---|---|
| **Execute on startup** | Luker finishes initial loading. |
| **Execute on user message** | A user message is sent. |
| **Execute on AI message** | An AI reply completes. |
| **Execute on chat change** | Switching to another chat session. |
| **Execute on new chat** | Starting a fresh chat session. |
| **Execute on group member draft** | Drafting or changing a group chat member turn. |
| **Execute before message generation** | Immediately before sending a generation request. |
| **Automation ID:** | A World Info entry carrying the matching Automation ID activates. |

## Import and Export

- **Export a set**: Select the set under **Edit Quick Replies** and click the export icon to download a `.json` file.
- **Import a set**: Click the import icon next to the set selector and choose a `.json` Quick Reply set file.
- **Single entry sharing**: Use the paste and import icons under the entry list to paste an entry from the clipboard or import a single entry file.

## Related Pages

- [Macros](/core/macros/) — Reference for <span v-pre>`{{input}}`</span> and STscript macros inside Quick Replies
- [World Info](/core/world-info/) — Pair World Info entries with **Automation ID:** triggers
- [Regex Basics](/extensions/regex/) — Automate text formatting alongside slash-command workflows
:::
