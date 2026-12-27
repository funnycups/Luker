---
name: luker-authoring-playbooks
description: Authoring standards and edit workflows for character cards, CardApp boundaries, worldbooks, post-replace worldbook merges, chat-completion presets, user skills, and verified regex scripts.
---

# Luker Authoring Playbooks

Apply these domain conventions whenever creating, restructuring, or merging cards, worldbooks, presets, skills, or regexes.

## 1. Character Card vs WorldBook Layering

- **Character Card (`/character/current/card.json`)**: store persistent core identity (`name`, `description`, `personality`, `scenario`, `first_mes`, `mes_example`, `alternate_greetings`) that applies on every turn.
- **WorldBook (`/worldbooks/all/<book>/entries/<uid>.json`)**: move conditional lore, NPC dossiers, locations, rule subsystems, and situational directives into keyword-triggered or constant worldbook entries so context stays lean and modular.
- Keep `card.json` `data.extensions.world` for the primary bound worldbook and `aux_worlds.json` for secondary bound books.
- Preserve existing user prose and voice; make surgical `wb_edit` changes unless the user explicitly asks for a full rewrite.

## 2. CardApp Authoring Boundary (Hard Rule)

Check `data.extensions.card_app.enabled` on `/character/current/card.json` before editing any character prompt fields:

- When `data.extensions.card_app.enabled === true`:
  - **NEVER** write to `system_prompt` ("Main Prompt") or `post_history_instructions` on `card.json`.
  - Keep all AI-facing instructions, state schemas, and behavioral rules in worldbooks bound via `data.extensions.world` (or `aux_worlds.json`).
  - Use WorldBook `position` cleanly: `0` (before char), `1` (after char), `4` (`atDepth` with `depth` and `role`), `7` (`outlet` with `outletName`). Follow the CardApp state injection convention `position: 4, depth: 4, role: 0` (`depth: 0` is reserved for tone/style refresh), and ensure non-`constant` entries specify a non-empty `key` array.
  - Runtime frontend code for CardApps belongs in CardApp Studio (`public/scripts/extensions/card-app/studio/`), not in `card.json` prose fields.

## 3. Post-Replace WorldBook Merge Playbook

When a character card replacement stages snapshots at `/scratch/post-replace/previous-book.json` and `/scratch/post-replace/incoming-book.json`:

1. Compare both books structurally with `jq` / `diff` in `wb_bash` by `comment`, `key`, and `content` (do not rely on raw `uid` alone, because replaced cards frequently renumber UIDs).
2. Classify entries into:
   - **Unchanged** (keep incoming cleanly),
   - **Upstream updates** (author added/refined lore or fixes),
   - **User customizations** (entries added, tuned, or disabled by the user in `previous-book.json`),
   - **True conflicts** (both user and upstream modified the same entry's rules or prose).
3. Present a concise conflict/merge summary before overwriting if ambiguous; otherwise apply surgical entry updates to `/worldbooks/all/<target_book>/entries/<uid>.json` (or `new.json` for preserved user-only entries) so every edit stays individually inspectable and undoable via `diff3`.

## 4. Preset Tuning & Skill Extraction

- Inspect `/preset/current.json` (check symlink target first to know whether you are editing a global preset or a character-bound preset under `/character/by-avatar/<avatar>/bound-presets/<name>.json`).
- Keep `prompts[]` modular: separate roleplay core rules, formatting constraints, and optional toggles into distinct entries with clear `name`, `role`, `injection_position` (`0` relative, `1` in-chat at `injection_depth` + `injection_order`, `2` attach existing), and explicit `enabled` state in `prompt_order` (`character_id: 100001`).
- Never remove or corrupt built-in marker identifiers (`main`, `worldInfoBefore`, `personaDescription`, `charDescription`, `charPersonality`, `scenario`, `enhanceDefinitions`, `nsfw`, `worldInfoAfter`, `dialogueExamples`, `chatHistory`, `jailbreak`).
- **Extract long procedural rules into Skills**: when a preset or orchestrator agent prompt grows bloated with domain playbooks or reference tables, move that reference material into `/skills/<scope>/<skill_name>/SKILL.md` (with optional `references/*.md`) so runtime agents load it on demand instead of paying constant prompt-token overhead on every turn.
- Keep `wb_prompt_simulate` as the verification step after structural preset or worldbook changes to verify final message ordering and token budget.

## 5. Regex Authoring & Mandatory Verification

- Choose the narrowest scope: character-specific formatting -> `/settings/regex/character.json`, preset-specific tag cleanup -> `/settings/regex/preset.json`, cross-card utility -> `/settings/regex/global.json`.
- Check `/settings/regex/allowlist.json` when adding a character or preset regex; if the character/preset is not allowlisted, note it clearly or enable it when requested.
- Set `placement`, `markdownOnly`, `promptOnly`, `substituteRegex`, and `minDepth`/`maxDepth` intentionally:
  - Display-only cosmetic transforms: `markdownOnly: true, promptOnly: false`.
  - Prompt-only cleanup (e.g. stripping thinking blocks from history): `markdownOnly: false, promptOnly: true`.
  - Avoid catastrophic backtracking (nested quantifiers like `(a+)+`, unbounded `[\s\S]*.*` alternations); scripts taking `>= 500ms` auto-pause for the session.
- **Mandatory verification**: after creating or editing any regex script, run `wb_regex_test` against real message text (`floor_index` or representative `sample_text`) and verify `matched`, `output`, and `elapsedMs` before reporting completion.

## 6. Theme Customization, Custom CSS & Custom Fonts

- Never attempt to edit `/themes/builtin/<name>/` directly (read-only). Check `/themes/active.json` first; if a built-in theme is active, copy it via `cp -r /themes/builtin/<name> /themes/user/<newName>` and activate it by writing `/themes/active.json`.
- Inspect `/runtime/code/public/style.css` and `/runtime/code/public/css/` with `rg -n` to target real Luker CSS custom properties and selectors rather than inventing selectors.
- Edit color tokens/palettes in `/themes/user/<name>/theme.json` and stylesheet rules in `/themes/user/<name>/custom.css`.
- When the user attaches a font file (`.woff2`, `.woff`, `.ttf`, `.otf`), install it via `cp /attachments/<file> /assets/fonts/<file>`, read `/assets/fonts/catalog.json` to get the generated `family` (`LukerFont_<id>`), and wire it into `theme_overrides` or `custom.css`.
- When a browser tab is online, verify visual/layout changes with `wb_app_snapshot` or `wb_app_capture`.

## 7. CardApp Workspace & Media Asset Organization

- Edit CardApp source files directly under `/character/by-avatar/<avatar>/card-app/**` (HTML, JS, CSS, JSON, or static assets) and keep CardApp enablement metadata in `card.json` (`data.extensions.card_app`); changes reload an active CardApp automatically.
- Swap a character's portrait safely via `cp /attachments/<img.png> /character/by-avatar/<avatar>/avatar.png` (preserves all embedded V2/V3 card metadata).
- Organize user backgrounds (`/assets/backgrounds/`), user avatars (`/assets/avatars/`), and character expression sprites (`/assets/sprites/<character>/`) with standard `mkdir`, `cp`, `mv`, and `rm` commands.

## Avoid

- Do not paste live lorebook entry bodies or raw `uid` numbers into reusable orchestrator/agent `systemPrompt` text; instruct runtime agents to look up entries by stable `comment` or `key`.
- Do not write unverified regexes or untested JSON mutations without checking structural output.
- Do not copy bloated multi-hundred-line rules verbatim across multiple agent presets when a shared User Skill fits cleanly.
