# Chat Merge and Split

::: tip What Chat Merge and Split Do
Combines multiple chats into one conversation with custom ordering and per-source range trimming, or splits a single long chat into multiple independent chats at chosen message indices.
:::

::: quick

## Option A: Merge Multiple Chats into One {#quick-merge}

1. Click the chat options menu beside the message input → **Manage chat files** to open **Chat History**, then click **Merge chats** in the top bar.

![Two chats ready to merge](/images/chat-merge-split/01-two-chats-ready.png)

2. Click **+ Add chat** once for each source chat you want to combine. Drag the `⋮⋮` handle on the left of any row to change their order.

![Merge dialog with two sources](/images/chat-merge-split/02-merge-dialog-two-sources.png)

3. Optional: adjust the `from` and `to` numbers on any row to include only a slice of that chat (click **Use all** to reset to the full span).

![Trimmed segments](/images/chat-merge-split/06-merge-dialog-trimmed.png)

4. Enter a name for the new combined chat at the top and click **Merge**. The new merged chat opens immediately while all source chats stay untouched.

![Merged chat opened](/images/chat-merge-split/03-merged-chat-opened.png)

## Option B: Split One Chat into Segments {#quick-split}

1. Scroll to the message where the new segment should begin and click **Split Chat** on that message's action bar.
2. The split dialog pre-fills that message index as the first cut point. Click **+ Add point** if you want more than two segments, adjust indices if needed, and optionally edit each segment's output name.

![Split dialog with three segments](/images/chat-merge-split/07-split-dialog-three-segments.png)

3. Click **Split**.

## Verify {#quick-verify}

Open **Manage chat files** to confirm the merged chat or each split segment appears as its own independent chat file alongside the intact original chats.

:::

::: full

## Merging Chats

1. Open the chat options menu → **Manage chat files** to open **Chat History** for the active character or group, then click **Merge chats** in the header.

   ![Two chats ready to merge](/images/chat-merge-split/01-two-chats-ready.png)

2. Click **+ Add chat** to select each source chat. The same source chat can be added multiple times.

   ![Merge dialog with two sources](/images/chat-merge-split/02-merge-dialog-two-sources.png)

3. Drag the `⋮⋮` handle on the left of each row to reorder sources freely.

   ![Merge dialog with three sources](/images/chat-merge-split/04-merge-dialog-three-sources.png)

   ![After dragging to reorder](/images/chat-merge-split/05-merge-dialog-after-drag.png)

4. Adjust `from` and `to` indices to include only a slice of a source; the colored bar previews the selected range, and **Use all** resets a row to its full span.

   ![Trimmed segments](/images/chat-merge-split/06-merge-dialog-trimmed.png)

5. Enter a target name at the top and click **Merge**. The merged chat opens automatically.

   ![Merged chat opened](/images/chat-merge-split/03-merged-chat-opened.png)

## Splitting a Chat

1. Find the message where the split should begin and click **Split Chat** in its action bar.
2. The dialog pre-fills that message index as the first split point. Click **+ Add point** to add additional split points and fine-tune indices with the numeric inputs.

   ![Split dialog with three segments](/images/chat-merge-split/07-split-dialog-three-segments.png)

3. Optionally rename each segment, then click **Split**. Each segment saves as a new chat in **Chat History** while the source chat stays unchanged.

## Group Chats

Group chats use the same workflow: open **Manage chat files** inside a group chat and click **Merge chats**.

![Group chats ready to merge](/images/chat-merge-split/20-group-two-chats-ready.png)

![Group merge dialog](/images/chat-merge-split/21-group-merge-dialog-two-sources.png)

Merged group chats register automatically with the active group and appear in its **Chat History** list.

## Scope and Limitations

- **Messages only**: merged and split chats copy message content only. Per-chat plugin state—such as [Memory Graph](/advanced/memory-graph), [Orchestrator](/advanced/orchestrator/), and [Search Tools](/extensions/search-tools)—initializes fresh in the resulting chat.
- **Original files preserved**: source chats remain untouched after merging or splitting.
- **Name deduplication**: existing target names automatically receive numeric suffixes such as ` (2)` or ` (3)`.
- **Same-kind sources**: character chats merge only with character chats, and group chats merge only with group chats.

## Related Pages

- [Chat Management](/core/chat/management)
- [User Settings & Interface](/core/settings/user-settings)

:::
