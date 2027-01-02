/**
 * Counters in `stats.json`, shared by the browser, the server and sync merges. No DOM access.
 */

/** Counters kept per character. */
export const STATS_COUNTER_FIELDS = Object.freeze([
    'total_gen_time',
    'user_word_count',
    'non_user_word_count',
    'user_msg_count',
    'non_user_msg_count',
    'total_swipe_count',
    'chat_size',
]);

/** The `date_first_chat` that older versions stored for a character without chats: 9999-12-31T23:59:59.999Z. */
export const LEGACY_NO_CHAT_TIMESTAMP = 253402300799999;

/** Message types that extend the last message instead of adding one. */
const CONTINUED_MESSAGE_TYPES = ['append', 'continue', 'appendFinal'];

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * Reads a stored `date_first_chat`.
 *
 * @param {unknown} value
 * @returns {number} 0 when there is no chat yet
 */
function getFirstChatDate(value) {
    const date = num(value);
    return date > 0 && date < LEGACY_NO_CHAT_TIMESTAMP ? date : 0;
}

/**
 * Finds the earliest of several `date_first_chat` values.
 *
 * @param {unknown[]} values
 * @returns {number} 0 when there is no chat yet
 */
function getEarliestChatDate(values) {
    return values.map(getFirstChatDate).filter(Boolean).reduce((earliest, date) => (earliest ? Math.min(earliest, date) : date), 0);
}

/**
 * Returns the `stats.json` key of a character: the name of its chat directory. A name that is
 * taken by the document timestamp, or that would read as another character's avatar, keeps the
 * full file name.
 *
 * @param {string} avatar Avatar file name
 * @returns {string}
 */
export function getCharacterStatsKey(avatar) {
    const stem = avatar.replace(/\.png$/i, '');
    return stem === 'timestamp' || /\.png$/i.test(stem) ? avatar : stem;
}

/**
 * Merges two entries of the same character: the larger counters and `date_last_chat`, the
 * earliest known `date_first_chat`, and the first entry for any other field.
 *
 * @param {object} a
 * @param {object} c
 * @returns {object}
 */
export function mergeCharacterStats(a, c) {
    const merged = { ...c, ...a };
    for (const field of STATS_COUNTER_FIELDS) {
        if (Object.hasOwn(a, field) || Object.hasOwn(c, field)) merged[field] = Math.max(num(a[field]), num(c[field]));
    }
    if (Object.hasOwn(a, 'date_last_chat') || Object.hasOwn(c, 'date_last_chat')) {
        merged.date_last_chat = Math.max(num(a.date_last_chat), num(c.date_last_chat));
    }
    if (Object.hasOwn(a, 'date_first_chat') || Object.hasOwn(c, 'date_first_chat')) {
        merged.date_first_chat = getEarliestChatDate([a.date_first_chat, c.date_first_chat]);
    }
    return merged;
}

/**
 * Moves entries stored under an avatar file name to the character's key, merging duplicates,
 * and stores 0 as the first chat date of characters without chats. The document passed in is
 * not changed.
 *
 * @param {unknown} stats A `stats.json` document; anything but an object counts as empty
 * @returns {object}
 */
export function normalizeStats(stats) {
    const normalized = new Map();
    for (const [name, stored] of Object.entries(isObject(stats) ? stats : {})) {
        const key = getCharacterStatsKey(name);
        const value = isObject(stored) && Object.hasOwn(stored, 'date_first_chat')
            ? { ...stored, date_first_chat: getFirstChatDate(stored.date_first_chat) }
            : stored;
        const existing = normalized.get(key);
        if (isObject(existing)) {
            if (isObject(value)) normalized.set(key, mergeCharacterStats(existing, value));
        } else {
            normalized.set(key, value);
        }
    }
    return Object.fromEntries(normalized);
}

/**
 * Counts the words in a string. A word is a sequence of alphanumeric characters (including underscore).
 *
 * @param {unknown} str Nothing counts as empty text
 * @returns {number}
 */
