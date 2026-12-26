# Notes

::: tip What Orchestrator Notes Do
Notes give orchestration agents a per-chat working ledger for tracking planted foreshadowing, unresolved character promises, and future plot commitments across turns.
:::

::: quick
## Step 1: Confirm Notes Tool Access Is Active {#quick-prerequisites}

1. Press `Alt+W` (or open wand menu → **Workbench**) and click **Orchestration**.
2. Confirm **Enable orchestration** is turned on and your active mode exposes the **Notes** tool group:
   - In **Director team**, Notes tools are enabled out of the box.
   - In **Research loop**, open **Setup** and make sure **Notes** is checked under tool toggles, then click **Save**.

## Step 2: Inspect Open and Closed Notes for This Chat {#quick-inspect}

1. With your roleplay chat open, go to **Workbench → Orchestration → Notes**.
2. Review unresolved foreshadowing and promises recorded by the agent under the **Open** tab.
3. Click the **Closed** tab to see resolved threads and the closing reason recorded by the agent or user.

## Step 3: Edit, Close, or Delete Stale Entries {#quick-manage}

1. To tighten wording without closing a thread, click **Edit** on that row, update the text, and confirm.
2. To archive a resolved plot thread manually, click **Close**, enter a short closing reason (such as `Resolved in tavern confrontation`), and confirm.
3. To remove a mistaken or trivial entry permanently, click **Delete permanently** and confirm the prompt.
4. For your own author-side plot direction or world rules, add an entry in [World Info](/core/world-info/) or enable **Always visible to the AI** on a [Memory Graph](/advanced/memory-graph) type rather than adding manual notes.

## Step 4: Verify Live Updates During a Run {#quick-verify}

1. Return to chat and send a turn that introduces or resolves a promise.
2. Expand the note tool call inside the floating **Run panel** to see what the agent wrote, then check **Workbench → Orchestration → Notes** to confirm the list refreshed live.

![Expanded tool call in Run panel confirming live note updates](/images/run-panel/03-panel-tool-expanded.png)
:::

::: full
Notes let an orchestration agent record plot threads intended for future payoff: planted foreshadowing, promises a character made, a pre-planned chapter beat, or the fixed solution to an ongoing mystery. Each note is scoped to the current chat.

## How notes differ from Memory Graph

| | Memory Graph | Notes |
| --- | --- | --- |
| Scope | What has already happened: objective records of characters, locations, and events | What the agent plans to pay off later: planted, unresolved plot threads |
| Maintained by | Automatic background extraction plus user edits | The agent during orchestration runs |
| Primary use | Recalling established facts | Tracking future promises and foreshadowing |

## Ownership and upkeep

Agents open and close notes autonomously during runs. You can inspect, edit, close, or delete entries in the **Notes** panel whenever cleanup is needed.

To supply your own story direction or world rules, use a [World Info](/core/world-info/) entry or a persistent [Memory Graph](/advanced/memory-graph) node, keeping Notes focused on the agent's own commitments.

## Keeping the ledger clean

Open notes occupy agent context every turn. Keeping entries concise and closing resolved threads promptly preserves focus.

Director mode's default workflow selects due notes before drafting and closes threads after drafting once clear textual evidence confirms payoff.

## The Notes panel

Open **Workbench → Orchestration → Notes** to manage notes for the current chat across two tabs:

- **Open**: active threads with close, edit, and delete actions.
- **Closed**: archived threads recording the closing reason for each note.

| Action | Effect |
| --- | --- |
| Close | Record a closing reason and move the note to **Closed**. |
| Edit | Update the note text while preserving its status and identifier. |
| Delete permanently | Remove the note from storage after confirmation, leaving no archive record. |

The panel refreshes live as agents open or close notes, and manual edits take effect on the agent's next turn.

## Common questions

### Where should I add my own plot hints

Use a [World Info](/core/world-info/) entry or a persistent [Memory Graph](/advanced/memory-graph) node for user-authored plot direction; leave Notes to the agent's bookkeeping.

### Are notes shared across chats

Each chat stores an independent notes list. Switching chats loads that chat's notes automatically.

## Related pages

- [Orchestration overview](/advanced/orchestrator/) — modes supporting notes and shared settings
- [Director mode](/advanced/orchestrator/director) — how the default writing team selects and closes notes
- [Memory Graph](/advanced/memory-graph) — objective records of established facts
- [World Info basics](/core/world-info/) — user-authored settings and plot direction
:::
