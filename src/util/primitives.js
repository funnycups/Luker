import crypto from 'node:crypto';
import _ from 'lodash';
import bytes from 'bytes';
import sanitize from 'sanitize-filename';

/**
 * Delays the current async function by the given amount of milliseconds.
 * @param {number} ms Milliseconds to wait
 * @returns {Promise<void>} Promise that resolves after the given amount of milliseconds
 */
export function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retains pending work outside the timer so draining cancels its native handle first.
 * @template {(...args: any[]) => any} T
 * @param {T} callback Work to invoke
 * @param {number} interval Throttle interval in milliseconds
 * @returns {{run: (...args: Parameters<T>) => ReturnType<T>, flush: () => ReturnType<T> | undefined}}
 */
export function createDrainingThrottle(callback, interval) {
    /** @type {Parameters<T> | undefined} */
    let pending;
    const invoke = (...args) => {
        pending = undefined;
        return callback(...args);
    };
    const throttled = _.throttle(invoke, interval, { leading: true, trailing: true });
    return {
        run: (...args) => {
            pending = args;
            return throttled(...args);
        },
        flush: () => {
            throttled.cancel();
            if (pending) return invoke(...pending);
        },
        cancel: () => {
            pending = undefined;
            throttled.cancel();
        },
    };
}

/**
 * Generates a random hex string of the given length.
 * @param {number} length String length
 * @returns {string} Random hex string
 * @example getHexString(8) // 'a1b2c3d4'
 */
export function getHexString(length) {
    const chars = '0123456789abcdef';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += chars[Math.floor(Math.random() * chars.length)];
    }
    return result;
}

/**
 * Formats a byte size into a human-readable string with units
 * @param {number} numBytes - The size in bytes to format
 * @returns {string} The formatted string (e.g., "1.5 MB")
 */
export function formatBytes(numBytes) {
    return bytes.format(numBytes) ?? '';
}

const LOOKUP_VARIATION_SELECTORS_RE = /[\uFE0E\uFE0F\u{E0100}-\u{E01EF}]/gu;
const LOOKUP_WHITESPACE_RE = /\s+/g;

/**
 * Normalizes a human-readable name for tolerant lookup.
 * Folds invisible differences (emoji/text presentation selectors, runs of
 * any whitespace including NBSP/full-width space/tabs) so a card whose
 * `extensions.world` drifted to "name  with  doubles" still finds the
 * "name with doubles.json" on disk. Exact matches always win over tolerant
 * ones at the callsite, so distinct files with intentionally different
 * spacing keep their own identity.
 * @param {string} value
 * @returns {string}
 */
export function normalizeLookupText(value) {
    const text = String(value ?? '').trim();
    if (!text) {
        return '';
    }

    return text.normalize('NFC')
        .replace(LOOKUP_VARIATION_SELECTORS_RE, '')
        .replace(LOOKUP_WHITESPACE_RE, ' ');
}

/**
 * Finds the best matching candidate for a name lookup.
 * Prefers exact matches, then falls back to variation-selector-insensitive matches.
 * @param {Iterable<string>} candidates
 * @param {string} target
 * @returns {string}
 */
export function findNameMatch(candidates, target) {
    const requested = String(target ?? '').trim();
    if (!requested) {
        return '';
    }

    const names = Array.from(candidates ?? [], value => String(value ?? '').trim()).filter(Boolean);
    const exact = names.find(name => name === requested);
    if (exact) {
        return exact;
    }

    const normalizedRequested = normalizeLookupText(requested);
    if (!normalizedRequested) {
        return '';
    }

    return names.find(name => normalizeLookupText(name) === normalizedRequested) || '';
}

/**
 * Gets all chunks of data from the given readable stream.
 * @param {any} readableStream Readable stream to read from
 * @returns {Promise<Buffer[]>} Array of chunks
 */
export async function readAllChunks(readableStream) {
    if (!readableStream) {
        return [];
    }
    if (typeof readableStream.getReader === 'function') {
        const reader = readableStream.getReader();
        const chunks = [];
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) chunks.push(value);
            }
            return chunks;
        } finally {
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
    }
    return new Promise((resolve, reject) => {
        const chunks = [];
        readableStream.on('data', (chunk) => {
            chunks.push(chunk);
        });

        readableStream.on('end', () => {
            resolve(chunks);
        });

        readableStream.on('error', (error) => {
            console.error('Error while reading the stream:', error);
            reject(error);
        });
    });
}

/**
 * Creates a precisely-sized ArrayBuffer from a Uint8Array view such as a Node Buffer.
 * This avoids leaking unrelated bytes from the underlying backing store.
 * @param {Uint8Array} view Source byte view
 * @returns {ArrayBuffer} Exact ArrayBuffer slice for the provided view
 */