export function countWords(str) {
    const match = String(str ?? '').match(/\b\w+\b/g);
    return match ? match.length : 0;
}

/**
 * Finds the entry of a character, adding an empty one when there is none. A new entry already
 * counts the words of the character's first message. `date_first_chat: 0` means no chat yet.
 *
 * @param {object} stats A normalized `stats.json` document
 * @param {string} avatar Avatar file name
 * @param {string} firstMessage
 * @returns {{ entry: object, created: boolean }}
 */
export function ensureCharacterStats(stats, avatar, firstMessage) {
    const key = getCharacterStatsKey(avatar);
    if (Object.hasOwn(stats, key) && isObject(stats[key])) return { entry: stats[key], created: false };
    const entry = {
        total_gen_time: 0,
        user_msg_count: 0,
        non_user_msg_count: 0,
        user_word_count: 0,
        non_user_word_count: countWords(firstMessage),
        total_swipe_count: 0,
        date_last_chat: 0,
        date_first_chat: 0,
    };
    // Assigning a character named `__proto__` would replace the prototype instead.
    Object.defineProperty(stats, key, { value: entry, configurable: true, enumerable: true, writable: true });
    return { entry, created: true };
}

/**
 * Calculates the generation time based on start and finish times.
 *
 * @param {string} gen_started - The start time in ISO 8601 format.
 * @param {string} gen_finished - The finish time in ISO 8601 format.
 * @returns {number} - The difference in time in milliseconds.
 */
function calculateGenTime(gen_started, gen_finished) {
    if (gen_started === undefined || gen_finished === undefined) {
        return 0;
    }
    return new Date(gen_finished).getTime() - new Date(gen_started).getTime();
}

/**
 * Returns what one message adds to the counters of its character.
 *
 * @param {object} message
 * @param {string} type Message processing type (e.g. 'append', 'continue', 'appendFinal', 'swipe')
 * @param {string} oldMessage Text before a continued message was extended
 * @returns {Record<string, number>}
 */
export function getMessageCounts(message, type, oldMessage) {
    const continued = CONTINUED_MESSAGE_TYPES.includes(type);
    const author = message.is_user ? 'user' : 'non_user';
    return {
        total_gen_time: calculateGenTime(message.gen_started, message.gen_finished),
        [`${author}_msg_count`]: continued ? 0 : 1,
        [`${author}_word_count`]: countWords(message.mes) - (continued ? countWords(oldMessage) : 0),
        total_swipe_count: type === 'swipe' ? 1 : 0,
    };
}

/**
 * Adds the counts of a message to a character's entry.
 *
 * @param {object} entry
 * @param {Record<string, number>} counts From `getMessageCounts`
 * @param {number} [now]
 */
export function addMessageCounts(entry, counts, now = Date.now()) {
    for (const [field, value] of Object.entries(counts)) {
        entry[field] = num(entry[field]) + num(value);
    }
    entry.date_last_chat = now;
    entry.date_first_chat = getEarliestChatDate([entry.date_first_chat, now]);
}

/**
 * Sums the entries of all characters.
 *
 * @param {object} stats A normalized `stats.json` document
 * @returns {object} Totals; `date_first_chat` is 0 when there is no chat yet
 */
export function calculateTotalStats(stats) {
    const totals = {
        total_gen_time: 0,
        user_msg_count: 0,
        non_user_msg_count: 0,
        user_word_count: 0,
        non_user_word_count: 0,
        total_swipe_count: 0,
    };
    const entries = Object.values(stats).filter(isObject);
    for (const field of Object.keys(totals)) {
        totals[field] = entries.reduce((sum, entry) => sum + num(entry[field]), 0);
    }
    return {
        ...totals,
        date_last_chat: entries.reduce((latest, entry) => Math.max(latest, num(entry.date_last_chat)), 0),
        date_first_chat: getEarliestChatDate(entries.map(entry => entry.date_first_chat)),
    };
}
