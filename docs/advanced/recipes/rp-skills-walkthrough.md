# Shaping RP output with skills

::: tip What This Walkthrough Covers
How to add a custom writing-discipline Skill to Director orchestration—either by describing the rule to **Workbench → AI Assistant** for automatic creation and binding, or by authoring `SKILL.md` manually in the Skill Manager.
:::

::: quick
## Path A: Have AI Assistant Create and Bind the Skill (Recommended) {#quick-path-a}

1. Press `Alt+W` (or open wand menu → **Workbench**) and click **AI Assistant** (or click the **AI** button inside **Orchestration**).

![Workbench AI Assistant ready for input](/images/skills/ai-assistant-skill-opened.png)

2. Paste and send a plain writing-discipline instruction naming who should see it:

```text
Write a global Skill that prevents stiff translated-Chinese phrasing in Director mode—avoid "当……的时候" sentence stems, stop splitting clauses with "——" dashes, and prefer "是吧" over "是吗". Make it visible to every agent in Director mode.
```

3. Expand the inline unified diff card beneath the reply to verify the created `SKILL.md` and Director binding. Click **Undo** if any line needs adjustment, or send a follow-up in the same chat to refine the rule.

![Skill created and bound in Workbench AI Assistant with inline diff](/images/skills/ai-assistant-skill-created.png)

## Path B: Write and Attach the Skill Manually {#quick-path-b}

1. Open **Workbench → Orchestration → Setup** and click **Manage skills...**.
2. Click **Create new**, enter a lowercase slug for **Name** (for example `natural-dialogue`), a one-line **Description**, and select **Global** (or **Character**).
3. Replace the template body in the inline editor with your concrete rules and `✗` / `✓` examples, then click **Save**.

![Inline Skill editor with file tree and SKILL.md body](/images/skills/rp-demo-8.5-editor-body-pasted.png)

4. Return to **Workbench → Orchestration → Setup** (for all agents) or **Flow** (for a specific agent), pick the new Skill from the **Skill** dropdown, add its chip, and click **Save**.

![Skill chip added to the Director visible Skill list](/images/skills/rp-demo-11-director-chip-added.png)

## Verify in a Live Turn {#quick-verify}

Send a roleplay message in chat, open the floating **Run panel**, and expand the voice reviewer or lead writer row to confirm the new Skill appears in its catalog and guides the turn.
:::

::: full
Skills are knowledge packs your agents read on demand. The Director hands each dispatched sub-agent a short list of the Skills it may consult, plus tools to pull a Skill's content when relevant. That's the whole mechanism.

The hard part is writing a skill that actually changes how the agents write. Luker ships a bundled set as a starting point. One of the voice rules states that every character, including cold archetypes such as androids and three-no types, must be written as a living being first; it bans observation and analysis at emotional moments, such as *"she noted that his pupils dilated"*. The rule is already part of the default Director configuration, so every dispatched sub-agent sees it.

When the bundled set doesn't cover a discipline you care about, you add your own: let **Workbench → AI Assistant** write one for you (recommended), or write it by hand.

---

## Let AI Assistant write it

Open **Workbench** (`Alt+W` or wand menu → **Workbench**) → **AI Assistant** (or click **AI** in **Orchestration**).

![AI Assistant opened, composer ready](/images/skills/ai-assistant-skill-opened.png)

Type what you want in the composer — a plain sentence:

> Write a skill that keeps the director from stiff translated-Chinese phrasing — no "当……的时候" stem, no "——" dash-splitting sentences, prefer "是吧" over "是吗"。Make sure every agent in director mode sees it.

Hit **Send**. **AI Assistant** drafts `SKILL.md`, installs it into the chosen scope, and attaches it where every agent in Director mode sees it. An inline collapsible diff card and **Undo** button appear beneath the reply so you can inspect every modified line or roll back the turn:

![Skill created and bound in AI Assistant](/images/skills/ai-assistant-skill-created.png)

The next time you send a roleplay message, the relevant sub-agent, in this case the voice reviewer, sees the new rule in its visible list and consults it during the run.

To refine the skill (add a rule, loosen a constraint, rename), keep talking in the same session. Every turn records its own line-by-line diff and stays independently undoable in **Change history**.

---

## Write it by hand (advanced)

Useful when you already know which sections you want, prefer typing the Markdown yourself, and don't want an LLM padding it.

In **Workbench → Orchestration → Setup**, click **Manage skills...**, then **Create new**. Fill in name / description / scope and the flow lays down a template `SKILL.md` and opens the inline editor:

![Inline skill editor — file tree + body pane](/images/skills/rp-demo-8.5-editor-body-pasted.png)

Replace the template body with what you want. For shape, open any bundled skill as a reference — they use bilingual sections, `✗` / `✓` example contrasts, and a Self-check block at the end. Save, then return to **Orchestration → Flow** or **Setup** and add the new skill to its visible list.

Full UI walkthrough lives in [skill management](/advanced/skills/management).

---

## Related

- [Skills overview](/advanced/skills/) — what a skill is, scopes, how agents read them
- [Skills in the orchestrator](/advanced/orchestrator/skills) — making a skill visible to a particular agent
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — full AI Assistant capabilities
- [Authoring skills](/advanced/skills/authoring) — SKILL.md format, frontmatter, multi-file
:::
