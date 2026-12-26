# Preset Groups

::: tip What Preset Groups Do
Preset Groups organize large preset libraries into collapsible named folders inside the preset dropdown, stored separately per API type.
:::

## Creating and Managing Preset Groups

1. Open the **Presets** drawer on the top bar and expand the **Chat Completion Presets** dropdown.
2. Right-click a preset in the dropdown list and select **New Preset Group…**.
3. Type a folder name such as `Roleplay — Fantasy` and confirm; the selected preset moves into the new group automatically.

![Preset groups in the dropdown](/images/presets/preset-groups.png)

Right-click any preset inside the dropdown to organize it further:

- **New Preset Group…** — Create a new group containing the selected preset.
- **Move to group** — Move the selected preset into an existing group such as `Roleplay — Fantasy`.
- **Remove from preset group** — Return the preset to the ungrouped top-level list.

## Group Headers, Nesting, and Storage

- **Collapse and expand**: Click any group header inside the dropdown to hide or reveal its members; ungrouped presets remain at the top of the list.
- **Sub-groups, rename, and delete**: Use the icons on any group header to create a nested sub-group indented beneath its parent, rename the group, or delete the group (deleting a group returns its members to the ungrouped list).
- **Per-API storage**: Groups are stored independently per API type, so switching API types displays that type's own groups. Renaming a preset updates its entry inside the group automatically, and deleting a preset removes it from the group.

## Related Pages

- [Presets](/core/presets/) — Chat completion presets overview
- [Prompt Groups](/core/presets/prompt-groups) — Group prompt entries inside the Prompt Manager
- [AI Assistant](/advanced/workbench/ai-assistant) — Inspect and adjust preset parameters and prompt entries with AI
