import { getLazyPresetSlotName, hasLazyPresetSlots } from './util/lazy-preset-slots.js';

const FRONTEND_LOG_LIMIT = 3000;
// Soft byte budget for the in-memory frontend log ring buffer.
// Mobile WebView and browser renderer tabs face OOM kills around 512 MB–1 GB,
// and /api/debug/export serializes the whole buffer into one JSON body.
// Entry count alone cannot bound heap when third-party scripts log multi-MB
// objects; 16 MB retains the full 3000-entry window of normal log lines while
// evicting oversized payloads oldest-first.
export const FRONTEND_LOG_BYTE_BUDGET_BYTES = 16 * 1024 * 1024;
// Derived directly from FRONTEND_LOG_BYTE_BUDGET_BYTES (2 bytes/UTF-16 char):
// abort object expansion once a single serialized object would exceed the entire
// in-memory ring buffer budget, preventing OOM and full history eviction.
const MAX_SERIALIZED_OBJECT_CHARS = Math.floor(FRONTEND_LOG_BYTE_BUDGET_BYTES / 2);
const ALWAYS_VISIBLE_LEVELS = new Set(['error']);
const WRAPPED_CONSOLE_LEVELS = Object.freeze(['trace', 'debug', 'log', 'info', 'warn', 'error']);

const HAS_ERROR_IS_ERROR = typeof Error.isError === 'function';
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype),
    'byteLength',
)?.get;
const DATA_VIEW_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;
const ARRAY_BUFFER_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER = typeof globalThis.SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(globalThis.SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;
const MAP_SIZE_GETTER = Object.getOwnPropertyDescriptor(Map.prototype, 'size')?.get;
const SET_SIZE_GETTER = Object.getOwnPropertyDescriptor(Set.prototype, 'size')?.get;
const BLOB_SIZE_GETTER = typeof Blob === 'function'
    ? Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get
    : undefined;
const BLOB_TYPE_GETTER = typeof Blob === 'function'
    ? Object.getOwnPropertyDescriptor(Blob.prototype, 'type')?.get
    : undefined;
const FILE_NAME_GETTER = typeof File === 'function'
    ? Object.getOwnPropertyDescriptor(File.prototype, 'name')?.get
    : undefined;

const frontendLogBuffer = [];
let frontendLogBytes = 0;
const baseConsoleMethods = new Map();

let frontendLogNextId = 1;
let frontendLogCaptureInstalled = false;
let frontendConsoleDebugLoggingEnabled = false;
let frontendFetchNextId = 1;

const FRONTEND_FETCH_LOG_PREFIX = '[FrontendFetch]';
const FETCH_LOG_PATH_PREFIX = '/api/';
const FETCH_LOG_EXTRA_PATHS = new Set(['/csrf-token', '/version']);

function normalizeLevel(level) {
    const normalized = String(level || 'log').toLowerCase();
    return WRAPPED_CONSOLE_LEVELS.includes(normalized) ? normalized : 'log';
}

function shouldEmitConsoleLevel(level) {
    return ALWAYS_VISIBLE_LEVELS.has(level) || frontendConsoleDebugLoggingEnabled;
}

function safeObjectToString(value) {
    try {
        return Object.prototype.toString.call(value);
    } catch {
        return '[object Unreadable]';
    }
}

function isErrorLikeObjectWithTag(value, tag) {
    if (tag === '[object Error]' || tag === '[object DOMException]') {
        return true;
    }

    if (value instanceof Error) {
        return true;
    }

    return HAS_ERROR_IS_ERROR && Error.isError(value);
}

function formatErrorForLog(value) {
    const stack = typeof value.stack === 'string' ? value.stack.trim() : '';
    if (stack) {
        return stack;
    }

    const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim() : 'Error';
    const message = typeof value.message === 'string' ? value.message.trim() : '';
    return message ? `${name}: ${message}` : name;
}

function formatTypedArrayOrView(value) {
    const tag = safeObjectToString(value);
    const typeName = tag.startsWith('[object ') && tag.endsWith(']')
        ? tag.slice(8, -1)
        : 'ArrayBufferView';
    let byteLength = 0;
    try {
        if (tag === '[object DataView]' && DATA_VIEW_BYTE_LENGTH_GETTER) {
            byteLength = DATA_VIEW_BYTE_LENGTH_GETTER.call(value);
        } else if (TYPED_ARRAY_BYTE_LENGTH_GETTER) {
            byteLength = TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value);
        } else if (typeof value.byteLength === 'number') {
            byteLength = value.byteLength;
        }
    } catch {
        byteLength = typeof value.byteLength === 'number' ? value.byteLength : 0;
    }
    return `[${typeName}(${byteLength} bytes)]`;
}

