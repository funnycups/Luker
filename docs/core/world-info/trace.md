# World Info Activation Trace

::: tip What World Info Activation Trace Does
Records how each World Info entry was evaluated during recent prompt scans, from keyword match to final injection, showing why an entry fired or stayed inactive.
:::

## Step 1: Trigger at Least One Prompt Scan

1. Open a character chat with an active global, character-bound, or chat-bound lorebook ([World Info Basics](/core/world-info/)).
2. Send a message (or regenerate a reply) so Luker records a scan snapshot for the current chat.

## Step 2: Open Activation Trace on the Entry

1. Click **World Info** (book icon) in the top bar and select your lorebook.
2. Locate the entry you want to inspect and click the **Trace activation source** icon in its entry header:

![Trace activation source button on a World Info entry](/images/world-info-trace/01-entry-trace-icon.png)

The **Lorebook Activation Trace** popup opens with the entry's scope, latest activation timestamp, and summary reason at the top, followed by recent scan cards ordered newest first:

![World Info activation trace popup](/images/world-info-trace/wi-trace-popup.png)

## Step 3: Read Each Scan Card

Each scan card displays the full evaluation chain for that entry:

- **Activation status** — **Activated** (highlighted) or **Not activated** (muted) with the summary reason.
- **Trigger keyword** — the keyword or keyword combination that matched.
- **Match location** — the specific message or prompt buffer where the match occurred.
- **Scan depth** — the scan depth active during that evaluation.
- **Activation method** — keyword match, constant, probability, recursion, or other trigger rule.
- **Injection position** — where the entry entered the assembled prompt.
- **Scan loop & stage** — which recursion pass and scan stage evaluated the entry.
- **Merged identical scans** — consecutive identical scans collapse into a single card with a repeat count (`×N`).
- **Simulated activation (dry run)** — marks preview dry-run evaluations recorded before an actual generation scan.

## Troubleshooting Common Results

- **No activation trace yet** — generate at least one reply in the active chat so Luker captures a scan snapshot, then reopen **Trace activation source**.
- **Not activated** — expand the numbered evaluation attempts inside the card to check whether the entry missed keywords, exceeded **Scan Depth**, failed **Optional Filter** or **Trigger %**, or hit **Budget Cap**, then adjust the entry settings and send another message to verify.

## Related Pages

- [World Info Basics](/core/world-info/)
- [Memory Graph](/advanced/memory-graph)
