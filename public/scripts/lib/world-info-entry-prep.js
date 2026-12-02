import { getStringHash } from './string-hash.js';

export const KNOWN_DECORATORS = ['@@activate', '@@dont_activate'];

/**
 * WeakMap cache from immutable cached raw entry object -> derived scan metadata.
 * Invalidates automatically when a book is reloaded or saved (which creates fresh entry objects).
 * @type {WeakMap<object, { worldName: string, decorators: string[], content: string, hash: number }>}
 */
const cachedEntryMeta = new WeakMap();

/**
 * Parses World Info decorators (`@@activate`, `@@dont_activate`, `@@@...` fallbacks)
 * from the start of an entry's content.
 *
 * @param {string} content The content to parse
 * @returns {[string[], string]} Parsed decorators and stripped content
 */
export function parseDecorators(content) {
    const isKnownDecorator = (data) => {
        if (data.startsWith('@@@')) {
            data = data.substring(1);
        }

        for (let i = 0; i < KNOWN_DECORATORS.length; i++) {
            if (data.startsWith(KNOWN_DECORATORS[i])) {
                return true;
            }
        }
        return false;
    };

    if (content.startsWith('@@')) {
        let newContent = content;
        const splited = content.split('\n');
        const decorators = [];
        let fallbacked = false;

        for (let i = 0; i < splited.length; i++) {
            if (splited[i].startsWith('@@')) {
                if (splited[i].startsWith('@@@') && !fallbacked) {
                    continue;
                }

                if (isKnownDecorator(splited[i])) {
                    decorators.push(splited[i].startsWith('@@@') ? splited[i].substring(1) : splited[i]);
                    fallbacked = false;
                } else {
                    fallbacked = true;
                }
            } else {
                newContent = splited.slice(i).join('\n');
                break;
            }
        }
        return [decorators, newContent];
    }

    return [[], content];
}

/**
 * Clones a property value, taking a fast shallow `.slice()` path for primitive arrays
 * (such as `key`, `keysecondary`, `triggers`) and falling back to `structuredClone`
 * only for nested objects or arrays containing objects.
 *
 * @param {any} value
 * @returns {any}
 */
function cloneEntryFieldValue(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (item !== null && typeof item === 'object') {
                return structuredClone(value);
            }
        }
        return value.slice();
    }
    return structuredClone(value);
}

/**
 * Computes and caches `{ decorators, content, hash }` for an immutable raw entry object
 * belonging to `worldName`, preserving exact legacy `JSON.stringify` key ordering for hash parity.
 *
 * @param {object} rawEntry
 * @param {string} worldName
 * @returns {{ worldName: string, decorators: string[], content: string, hash: number }}
 */
function getOrComputeEntryMeta(rawEntry, worldName) {
    const existing = cachedEntryMeta.get(rawEntry);
    if (existing && existing.worldName === worldName) {
        return existing;
    }

    const { uid, ...rest } = rawEntry;
    const [decorators, content] = parseDecorators(rawEntry.content || '');
    const forHash = { uid, world: worldName, ...rest, decorators, content };
    const hash = getStringHash(JSON.stringify(forHash));
    const meta = { worldName, decorators, content, hash };
    cachedEntryMeta.set(rawEntry, meta);
    return meta;
}

/**
 * Builds an isolated, scan-ready clone of a raw cached entry with cached `decorators`,
 * `content`, and `hash` populated in a single pass.
 *
 * @param {object} rawEntry
 * @param {string} worldName
 * @returns {object}
 */
function clonePreparedWorldInfoEntry(rawEntry, worldName) {
    const meta = getOrComputeEntryMeta(rawEntry, worldName);
    const out = { uid: rawEntry.uid, world: worldName };
    let hasContentKey = false;
    let hasDecoratorsKey = false;

    for (const key of Object.keys(rawEntry)) {
        if (key === 'uid' || key === 'world') {
            continue;
        }
        if (key === 'content') {
            out.content = meta.content;
            hasContentKey = true;
            continue;
        }
        if (key === 'decorators') {
            out.decorators = meta.decorators.slice();
            hasDecoratorsKey = true;
            continue;
        }
        out[key] = cloneEntryFieldValue(rawEntry[key]);
    }

    if (!hasDecoratorsKey) {
        out.decorators = meta.decorators.slice();
    }
    if (!hasContentKey) {
        out.content = meta.content;
    }
    out.hash = meta.hash;
    return out;
}

/**
 * Clones a raw cached entry for the `WORLDINFO_ENTRIES_LOADED` event listener path
 * (before decorator parsing and hashing).
 *
 * @param {object} rawEntry
 * @param {string} worldName
 * @returns {object}
 */
export function cloneWorldInfoEntryForLoadEvent(rawEntry, worldName) {
    const out = { uid: rawEntry.uid, world: worldName };
    for (const key of Object.keys(rawEntry)) {
        if (key === 'uid' || key === 'world') {
            continue;
        }
        out[key] = cloneEntryFieldValue(rawEntry[key]);
    }
    return out;
}

/**
 * Parses decorators and computes hash for an entry that may have been mutated
 * by a `WORLDINFO_ENTRIES_LOADED` listener.
 *
 * @param {object} entry
 * @returns {object}
 */
export function finalizePreparedWorldInfoEntry(entry) {
    const [decorators, content] = parseDecorators(entry.content || '');
    const withDecorators = { ...entry, decorators, content };
    const hash = getStringHash(JSON.stringify(withDecorators));
    withDecorators.hash = hash;
    return withDecorators;
}

/**
 * Prepares isolated, scan-ready entries (with cached decorators & hashes) from a
 * read-only cached World Info book.
 *
 * @param {object|null|undefined} data
 * @param {string} worldName
 * @returns {object[]}
 */
export function prepareWorldInfoEntriesFromBook(data, worldName) {
    if (!data?.entries) {
        return [];
    }
    const keys = Object.keys(data.entries);
    const result = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
        result[i] = clonePreparedWorldInfoEntry(data.entries[keys[i]], worldName);
    }
    return result;
}

/**
 * Clones raw entries from a cached book for the `WORLDINFO_ENTRIES_LOADED` event path.
 *
 * @param {object|null|undefined} data
 * @param {string} worldName
 * @returns {object[]}
 */
export function cloneWorldInfoEntriesForLoadEvent(data, worldName) {
    if (!data?.entries) {
        return [];
    }
    const keys = Object.keys(data.entries);
    const result = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
        result[i] = cloneWorldInfoEntryForLoadEvent(data.entries[keys[i]], worldName);
    }
    return result;
}