function formatBlobOrFile(value, isFile) {
    let size = 0;
    let type = '';
    let name = '';
    try {
        size = BLOB_SIZE_GETTER ? BLOB_SIZE_GETTER.call(value) : Number(value.size || 0);
        type = BLOB_TYPE_GETTER ? String(BLOB_TYPE_GETTER.call(value) || '') : String(value.type || '');
        if (isFile) {
            name = FILE_NAME_GETTER ? String(FILE_NAME_GETTER.call(value) || '') : String(value.name || '');
        }
    } catch {
        return isFile ? '[File]' : '[Blob]';
    }
    const details = [];
    if (isFile && name) details.push(name);
    if (type) details.push(type);
    details.push(`${size} bytes`);
    return `[${isFile ? 'File' : 'Blob'}(${details.join(', ')})]`;
}

/**
 * Classifies non-array objects that should NOT be traversed as plain JSON maps.
 * Returns null only for ordinary `[object Object]` records that should be walked.
 */
function classifyNonTraversableObject(value) {
    if (ArrayBuffer.isView(value)) {
        return { kind: 'label', text: formatTypedArrayOrView(value) };
    }

    const tag = safeObjectToString(value);

    if (isErrorLikeObjectWithTag(value, tag)) {
        return { kind: 'error', text: formatErrorForLog(value) };
    }

    if (tag === '[object Date]') {
        try {
            const timestamp = Date.prototype.getTime.call(value);
            return Number.isNaN(timestamp)
                ? { kind: 'null' }
                : { kind: 'jsonString', text: Date.prototype.toISOString.call(value) };
        } catch {
            return { kind: 'label', text: tag };
        }
    }

    if (tag === '[object RegExp]') {
        try {
            return { kind: 'jsonString', text: RegExp.prototype.toString.call(value) };
        } catch {
            return { kind: 'label', text: tag };
        }
    }

    if (tag === '[object String]' || tag === '[object Number]' || tag === '[object Boolean]') {
        try {
            return { kind: 'primitive', value: value.valueOf() };
        } catch {
            return { kind: 'label', text: tag };
        }
    }

    if (tag === '[object ArrayBuffer]') {
        const bytes = ARRAY_BUFFER_BYTE_LENGTH_GETTER ? ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value) : 0;
        return { kind: 'label', text: `[ArrayBuffer(${bytes} bytes)]` };
    }

    if (tag === '[object SharedArrayBuffer]') {
        const bytes = SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER ? SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value) : 0;
        return { kind: 'label', text: `[SharedArrayBuffer(${bytes} bytes)]` };
    }

    if (tag === '[object File]') {
        return { kind: 'label', text: formatBlobOrFile(value, true) };
    }

    if (tag === '[object Blob]') {
        return { kind: 'label', text: formatBlobOrFile(value, false) };
    }

    if (tag === '[object Map]') {
        try {
            const size = MAP_SIZE_GETTER ? MAP_SIZE_GETTER.call(value) : 0;
            return { kind: 'label', text: `[Map(${size})]` };
        } catch {
            return { kind: 'label', text: tag };
        }
    }

    if (tag === '[object Set]') {
        try {
            const size = SET_SIZE_GETTER ? SET_SIZE_GETTER.call(value) : 0;
            return { kind: 'label', text: `[Set(${size})]` };
        } catch {
            return { kind: 'label', text: tag };
        }
    }

    if (tag === '[object URL]') {
        try {
            return { kind: 'jsonString', text: URL.prototype.toString.call(value) };
        } catch {
            return { kind: 'label', text: tag };
        }
    }

    // All remaining non-plain tags (Window, Document, DOM Node/Element, Event,
    // Promise, WeakMap, WeakSet, IDB*, Stream, Observer, Module, etc.) are host
    // or runtime handles; emit their tag directly instead of traversing them.
    if (tag !== '[object Object]') {
        return { kind: 'label', text: tag };
    }

    return null;
}

