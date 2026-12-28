import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { CHARACTER_STATE_FILE_PREFIX, CHARACTER_STATE_FILE_SUFFIX } from '../../characters/state.js';
import { decodePresetRecordPath } from '../preset-projection.js';

const GLOBAL_STATE_KINDS = Object.freeze({
    workbench_sessions: 'workbench-sessions',
    __luker_ai_turn_index: 'ai-turn-index',
    sd_studio_sessions: 'sd-studio-sessions',
    sd_character_profiles: 'sd-character-profiles',
    workbench_config_backups: 'workbench-config-backups',
    workbench_preset_packs: 'workbench-preset-packs',
});

const CHARACTER_STATE_KINDS = Object.freeze({
    workbench_sessions: 'workbench-sessions',
    cardapp_studio_sessions: 'cardapp-studio-sessions',
});

const PRESET_STATE_KINDS = Object.freeze({
    workbench_sessions: 'workbench-sessions',
});

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function relativeDir(root, dir, fallback) {
    if (typeof root === 'string' && typeof dir === 'string') {
        const rel = path.relative(root, dir).split(path.sep).join('/').replace(/^\/+|\/+$/g, '');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            return rel;
        }
    }
    return fallback;
}

function directChildName(dir, relPath) {
    const prefix = `${dir}/`;
    if (!relPath.startsWith(prefix)) return null;
    const name = relPath.slice(prefix.length);
    return name && !name.includes('/') ? name : null;
}

/**
 * Classifies a sync tree path if it belongs to a known keyed state index or
 * collection document eligible for three-way structured merging.
 *
 * @param {Record<string, string>} directories
 * @param {string} relPath
 * @returns {string | null}
 */
export function classifyStateIndexPath(directories, relPath) {
    if (!directories || typeof relPath !== 'string' || !relPath) return null;
    const root = directories.root;

    const statesDir = relativeDir(root, directories.states, 'states');
    const stateFile = directChildName(statesDir, relPath);
    if (stateFile && stateFile.endsWith('.json')) {
        const ns = stateFile.slice(0, -'.json'.length);
        if (Object.hasOwn(GLOBAL_STATE_KINDS, ns)) {
            return GLOBAL_STATE_KINDS[ns];
        }
    }

    const charactersDir = relativeDir(root, directories.characters, 'characters');
    const charFile = directChildName(charactersDir, relPath);
    if (charFile && charFile.endsWith(CHARACTER_STATE_FILE_SUFFIX)) {
        const idx = charFile.indexOf(CHARACTER_STATE_FILE_PREFIX);
        if (idx > 0) {
            const ns = charFile.slice(idx + CHARACTER_STATE_FILE_PREFIX.length, -CHARACTER_STATE_FILE_SUFFIX.length);
            if (Object.hasOwn(CHARACTER_STATE_KINDS, ns)) {
                return CHARACTER_STATE_KINDS[ns];
            }
        }
    }

    const presetRecord = decodePresetRecordPath(directories, relPath);
    if (presetRecord?.kind === 'preset-state' && Object.hasOwn(PRESET_STATE_KINDS, presetRecord.namespace)) {
        return PRESET_STATE_KINDS[presetRecord.namespace];
    }

    return null;
}

/** Three-way scalar/object choice: the side changed from base wins, ours on tie or conflict. */
function pick3(b, o, t) {
    if (isDeepStrictEqual(o, t)) return { value: o, conflicted: false };
    if (isDeepStrictEqual(o, b)) return { value: t, conflicted: false };
    if (isDeepStrictEqual(t, b)) return { value: o, conflicted: false };
    return { value: o, conflicted: true };
}

/**
 * Three-way merge of keyed items (`Map<string, unknown>`).
 * - Disjoint additions merge cleanly without conflict.
 * - A key removed on one side is removed when the other side matches `base`
 *   (according to `sameAsBase`); if the other side modified it, the modified
 *   entry is kept and `conflicted` is set unless `deleteModifyConflicts` is false.
 * - When both sides modified the same key to different values, `mergeBoth` decides.
 */
function mergeKeyed(keys, bMap, oMap, tMap, mergeBoth, { sameAsBase = isDeepStrictEqual, deleteModifyConflicts = true } = {}) {
    let conflicted = false;
    const entries = [];
    for (const key of keys) {
        const bv = bMap.get(key);
        const ov = oMap.get(key);
        const tv = tMap.get(key);
        if (ov !== undefined && tv !== undefined) {
            if (isDeepStrictEqual(ov, tv)) {
                entries.push([key, ov]);
            } else if (bv !== undefined && sameAsBase(ov, bv)) {
                entries.push([key, tv]);
            } else if (bv !== undefined && sameAsBase(tv, bv)) {
                entries.push([key, ov]);
            } else {
                const merged = mergeBoth(bv, ov, tv);
                conflicted ||= merged.conflicted;
                entries.push([key, merged.value]);
            }
        } else if (bv === undefined) {
            entries.push([key, ov ?? tv]);
        } else {
            const kept = ov ?? tv;
            if (kept !== undefined && !sameAsBase(kept, bv) && deleteModifyConflicts) {
                conflicted = true;
                entries.push([key, kept]);
            }
        }
    }
    return { entries, conflicted };
}

