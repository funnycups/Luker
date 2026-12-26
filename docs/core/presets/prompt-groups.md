# Prompt Groups

::: tip What Prompt Groups Do
Prompt Groups organize prompt entries inside the Prompt Manager under collapsible named headers with batch toggle switches, live token totals, and drag-and-drop movement.
:::

## Creating a Prompt Group

1. Open the **Presets** drawer on the top bar and scroll down to **Prompts**.
2. Click **Batch Edit** in the Prompt Manager header to display row selection checkboxes.
3. Check two or more adjacent prompt entries (for example style rules and output formatting instructions).
4. Click **Create Group**, enter a group name such as `Style & Formatting`, and confirm.

![Prompt groups in the prompt manager](/images/presets/prompt-groups.png)

## Group Controls

- **Collapse**: Click the group header to show or hide member entries.
- **Batch toggle**: Flip the header's right-side switch to enable or disable every entry in the group at once.
- **Token count**: The header displays the combined token count of enabled entries inside the group.
- **Drag**: Dragging a header moves all member entries together while preserving prompt execution order.
- **Rename, nest, and ungroup**: Use the icons on any group header to rename the group, create a nested sub-group indented beneath its parent, or ungroup (returning entries to their original positions).

## Saving and Switching Presets

Click **Update current preset** at the top of the **Presets** drawer to save the group structure into the preset. Groups are stored inside each preset and switch automatically when changing presets.

## Related Pages

- [Presets](/core/presets/) — Chat completion presets overview
- [Preset Groups](/core/presets/preset-groups) — Organize presets inside the preset dropdown
- [AI Assistant](/advanced/workbench/ai-assistant) — Inspect and adjust preset prompts with AI