function escapeJsonPointerSegment(segment) {
    const str = String(segment);
    return (str.includes('~') || str.includes('/'))
        ? str.replace(/~/g, '~0').replace(/\//g, '~1')
        : str;
}

function buildJsonPointer(meta) {
    if (!meta || meta.parent === null) {
        return '#';
    }
    const segments = [];
    let cursor = meta;
    while (cursor && cursor.parent !== null) {
        segments.push(escapeJsonPointerSegment(cursor.key));
        cursor = cursor.parent;
    }
    segments.reverse();
    return `#/${segments.join('/')}`;
}

function buildOmittedObjectSummary(root) {
    if (Array.isArray(root)) {
        return `[Array(${root.length}) omitted: serialized size exceeds frontend log buffer budget]`;
    }
    try {
        const keyCount = Object.keys(root).length;
        return `[Object(${keyCount} keys) omitted: serialized size exceeds frontend log buffer budget]`;
    } catch {
        return '[Object omitted: serialized size exceeds frontend log buffer budget]';
    }
}

function serializeObjectForLog(root) {
    const parts = [];
    let charCount = 0;
    let budgetExceeded = false;
    const ancestors = new Set();
    const seen = new Map();
    const stack = [];

    function append(chunk) {
        if (budgetExceeded) {
            return false;
        }
        if (charCount + chunk.length > MAX_SERIALIZED_OBJECT_CHARS) {
            budgetExceeded = true;
            return false;
        }
        parts.push(chunk);
        charCount += chunk.length;
        return true;
    }

    function emitJsonValue(value, parentMeta, key) {
        if (budgetExceeded) {
            return;
        }
        if (value === null) {
            append('null');
            return;
        }

        const valueType = typeof value;
        if (valueType === 'string') {
            // Lower bound on JSON-encoded length is value.length + 2 (surrounding quotes).
            // Short-circuit before JSON.stringify so a single oversized string field
            // never allocates an escaped multi-MB copy only to trip the budget check.
            if (charCount + value.length + 2 > MAX_SERIALIZED_OBJECT_CHARS) {
                budgetExceeded = true;
                return;
            }
            append(JSON.stringify(value));
            return;
        }
        if (valueType === 'number') {
            append(Number.isFinite(value) ? String(value) : 'null');
            return;
        }
        if (valueType === 'boolean') {
            append(value ? 'true' : 'false');
            return;
        }
        if (valueType === 'bigint') {
            append(JSON.stringify(`${value}n`));
            return;
        }
        if (valueType !== 'object') {
            append('null');
            return;
        }

        const isArray = Array.isArray(value);
        if (!isArray) {
            const special = classifyNonTraversableObject(value);
            if (special !== null) {
                if (special.kind === 'null') {
                    append('null');
                } else if (special.kind === 'primitive') {
                    emitJsonValue(special.value, parentMeta, key);
                } else {
                    append(JSON.stringify(special.text));
                }
                return;
            }
        }

        if (ancestors.has(value)) {
            append('"[Circular]"');
            return;
        }

        const existingMeta = seen.get(value);
        if (existingMeta !== undefined) {
            append(JSON.stringify(`[Ref: ${buildJsonPointer(existingMeta)}]`));
            return;
        }

        const meta = { parent: parentMeta, key };
        seen.set(value, meta);
        ancestors.add(value);

        if (isArray) {
            append('[');
            stack.push({
                isArray: true,
                value,
                hasLazySlots: hasLazyPresetSlots(value),
                keys: null,
                length: value.length,
                index: 0,
                wroteAny: false,
                meta,
            });
            return;
        }

        let keys;
        try {
            keys = Object.keys(value);
        } catch {
            ancestors.delete(value);
            append('"[Unreadable]"');
            return;
        }

        append('{');
        stack.push({
            isArray: false,
            value,
            hasLazySlots: false,
            keys,
            length: keys.length,
            index: 0,
            wroteAny: false,
            meta,
        });
    }

    emitJsonValue(root, null, null);

    while (stack.length > 0 && !budgetExceeded) {
        const frame = stack[stack.length - 1];
        if (frame.isArray) {
            if (frame.index >= frame.length) {
                ancestors.delete(frame.value);
                stack.pop();
                append(']');
                continue;
            }

            const idx = frame.index;
            frame.index += 1;
            if (idx > 0) {
                append(',');
            }

            if (frame.hasLazySlots) {
                const lazyPresetName = getLazyPresetSlotName(frame.value, idx);
                if (lazyPresetName !== null) {
                    append(JSON.stringify(`[UnhydratedPreset: ${lazyPresetName}]`));
                    continue;
                }
            }

            let descriptor;
            try {
                descriptor = Object.getOwnPropertyDescriptor(frame.value, idx);
            } catch {
                append('"[Unreadable]"');
                continue;
            }
            if (!descriptor) {
                append('null');
                continue;
            }
            if (typeof descriptor.get === 'function') {
                append('"[Getter]"');
                continue;
            }

            const itemValue = descriptor.value;
            if (itemValue === undefined || typeof itemValue === 'function' || typeof itemValue === 'symbol') {
                append('null');
            } else {
                emitJsonValue(itemValue, frame.meta, idx);
            }
            continue;
        }

        if (frame.index >= frame.length) {
            ancestors.delete(frame.value);
            stack.pop();
            append('}');
            continue;
        }

        const propKey = frame.keys[frame.index];
        frame.index += 1;

        let descriptor;
        try {
            descriptor = Object.getOwnPropertyDescriptor(frame.value, propKey);
        } catch {
            if (frame.wroteAny) {
                append(',');
            }
            append(JSON.stringify(propKey));
            append(':"[Unreadable]"');
            frame.wroteAny = true;
            continue;
        }
        if (!descriptor) {
            continue;
        }
        if (typeof descriptor.get === 'function') {
            if (frame.wroteAny) {
                append(',');
            }
            append(JSON.stringify(propKey));
            append(':"[Getter]"');
            frame.wroteAny = true;
            continue;
        }

        const propValue = descriptor.value;
        if (propValue === undefined || typeof propValue === 'function' || typeof propValue === 'symbol') {
            continue;
        }

        if (frame.wroteAny) {
            append(',');
        }
        append(JSON.stringify(propKey));
        append(':');
        frame.wroteAny = true;
        emitJsonValue(propValue, frame.meta, propKey);
    }

    if (budgetExceeded) {
        parts.length = 0;
        return buildOmittedObjectSummary(root);
    }

    return parts.join('');
}

function serializeFrontendLogValue(value) {
    if (typeof value === 'string') {
        return value;
    }

    if (value === undefined) {
        return 'undefined';
    }

    if (value === null) {
        return 'null';
    }

    const valueType = typeof value;
    if (valueType === 'boolean') {
        return value ? 'true' : 'false';
    }

    if (valueType === 'number') {
        return Number.isFinite(value) ? String(value) : 'null';
    }

    if (valueType === 'function') {
        return `[Function ${value.name || 'anonymous'}]`;
    }

    if (valueType === 'symbol') {
        return String(value);
    }

    if (valueType === 'bigint') {
        return `${value}n`;
    }

    try {
        if (!Array.isArray(value)) {
            const special = classifyNonTraversableObject(value);
            if (special !== null) {
                if (special.kind === 'error' || special.kind === 'label') {
                    return special.text;
                }
                if (special.kind === 'null') {
                    return 'null';
                }
                if (special.kind === 'primitive') {
                    return serializeFrontendLogValue(special.value);
                }
                return JSON.stringify(special.text);
            }
        }
        return serializeObjectForLog(value);
    } catch {
        return String(value);
    }
}

function getBaseConsoleMethod(level) {
    const normalizedLevel = normalizeLevel(level);

    if (!baseConsoleMethods.has(normalizedLevel)) {
        const current = globalThis.console?.[normalizedLevel];
        baseConsoleMethods.set(
            normalizedLevel,
            typeof current === 'function'
                ? current.bind(globalThis.console)
                : () => { },
        );
    }

    return baseConsoleMethods.get(normalizedLevel);
}

function truncateLogString(value, maxLength = 160) {
    const stringValue = String(value ?? '');
    return stringValue.length > maxLength
        ? `${stringValue.slice(0, maxLength - 1)}...`
        : stringValue;
}

function sanitizeHeaderName(name) {
    return String(name || '').trim().toLowerCase();
}

function normalizeHeaderEntries(headers) {
    if (!headers) {
        return [];
    }

    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        return [...headers.entries()];
    }

    if (Array.isArray(headers)) {
        return headers.map(([name, value]) => [String(name || ''), String(value || '')]);
    }

    if (typeof headers === 'object') {
        return Object.entries(headers).map(([name, value]) => {
            const normalizedValue = Array.isArray(value) ? value.join(', ') : String(value || '');
            return [String(name || ''), normalizedValue];
        });
    }

    return [];
}