function toKeyMapFromArray(list, idKey) {
    const map = new Map();
    for (const item of list) {
        if (!isPlainObject(item)) return null;
        const id = item[idKey];
        if (typeof id !== 'string' || !id.trim()) return null;
        map.set(id, item);
    }
    return map;
}

function toKeyMapFromObject(obj) {
    const map = new Map();
    for (const [k, v] of Object.entries(obj)) {
        map.set(k, v);
    }
    return map;
}

function mergeExtraTopLevelFields(base, ours, theirs, skipKeys) {
    let conflicted = false;
    const out = [];
    const keys = [...new Set([...Object.keys(ours), ...Object.keys(theirs)])];
    for (const key of keys) {
        if (skipKeys.has(key)) continue;
        const picked = pick3(
            isPlainObject(base) && Object.hasOwn(base, key) ? base[key] : undefined,
            Object.hasOwn(ours, key) ? ours[key] : undefined,
            Object.hasOwn(theirs, key) ? theirs[key] : undefined,
        );
        conflicted ||= picked.conflicted;
        if (picked.value !== undefined) out.push([key, picked.value]);
    }
    return { entries: out, conflicted };
}

function numericTimestamp(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : -Infinity;
}

function pickLaterNumericSummary(o, t, field = 'updatedAt') {
    const ot = numericTimestamp(o?.[field]);
    const tt = numericTimestamp(t?.[field]);
    return tt > ot ? t : o;
}

function isInlineWorkbenchSession(entry) {
    return isPlainObject(entry) && ('turns' in entry || 'messages' in entry || 'note' in entry);
}

function isInlineCardAppSession(entry) {
    return isPlainObject(entry) && 'messages' in entry;
}

function workbenchSummaryEqualToBase(candidate, baseEntry) {
    if (isDeepStrictEqual(candidate, baseEntry)) return true;
    if (!isInlineWorkbenchSession(candidate) && isInlineWorkbenchSession(baseEntry)) {
        return String(candidate.title ?? '') === String(baseEntry.title ?? '')
            && numericTimestamp(candidate.updatedAt) === numericTimestamp(baseEntry.updatedAt)
            && numericTimestamp(candidate.createdAt) === numericTimestamp(baseEntry.createdAt);
    }
    return false;
}

function cardAppSummaryEqualToBase(candidate, baseEntry) {
    if (isDeepStrictEqual(candidate, baseEntry)) return true;
    if (!isInlineCardAppSession(candidate) && isInlineCardAppSession(baseEntry)) {
        return String(candidate.summary ?? '') === String(baseEntry.summary ?? '')
            && numericTimestamp(candidate.updatedAt) === numericTimestamp(baseEntry.updatedAt)
            && numericTimestamp(candidate.createdAt) === numericTimestamp(baseEntry.createdAt);
    }
    return false;
}

function mergeSessionIndexDocument(base, ours, theirs, { isInline, sameAsBase, defaultVersion }) {
    if (!isPlainObject(ours) || !isPlainObject(theirs)) return null;
    if (!Array.isArray(ours.sessions) || !Array.isArray(theirs.sessions)) return null;
    const oMap = toKeyMapFromArray(ours.sessions, 'id');
    const tMap = toKeyMapFromArray(theirs.sessions, 'id');
    if (!oMap || !tMap) return null;
    const bMap = isPlainObject(base) && Array.isArray(base.sessions)
        ? (toKeyMapFromArray(base.sessions, 'id') ?? new Map())
        : new Map();

    const keys = [...new Set([...oMap.keys(), ...tMap.keys()])];
    const merged = mergeKeyed(
        keys,
        bMap,
        oMap,
        tMap,
        (_bv, ov, tv) => {
            const oInline = isInline(ov);
            const tInline = isInline(tv);
            if (oInline || tInline) {
                return { value: ov, conflicted: true };
            }
            return { value: pickLaterNumericSummary(ov, tv, 'updatedAt'), conflicted: false };
        },
        { sameAsBase },
    );

    const sessions = merged.entries
        .map(([, item]) => item)
        .sort((a, b) => (
            (numericTimestamp(b.updatedAt) - numericTimestamp(a.updatedAt))
            || String(a.id).localeCompare(String(b.id))
        ));

    const extra = mergeExtraTopLevelFields(base, ours, theirs, new Set(['version', 'sessions']));
    const hasInline = sessions.some(isInline);
    const maxVer = Math.max(
        Number.isFinite(Number(ours.version)) ? Number(ours.version) : 1,
        Number.isFinite(Number(theirs.version)) ? Number(theirs.version) : 1,
    );
    const version = hasInline ? maxVer : Math.max(maxVer, defaultVersion);

    return {
        value: Object.fromEntries([
            ['version', version],
            ['sessions', sessions],
            ...extra.entries,
        ]),
        conflicted: merged.conflicted || extra.conflicted,
    };
}

