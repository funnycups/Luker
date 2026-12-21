# Shaping RP output with skills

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

Full UI walkthrough lives in [skill management](/features/skills/management).

---

## Related

- [Skills overview](/features/skills/) — what a skill is, scopes, how agents read them
- [Skills in the orchestrator](/features/orchestrator/skills) — making a skill visible to a particular agent
- [Workbench AI Assistant](/features/workbench#ai-assistant) — full AI Assistant capabilities
- [Authoring skills](/features/skills/authoring) — SKILL.md format, frontmatter, multi-file