function summarizeHeadersForLog(headers, { response = false } = {}) {
    const headerEntries = normalizeHeaderEntries(headers);
    if (!headerEntries.length) {
        return undefined;
    }

    const summary = {};
    for (const [name, value] of headerEntries) {
        const normalizedName = sanitizeHeaderName(name);
        if (normalizedName === 'content-type' || normalizedName === 'accept') {
            summary[normalizedName.replace(/-/g, '_')] = truncateLogString(value, 120);
        } else if (normalizedName === 'x-csrf-token') {
            summary.x_csrf_token = 'present';
        } else if (response && normalizedName === 'x-luker-generation-id' && value) {
            summary.luker_generation_id = String(value);
        } else if (response && normalizedName === 'x-luker-server-persisted' && (value === '0' || value === '1')) {
            summary.luker_server_persisted = value === '1';
        }
    }

    return Object.keys(summary).length > 0 ? summary : undefined;
}

function summarizePersistTargetForLog(persistTarget) {
    if (!persistTarget || typeof persistTarget !== 'object') {
        return undefined;
    }

    if (persistTarget.kind === 'group') {
        return {
            kind: 'group',
            id: String(persistTarget.id || ''),
        };
    }

    if (persistTarget.kind === 'character') {
        return {
            kind: 'character',
            avatar_url: String(persistTarget.avatar_url || ''),
            file_name: String(persistTarget.file_name || ''),
        };
    }

    return {
        kind: String(persistTarget.kind || ''),
    };
}