export function getArrayBufferSlice(view) {
    if (!(view instanceof Uint8Array)) {
        throw new TypeError('Expected Uint8Array');
    }

    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

function isObject(item) {
    return (item && typeof item === 'object' && !Array.isArray(item));
}

export function deepMerge(target, source) {
    if (!isObject(source)) {
        return source;
    }

    const output = isObject(target) ? Object.assign({}, target) : {};
    Object.keys(source).forEach(key => {
        if (isObject(source[key])) {
            output[key] = deepMerge(target?.[key], source[key]);
        } else {
            Object.assign(output, { [key]: source[key] });
        }
    });
    return output;
}

/**
 * Gets a random UUIDv4 string.
 * @returns {string} A UUIDv4 string
 */
export function uuidv4() {
    // Node v16.7.0+
    if ('crypto' in globalThis && 'randomUUID' in globalThis.crypto) {
        return globalThis.crypto.randomUUID();
    }
    // Node v14.17.0+
    if ('randomUUID' in crypto) {
        return crypto.randomUUID();
    }
    // Very insecure UUID generator, but it's better than nothing.
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

/**
 * Gets a humanized date time string from a given timestamp.
 * @param {number} timestamp Timestamp in milliseconds
 * @returns {string} Humanized date time string in the format `YYYY-MM-DD@HHhMMmSSsMSms`
 */
export function humanizedDateTime(timestamp = Date.now()) {
    const date = new Date(timestamp);
    const dt = {
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate(),
        hour: date.getHours(),
        minute: date.getMinutes(),
        second: date.getSeconds(),
        millisecond: date.getMilliseconds(),
    };
    for (const key in dt) {
        const padLength = key === 'millisecond' ? 3 : 2;
        dt[key] = dt[key].toString().padStart(padLength, '0');
    }
    return `${dt.year}-${dt.month}-${dt.day}@${dt.hour}h${dt.minute}m${dt.second}s${dt.millisecond}ms`;
}

export function tryParse(str) {
    try {
        return JSON.parse(str);
    } catch {
        return undefined;
    }
}

/**
 * Returns a name that is unique among the names that exist.
 * @param {string} baseName The name to check.
 * @param {{ (name: string): boolean; }} exists Function to check if name exists.
 * @param {Object} [options] The options.
 * @param {((baseName: string, i: number) => string)|null} [options.nameBuilder=null] Function to build the name.
 *        Starts with the index provided by `startIndex` (default is 1). If not provided, uses "${baseName} (${i})".
 * @param {number} [options.maxTries=1000] The maximum number of tries to find a unique name. Default is 1000.
 * @param {number} [options.startIndex=1] The index to start with when building the name. Default is 1.
 *        When set to 0, the intention is to also check if the basename (without applied index) is free.
 * @returns {string|null} A unique name. Null if no unique name could be found in `maxTries`.
 */
export function getUniqueName(baseName, exists, { nameBuilder = null, maxTries = 1000, startIndex = 1 } = {}) {
    nameBuilder ??= (baseName, i) => i === 0 ? baseName : `${baseName} (${i})`;
    let i = startIndex;
    let name;
    while (i < maxTries + startIndex) {
        name = nameBuilder(baseName, i);
        if (!exists(name)) {
            return name;
        }
        i++;
    }
    return null;
}

/**
 * Provides safe replacements for characters in filenames. Intended for use with sanitize() from the sanitize-filename package.
 * @param {string} char Character to sanitize
 * @returns {string} Safe replacement character
 */
export function sanitizeSafeCharacterReplacements(char) {
    return '_';
}

/**
 * Sanitizes a value for use as a single file or folder name.
 * Returns an empty string when nothing usable is left, so callers can reject the name.
 * @param {unknown} value Name to sanitize
 * @param {Parameters<typeof sanitize>[1]} [options] Options for sanitize()
 * @returns {string} Sanitized name, or an empty string if the name is not usable
 */
export function sanitizeFileName(value, options) {
    if (typeof value !== 'string') {
        return '';
    }
    const name = sanitize(value, options);
    return name === '.' || name === '..' ? '' : name;
}

/**
 * Strip the last file extension from a given file name. If there are multiple extensions, only the last is removed.
 * @param {string} filename The file name to remove the extension from.
 * @returns The file name, sans extension
 */
export function removeFileExtension(filename) {
    return filename.replace(/\.[^.]+$/, '');
}

export function generateTimestamp() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');

    return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}

/**
 * Removes trailing slash and /v1 from a string.
 * @param {string} str Input string
 * @returns {string} Trimmed string
 */
export function trimV1(str) {
    return String(str ?? '').replace(/\/$/, '').replace(/\/v1$/, '');
}

/**
 * Checks whether a URL uses HTTPS and points to one of the given domains or their subdomains.
 * @param {any} url URL to check
 * @param {string[]} domains Allowed domains, e.g. `['example.com']`
 * @returns {boolean} True if the URL is an HTTPS URL on an allowed domain
 */
export function isHttpsUrlOnDomain(url, domains) {
    try {
        const { protocol, hostname } = new URL(String(url));
        return protocol === 'https:' && domains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
    } catch {
        return false;
    }
}

/**
 * Checks if a value can be used as one part of a host name, like a region or a deployment name.
 * @param {any} value Value to check
 * @returns {boolean} True if the value consists only of letters, digits and hyphens
 */
export function isValidHostLabel(value) {
    return typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value);
}

