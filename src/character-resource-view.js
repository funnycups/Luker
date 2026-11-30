import { compare } from '../public/scripts/util/fast-json-patch.js';

/**
 * Segments a character card JSON string without changing any source text and
 * returns the already-parsed JSON object alongside the source view so callers
 * avoid reparsing multi-megabyte cards.
 *
 * Field boundaries follow the card's storage shape: root properties, direct
 * `data` properties, and the direct namespaces of `data.extensions`. Values
 * outside those boundaries stay inside their parent field, so a large embedded
 * book or a plugin namespace is still one independently cacheable resource.
 *
 * @param {{raw: string, account?: string, avatar?: string}} input
 * @returns {{view: {rawLayout: Array<string|{literal: string}|{path: string}>, fields: string[], values: Map<string,string>}, parsed: object}}
 */
export function buildCharacterSourceViewWithParsed({ raw }) {
    if (typeof raw !== 'string' || raw.length === 0) {
        throw resourceError('invalid_resource', 'Character source is empty.');
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw resourceError('invalid_resource', `Character source is not valid JSON: ${error.message}`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw resourceError('invalid_resource', 'Character source root must be a JSON object.');
    }

    const rootFrom = skipJsonWhitespace(raw, 0);
    const rootNode = scanObjectStructure(raw, rootFrom, 'root');
    const values = new Map();
    const rawLayout = emitObjectLayout({ raw, node: rootNode, prefix: '', values });
    if (rootFrom > 0) {
        rawLayout.unshift(raw.slice(0, rootFrom));
    }
    if (rootNode.objectTo < raw.length) {
        rawLayout.push(raw.slice(rootNode.objectTo));
    }
    return {
        view: { rawLayout, fields: [...values.keys()], values },
        parsed,
    };
}

/**
 * Segments a character card JSON string without changing any source text.
 *
 * @param {{raw: string, account?: string, avatar?: string}} input
 * @returns {{rawLayout: Array<string|{literal: string}|{path: string}>, fields: string[], values: Map<string,string>}}
 */
export function buildCharacterSourceView({ raw }) {
    return buildCharacterSourceViewWithParsed({ raw }).view;
}

/**
 * Builds the patch between the raw card object and the existing runtime
 * character object. `json_data` is intentionally not part of the patch: the
 * client restores it from the lossless raw layout.
 *
 * @param {{raw: string, parsed?: object, character: object}} input
 * @returns {{patch: object[], keyOrder: string[]}}
 */
export function buildCharacterProjection({ raw, parsed, character }) {
    const base = parsed !== undefined ? parsed : JSON.parse(raw);
    const runtime = { ...character };
    delete runtime.json_data;
    return {
        patch: compare(base, runtime, { leftAlreadyNormalized: true }),
        keyOrder: Object.keys(character),
    };
}

/**
 * Joins a previously served layout with field values. Missing fields are a
 * source conflict, never an empty-string fallback.
 *
 * @param {Array<string|{literal: string}|{path: string}>} rawLayout
 * @param {Map<string,string>} values
 * @returns {string}
 */
export function assembleCharacterRaw(rawLayout, values) {
    if (!Array.isArray(rawLayout)) {
        throw resourceError('invalid_resource', 'Character layout must be an array.');
    }
    let result = '';
    for (const part of rawLayout) {
        if (typeof part === 'string') {
            result += part;
            continue;
        }
        if (!part || typeof part !== 'object') {
            throw resourceError('invalid_resource', 'Character layout contains an invalid part.');
        }
        if (Object.prototype.hasOwnProperty.call(part, 'literal')) {
            result += String(part.literal);
            continue;
        }
        if (typeof part.path !== 'string' || !values.has(part.path)) {
            throw resourceError('read_conflict', `Missing character field ${part?.path ?? '<unknown>'}.`);
        }
        result += values.get(part.path);
    }
    return result;
}

function skipJsonWhitespace(raw, start) {
    let i = start;
    const len = raw.length;
    while (i < len) {
        const ch = raw.charCodeAt(i);
        if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) {
            return i;
        }
        i++;
    }
    return i;
}

function scanJsonStringEnd(raw, start) {
    let pos = start + 1;
    while (true) {
        const quote = raw.indexOf('"', pos);
        if (quote < 0) {
            throw resourceError('invalid_resource', 'Unterminated JSON string.');
        }
        let backslashes = 0;
        for (let j = quote - 1; j >= pos && raw.charCodeAt(j) === 0x5c; j--) {
            backslashes++;
        }
        if ((backslashes & 1) === 0) {
            return quote + 1;
        }
        pos = quote + 1;
    }
}