function isoTurnTimestamp(entry) {
    return String(entry?.updatedAt || entry?.finalizedAt || '');
}

function mergeAiTurnIndexDocument(base, ours, theirs) {
    if (!isPlainObject(ours) || !isPlainObject(theirs)) return null;
    if (!Array.isArray(ours.turns) || !Array.isArray(theirs.turns)) return null;
    const oMap = toKeyMapFromArray(ours.turns, 'turnId');
    const tMap = toKeyMapFromArray(theirs.turns, 'turnId');
    if (!oMap || !tMap) return null;
    const bMap = isPlainObject(base) && Array.isArray(base.turns)
        ? (toKeyMapFromArray(base.turns, 'turnId') ?? new Map())
        : new Map();

    const keys = [...new Set([...oMap.keys(), ...tMap.keys()])];
    const merged = mergeKeyed(
        keys,
        bMap,
        oMap,
        tMap,
        (_bv, ov, tv) => ({
            value: isoTurnTimestamp(tv) > isoTurnTimestamp(ov) ? tv : ov,
            conflicted: false,
        }),
        { deleteModifyConflicts: false },
    );

    const turns = merged.entries
        .map(([, item]) => item)
        .sort((a, b) => (
            isoTurnTimestamp(a).localeCompare(isoTurnTimestamp(b))
            || String(a.turnId).localeCompare(String(b.turnId))
        ));

    const version = Math.max(
        Number.isFinite(Number(ours.version)) ? Number(ours.version) : 1,
        Number.isFinite(Number(theirs.version)) ? Number(theirs.version) : 1,
    );
    return {
        value: { version, turns },
        conflicted: false,
    };
}

function mergeKeyedMapDocument(base, ours, theirs, { mapField, requireSameVersion = false }) {
    if (!isPlainObject(ours) || !isPlainObject(theirs)) return null;
    if (!isPlainObject(ours[mapField]) || !isPlainObject(theirs[mapField])) return null;
    if (requireSameVersion && ours.version !== theirs.version) return null;

    const bMap = isPlainObject(base) && isPlainObject(base[mapField])
        ? toKeyMapFromObject(base[mapField])
        : new Map();
    const oMap = toKeyMapFromObject(ours[mapField]);
    const tMap = toKeyMapFromObject(theirs[mapField]);
    const keys = [...new Set([...oMap.keys(), ...tMap.keys()])].sort();

    const merged = mergeKeyed(
        keys,
        bMap,
        oMap,
        tMap,
        (_bv, ov) => ({ value: ov, conflicted: true }),
    );

    const extra = mergeExtraTopLevelFields(base, ours, theirs, new Set(['version', mapField]));
    const outEntries = [];
    if (Object.hasOwn(ours, 'version') || Object.hasOwn(theirs, 'version')) {
        const version = Math.max(
            Number.isFinite(Number(ours.version)) ? Number(ours.version) : 1,
            Number.isFinite(Number(theirs.version)) ? Number(theirs.version) : 1,
        );
        outEntries.push(['version', version]);
    }
    outEntries.push([mapField, Object.fromEntries(merged.entries)]);
    outEntries.push(...extra.entries);

    return {
        value: Object.fromEntries(outEntries),
        conflicted: merged.conflicted || extra.conflicted,
    };
}