function summarizeMessageRoles(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return undefined;
    }

    const roleCounts = {};
    for (const message of messages) {
        const role = typeof message?.role === 'string'
            ? message.role
            : message?.is_user
                ? 'user'
                : message?.is_system
                    ? 'system'
                    : 'assistant';
        roleCounts[role] = Number(roleCounts[role] || 0) + 1;
    }

    return roleCounts;
}

function collectLukerGenerationIdsForLog(value, ids = new Set(), depth = 0) {
    if (!value || depth > 6 || ids.size >= 8) {
        return ids;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            collectLukerGenerationIdsForLog(item, ids, depth + 1);
            if (ids.size >= 8) {
                break;
            }
        }
        return ids;
    }

    if (typeof value !== 'object') {
        return ids;
    }

    const directId = typeof value?.luker_generation_id === 'string' ? value.luker_generation_id.trim() : '';
    if (directId) {
        ids.add(directId);
    }

    for (const nestedValue of Object.values(value)) {
        collectLukerGenerationIdsForLog(nestedValue, ids, depth + 1);
        if (ids.size >= 8) {
            break;
        }
    }

    return ids;
}

function summarizeJsonBodyForLog(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return undefined;
    }

    const keys = Object.keys(payload);
    const summary = {
        kind: 'json',
        key_count: keys.length,
        keys: keys.slice(0, 16),
    };

    const scalarFields = [
        'type',
        'model',
        'api',
        'api_type',
        'chat_completion_source',
        'stream',
        'streaming',
        'n',
        'max_tokens',
        'reasoning_effort',
        'verbosity',
        'secret_id',
    ];

    for (const field of scalarFields) {
        if (!Object.hasOwn(payload, field)) {
            continue;
        }
        const value = payload[field];
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            summary[field] = typeof value === 'string' ? truncateLogString(value, 120) : value;
        }
    }

    if (Array.isArray(payload.messages)) {
        summary.message_count = payload.messages.length;
        summary.message_roles = summarizeMessageRoles(payload.messages);
    }

    if (Array.isArray(payload.chat)) {
        summary.chat_message_count = payload.chat.length;
    }

    if (Array.isArray(payload.operations)) {
        summary.operation_count = payload.operations.length;
    }

    if (Array.isArray(payload.results)) {
        summary.result_count = payload.results.length;
    }

    if (Array.isArray(payload.messages) || Array.isArray(payload.chat) || Array.isArray(payload.operations)) {
        const generationIds = Array.from(collectLukerGenerationIdsForLog(payload));
        if (generationIds.length > 0) {
            summary.luker_generation_ids = generationIds;
        }
    }

    if (payload.luker_generation && typeof payload.luker_generation === 'object') {
        summary.luker_generation = {
            job_id: String(payload.luker_generation.job_id || ''),
            persist_target: summarizePersistTargetForLog(payload.luker_generation.persist_target),
        };
    }

    if (payload.persist_target && typeof payload.persist_target === 'object') {
        summary.persist_target = summarizePersistTargetForLog(payload.persist_target);
    }

    if (typeof payload.file_name === 'string') {
        summary.file_name = payload.file_name;
    }

    if (typeof payload.avatar_url === 'string') {
        summary.avatar_url = payload.avatar_url;
    }

    if (payload.id !== undefined && payload.id !== null) {
        summary.id = String(payload.id);
    }

    return summary;
}

