/**
 * Selection mapping helpers for cross-mode restore.
 *
 * The user-facing backup selection has 10 categories:
 *   settings, secrets, characters, chats, lorebooks, presets,
 *   assets, extensions, globalExtensions, vectors.
 *
 * MigrationRunner only knows about 7 repo-level categories:
 *   settings, presets, namedDocs, worlds, chats, groups, stats.
 *
 * The 4 categories that overlap have a non-trivial mapping (see §5.3 of
 * the design doc):
 *   - `presets`   gates BOTH the preset repo AND named-docs
 *                 (themes / movingUI / quickReplies are bundled with
 *                 presets in the UI, no separate checkbox).
 *   - `chats`     gates the chats repo PLUS group docs (group chats are
 *                 chats) PLUS stats (derived from chats).
 *   - `lorebooks` gates only the world-info repo.
 *   - `settings`  gates the settings repo PLUS the `globalStates` bucket
 *                 in named-docs (matching `directories.states` under
 *                 `selection.settings` in `getUserBackupTargets`).
 *
 * The other 6 categories (secrets, characters, assets, extensions,
 * globalExtensions, vectors) are pure fs-tree categories — they live
 * only on disk, never in any engine. They're handled exclusively by
 * extractFsTreeCategories in the orchestrator and never touch the
 * MigrationRunner. The `FS_TREE_CATEGORIES` export below names them so
 * the orchestrator can iterate without re-listing.
 */

/** @type {ReadonlyArray<string>} */
export const FS_TREE_CATEGORIES = Object.freeze([
    'secrets',
    'characters',
    'assets',
    'extensions',
    'globalExtensions',
    'vectors',
]);

/**
 * Classify a relative path inside a user's `backups/` directory into the
 * backup selection category that owns it.
 *
 *   - top-level `chat_*.jsonl`             → `'chats'`
 *   - top-level `secrets_migration_*.json` → `'secrets'`
 *   - everything else (`settings_*.json`, `_sysprompt/*`, etc.) → `'settings'`
 *
 * @param {string} relPath Relative path inside `backups/` (POSIX or native separators).
 * @returns {'chats'|'secrets'|'settings'}
 */
export function classifyBackupDirEntry(relPath) {
    const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized.includes('/')) {
        if (normalized.startsWith('chat_') && normalized.endsWith('.jsonl')) {
            return 'chats';
        }
        if (normalized.startsWith('secrets_migration_') && normalized.endsWith('.json')) {
            return 'secrets';
        }
    }
    return 'settings';
}

/**
 * Classify a relative path inside a user's `skills/` directory into the
 * backup selection category that owns it.
 *
 *   - `character/...`                  → `'characters'`
 *   - `preset/...`, `orch-preset/...`  → `'presets'`
 *   - everything else (`global/...`)   → `'settings'`
 *
 * @param {string} relPath Relative path inside `skills/` (POSIX or native separators).
 * @returns {'characters'|'presets'|'settings'}
 */
export function classifySkillDirEntry(relPath) {
    const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const firstSegment = normalized.split('/')[0];
    if (firstSegment === 'character') {
        return 'characters';
    }
    if (firstSegment === 'preset' || firstSegment === 'orch-preset') {
        return 'presets';
    }
    return 'settings';
}

/** @type {ReadonlyArray<'settings'|'globalStates'|'presets'|'namedDocs'|'worlds'|'chats'|'groups'|'stats'>} */
export const ENGINE_CATEGORY_KEYS = Object.freeze([
    'settings',
    'globalStates',
    'presets',
    'namedDocs',
    'worlds',
    'chats',
    'groups',
    'stats',
]);

function buildEngineCategories(defaultValue) {
    return {
        settings: defaultValue,
        globalStates: defaultValue,
        presets: defaultValue,
        namedDocs: defaultValue,
        worlds: defaultValue,
        chats: defaultValue,
        groups: defaultValue,
        stats: defaultValue,
    };
}

