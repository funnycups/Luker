# Character Cards & WorldBooks Schema Reference

## Character VFS Paths

- `/character/catalog.json` [RO]: compact character list (`avatar`, `name`, `tags`, `creator`, `character_version`, `date_added`).
- `/character/current` -> `/character/by-avatar/<avatar>` (symlink when a solo character is open).
- `/character/by-avatar/<avatar|new>/card.json` [RW]: full hydrated V2 character card. Writing `/character/by-avatar/new/card.json` (auto-unique filename) or a new `<stem>.png/card.json` creates a character card.
- `/character/by-avatar/<avatar>/avatar.png` [RW binary]: character portrait image; copying or writing an image replaces the avatar while preserving embedded V2 card JSON metadata.
- `/character/by-avatar/<avatar>/card-app/**` [RW]: per-character CardApp workspace files (HTML/JS/CSS/JSON and binary assets; supports `mkdir`, `mv`, `rm -r`; rejects `.git`).
- `/character/by-avatar/<avatar>/aux_worlds.json` [RW]: auxiliary worldbook bindings shaped as `{ "extraBooks": string[] }`, backed by `settings.world_info_settings.world_info.charLore` (`Array<{ name, extraBooks }>`).
- `/character/by-avatar/<avatar>/bound-presets/<name>.json` [RW]: character-bound OpenAI preset stored under `data.extensions.luker.chat_completion_preset.presets[]`. Deleting or renaming cascades to `__lc__.*` preset-state cleanup.
- `/character/by-avatar/<avatar>/bound-preset-state/<name>/<namespace>.json` [RW]: Preset State bound to character preset `<name>`.
- `/character/by-avatar/<avatar>/state/<namespace>.json` [RW]: Character State per namespace.
- Lifecycle operations: `mv /character/by-avatar/<old>.png /character/by-avatar/<new>.png` renames atomically (migrating chats, CardApp files, sprites, skills, group references, and settings); `rm -r /character/by-avatar/<avatar>` deletes via pinned Trash-backed Undo.

## Character V2 `card.json` Fields

Storage identity (`avatar`) is preserved on write; transient flags (`shallow`, `json_data`) are ignored.

| Field (top-level / `data.*`) | Type | Purpose |
|---|---|---|
| `name` | `string` | Display name |
| `description` | `string` | Primary character definition |
| `personality` | `string` | Concise personality summary |
| `scenario` | `string` | Scene/setting context |
| `first_mes` | `string` | Opening greeting |
| `mes_example` | `string` | Example dialogue turns |
| `creator_notes` | `string` | Author notes (not injected unless explicitly matched) |
| `system_prompt` | `string` | Character Main Prompt override (forbidden to edit when CardApp is enabled) |
| `post_history_instructions` | `string` | Post-history override (forbidden to edit when CardApp is enabled) |
| `alternate_greetings` | `string[]` | Additional swipeable opening greetings |
| `tags` | `string[]` | Character tags |
| `creator`, `character_version`, `talkativeness`, `fav` | scalar | Metadata and group-chat talkativeness |
| `data.depth_prompt` | `{ prompt, depth, role }` | Character note injected at depth |
| `data.character_book` | `object` | Embedded V2 lorebook payload (exported/imported with card) |
| `data.extensions.world` | `string` | Primary bound worldbook name |
| `data.extensions.regex_scripts` | `RegexScriptData[]` | Character-scoped regex scripts (also mounted at `/settings/regex/character.json`) |
| `data.extensions.card_app` | `{ enabled, ... }` | CardApp runtime config; when `enabled: true`, keep AI prompts in bound worldbooks |
| `data.extensions.luker.chat_completion_preset` | `object` | Character-bound presets container (edit via `bound-presets/<name>.json`) |
| `data.extensions.<ext>` | `any` | Extension-specific character metadata (first-party or third-party) |

## WorldBook VFS Paths