function summarizeRequestBodyForLog(body) {
    if (body === undefined || body === null) {
        return undefined;
    }

    if (typeof body === 'string') {
        const trimmedBody = body.trim();
        if ((trimmedBody.startsWith('{') && trimmedBody.endsWith('}')) || (trimmedBody.startsWith('[') && trimmedBody.endsWith(']'))) {
            try {
                const parsed = JSON.parse(trimmedBody);
                return {
                    chars: body.length,
                    ...summarizeJsonBodyForLog(parsed),
                };
            } catch {
                // Fall through to plain string summary.
            }
        }

        return {
            kind: 'string',
            chars: body.length,
        };
    }

    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        const keys = [...new Set(body.keys())];
        return {
            kind: 'url_search_params',
            key_count: keys.length,
            keys: keys.slice(0, 16),
        };
    }

    if (typeof FormData !== 'undefined' && body instanceof FormData) {
        const keys = [];
        const fileKeys = [];
        for (const [key, value] of body.entries()) {
            keys.push(String(key));
            if (typeof Blob !== 'undefined' && value instanceof Blob) {
                fileKeys.push(String(key));
            }
        }

        return {
            kind: 'form_data',
            key_count: keys.length,
            keys: [...new Set(keys)].slice(0, 16),
            file_keys: [...new Set(fileKeys)].slice(0, 16),
        };
    }

    if (typeof Blob !== 'undefined' && body instanceof Blob) {
        return {
            kind: 'blob',
            size: body.size,
            type: body.type || '',
        };
    }

    if (body instanceof ArrayBuffer) {
        return {
            kind: 'array_buffer',
            size: body.byteLength,
        };
    }

    if (ArrayBuffer.isView(body)) {
        return {
            kind: 'typed_array',
            size: body.byteLength,
        };
    }

    return {
        kind: body?.constructor?.name || typeof body,
    };
}

function resolveFetchRequestForLog(input, init) {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const urlValue = request
        ? request.url
        : (typeof input === 'string' || input instanceof URL ? String(input) : '');
    const method = String(init?.method || request?.method || 'GET').toUpperCase();

    try {
        const resolvedUrl = new URL(urlValue, window.location.href);
        return { request, resolvedUrl, method };
    } catch {
        return { request, resolvedUrl: null, method };
    }
}

function shouldLogFetchRequest(resolvedUrl) {
    if (!resolvedUrl || typeof window === 'undefined') {
        return false;
    }

    if (resolvedUrl.origin !== window.location.origin) {
        return false;
    }

    return FETCH_LOG_EXTRA_PATHS.has(resolvedUrl.pathname) || resolvedUrl.pathname.startsWith(FETCH_LOG_PATH_PREFIX);
}

