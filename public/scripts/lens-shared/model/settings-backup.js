// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Extension-agnostic helpers for safe settings export, sanitization, and
// in-place restoration. Shared by Workbench Preset Packs, Config Snapshot
// Backups, and extension `hooks.backup` / `hooks.presetPack` implementations.

// Guards V8 JS call stack against pathological nesting in untrusted JSON imports.
export const MAX_PARSE_DEPTH = 32; // cap-ok: V8 call-stack guard for untrusted JSON nesting

export const PROTOTYPE_POLLUTION_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

/** Per-chat overrides and runtime chat metadata never cross global packs or backups. */
export const SCOPED_OVERRIDE_KEYS = Object.freeze(new Set(['chatOverrides', 'chat_metadata']));

/**
 * Unified matcher for credentials, auth tokens, private/backend endpoint URLs,
 * proxy settings, and custom HTTP headers. Explicitly excludes safe content
 * URLs (`image_url`, `imageUrl`, `avatar_url`, `avatarUrl`) and domain keys
 * (`keywords`, `primaryKeyColumns`, `author`, `max_tokens`, `bos_token`, `showHeader`).
 */
export const SECRET_KEY_RE = new RegExp([
    '(?:api|private|secret|access|client)[_-]?key',
    '(?:^|[_-])(?:secret|password|cookie|cookies|bearer|authorization|webhook|credential|credentials|auth)(?:$|[_-])',
    '(?:^|[_-]|[a-z0-9])(?:secret|password|cookie|cookies|bearer|authorization|webhook|credential|credentials|auth)(?:Id|Key|Url|Token|Header|Headers|Mode)?$',
    '^(?:secret|password|cookie|bearer|authorization|webhook|credential)(?:[_-]|[A-Z]|$)',
    '^token$',
    '(?:auth|access|refresh|bearer|api|session|id|csrf|jwt|secret|client|user|bot|oauth|verify|webhook)[_-]?token$',
    '^token[_-]?(?:id|key|secret)$',
    '^url$',
    '^(?:base|api|custom|webhook|proxy|endpoint|server|instance|host|auto|comfy|comfy[_-]?runpod|chat[_-]?image|runpod|sdcpp|vlad|drawthings|novel)[_-]?url$',
    '(?:^|[_-])endpoint$',
    '(?:^|[_-])(?:reverse|network|http|https|socks)[_-]?proxy$',
    '(?:reverse|network|http|https|socks)Proxy$',
    '^proxy$',
    '^headers$',
    '(?:[_-]|custom|extra|request|http|api|auth|proxy|include|additional)headers$',
    '(?:auth|authorization|secret|bearer|api[_-]?key)[_-]?header$',
].join('|'), 'i');

/**
 * Host-local API connection and profile bindings stripped when exporting packs
 * or backups. Portable prompt preset references (`extractPresetName`,
 * `promptPresetName`, `llmPresetName`, `agentPresetName`, `requestLlmPresetName`)
 * are intentionally preserved so bundled feature presets can be remapped cleanly.
 */
export const LOCAL_BINDING_KEY_RE = /^(?:connection|connection[_-]?id|connectionId|connection[_-]?profile|connectionProfile|selected[_-]?profile|selectedProfile|auxiliary[_-]?profile|auxiliaryProfile|profile[_-]?id|profileId|.*ApiPresetName|.*ApiProfile(?:Name|Id)?|.*ConnectionProfile(?:Name|Id)?|.*ProfileId)$/i;

/**
 * Returns true for plain objects (`{}` or `Object.create(null)`).
 * @param {any} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(value) === '[object Object]';
}

/**
 * Returns true if `key` matches secret/credential/private-endpoint patterns.
 * @param {string} key
 * @returns {boolean}
 */
export function isSecretKey(key) {
    const text = String(key ?? '');
    if (!text) return false;
    return SECRET_KEY_RE.test(text);
}

/**
 * Returns true if `key` matches host-local connection/profile binding patterns.
 * @param {string} key
 * @returns {boolean}
 */
export function isLocalBindingKey(key) {
    const text = String(key ?? '');
    if (!text) return false;
    return LOCAL_BINDING_KEY_RE.test(text);
}

/**
 * Iteratively checks whether `value` contains any prototype-pollution own key
 * (`__proto__`, `constructor`, `prototype`) at any depth.
 * @param {any} value
 * @returns {boolean}
 */
export function hasPrototypePollution(value) {
    const seen = new WeakSet();
    const stack = [value];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || typeof cur !== 'object') continue;
        if (seen.has(cur)) continue;
        seen.add(cur);
        if (Array.isArray(cur)) {
            for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
            continue;
        }
        for (const key of Object.keys(cur)) {
            if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
            stack.push(cur[key]);
        }
    }
    return false;
}

/**
 * Iteratively checks whether `value` nests deeper than `maxDepth` without
 * risking a JS recursion stack overflow.
 * @param {any} value
 * @param {number} [maxDepth]
 * @returns {boolean}
 */
