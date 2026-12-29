# Preset Pack Protocol (`luker-preset-pack` v1)

The `luker-preset-pack` v1 protocol defines a portable, sanitized JSON envelope for sharing complete Workbench setups (`bundle`) or individual extension configurations (Memory Graph, Multi-Agent Orchestrator, Web Search, and Image Generation) without exposing credentials, private endpoints, local connection bindings, or executable custom tools.

## Envelope Structure

```json
{
  "format": "luker-preset-pack",
  "schemaVersion": 1,
  "kind": "bundle",
  "meta": {
    "id": "story-director-pack",
    "name": "Story Director Setup",
    "description": "Balanced director orchestration paired with long-term memory.",
    "author": "AuthorName",
    "tags": ["roleplay", "director"],
    "createdAt": "2026-12-13T12:00:00.000Z"
  },
  "payload": {
    "modules": {
      "memory": { "...": "..." },
      "orchestrator": { "...": "..." }
    },
    "auxiliaryPreset": "Clean Tool Helper",
    "workbenchPreset": "Clean Tool Helper"
  },
  "featurePresets": {
    "Clean Tool Helper": { "...": "..." }
  }
}
```

### Top-Level Fields

| Field | Required | Description |
|------|----------|-------------|
| `format` | Yes | Must be `"luker-preset-pack"`. |
| `schemaVersion` | Yes | Must be `1`. |
| `kind` | Yes | `"bundle"` for multi-module setups, or any registered extension's `hooks.presetPack.kind` (`"memory"`, `"orchestrator"`, `"search"`, `"image"`). |
| `meta` | Yes | Pack metadata object containing required `name`, optional `id`, `description`, `author`, `tags`, and ISO-8601 `createdAt`. |
| `payload` | Yes | For `"bundle"`, contains `modules` keyed by module `kind` plus optional `auxiliaryPreset` and `workbenchPreset`. For single-module packs, contains that module's validated payload directly. |
| `featurePresets` | No | Map of custom global OpenAI chat completion presets explicitly referenced by the included background features. |

## Security & Sanitization Contract

All exports and imports pass through the shared sanitizer in `public/scripts/lens-shared/model/settings-backup.js` and `pack-utils.js`:

- **Prototype-pollution & call-stack protection** — Any object containing `__proto__`, `constructor`, or `prototype` keys, or nested beyond `MAX_PARSE_DEPTH = 32` (V8 call-stack guard for untrusted JSON), is rejected before module hooks run.
- **Secret and local-binding stripping** — API keys, auth headers, passwords, proxy or backend endpoint URLs (`baseUrl`, `auto_url`, `comfy_url`, `customUrl`, `proxyUrl`), local connection profile bindings (`*ApiPresetName`, `*ProfileId`, `auxiliaryProfile`), and per-chat metadata (`chatOverrides`, `chat_metadata`) are stripped on export and import while preserving local host values during apply or restore.
- **Executable `customTools` stripping** — Any `customTools` definition at any nesting depth in presets or module profiles is stripped recursively with a user-visible warning listing the stripped paths.

## Scoped `featurePresets` Bundling

- **Export** — Collects only custom global OpenAI presets explicitly referenced by included modules, `auxiliaryPreset`, or `workbenchPreset`. Lazy `_summary` global presets are hydrated before export. The user's active main chat preset is never auto-included, virtual references such as `luker:current-preset` and `luker:builtin:*` remain references only, and character-card-bound presets are reported as unbundled notices rather than leaked into global packs.
- **Import** — Bundled presets are saved via `ctx.presets.save(..., { select: false })` so the user's active main chat completion preset never switches. Existing local presets with identical sanitized content are reused verbatim; colliding names with different content are saved under collision-free names such as `<name> (imported)` and every referencing module field is remapped automatically.
- **Atomic rollback** — If any module hook or `saveSettings()` fails mid-apply, all touched extensions, auxiliary and Workbench preset slots, and newly created bundled presets are rolled back cleanly.