/**
 * Tests a model id against a family regex after stripping vendor namespace
 * prefixes (e.g. "moonshotai/kimi-k3", "publishers/google/models/gemini-2.5-pro").
 * The regex is matched against the last "/"-separated segment only, so a
 * caller-provided anchored pattern like /^kimi-k3/ works for both bare and
 * vendor-prefixed ids.
 * @param {string} model Model id (bare or vendor-prefixed)
 * @param {RegExp} familyRegex Anchored regex for the model family
 * @returns {boolean} True when the tail segment matches the family regex
 */
export function modelIdMatchesFamily(model, familyRegex) {
    const tail = String(model ?? '').split('/').pop() ?? '';
    return familyRegex.test(tail);
}

/**
 * Normalizes a user-provided URL to a proper OpenAI-compatible base URL.
 * Handles common mistakes: missing /v1, trailing slash, full endpoint paths.
 *
 * Examples:
 *   https://api.example.com           → https://api.example.com/v1
 *   https://api.example.com/          → https://api.example.com/v1
 *   https://api.example.com/v1        → https://api.example.com/v1
 *   https://api.example.com/v1/       → https://api.example.com/v1
 *   https://api.example.com/v1/chat/completions → https://api.example.com/v1
 *   https://api.example.com/api/v1    → https://api.example.com/api/v1
 *   https://qianfan.baidubce.com/v2/coding → https://qianfan.baidubce.com/v2/coding
 *
 * @deprecated Use `normalizeProviderBaseUrl` from `./base-url.js`, which
 * applies the documented base path for each provider.
 * @param {string} str Input URL string
 * @returns {string} Normalized base URL ending with /v1 (or similar versioned path)
 */
export function normalizeOpenAIBaseUrl(str) {
    let url = String(str ?? '').replace(/\/$/, '');
    // Strip known endpoint suffixes that users might paste by mistake
    url = url.replace(/\/(chat\/completions|completions|models|embeddings|moderations|images\/generations)$/, '');
    // If the path doesn't already contain a version segment like /v1, /v2, etc., append /v1.
    // Checking anywhere in the path (not just the end) lets vendors that nest a category
    // after the version — e.g. Baidu Qianfan's /v2/coding — pass through untouched.
    if (!/\/v\d+(?:\/|$)/.test(url)) {
        url += '/v1';
    }
    return url;
}

/**
 * Removes trailing slash from a string.
 * @param {string} str Input string
 * @returns {string} String with trailing slash removed
 */
export function trimTrailingSlash(str) {
    return String(str ?? '').replace(/\/$/, '');
}

/**
 * Converts various JavaScript primitives to boolean values.
 * Handles special case for "true"/"false" strings (case-insensitive)
 *
 * @param {any} value - The value to convert to boolean
 * @returns {boolean} - The boolean representation of the value
 */
export function toBoolean(value) {
    // Handle string values case-insensitively
    if (typeof value === 'string') {
        // Trim and convert to lowercase for case-insensitive comparison
        const trimmedLower = value.trim().toLowerCase();

        // Handle explicit "true"/"false" strings
        if (trimmedLower === 'true') return true;
        if (trimmedLower === 'false') return false;
    }

    // Handle all other JavaScript values based on their "truthiness"
    return Boolean(value);
}

/**
 * converts string to boolean accepts 'true' or 'false' else it returns the string put in
 * @param {string|null} str Input string or null
 * @returns {boolean|string|null} boolean else original input string or null if input is
 */
export function stringToBool(str) {
    if (String(str).trim().toLowerCase() === 'true') return true;
    if (String(str).trim().toLowerCase() === 'false') return false;
    return str;
}

/**
 * Parses a JSON string and applies a mutation function to the parsed object.
 * @param {string} jsonString JSON string to parse
 * @param {function(any): void} mutation Mutation function to apply to the parsed JSON object
 * @returns {string} Mutated JSON string
 */
export function mutateJsonString(jsonString, mutation) {
    try {
        const json = JSON.parse(jsonString);
        mutation(json);
        return JSON.stringify(json);
    } catch (error) {
        console.error('Error parsing or mutating JSON:', error);
        return jsonString;
    }
}