export function exceedsMaxDepth(value, maxDepth = MAX_PARSE_DEPTH) {
    const seen = new WeakSet();
    const stack = [{ node: value, depth: 0 }];
    while (stack.length > 0) {
        const { node, depth } = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (depth > maxDepth) return true;
        if (seen.has(node)) continue;
        seen.add(node);
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) {
                stack.push({ node: node[i], depth: depth + 1 });
            }
            continue;
        }
        for (const key of Object.keys(node)) {
            stack.push({ node: node[key], depth: depth + 1 });
        }
    }
    return false;
}

function joinPath(base, key) {
    return base ? `${base}.${key}` : String(key);
}

function recordStripped(list, path) {
    if (Array.isArray(list) && path && !list.includes(path)) {
        list.push(path);
    }
}

/**
 * Recursively clones `value`, stripping secrets, scoped per-chat overrides,
 * prototype-pollution keys, and (optionally) host-local bindings and `customTools`.
 * @param {any} value
 * @param {string} [basePath]
 * @param {string[]} [stripped]
 * @param {{ stripLocalBindings?: boolean, stripCustomTools?: boolean }} [options]
 * @returns {any}
 */
export function deepStripSecrets(value, basePath = '', stripped = [], options = {}) {
    const stripLocalBindings = options?.stripLocalBindings !== false;
    const stripCustomTools = options?.stripCustomTools === true;

    const visit = (node, path, seen) => {
        if (node === null || node === undefined || typeof node !== 'object') {
            return node;
        }
        if (seen.has(node)) return undefined;
        seen.add(node);
        try {
            if (Array.isArray(node)) {
                return node.map((item, idx) => visit(item, `${path}[${idx}]`, seen));
            }
            if (!isPlainObject(node)) {
                return node;
            }
            const out = {};
            for (const key of Object.keys(node)) {
                if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
                const childPath = joinPath(path, key);
                if (SCOPED_OVERRIDE_KEYS.has(key)) {
                    recordStripped(stripped, childPath);
                    continue;
                }
                if (isSecretKey(key)) {
                    recordStripped(stripped, childPath);
                    continue;
                }
                if (stripLocalBindings && isLocalBindingKey(key)) {
                    recordStripped(stripped, childPath);
                    continue;
                }
                if (stripCustomTools && key === 'customTools') {
                    const rawTools = node[key];
                    if ((Array.isArray(rawTools) && rawTools.length > 0) || (!Array.isArray(rawTools) && Boolean(rawTools))) {
                        recordStripped(stripped, childPath);
                    }
                    continue;
                }
                const cleaned = visit(node[key], childPath, seen);
                if (cleaned !== undefined) {
                    out[key] = cleaned;
                }
            }
            return out;
        } finally {
            seen.delete(node);
        }
    };

    return visit(value, basePath, new WeakSet());
}

function deepClonePlain(value, seen = new WeakSet()) {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => deepClonePlain(item, seen));
        }
        if (!isPlainObject(value)) return value;
        const out = {};
        for (const key of Object.keys(value)) {
            if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
            const cloned = deepClonePlain(value[key], seen);
            if (cloned !== undefined) out[key] = cloned;
        }
        return out;
    } finally {
        seen.delete(value);
    }
}

/**
 * Restores `incoming` into `target` in place so live object references stay
 * valid, while preserving host-local secrets, local connection bindings, and
 * any explicitly listed keys.
 * @param {object} target
 * @param {object} incoming
 * @param {{ preserveSecrets?: boolean, preserveLocalBindings?: boolean, preserveKeys?: string[] }} [options]
 * @returns {object}
 */
export function restoreObjectInPlace(target, incoming, options = {}) {
    if (!isPlainObject(target) || !isPlainObject(incoming)) {
        return target;
    }
    const preserveSecrets = options?.preserveSecrets !== false;
    const preserveLocalBindings = options?.preserveLocalBindings !== false;
    const preserveSet = new Set(Array.isArray(options?.preserveKeys) ? options.preserveKeys.map(String) : []);

    const shouldPreserve = (key, isRoot) => {
        if (SCOPED_OVERRIDE_KEYS.has(key)) return true;
        if (preserveSecrets && isSecretKey(key)) return true;
        if (preserveLocalBindings && isLocalBindingKey(key)) return true;
        if (isRoot && preserveSet.has(key)) return true;
        return false;
    };

    const applyInPlace = (dst, src, isRoot) => {
        for (const key of Object.keys(dst)) {
            if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
            if (shouldPreserve(key, isRoot)) continue;
            if (!Object.hasOwn(src, key)) {
                delete dst[key];
            }
        }
        for (const key of Object.keys(src)) {
            if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
            if (shouldPreserve(key, isRoot)) continue;
            const nextVal = src[key];
            if (nextVal === undefined) {
                delete dst[key];
                continue;
            }
            if (isPlainObject(nextVal) && isPlainObject(dst[key])) {
                applyInPlace(dst[key], nextVal, false);
            } else {
                dst[key] = deepClonePlain(nextVal);
            }
        }
    };

    applyInPlace(target, incoming, true);
    return target;
}