- `/worldbooks/bound.json` [RO]: ordered map of books currently active for the open chat (global, primary card, aux card, chat, persona, preset).
- `/worldbooks/bound/<book>` [RO]: symlinks -> `../all/<book>` for fast `rg` across active books only.
- `/worldbooks/all/<book_name>/book.json` [RW]: full `{ entries, extensions }` document (batch writes decompose into per-entry ledger items).
- `/worldbooks/all/<book_name>/meta.json` [RW]: top-level metadata & `extensions.*` excluding `entries`.
- `/worldbooks/all/<book_name>/entries/<uid>.json` [RW]: single entry JSON. Write `entries/new.json` or an unused integer `<uid>.json` to allocate; `rm` deletes.
- Atomic rename: `mv /worldbooks/all/<old> /worldbooks/all/<new>` renames the worldbook and updates bound character cards and global/character worldbook references atomically (Undo reverts both the rename and all updated bindings).

## WorldBook Entry Schema (`newWorldInfoEntryDefinition`)

Writes canonicalize aliases (`enabled` -> `disable: !enabled`, `selective_logic` -> `selectiveLogic`, `exclude_recursion` -> `excludeRecursion`, `prevent_recursion` -> `preventRecursion`, `delay_until_recursion` -> `delayUntilRecursion`) and ensure `entry.uid` matches its map key.

| Field | Default | Meaning |
|---|---|---|
| `uid` | integer | Map key & entry identifier (book-local) |
| `key` | `[]` | Primary activation keywords (`string[]`, supports `/regex/flags`) |
| `keysecondary` | `[]` | Secondary keywords evaluated when `selective: true` |
| `comment` | `""` | Human-readable title / memo |
| `content` | `""` | Injected entry text |
| `constant` | `false` | Always active (ignores keywords; still obeys `disable` and budget unless `ignoreBudget: true`) |
| `vectorized` | `false` | Activated via vector similarity |
| `selective` | `true` | Enable `keysecondary` evaluation with `selectiveLogic` |
| `selectiveLogic` | `0` | `0` `AND_ANY`, `1` `NOT_ALL`, `2` `NOT_ANY`, `3` `AND_ALL` |
| `order` | `100` | Insertion priority / tie-breaking order |
| `position` | `0` | Insertion anchor (see enum table below) |
| `depth` | `4` | Depth from chat tail when `position === 4` (`atDepth`) |
| `role` | `0` | Role when `position === 4`: `0` `SYSTEM`, `1` `USER`, `2` `ASSISTANT` |
| `outletName` | `""` | Named outlet key when `position === 7` (`outlet`) |
| `disable` | `false` | Disables entry when `true` |
| `ignoreBudget` | `false` | Bypasses World Info token budget cap |
| `excludeRecursion` | `false` | Cannot be triggered by other entries' text during recursive scan |
| `preventRecursion` | `false` | Entry's own content will not trigger further recursive entries |
| `delayUntilRecursion` | `0` | Minimum recursion step before entry can activate |
| `probability` / `useProbability` | `100` / `true` | Activation probability percentage (0–100) |
| `scanDepth` | `null` | Per-entry scan depth override (`null` inherits global) |
| `caseSensitive`, `matchWholeWords`, `useGroupScoring` | `null` | Per-entry matching overrides (`null` inherits global) |
| `matchPersonaDescription`, `matchCharacterDescription`, `matchCharacterPersonality`, `matchCharacterDepthPrompt`, `matchScenario`, `matchCreatorNotes` | `false` | Scan additional prompt fields beyond chat history |
| `group`, `groupOverride`, `groupWeight` | `""`, `false`, `100` | Mutual-exclusion inclusion group |
| `sticky`, `cooldown`, `delay` | `null` | Timed activation persistence, cooldown turns, and initial chat-length delay |
| `automationId` | `""` | Optional automation / script binding tag |
| `triggers` | `[]` | Allowed generation types filter (empty = all) |
| `characterFilter` | `[]` | Character inclusion/exclusion filter rules |

### `world_info_position` Enum

| Value | Constant | Placement |
|---|---|---|
| `0` | `before` | Before Character Definition (`worldInfoBefore`) |
| `1` | `after` | After Character Definition (`worldInfoAfter`) |
| `2` | `ANTop` | Before Author's Note |
| `3` | `ANBottom` | After Author's Note |
| `4` | `atDepth` | In-chat at `depth` with `role` (`0` system / `1` user / `2` assistant) |
| `5` | `EMTop` | Before Example Messages |
| `6` | `EMBottom` | After Example Messages |
| `7` | `outlet` | Named `{{outlet::<outletName>}}` slot |