/**
 * Normalize an arbitrary object into the canonical 8-key engine category map.
 * Missing or falsy keys map to `false` so callers never enable an unselected
 * category implicitly.
 *
 * @param {Record<string, unknown>|null|undefined} raw
 * @returns {{ settings: boolean, globalStates: boolean, presets: boolean, namedDocs: boolean,
 *            worlds: boolean, chats: boolean, groups: boolean, stats: boolean }}
 */
export function normalizeEngineCategories(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = buildEngineCategories(false);
    for (const key of ENGINE_CATEGORY_KEYS) {
        out[key] = Boolean(src[key]);
    }
    return out;
}

/**
 * Map a 10-key backup selection to the canonical 8-key engine category map.
 * `settings` gates both `settings` and `named_docs` (`bucket = 'globalStates'`);
 * `presets` gates both `presets`/`preset_states` and non-`globalStates` `named_docs`.
 *
 * @param {Record<string, boolean>|null|undefined} selection
 * @returns {{ settings: boolean, globalStates: boolean, presets: boolean, namedDocs: boolean,
 *            worlds: boolean, chats: boolean, groups: boolean, stats: boolean }}
 */
export function selectionToEngineCategories(selection) {
    const sel = selection || {};
    return {
        settings: !!sel.settings,
        globalStates: !!sel.settings,
        presets: !!sel.presets,
        namedDocs: !!sel.presets,
        worlds: !!sel.lorebooks,
        chats: !!sel.chats,
        groups: !!sel.chats,
        stats: !!sel.chats,
    };
}

/**
 * Intersect requested engine categories with exported archive categories.
 * When `exported` is null/undefined (legacy archive lacking metadata),
 * all 8 engine categories are treated as exported.
 *
 * @param {Record<string, unknown>|null|undefined} requested
 * @param {Record<string, unknown>|null|undefined} exported
 * @returns {{ settings: boolean, globalStates: boolean, presets: boolean, namedDocs: boolean,
 *            worlds: boolean, chats: boolean, groups: boolean, stats: boolean }}
 */
export function intersectEngineCategories(requested, exported) {
    const req = normalizeEngineCategories(requested);
    const exp = exported == null ? buildEngineCategories(true) : normalizeEngineCategories(exported);
    const out = buildEngineCategories(false);
    for (const key of ENGINE_CATEGORY_KEYS) {
        out[key] = req[key] && exp[key];
    }
    return out;
}

/**
 * True when `categories` is omitted (full legacy mode) or enables all 8 engine categories.
 *
 * @param {Record<string, unknown>|null|undefined} categories
 * @returns {boolean}
 */
export function isFullEngineCategories(categories) {
    if (categories == null) return true;
    return ENGINE_CATEGORY_KEYS.every((key) => Boolean(categories[key]));
}

/**
 * True when `categories` is omitted (full legacy mode) or enables at least one engine category.
 *
 * @param {Record<string, unknown>|null|undefined} categories
 * @returns {boolean}
 */
export function hasAnyEngineCategory(categories) {
    if (categories == null) return true;
    return ENGINE_CATEGORY_KEYS.some((key) => Boolean(categories[key]));
}

/**
 * Map a 10-key backup selection to the 7-key MigrationRunner categories
 * shape. All-true defaults are NOT applied here — missing or falsy
 * selection keys map to `false`, so the resulting object never enables a
 * category the user did not explicitly select.
 *
 * @param {Record<string, boolean>|null|undefined} selection
 * @returns {{ settings: boolean, presets: boolean, namedDocs: boolean,
 *            worlds: boolean, chats: boolean, groups: boolean, stats: boolean }}
 */
export function selectionToRunnerCategories(selection) {
    const sel = selection || {};
    return {
        settings: !!sel.settings,
        presets: !!sel.presets,
        // themes / movingUI / quickReplies travel with presets — no
        // separate UI checkbox, no separate runner toggle.
        namedDocs: !!sel.presets,
        worlds: !!sel.lorebooks,
        chats: !!sel.chats,
        // Group docs travel with chats — selecting chats also brings
        // groups; the standalone `groups` runner category does not
        // appear in the UI.
        groups: !!sel.chats,
        // Stats are derived from chats — selecting chats brings stats.
        stats: !!sel.chats,
    };
}
