# Skills

When the orchestrator dispatches an agent, that agent only sees the Skills you have made visible to it, not the whole library. This page explains how to attach a Skill to a specific agent.

For what a Skill is and how to write one, see [the Skills overview](/features/skills/).

## Ways to attach a Skill

**Let AI Assistant do it (recommended).** When you ask **Workbench → AI Assistant** to write or edit a Skill, say who should see it — "every agent in Director mode" or "only the voice reviewer". It creates or updates the Skill and binds it to the right agents in the same turn, with an inline diff and Undo button. See [Shaping roleplay output with Skills](/recipes/rp-skills-walkthrough).

**Attach it yourself.** Open **Workbench → Orchestration → Setup** (or select an agent in **Flow**) and scroll to the Skill list. Each agent has its own list, and a shared list applies to every agent. Pick a Skill from the dropdown, add it, then save.

![Director editor with the Skill list and a freshly added Skill](/images/skills/rp-demo-11-director-chip-added.png)

If you are unsure which list to use, let **AI Assistant** decide.

## What the agent sees

At dispatch time the runtime prepends a short catalog to the agent's system prompt: names and descriptions only, no bodies. The agent judges which one is relevant and reads the body by name when it needs it.

The catalog lists names only. Bodies resolve in the order character card, preset, global, with later scopes overridden by earlier ones. A character-scoped Skill therefore overrides a global Skill of the same name while that card is loaded, and the global version returns when you switch cards.

## Related pages

- [Skills overview](/features/skills/) — structure and scopes
- [Managing Skills](/features/skills/management) — install, import, delete and move scopes
- [Authoring Skills](/features/skills/authoring) — writing rules for Skill bodies
- [Orchestrator integration](/features/skills/orchestrator-integration) — inheritance, wildcards and deny lists
- [Workbench AI Assistant](/features/workbench#ai-assistant) — let the AI write Skills and bind them for you
- [Shaping roleplay output with Skills](/recipes/rp-skills-walkthrough) — end-to-end walkthrough
