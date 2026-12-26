# Skills

::: tip What Orchestrator Skill Binding Does
Skill binding controls which installed Skills each orchestration agent can see and load on demand, keeping system prompts focused while letting character-card Skills override global defaults.
:::

::: quick
## Path A: Create and Bind a Skill via AI Assistant (Recommended) {#quick-path-a}

1. Press `Alt+W` (or open wand menu → **Workbench**) and click **AI Assistant**.
2. Paste a prompt naming both the rule and which agents should see it, then click **Send**:

```text
Create a global Skill named dialogue-pacing that keeps dialogue crisp and bans summarizing emotions at the end of a reply, and make it visible to every agent in Director mode.
```

3. Expand the inline unified diff card beneath the reply to confirm the Skill file and agent binding, or click **Undo** to revert.

![Skill created and attached automatically inside Workbench AI Assistant](/images/skills/ai-assistant-skill-created.png)

## Path B: Attach an Existing Skill Manually {#quick-path-b}

1. Make sure at least one Skill is installed (open **Workbench → Orchestration → Setup → Manage skills... → Browse bundled** to install a shipped Skill if needed).
2. Open **Workbench → Orchestration → Setup** (to edit the shared list for all agents) or click **Flow** and select one specific agent (such as the voice reviewer).
3. Scroll to the **Skill** list, open the Skill dropdown, pick the Skill name, and click add so its chip appears in the list.
4. Click **Save**.

![Director editor showing a newly attached Skill chip in the Skill list](/images/skills/rp-demo-11-director-chip-added.png)

## Verify Runtime Visibility {#quick-verify}

1. Send a chat message to trigger an orchestration run.
2. Open the floating **Run panel** and expand the target agent row to confirm the attached Skill appears in its visible catalog and is read on demand.
:::

::: full
When the orchestrator dispatches an agent, that agent sees only the Skills assigned to it rather than the entire library. For Skill structure and authoring conventions, see [Skills overview](/advanced/skills/).

## Ways to attach a Skill

- **Let AI Assistant bind it**: Ask **Workbench → AI Assistant** to create or edit a Skill and specify visibility—such as "every agent in Director mode" or "only the voice reviewer". It updates the Skill and binds it to the matching agents in one turn with an inline diff card and **Undo** button. See [Shaping roleplay output with Skills](/advanced/recipes/rp-skills-walkthrough).
- **Attach manually**: Open **Workbench → Orchestration → Setup**, or click an agent inside **Flow**, and scroll to the Skill list. Each agent maintains its own list alongside a shared list for all agents. Select a Skill from the dropdown, add it, and save.

![Director editor with the Skill list and a freshly added Skill](/images/skills/rp-demo-11-director-chip-added.png)

## What the agent sees

At dispatch time, the runtime prepends a compact catalog listing each visible Skill's name and description to the agent's system prompt. The agent judges relevance from those descriptions and reads full Skill bodies by name on demand.

When reading a Skill body by name, resolution checks scopes in order: character card, preset, then global, with earlier scopes overriding later ones. A character-scoped Skill overrides a same-named global Skill while that card is active, and switching cards restores the global version.

## Related pages

- [Skills overview](/advanced/skills/) — structure and scopes
- [Managing Skills](/advanced/skills/management) — install, import, delete, and move scopes
- [Authoring Skills](/advanced/skills/authoring) — writing rules for Skill bodies
- [Orchestrator integration](/advanced/skills/orchestrator-integration) — inheritance, wildcards, and deny lists
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — draft Skills and bind them in natural language
- [Shaping roleplay output with Skills](/advanced/recipes/rp-skills-walkthrough) — end-to-end walkthrough
:::
