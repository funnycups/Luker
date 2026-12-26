# Hook Order

::: tip Control Extension Execution Priority
Set the exact execution sequence for built-in and third-party extensions registered on the same generation event hook, ensuring upstream context producers run before downstream consumers.
:::

## Reordering Extensions for an Event

1. Click **Extensions** in the top bar and scroll down to expand **Hook Order**.
2. Locate the event group card you want to adjust, such as `generation_after_world_info_scan` when coordinating **Search Tools** and **Memory Graph**.
3. Use the up and down arrow buttons beside each extension so producers sit above consumers—entries higher in a group execute first:
   - Move `search-tools` above `memory-graph` if memory recall should see World Info entries written by Search Tools during the same turn.
   - Keep `memory-graph` above `orchestrator` so multi-agent orchestration reads recalled memories.
4. Click **Reset To Detected Order** on any event card to discard custom ordering for that event and restore registration order.

![Hook order panel](/images/hook-order/hook-order-panel.png)

Custom ordering saves automatically in user settings, persists across page reloads and server restarts, and takes effect on the next generation without restarting Luker.

## Why Ordering Matters

### Dependencies Between Extensions

When multiple extensions listen to the same event hook—such as before or after message generation—execution sequence determines the final context and output:

- A translation extension processes user input before a content filter inspects the result.
- A context-injection extension populates prompt material before a prompt-formatting extension transforms it.
- [Memory Graph](/advanced/memory-graph) completes memory recall before [Orchestrator](/advanced/orchestrator/) inspects the prompt.

```d2
direction: right

EVT: "generation_after_world_info_scan fires"
H1: "memory-graph finishes memory recall" {
  style.fill: "#e1f5ff"
}
H2: "search-tools writes search results to World Info" {
  style.fill: "#fff3e0"
}
NEXT: "Move to next stage"

EVT -> H1 -> H2 -> NEXT
```

In this post-scan ordering, **Memory Graph** runs before **Search Tools**, so recall finishes before same-turn search entries are written to World Info. Moving **Search Tools** above **Memory Graph** makes same-turn search results visible to memory recall.

### Third-Party Extension Compatibility

Third-party extensions appear alongside built-in extensions in each event group and use the same reordering controls.

## Interface Controls

- **Event groups** — each event such as `generation_before_world_info_scan` or `generation_after_world_info_scan` stores its own independent order.
- **Up / Down** — shifts an extension earlier or later within that event group.
- **Reset To Detected Order** — restores the default order detected at extension registration time.

## Related Features

- [Orchestrator](/advanced/orchestrator/) — multi-agent planning stages run in configured order
- [Memory Graph](/advanced/memory-graph) — memory recall timing depends on hook order
