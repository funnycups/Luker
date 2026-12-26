# Orchestrator Integration

::: tip What Orchestrator Skill Integration Does
Per-mode and per-agent Skill lists control which Skills each orchestrated agent sees in its runtime catalog, supporting inheritance, explicit additions, and deny overrides.
:::

::: quick
## Path A: Set Mode-Level and Per-Agent Visibility Manually {#quick-manual}

1. Press `Alt+W` (or open wand menu → **Workbench**) and click **Orchestration**.
2. Pick the target execution mode in the topbar mode selector (each mode stores its own Skill visibility policy).
3. To set the shared default list for every agent in this mode, open **Setup**, scroll to the shared **Skill** row, select a Skill from the dropdown, add it, and click **Save**.
4. To customize one specific agent, click **Flow** and select that agent (or expand it in **Setup**), then edit its **Skill** chips:
   - **Append to mode defaults**: keep the inherit marker at the start and add extra Skills from the dropdown.
   - **Replace mode defaults completely**: remove the inherit marker and add only the exact Skills this agent may read.
   - **Block one inherited Skill**: add that Skill to the agent's deny list (deny always wins over visibility).
5. Click **Save**.

![Adding a Skill chip to an agent list in the Orchestration editor](/images/skills/rp-demo-11-director-chip-added.png)

## Path B: Update Agent Bindings via AI Assistant {#quick-ai}

1. Open **Workbench → AI Assistant**.
2. Paste a plain instruction specifying the mode, agent, and Skill names, then click **Send**:

```text
In Director mode, keep the shared Skill list on all agents, add dialogue-discipline only to the voice reviewer, and hide event-summary-rules-zh from the lead writer.
```

3. Inspect the inline diff card beneath the reply and click **Undo** if any change needs adjustment.

![AI Assistant binding Skills with an inline unified diff card](/images/skills/ai-assistant-skill-created.png)

## Verify Runtime Catalog {#quick-verify}

Send a chat message, open the floating **Run panel**, and expand the target agent row to confirm its visible catalog includes only the Skills allowed by its effective policy.
:::

::: full
Every agent in the orchestrator has a Skill list that decides which knowledge packs it can read at runtime.

## Editing an agent's Skills

In **Workbench → Orchestration**, select an agent in **Flow** (or open **Setup**) to edit its **Skill** list:

- **Inherit marker**: use the mode's default list.
- **Named entries**: Skills this agent can also see. Remove one by selecting it; add one from installed Skills.
- **Deny list**: Skills this agent must not see. Deny takes precedence over visibility.

The shared **Skill** row under **Setup** is the mode default and applies to every agent in that mode. Editing one agent changes only its override.

Switching execution mode re-renders the Skill rows from that mode's configuration. Each mode keeps its own policy.

## How the lists combine

- No agent list: inherit the mode default.
- Agent list starts with the inherit marker: keep the mode default and append the rest.
- Agent list does not start with the marker: replace the mode default.
- Deny lists from both levels are combined, and a denied name wins.

## What the agent sees

At runtime, the names and descriptions of visible Skills are added to the agent's context as a short catalog. The agent reads a body by name when needed and can search within a Skill. It can only access Skills in its visible set.

## Missing Skills

Skills are referenced by name. If one is renamed, deleted or not installed, the runtime skips it at dispatch time; the agent does not see it, and dispatch still succeeds. The editor greys out the entry and marks it missing.

An orchestration still runs when Skills shipped with a card or preset are not all installed. References recover once the missing Skill is installed.

## Editing with AI

[Workbench AI Assistant](/advanced/workbench/ai-assistant) can change bindings in natural language. Describe which agent should see which Skills, and it updates the profile directly with an inline diff and Undo button.

## Related pages

- [Skills overview](/advanced/skills/) — what Skills are, scopes and visibility
- [Authoring Skills](/advanced/skills/authoring) — write your own
- [Managing Skills](/advanced/skills/management) — install, move, delete
- [Director mode](/advanced/orchestrator/director) — the bundled multi-agent profile with full Skill integration
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — change the policy in natural language
:::