function skipJsonValue(raw, start) {
    const ch = raw.charCodeAt(start);
    if (ch === 0x22) { // '"'
        return scanJsonStringEnd(raw, start);
    }
    if (ch === 0x7b || ch === 0x5b) { // '{' or '['
        let depth = 1;
        let i = start + 1;
        const len = raw.length;
        while (i < len && depth > 0) {
            const c = raw.charCodeAt(i);
            if (c === 0x22) {
                i = scanJsonStringEnd(raw, i);
                continue;
            }
            if (c === 0x7b || c === 0x5b) {
                depth++;
            } else if (c === 0x7d || c === 0x5d) {
                depth--;
            }
            i++;
        }
        return i;
    }
    if (ch === 0x74 || ch === 0x6e) { // 't' (true) or 'n' (null)
        return start + 4;
    }
    if (ch === 0x66) { // 'f' (false)
        return start + 5;
    }
    // JSON number: ends at structural delimiter or whitespace.
    let i = start + 1;
    const len = raw.length;
    while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x2c || c === 0x7d || c === 0x5d || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
            break;
        }
        i++;
    }
    return i;
}

/**
 * Single-pass 3-level object scanner (root -> data -> data.extensions).
 * Assumes `raw` has already been validated by `JSON.parse`.
 *
 * @param {string} raw
 * @param {number} objectFrom
 * @param {'root'|'data'|'extensions'} level
 */
function scanObjectStructure(raw, objectFrom, level) {
    let pos = skipJsonWhitespace(raw, objectFrom + 1);
    const decoded = [];
    const lastIndexByKey = new Map();

    if (raw.charCodeAt(pos) !== 0x7d) { // not '}'
        while (true) {
            const keyFrom = pos;
            const keyTo = scanJsonStringEnd(raw, keyFrom);
            const keySlice = raw.slice(keyFrom, keyTo);
            const key = keySlice.indexOf('\\') < 0
                ? keySlice.slice(1, -1)
                : JSON.parse(keySlice);

            pos = skipJsonWhitespace(raw, keyTo);
            // Skip ':'
            pos = skipJsonWhitespace(raw, pos + 1);

            const valueFrom = pos;
            const valueIsObject = raw.charCodeAt(valueFrom) === 0x7b;
            const descendData = level === 'root' && key === 'data' && valueIsObject;
            const descendExtensions = level === 'data' && key === 'extensions' && valueIsObject;

            let valueTo;
            let childNode = null;
            let childPrefix = '';
            if (descendData) {
                childNode = scanObjectStructure(raw, valueFrom, 'data');
                valueTo = childNode.objectTo;
                childPrefix = '/data';
            } else if (descendExtensions) {
                childNode = scanObjectStructure(raw, valueFrom, 'extensions');
                valueTo = childNode.objectTo;
                childPrefix = '/data/extensions';
            } else {
                valueTo = skipJsonValue(raw, valueFrom);
            }

            const index = decoded.length;
            lastIndexByKey.set(key, index);
            decoded.push({ key, valueFrom, valueTo, childNode, childPrefix });

            pos = skipJsonWhitespace(raw, valueTo);
            if (raw.charCodeAt(pos) === 0x2c) { // ','
                pos = skipJsonWhitespace(raw, pos + 1);
                continue;
            }
            break; // '}'
        }
    }

    return {
        objectFrom,
        objectTo: pos + 1,
        decoded,
        lastIndexByKey,
    };
}

function emitObjectLayout({ raw, node, prefix, values }) {
    const parts = [];
    let cursor = node.objectFrom;
    const { decoded, lastIndexByKey } = node;

    for (let index = 0; index < decoded.length; index++) {
        const { key, valueFrom, valueTo, childNode, childPrefix } = decoded[index];
        if (lastIndexByKey.get(key) !== index) {
            continue;
        }

        if (!childNode) {
            const path = `${prefix}/${escapeJsonPointer(key)}`;
            parts.push(raw.slice(cursor, valueFrom));
            parts.push({ path });
            values.set(path, raw.slice(valueFrom, valueTo));
            cursor = valueTo;
            continue;
        }

        parts.push(raw.slice(cursor, valueFrom));
        parts.push(...emitObjectLayout({
            raw,
            node: childNode,
            prefix: childPrefix,
            values,
        }));
        cursor = valueTo;
    }

    parts.push(raw.slice(cursor, node.objectTo));
    return parts;
}

function escapeJsonPointer(value) {
    return String(value).replaceAll('~', '~0').replaceAll('/', '~1');
}

function resourceError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}
