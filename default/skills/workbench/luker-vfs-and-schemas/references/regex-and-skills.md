# Regex Scripts & User Skills Schema Reference

## Regex VFS Paths

| Path | Mode | Backing Store |
|---|---|---|
| `/settings/regex/allowlist.json` | RW | `{ character_allowed_regex: string[], preset_allowed_regex: Record<apiId, string[]> }` |
| `/settings/regex/global.json` & `global/<id>.json` | RW | `extension_settings.regex` (priority `GLOBAL = 0`) |
| `/settings/regex/preset.json` & `preset/<id>.json` | RW | Active preset `extensions.regex_scripts` (honors global vs character-bound origin; priority `PRESET = 2`) |
| `/settings/regex/character.json` & `character/<id>.json` | RW | Active character `data.extensions.regex_scripts` (priority `SCOPED = 1`) |
| `/settings/regex/plugin.json` | RO | Live runtime plugin regex providers (fetched via Page Bridge when tab online) |

## `RegexScriptData` Schema

| Field | Type | Meaning |
|---|---|---|
| `id` | `string` | UUID identifying the script |
| `scriptName` | `string` | Display name |
| `findRegex` | `string` | Regex pattern string (supports `/pattern/flags` format) |
| `replaceString` | `string` | Replacement template (supports `$1`, `{{match}}`, multiline HTML/CSS) |
| `trimStrings` | `string[]` | Substrings stripped from match before replacement |
| `placement` | `number[]` | Where script executes (see enum below) |
| `disabled` | `boolean` | Disables script when `true` |
| `markdownOnly` | `boolean` | When `true`, affects displayed chat rendering only (prompt untouched) |
| `promptOnly` | `boolean` | When `true`, affects outbound prompt assembly only (display untouched) |
| `pluginLanes` | `Array<'request' \| 'reply'>` | Optional plugin request/reply application points |
| `runOnEdit` | `boolean` | Re-run when editing existing messages |
| `substituteRegex` | `0 \| 1 \| 2` | Macro substitution in `findRegex`: `0` `NONE`, `1` `RAW`, `2` `ESCAPED` |
| `minDepth` | `number \| null` | Minimum depth from chat tail (inclusive) |
| `maxDepth` | `number \| null` | Maximum depth from chat tail (inclusive) |
| `allowSlow` | `boolean` (optional) | Exempts script from ReDoS session auto-pause |

### `regex_placement` Enum

| Value | Constant | Target |
|---|---|---|
| `0` | `MD_DISPLAY` | Deprecated — do not use |
| `1` | `USER_INPUT` | User messages |
| `2` | `AI_OUTPUT` | Assistant messages |
| `3` | `SLASH_COMMAND` | Slash command output |
| `5` | `WORLD_INFO` | Activated World Info entries |
| `6` | `REASONING` | Model reasoning / thinking blocks |

### Allowlist & ReDoS Protection

- **Execution gates (`allowlist.json`)**:
  - Character regexes only execute when `character.avatar` is listed in `character_allowed_regex`.
  - Preset regexes only execute when the preset's allow key is listed in `preset_allowed_regex[apiId]`.
- **ReDoS auto-pause**: every regex run is timed; a script taking `>= 500ms` (`REGEX_HARD_THRESHOLD_MS`) on a single run is paused for the remainder of the session unless fixed or explicitly marked `allowSlow: true`.
- Always verify patterns via `wb_regex_test` (runs inside Luker's isolated WebWorker sandbox with `AbortSignal`).

## Skills VFS Paths & Canonical Scopes

Matches `src/skills/scope.js` (`encodeScopePath` / `decodeScopePath`) and `<userRoot>/skills/` 1:1 (all 5 scopes are `[RW]`):

| Scope Kind | VFS Path | Notes |
|---|---|---|
| `workbench` | `/skills/workbench/<skill_name>/...` | Workbench Agent skills (auto-seeded from `default/skills/workbench/`, isolated from Orchestrator RP and main RP chat) |
| `global` | `/skills/global/<skill_name>/...` | Shared across all sessions |
| `preset` | `/skills/preset/<preset_name>/<skill_name>/...` | Keyed by `<preset_name>` only (no `apiId` segment) |
| `orch-preset` | `/skills/orch-preset/<mode>/<preset>/<skill_name>/...` | `<mode>` must be `spec`, `agenda`, `loop`, or `director` |
| `character` | `/skills/character/<avatar>/<skill_name>/...` | Scoped to a specific character avatar file |

### Skill Package & Frontmatter Rules (`src/skills/frontmatter-parser.js`)

- Root file must be `SKILL.md` starting with YAML frontmatter fenced by `---` lines.
- `name`: required, lowercase ASCII matching `/^[a-z0-9_-]+$/`, max 128 chars, and **must equal `<skill_name>` directory name**.
- `description`: required non-empty string summarizing when and why to load the skill.
- Optional `license`, `metadata.author`, `metadata.tags` (string array). Omit version/changelog bookkeeping.
- Auxiliary files (e.g. `references/*.md`) live alongside `SKILL.md` in the skill folder.
- Creating `<skill_name>/SKILL.md` installs the skill; editing updates files in place; deleting `SKILL.md` or the skill directory deletes the skill and invalidates the skill memory index automatically.
