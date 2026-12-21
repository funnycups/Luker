# Building a card-specific orchestration

This walkthrough turns a card with strict output-format requirements into a dedicated orchestration: generate a workflow from one sentence, diagnose AI clichés and refine prompts and Skills, then have **Workbench → AI Assistant** write a format-checking tool.

No prompt engineering or sub-agent plumbing is needed. The example uses a community card with strict formatting and a busy variable system; the method applies to any card with format constraints or a specific setting.

---

## One sentence, one tailored orchestration

After importing and selecting the card, open **Workbench** (`Alt+W`, wand menu → **Workbench**, or **Extensions → Orchestrator → Open in Workbench**) and switch to **Orchestration**.

![Orchestration workspace](/images/recipes-card-customization/01-editor-opened.png)

Check **Setup** to verify which card and execution mode are active, and whether you are editing the **Global** or **Character-only** profile. Next, switch to **Workbench → AI Assistant** (or click **AI** in the topbar) and ask it to update this character's card-level orchestration override — leaving other cards untouched.

![AI Assistant opened](/images/recipes-card-customization/02-ai-assistant-opened.png)

In the composer, type one sentence describing what should change:

> Build a dedicated character-scoped orchestration override for this card. Replace the global defaults wherever the card needs something different.

Click **Send**. **AI Assistant** reads the card, bound world book, and visible skills, then rewrites the lead writer's prompt, adds sub-agents tailored to this card, and adjusts the visible-skill set. Changes apply live and display an inline collapsible unified diff card with an **Undo** button beneath the reply:

![Inline diff card in AI Assistant](/images/recipes-card-customization/03-ai-assistant-diff.png)

Expand the line-by-line diff to inspect every change, or click **Undo** at any time to revert only this turn's edits while keeping newer independent changes intact.

After finishing the updates, **AI Assistant** summarizes what changed and why the new flow fits this card.

![AI Assistant summary](/images/recipes-card-customization/05-ai-assistant-summary.png)

At this point the card has a dedicated orchestration, and the next message we send to it uses this configuration.

---

## Diagnose clichés from run traces and refine

A tailored orchestration does not guarantee good prose — the LLM still falls into its own tells. The Chinese-RP community groups these tells under the term **八股**. The most common family is **numeral + classifier counting**:

- Action slicing: a continuous motion is chopped into countable steps — "stitched it back inch by inch" ("一寸一寸往回缝"), "burrowed half an inch and stopped" ("钻了半寸又停住");
- Beat counting: sound and breath get quantified into beats — "three taps, a half-beat pause, then three more" ("三下，停半拍，又三下");
- Degree quantification: vague numerals like "a touch" or "half a measure" stand in for real sensory verbs — "suddenly faded a touch" ("忽然弱了一点"), "faded by half a measure" ("弱了半分").

A single instance is unremarkable, but once a paragraph keeps counting, the prose degrades into AI stage-direction: the reader hears the count rather than someone living through the moment.

Send a test turn in the main chat (or inspect the latest trace under **Workbench → Orchestration → Run**), then click **Not happy with the result? AI diagnosis** in the **Run panel** dock to jump directly into **Workbench → AI Assistant** with the full run trace ready to inspect.

Back in **AI Assistant**, describe the cliché phrase you spotted in the reply:

> In the last run, "连闪了五下" ("flashed five times in a row") turns a visual pulse into a counted beat. Trace why the voice reviewer missed it and add a clean ban rule to the Skill that sub-agent actually loads.

![Root-cause diagnosis](/images/recipes-card-customization/08-improvement-thread.png)

In this round **AI Assistant** grouped the complaint under one umbrella — **classifier-counting cliché** (slicing lived sensation, motion, time, and body into countable "number + classifier" units). Rather than patching the lead writer's prompt with whack-a-mole phrasing bans, it inspected which Skill the review sub-agent actually loads at runtime, wrote the rule into that Skill file with the offending phrase as a counter-example, and surfaced the exact diff for review.

::: warning
Adding literal "don't say X" lines to the lead writer's prompt is whack-a-mole. Have **AI Assistant** inspect the run trace, locate the Skill or reviewer prompt that let the cliché through, and fix the source.
:::

Send another message (or regenerate the floor) and inspect the updated run trace to verify the numeral / classifier counting thinned out.

![Improved run output](/images/recipes-card-customization/09-sim-after.png)

Comparing the two runs side-by-side, the difference is plain — the baseline's repeated "flash → count-occurrences" cadence ("one beat, two beats, a pause, then three more", "flashed three times", "flashed five times in a row") is largely gone from the improved run. If anything still remains, repeat the diagnose-and-refine loop. Two or three rounds is normally enough.

---

## Let AI Assistant write a custom verification tool

This card has a hard rule: replies must end with an `<overall>` summary block and an `<UpdateVariable>` block. When the lead writer gets carried away with the prose, those trailing tags are easy to drop — and then the card's state machinery does not pick up the turn's update, distorting the next round's context.

For requirements like this, describe what you want in plain natural language inside **Workbench → AI Assistant**:

> This card has a format requirement: every reply must end with an `<overall>` tag and an `<UpdateVariable>` tag — please don't let it miss them.

![Describing the format requirement in AI Assistant](/images/recipes-card-customization/11-tool-ai-assistant.png)

**AI Assistant** decides how to fulfill the requirement on its own. This is a format check that code can verify exactly (literal string match), which makes it a fit for an orchestrator **custom tool**. Based on that read, **AI Assistant** produces a coherent change set:

1. **Checks the runtime interface.** It verifies the available runtime interface and documentation rather than guessing.
2. **Writes the read-only verification tool.** It adds an enabled read-only tool to this card's orchestration override whose body inspects the in-flight draft and checks the trailing tags.
3. **Updates the lead writer's prompt** with a rule: the final step before producing the reply calls this tool, and missing tags are filled in before finalizing.

Every change appears in the inline unified diff card beneath the reply. **Because a custom tool runs JavaScript in your browser, expand the diff to inspect the tool body** and confirm it is a read-only check with no side effects — click **Undo** immediately if anything looks unexpected.

![Unified diff for the new custom tool](/images/recipes-card-customization/12-tool-diff.png)

Check **Workbench → Orchestration → Setup → Custom tools** — the new tool is listed and enabled by default.

![Tool now installed](/images/recipes-card-customization/13-tool-installed.png)

Send a test message in chat and inspect the run trace to confirm the lead writer invokes it as instructed:

![Run trace showing the tool being invoked](/images/recipes-card-customization/14-tool-invoked.png)

The trace shows the tool call: the lead writer runs it right after writing to the draft tail, receives the verdict, and decides whether it needs to patch in any missing tag.

---

## Next

- The same loop applies to other card-specific constraints — length targets, OOC conventions, world-specific terminology. Tell **Workbench → AI Assistant** in plain language what "good" looks like, and let it assemble the orchestration for you.
- For everything the `ctx` object exposes inside a custom tool body (`ctx.chat`, `ctx.characters`, etc.), see [Custom tools](/features/orchestrator/custom-tools).
- To grow a new globally-shared discipline as a skill, see [Shaping RP output with skills](/recipes/rp-skills-walkthrough).
- If you want to adjust one of the sub-agents manually, **Workbench → Orchestration** (**Flow** / **Setup**) lets you edit every agent directly.