function mergeOrderedMapDocument(base, ours, theirs, { sortByCreatedAt = false, mergeActivePackIds = false } = {}) {
    if (!isPlainObject(ours) || !isPlainObject(theirs)) return null;
    if (!isPlainObject(ours.items) || !isPlainObject(theirs.items)) return null;

    const bMap = isPlainObject(base) && isPlainObject(base.items)
        ? toKeyMapFromObject(base.items)
        : new Map();
    const oMap = toKeyMapFromObject(ours.items);
    const tMap = toKeyMapFromObject(theirs.items);
    const keys = [...new Set([...oMap.keys(), ...tMap.keys()])].sort();

    const merged = mergeKeyed(
        keys,
        bMap,
        oMap,
        tMap,
        (_bv, ov) => ({ value: ov, conflicted: true }),
    );
    const keptItems = Object.fromEntries(merged.entries);
    const keptSet = new Set(merged.entries.map(([k]) => k));

    const oursOrder = Array.isArray(ours.order) ? ours.order.filter(id => typeof id === 'string' && keptSet.has(id)) : [];
    const theirsOrder = Array.isArray(theirs.order) ? theirs.order.filter(id => typeof id === 'string' && keptSet.has(id)) : [];
    let order = [...new Set([...oursOrder, ...theirsOrder, ...keptSet])];

    if (sortByCreatedAt) {
        const oursPos = new Map(oursOrder.map((id, idx) => [id, idx]));
        order = [...keptSet].sort((a, b) => {
            const ta = String(keptItems[a]?.createdAt || '');
            const tb = String(keptItems[b]?.createdAt || '');
            if (ta !== tb) return tb.localeCompare(ta);
            const pa = oursPos.has(a) ? oursPos.get(a) : Infinity;
            const pb = oursPos.has(b) ? oursPos.get(b) : Infinity;
            if (pa !== pb) return pa - pb;
            return a.localeCompare(b);
        });
    }

    let conflicted = merged.conflicted;
    const skipKeys = new Set(['version', 'order', 'items']);
    let activePackIds = null;
    if (mergeActivePackIds) {
        skipKeys.add('activePackIds');
        const bActive = isPlainObject(base?.activePackIds) ? base.activePackIds : {};
        const oActive = isPlainObject(ours.activePackIds) ? ours.activePackIds : {};
        const tActive = isPlainObject(theirs.activePackIds) ? theirs.activePackIds : {};
        const activeEntries = [];
        for (const kind of [...new Set([...Object.keys(oActive), ...Object.keys(tActive)])].sort()) {
            const picked = pick3(
                Object.hasOwn(bActive, kind) ? bActive[kind] : undefined,
                Object.hasOwn(oActive, kind) ? oActive[kind] : undefined,
                Object.hasOwn(tActive, kind) ? tActive[kind] : undefined,
            );
            conflicted ||= picked.conflicted;
            if (typeof picked.value === 'string' && picked.value && keptSet.has(picked.value)) {
                activeEntries.push([kind, picked.value]);
            }
        }
        activePackIds = Object.fromEntries(activeEntries);
    }

    const extra = mergeExtraTopLevelFields(base, ours, theirs, skipKeys);
    conflicted ||= extra.conflicted;

    const version = Math.max(
        Number.isFinite(Number(ours.version)) ? Number(ours.version) : 1,
        Number.isFinite(Number(theirs.version)) ? Number(theirs.version) : 1,
    );
    const outEntries = [
        ['version', version],
        ['order', order],
        ['items', keptItems],
        ...(mergeActivePackIds ? [['activePackIds', activePackIds]] : []),
        ...extra.entries,
    ];

    return {
        value: Object.fromEntries(outEntries),
        conflicted,
    };
}

/**
 * Three-way structured merge for a classified state index or keyed collection.
 * Returns `null` when either side does not match the expected document shape,
 * allowing callers to fall back to standard whole-file conflict handling.
 *
 * @param {string} kind
 * @param {unknown} base
 * @param {unknown} ours
 * @param {unknown} theirs
 * @returns {{ value: object, conflicted: boolean } | null}
 */
export function mergeStateIndexDocument(kind, base, ours, theirs) {
    switch (kind) {
        case 'workbench-sessions':
            return mergeSessionIndexDocument(base, ours, theirs, {
                isInline: isInlineWorkbenchSession,
                sameAsBase: workbenchSummaryEqualToBase,
                defaultVersion: 2,
            });
        case 'cardapp-studio-sessions':
            return mergeSessionIndexDocument(base, ours, theirs, {
                isInline: isInlineCardAppSession,
                sameAsBase: cardAppSummaryEqualToBase,
                defaultVersion: 2,
            });
        case 'ai-turn-index':
            return mergeAiTurnIndexDocument(base, ours, theirs);
        case 'sd-studio-sessions':
            return mergeKeyedMapDocument(base, ours, theirs, { mapField: 'sessions' });
        case 'sd-character-profiles':
            return mergeKeyedMapDocument(base, ours, theirs, { mapField: 'profiles', requireSameVersion: true });
        case 'workbench-config-backups':
            return mergeOrderedMapDocument(base, ours, theirs, { sortByCreatedAt: true });
        case 'workbench-preset-packs':
            return mergeOrderedMapDocument(base, ours, theirs, { mergeActivePackIds: true });
        default:
            return null;
    }
}
