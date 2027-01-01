import { mergeCharacterStats, normalizeStats } from '../../../public/scripts/lib/character-stats.js';

export const STATS_PATH = 'stats.json';

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * Three-way merge of stats.json documents. The document is derived from
 * chats and can be recomputed with "Refresh Stat File"; both devices count
 * the same synced chats, so the larger counter is the more complete count
 * and the merge never needs a conflict record. A key in `base` missing on
 * either side is removed. `timestamp` takes the maximum. A character on
 * both sides takes the field-wise maximum of each counter and of
 * `date_last_chat`, the smallest non-zero `date_first_chat`, and ours for
 * any other field. Entries stored under an avatar file name merge into the
 * character they belong to. A side that is not an object counts as empty.
 *
 * @param {unknown} base
 * @param {unknown} ours
 * @param {unknown} theirs
 * @returns {object} keys in a deterministic order
 */
export function mergeStatsDocuments(base, ours, theirs) {
    const b = normalizeStats(base);
    const o = normalizeStats(ours);
    const t = normalizeStats(theirs);
    const out = [];
    for (const key of [...new Set([...Object.keys(o), ...Object.keys(t)])].sort()) {
        const inOurs = Object.hasOwn(o, key);
        const inTheirs = Object.hasOwn(t, key);
        if (Object.hasOwn(b, key) && (!inOurs || !inTheirs)) continue;
        if (key === 'timestamp') {
            out.push([key, Math.max(num(o.timestamp), num(t.timestamp))]);
            continue;
        }
        const a = inOurs ? o[key] : undefined;
        const c = inTheirs ? t[key] : undefined;
        out.push([key, isObject(a) && isObject(c) ? mergeCharacterStats(a, c) : inOurs ? a : c]);
    }
    return Object.fromEntries(out);
}