## Cross-Entry Resolution

- Importing a `"bundle"` pack inside a single-module entry (such as Memory Graph's **Preset pack** button) extracts only that module's section and its referenced `featurePresets`, surfacing an informational notice.
- Importing a single-module pack in Workbench's top-level **Preset Packs** modal accepts the pack's real `kind` directly.
- Importing a mismatched single-module pack (such as an `"orchestrator"` pack into a `"memory"` entry) fails with a clear diagnostic error.

## Module Payload Schemas

### Memory Graph (`kind: "memory"`)

- Covers `enabled`, `autoExtractionEnabled`, `autoCompressionEnabled`, `recallEnabled`, `extractMode`, `extractConcurrent`, `extractIncludeWorldInfo`, `recallMethod` (`"llm"` or `"rag"`, normalizing legacy `"hybrid"` to `"rag"`), `recallIncludeWorldInfo`, `ragUseRerank`, `ragUseQueryRewrite`, `cadence`, top-level numeric fields (`vectorTopK`, `hybridMaxResults`, `ragDefaultPerTypeK`, `ragScoreThreshold`, `recallInjectPosition`, `recallInjectDepth`, `recallInjectRole`, `lorebookEntryOrderBase`, etc.), `schema` (`tableColumns` and all fields normalized by `normalizeNodeTypeSchema`), `tagFilter`, `prompts` (preserving required template markers such as <span v-pre>`{{nodes}}`</span> and <span v-pre>`{{edges}}`</span> on `extractTemplate`), and `presetBindings` (`extract`, `recall`, `ragRewrite`, `request`).

### Multi-Agent Orchestrator (`kind: "orchestrator"`)

- Covers `enabled`, `executionMode` (`"spec"`, `"single"`, `"agenda"`, `"loop"`, `"director"`), `singleAgentModeEnabled`, `pauseMemoryAutoTasks`, `activePresetId`, `presetEntry`, `runtime`, and `presetBindings` (`llmNode`, `request`).
- Imported mode profiles are installed into isolated `pack-*` library slots without overwriting factory presets or unrelated user profiles.

### Web Search (`kind: "search"`)

- Covers `enabled`, `preRequestEnabled`, `provider` (validated against `SEARCH_PROVIDERS`), `safeSearch`, `includeWorldInfoWithPreset`, `defaultMaxResults`, `defaultVisitMaxChars`, `toolCallRetryMax`, `lorebookPosition`, `lorebookDepth`, `lorebookRole`, `lorebookEntryOrder`, `agentSystemPrompt`, non-secret per-provider flags, and `presetBindings.agent`.

### Image Generation (`kind: "image"`)

- Covers modern AI Illustration settings (`enabled`, `autoGenerate`, `currentPresetId`, `presets[]`, `contextMessageCount`, `maxConcurrentGenerations`, `minGenerationInterval`, `imageDisplayWidth`) plus optional safe prompt and trigger fields (`promptPrefix`, `negativePrompt`, `style`, `interactiveMode`, `functionTool`, `wandVisible`, `commandVisible`) while stripping all backend URLs, credentials, and `apiPresetName` bindings.
- Imported illustration presets merge into `sd.illustration.presets` with collision-safe IDs so existing user presets are never overwritten.

## Storage & Extension Hooks

- Saved custom packs persist in server global state namespace `workbench_preset_packs` as an ID-keyed map (`{ version: 1, order, items, activePackIds }`) via `ctx.getGlobalState` and `ctx.updateGlobalState`, independent of `settings.json` and browser `localStorage`.
- Extensions integrate with Preset Packs and Config Snapshot Backups by declaring `hooks.presetPack` and `hooks.backup` on `workbench.registerSettings(def)` and opening the scoped modal through `ctx.getExtensionApi('workbench')?.openPresetPackModal?.({ kind })`. See [Workbench API](/development/extension-api/workbench) for hook signatures.