function buildFetchRequestLogEntry(requestId, input, init) {
    const { request, resolvedUrl, method } = resolveFetchRequestForLog(input, init);
    if (!shouldLogFetchRequest(resolvedUrl)) {
        return null;
    }

    const queryKeys = [...new Set(resolvedUrl.searchParams.keys())].filter(Boolean).sort();
    return {
        request_id: requestId,
        method,
        path: resolvedUrl.pathname,
        ...(queryKeys.length > 0 ? { query_keys: queryKeys } : {}),
        ...(summarizeHeadersForLog(init?.headers || request?.headers) ? { headers: summarizeHeadersForLog(init?.headers || request?.headers) } : {}),
        ...(summarizeRequestBodyForLog(init?.body) ? { body: summarizeRequestBodyForLog(init?.body) } : {}),
        ...(init?.cache ? { cache: String(init.cache) } : {}),
    };
}

function getRequestDurationMs(startTime) {
    const endTime = typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    return Math.max(0, Math.round(endTime - startTime));
}

function estimateFrontendLogEntryBytes(entry) {
    // Match src/util/byte-budget.js: fixed object header + 2 bytes/char UTF-16 worst case.
    return 128
        + (entry.level.length + entry.source.length + entry.message.length) * 2;
}

function pushFrontendLogMessage(level, message, source = 'console') {
    const normalizedLevel = normalizeLevel(level);
    const normalizedSource = String(source || 'console');

    const entry = {
        id: frontendLogNextId++,
        timestamp: Date.now(),
        level: normalizedLevel,
        source: normalizedSource,
        message: String(message || ''),
    };
    frontendLogBuffer.push(entry);
    frontendLogBytes += estimateFrontendLogEntryBytes(entry);

    if (frontendLogBuffer.length > FRONTEND_LOG_LIMIT) {
        const excess = frontendLogBuffer.length - FRONTEND_LOG_LIMIT;
        for (let i = 0; i < excess; i++) {
            frontendLogBytes -= estimateFrontendLogEntryBytes(frontendLogBuffer[i]);
        }
        frontendLogBuffer.splice(0, excess);
    }

    // Evict oldest entries first once over budget; always keep the newest entry
    // so a single oversized log line is still captured instead of silently dropped.
    while (frontendLogBytes > FRONTEND_LOG_BYTE_BUDGET_BYTES && frontendLogBuffer.length > 1) {
        const evicted = frontendLogBuffer.shift();
        frontendLogBytes -= estimateFrontendLogEntryBytes(evicted);
    }
    if (frontendLogBytes < 0) {
        frontendLogBytes = 0;
    }
}

function pushFrontendLog(level, values, source = 'console') {
    const message = Array.isArray(values)
        ? values.map(serializeFrontendLogValue).join(' ')
        : serializeFrontendLogValue(values);
    pushFrontendLogMessage(level, message, source);
}

function shouldSerializeBaseConsoleArgs() {
    // Android WebView routes console output through WebChromeClient.onConsoleMessage,
    // which stringifies JS objects into "[object Object]". Serialize objects into text
    // on Android while preserving raw objects for desktop DevTools and iOS consoleScript.
    return typeof window !== 'undefined' && Boolean(window.LukerAndroid);
}

function emitConsoleToBase(level, args) {
    getBaseConsoleMethod(level)(...args);
}

function normalizeOptionalTimestamp(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }

    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? Math.max(0, Math.floor(numericValue)) : null;
}

