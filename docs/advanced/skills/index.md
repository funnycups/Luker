# Skills

::: tip What Skills Do
Skills package writing rules, voice conventions, and specialized playbooks into modular named folders (`SKILL.md`) that agents read on demand by name—keeping agent system prompts lean and reusable across characters, presets, and Workbench.
:::

::: quick
## Step 1: Open the Unified Skill Manager {#quick-open}

1. Press `Alt+W` (or open wand menu → **Workbench**).
2. Choose the entry matching your target scope:
   - For **AI Assistant** workflows, go to **Workbench → Settings → Skills** and click **Manage skills...** (opens directly on **Workbench** scope).
   - For roleplay, preset, orchestration, or character Skills, go to **Workbench → Orchestration → Setup** and click **Manage skills...**.

## Step 2: Install Shipped Bundled Skills {#quick-bundled}

1. Click the **Browse bundled** tab at the top of the Skill Manager popup.
2. Click **Install this** on any single shipped Skill you want, or click **Install all bundled** at the top to install the full roleplay and Workbench set at once.

![Browse bundled tab showing Install this actions](/images/skills/manager-bundled-tab.png)

## Step 3: Create Your Own Custom Skill {#quick-create}

1. Switch to the **Installed** tab and click **Create new**—or open [AI Assistant](/advanced/workbench/ai-assistant) to draft, edit, and install a Skill in natural language with line-level diff preview and Undo.
2. Enter a lowercase slug for `name` (such as `dialogue-discipline`), a one-sentence `description`, and choose a scope (**Global**, **Workbench**, **Preset**, **Orchestrator preset**, or **Character**).
3. Replace the template body in `SKILL.md` with direct rules—for example:

```markdown
---
name: dialogue-discipline
description: Keep roleplay dialogue concise and grounded without summary conclusions.
---

# dialogue-discipline

1. Write character speech from immediate sensory perception and motivation.
2. End scenes on a concrete action or spoken line rather than a thematic summary.
```

4. Click **Save**.

## Step 4: Verify Scope and Attach to Agents {#quick-verify}

1. Return to the **Installed** tab and filter by your chosen scope to confirm the new Skill appears with its description and size badge.

![Installed tab listing Skills with scope badges and row actions](/images/skills/manager-installed-tab.png)

2. To control which orchestration agents see the Skill at runtime, open **Workbench → Orchestration → Setup** (or click an agent in **Flow**), add the Skill chip to its **Skill** list, and click **Save**.
:::

::: full
A Skill is a knowledge pack an agent reads on demand. Putting every writing rule, voice convention and anti-formula checklist into one enormous system prompt makes the prompt hard to maintain and duplicates it across agents. Skills split those rules into named packs that agents read only when needed.

Luker's Skill format is compatible with Anthropic Claude Skills: a `SKILL.md` plus optional sub-files. The orchestrator's default Director profile is built this way: the main agent keeps a thin identity prompt, while writing rules live in Skills and are read by name.

## Structure

A Skill is a directory:

```text
my-skill/
├── SKILL.md          # required: frontmatter and body
├── references/       # optional: longer reference material
├── examples/         # optional: real examples
└── assets/           # optional: attachments
```

`SKILL.md` starts with YAML frontmatter; `name` and `description` are required. The body is what the agent reads, so write it as direct, actionable rules rather than encyclopedia prose.

## Scope

A Skill lives in one of the following scopes:

| Scope | When it applies | Use |
| --- | --- | --- |
| Global | Always visible to RP agents | Shared writing rules, anti-formula lists, common methods |
| Workbench | Loaded by Workbench **AI Assistant** | Troubleshooting guides, authoring conventions, and custom Workbench workflows |
| Preset | While that chat-completion preset is selected | Rules tied to one preset |
| Orchestrator preset | While that orchestration profile is active | Rules bundled with one orchestration profile |
| Character | While that character card is loaded | Character-specific setting, voice, in-world language |

Same-named Skills for roleplay agents override in the order character, orchestrator preset, preset, global. Workbench-scoped Skills stay isolated from roleplay agent resolution and are loaded by **AI Assistant** alongside any global Skills explicitly enabled in **Workbench → Settings → Skills**. References use only the name, not the scope, so moving a Skill between scopes keeps references intact.

Skills in preset and character scope are exported with the preset or card, so the recipient does not install them separately.

```d2
direction: down

bundled: "Skills shipped with Luker" {
  style.fill: "#fff3e0"
  pop: "Enter global scope on first install" {
    style.fill: "#fffde7"
  }
}

user: "Locally installed skills" {
  style.fill: "#e1f5ff"
  fs: "Global / preset / character" {
    style.fill: "#fffde7"
  }
}

profile: "Orchestrator profile" {
  style.fill: "#e8f5e9"
  mode: "Mode-level visibility" {
    style.fill: "#fffde7"
  }
  agent: "Agent-level visibility" {
    style.fill: "#fffde7"
  }
}

runtime: "Resolver at dispatch time" {
  style.fill: "#fce4ec"
  walk: "Merge by scope precedence" {
    style.fill: "#fffde7"
  }
  policy: "Apply visibility and deny rules" {
    style.fill: "#fffde7"
  }
  catalog: "Build the skill catalog\nfor the agent context" {
    style.fill: "#fffde7"
  }
}

agent: "Running agent" {
  style.fill: "#f3e5f5"
  tools: "Read a skill body by name" {
    style.fill: "#fffde7"
  }
}

bundled.pop -> user.fs: "Import"
user.fs -> runtime.walk
profile.mode -> runtime.policy
profile.agent -> runtime.policy
runtime.walk -> runtime.policy
runtime.policy -> runtime.catalog
runtime.catalog -> agent.tools
```

## How agents see Skills

The orchestrator can limit which Skills each agent sees. At runtime, the names and descriptions of visible Skills are injected as a short catalog; the agent reads the body by name when it needs it. It can only read Skills inside its visible set.

Director's default profile binds the right Skills to each agent. Other modes show every installed Skill by default, and you can narrow that in **Workbench → Orchestration**.

## Writing entries

- **Skill manager** under **Workbench → Settings → Manage skills...** or **Workbench → Orchestration → Setup → Manage skills...** — install, edit, rename, move scope, delete.
- **Inline skill editor** — file tree and Markdown editor for `SKILL.md` and sub-files.
- **Import / export** — bundle a preset's or character's skills when you export it, and install bundled skills on import. See [Skill management](/advanced/skills/management).
- **Workbench AI Assistant** — ask [AI Assistant](/advanced/workbench/ai-assistant) to draft a skill or extract a writing rule from a preset or agent prompt into a skill.

## Bundled Skills

Luker ships both roleplay Skills (anti-formula writing, character voice, output discipline, and event summaries, seeded into the `global` scope) and Workbench Assistant Skills covering Luker data structures, troubleshooting, authoring playbooks, and UI navigation (seeded into the `workbench` scope). All bundled Skills can be browsed, installed individually, or restored in **Browse bundled**.

## Next steps

- [Authoring Skills](/advanced/skills/authoring) — directory layout, frontmatter and body
- [Managing Skills](/advanced/skills/management) — install, import, edit and bundle
- [Orchestrator integration](/advanced/skills/orchestrator-integration) — show specific Skills to specific agents
:::