export function installFrontendLogCapture() {
    if (frontendLogCaptureInstalled || typeof window === 'undefined') {
        return;
    }

    frontendLogCaptureInstalled = true;

    for (const level of WRAPPED_CONSOLE_LEVELS) {
        const normalizedLevel = normalizeLevel(level);
        getBaseConsoleMethod(normalizedLevel);

        console[normalizedLevel] = (...args) => {
            const serializedArgs = args.map(serializeFrontendLogValue);
            pushFrontendLogMessage(normalizedLevel, serializedArgs.join(' '), 'console');
            if (!shouldEmitConsoleLevel(normalizedLevel)) {
                return;
            }

            const now = new Date();
            const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`;
            const baseArgs = shouldSerializeBaseConsoleArgs() ? serializedArgs : args;
            emitConsoleToBase(normalizedLevel, [`[${ts}]`, ...baseArgs]);
        };
    }

    const originalFetch = typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : null;
    if (originalFetch) {
        globalThis.fetch = async (input, init) => {
            const debugEnabled = frontendConsoleDebugLoggingEnabled;
            const requestId = frontendFetchNextId++;
            const startTime = typeof performance !== 'undefined' && typeof performance.now === 'function'
                ? performance.now()
                : Date.now();
            const requestLog = debugEnabled ? buildFetchRequestLogEntry(requestId, input, init) : null;

            if (requestLog) {
                console.debug(FRONTEND_FETCH_LOG_PREFIX, { phase: 'request', ...requestLog });
            }

            try {
                const response = await originalFetch(input, init);
                if (requestLog) {
                    console.debug(FRONTEND_FETCH_LOG_PREFIX, {
                        phase: 'response',
                        request_id: requestId,
                        method: requestLog.method,
                        path: requestLog.path,
                        status: response.status,
                        ok: response.ok,
                        duration_ms: getRequestDurationMs(startTime),
                        ...(summarizeHeadersForLog(response.headers, { response: true }) ? { headers: summarizeHeadersForLog(response.headers, { response: true }) } : {}),
                    });
                }
                return response;
            } catch (error) {
                if (requestLog) {
                    console.debug(FRONTEND_FETCH_LOG_PREFIX, {
                        phase: 'error',
                        request_id: requestId,
                        method: requestLog.method,
                        path: requestLog.path,
                        duration_ms: getRequestDurationMs(startTime),
                        aborted: error?.name === 'AbortError',
                        error_name: String(error?.name || ''),
                        error_message: truncateLogString(error?.message || error || '', 240),
                    });
                }
                throw error;
            }
        };
    }

    window.addEventListener('error', (event) => {
        const details = [];
        if (event.message) {
            details.push(event.message);
        }
        if (event.filename) {
            details.push(`${event.filename}:${event.lineno || 0}:${event.colno || 0}`);
        }
        if (event.error) {
            details.push(event.error);
        }
        pushFrontendLog('error', details, 'window.onerror');
    });

    window.addEventListener('unhandledrejection', (event) => {
        pushFrontendLog('error', ['Unhandled promise rejection', event.reason], 'unhandledrejection');
    });
}

export function setFrontendConsoleDebugLoggingEnabled(enabled, options = {}) {
    const announce = options?.announce === true;
    const nextValue = Boolean(enabled);

    frontendConsoleDebugLoggingEnabled = nextValue;

    if (announce && nextValue) {
        const message = 'Frontend debug logging enabled.';
        pushFrontendLog('info', [message], 'system');
        emitConsoleToBase('info', [message]);
    }
}

export function isFrontendConsoleDebugLoggingEnabled() {
    return frontendConsoleDebugLoggingEnabled;
}

export function getFrontendLogsSnapshot(options = {}) {
    const unlimited = options.limit === Infinity || options.limit === null;
    const limit = unlimited
        ? Infinity
        : (Number.isFinite(Number(options.limit)) ? Math.max(1, Math.floor(Number(options.limit))) : 300);
    const sinceId = Number.isFinite(Number(options.sinceId)) ? Math.max(0, Math.floor(Number(options.sinceId))) : 0;
    const startTime = normalizeOptionalTimestamp(options.startTime);
    const endTime = normalizeOptionalTimestamp(options.endTime);

    const filtered = frontendLogBuffer
        .filter((entry) => Number(entry.id) > sinceId)
        .filter((entry) => startTime === null || Number(entry.timestamp) >= startTime)
        .filter((entry) => endTime === null || Number(entry.timestamp) <= endTime);
    const entries = Number.isFinite(limit) ? filtered.slice(-limit) : filtered;
    const latestId = frontendLogBuffer.length ? Number(frontendLogBuffer[frontendLogBuffer.length - 1].id) : 0;

    return { entries, latestId };
}

export function clearFrontendLogs() {
    frontendLogBuffer.length = 0;
    frontendLogBytes = 0;
}
