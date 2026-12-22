// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings schema core (public, apiVersion 1).
//
// One declaration, two renderers: an extension writes a single settings
// declaration (`SettingsDef`) and either registers it with the Workbench
// (`getContext().getExtensionApi('workbench').registerSettings(def)`) or, when
// that fails, renders it natively with `renderNativeSettings()` from
// `./native.js`. Both renderers share the validation, state snapshot and
// visibility logic in this file, so they always behave the same way.
//
// Nothing here touches the DOM or any extension's storage. Data stays owned by
// the extension: every read and write goes through the declared `store`.

/** Highest declaration version this implementation understands. Frozen at 1. */
export const SETTINGS_API_VERSION = 1;

/**
 * Field types understood by apiVersion 1.
 * @type {ReadonlyArray<string>}
 */
export const FIELD_TYPES = Object.freeze([
    'toggle',
    'segment',
    'select',
    'number',
    'slider',
    'text',
    'textarea',
    'preset-ref',
    'connection-profile',
    'button',
    'custom',
]);

const KEYLESS_TYPES = new Set(['button', 'custom']);
const OPTION_TYPES = new Set(['segment', 'select']);
const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const KEY_RE = /^[A-Za-z0-9_$][A-Za-z0-9_$-]*(?:\.[A-Za-z0-9_$][A-Za-z0-9_$-]*)*$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * @typedef {string | (() => string)} Text
 * A plain string (passed through Luker's `translate`, so i18n keys work) or a
 * function returning already translated text.
 */

/**
 * @typedef {object} SettingsStore
 * The extension-owned data adapter. The Workbench never reads or writes the
 * extension's storage directly.
 * @property {(path: string) => any} get Reads the current value at a dotted path.
 * @property {(path: string, value: any) => (void|Promise<void>)} set Writes a value (the extension persists it and runs its own side effects).
 * @property {(listener: () => void) => (() => void)} [subscribe] Calls `listener` after any change; returns an unsubscribe function.
 */

/**
 * @typedef {object} SettingsState
 * Flat snapshot handed to `visibleWhen`, `disabledWhen`, `describe` and
 * `status`: every declared field key (and the master key) maps to its current
 * value. `state.get(path)` reads any other path through the store.
 * @property {(path: string) => any} get
 */

/**
 * @typedef {object} SettingsOption
 * @property {string|number|boolean} value
 * @property {Text} label
 */

/**
 * @typedef {object} SettingsField
 * @property {string} [key] Dotted store path (required except for `button` and `custom`).
 * @property {string} type One of {@link FIELD_TYPES}.
 * @property {Text} label
 * @property {Text | ((state: SettingsState) => string)} [help] Explanation shown in the `?` popup (never under the control).
 * @property {(state: SettingsState) => string} [describe] Live description shown on the label row and in the `?` popup.
 * @property {(state: SettingsState) => ('error'|'warn'|'')} [describeTone] Optional visual tone (`'error'` / `'warn'`) for `describe`.
 * @property {(rawValue: string, state: SettingsState) => string} [validateInput] Optional live keystroke validator for `text` / `textarea`; returns an error message when invalid.
 * @property {boolean} [liveCommit] For `slider`: commit values immediately during `input` drag instead of waiting for `change`.
 * @property {(value: any) => string} [formatDisplay] For `number` / `slider`: formats the numeric input display string (e.g. `1.00`).
 * @property {(state: SettingsState) => boolean} [visibleWhen]
 * @property {(state: SettingsState) => boolean} [disabledWhen]
 * @property {boolean} [simple] Also shown in the Workbench Simple edition.
 * @property {SettingsOption[] | ((state: SettingsState) => SettingsOption[])} [options] For `segment` / `select` (optional override for `preset-ref` / `connection-profile`).
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {Text} [placeholder]
 * @property {number} [rows] For `textarea`.
 * @property {'chat'|'embedding'|'rerank'} [profileKind] For `connection-profile` (default `chat`).
 * @property {boolean} [allowEmpty] Offer an empty "use default" choice (default on for `preset-ref` / `connection-profile`).
 * @property {Text} [emptyLabel] Label of that empty choice.
 * @property {'plugin-only'|'agent-director'|((state: SettingsState) => ('plugin-only'|'agent-director'))} [builtin] For `preset-ref`: the field is a plugin preset slot whose empty value runs this built-in preset; the list then offers the built-in presets and "follow the active main preset" too.
 * @property {Text} [inheritLabel] For `preset-ref` with `builtin`: the empty value inherits from another slot, labelled with this text.
 * @property {(value: any) => any} [parse] Normalizes the control value before `store.set`.
 * @property {(ctx: { store: SettingsStore, state: SettingsState }) => (void|Promise<void>)} [run] For `button`.
 * @property {(host: HTMLElement, ctx: { store: SettingsStore, state: () => SettingsState, renderer: 'native'|'workbench' }) => (void | (() => void) | { update?: (state: SettingsState) => void, destroy?: () => void })} [mount] For `custom`.
 */

/**
 * @typedef {object} SettingsGroup
 * @property {string} id
 * @property {Text} title
 * @property {boolean} [collapsed] Folded by default (use for "Advanced settings").
 * @property {boolean} [simple] Whole group shown in the Simple edition.
 * @property {Text | ((state: SettingsState) => string)} [help]
 * @property {(state: SettingsState) => string} [describe] Live group summary (title row + `?` popup).
 * @property {(state: SettingsState) => boolean} [visibleWhen]
 * @property {SettingsField[]} fields
 */

/**
 * @typedef {object} SettingsLink
 * Entry to a complex view, rendered as a button at the bottom.
 * @property {string} [id]
 * @property {Text} label
 * @property {string} [icon]
 * @property {string} [workspace] Workbench workspace id to open (Workbench renderer).
 * @property {object} [open] Extra `workbench.open()` options merged with `{ ws: workspace }`.
 * @property {(ctx: { renderer: 'native'|'workbench' }) => any} [run] Used by the native renderer (and by the Workbench when no workspace is given).
 */

/**
 * @typedef {object} QuickTier
 * @property {string} id
 * @property {Text} label
 * @property {Text} [status] Plain-language status shown while this tier is active.
 * @property {boolean} [hidden] Applied and detected, but never offered as a choice.
 * @property {string[]} [requires] Ids of other declarations this tier relies on (the Workbench refuses the tier while one of them is missing or unhealthy).
 * @property {(store: SettingsStore) => (void|Promise<void>)} apply
 */

/**
 * @typedef {object} QuickFacet
 * An extra dimension next to the tier (for example a filter mode).
 * @property {string} id
 * @property {Text} [label]
 * @property {{ id: string, label?: Text, hidden?: boolean }[]} options
 * @property {(store: SettingsStore, optionId: string) => (void|Promise<void>)} apply
 * @property {(store: SettingsStore) => string} detect Returns an option id or `''`.
 */

/**
 * @typedef {object} QuickTiers
 * Plain-language presets for the Workbench Simple edition, declared by the
 * extension so the Workbench never needs its internal setting keys.
 * @property {Text} [label]
 * @property {QuickTier[]} tiers At least two.
 * @property {(store: SettingsStore) => string} detect Current tier id, or `''` when the settings match none.
 * @property {string} [offTier] Id of the tier meaning "off" (default `'off'` when declared).
 * @property {(store: SettingsStore) => string} [describe] Status text; defaults to the active tier's `status` / `label`.
 * @property {QuickFacet[]} [facets]
 * @property {(store: SettingsStore, info: { owner: 'global'|'card', previous?: Record<string, any> }) => Record<string, any>} [capture]
 *   Flat, JSON-serializable record of everything the tiers write. Used for per-character setups and Ask undo.
 * @property {(store: SettingsStore, patch: Record<string, any>) => (void|Promise<void>)} [restore]
 *   Writes back fields of a capture; a field whose value is `undefined` is removed / reset.
 * @property {(store: SettingsStore) => { ok: boolean, missing: string[] }} [check] Self check: are the settings the tiers rely on present?
 * @property {(store: SettingsStore) => { id: string, text: Text, tone?: 'warn'|'bad', action?: { label: Text, run: () => any } }[]} [alerts]
 * @property {(store: SettingsStore) => boolean} [needsFunctionCalling] Whether the current settings rely on Chat Completion Function Calling (the Workbench turns it on after applying a tier and warns while it is off).
 * @property {Text} [help] Plain-language explanation for the `?` popup.
 * @property {Text} [openLabel] Label of the button that opens the extension's Workbench workspace.
 * @property {QuickAction[]} [actions] Extra one-shot operations the Workbench Ask assistant may propose.
 */

/**
 * @typedef {object} QuickAction
 * @property {string} id
 * @property {Text} label
 * @property {(store: SettingsStore, value: string) => (void|Promise<void>)} run
 * @property {(value: string) => boolean} [validate] Rejects unusable input before it is proposed.
 * @property {(value: string) => string} [describe] Plain-language summary of what `run(value)` will do.
 */

/**
 * @typedef {object} SettingsDef
 * @property {1} apiVersion
 * @property {string} id Unique id (`/^[a-z0-9][a-z0-9_.-]{0,63}$/i`).
 * @property {string} [extension] Extension folder name (tells "disabled" apart from "not installed").
 * @property {Text} title
 * @property {Text} [description] One plain sentence used in feature lists.
 * @property {string} [icon]
 * @property {string} [tone]
 * @property {number} [order]
 * @property {boolean} [advanced] Only offered in the Advanced edition's feature switches.
 * @property {string} [workspace] Id of the extension's Workbench workspace.
 * @property {SettingsStore} store
 * @property {{ key?: string, label: Text, get?: (store: SettingsStore) => boolean, set?: (store: SettingsStore, value: boolean) => (void|Promise<void>) }} [master]
 * @property {(state: SettingsState) => string} [status] One-line live status for the title row.
 * @property {SettingsGroup[]} groups
 * @property {SettingsLink[]} [links]
 * @property {QuickTiers} [quickTiers]
 * @property {Record<string, any>} [hooks] Optional Workbench integration hooks (see the Workbench API docs).
 */

const isFn = (v) => typeof v === 'function';
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' || isFn(v);

function translate(text) {
    const ctx = globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
    const raw = String(text ?? '');
    try {
        return ctx?.translate?.(raw) ?? raw;
    } catch {
        return raw;
    }
}

/**
 * Resolves a {@link Text} (or a state-aware text function) to a string.
 * Never throws; a failing function yields `''`.
 * @param {any} value
 * @param {SettingsState} [state]
 * @returns {string}
 */
export function resolveText(value, state) {
    if (value === undefined || value === null) return '';
    if (isFn(value)) {
        try {
            const out = value(state);
            return out === undefined || out === null ? '' : String(out);
        } catch (err) {
            console.warn('[settings-schema] text function failed', err);
            return '';
        }
    }
    return translate(value);
}

/**
 * Splits a dotted path, rejecting prototype-polluting segments.
 * @param {string} path
 * @returns {string[] | null}
 */
export function splitPath(path) {
    const raw = String(path ?? '');
    if (!KEY_RE.test(raw)) return null;
    const parts = raw.split('.');
    return parts.some(p => FORBIDDEN_SEGMENTS.has(p)) ? null : parts;
}

/**
 * Reads a dotted path from a plain object.
 * @param {object} root
 * @param {string} path
 * @returns {any}
 */
export function getByPath(root, path) {
    const parts = splitPath(path);
    if (!parts) return undefined;
    let cur = root;
    for (const part of parts) {
        if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
        cur = cur[part];
    }
    return cur;
}

/**
 * Writes a dotted path into a plain object, creating intermediate objects.
 * `undefined` deletes the leaf.
 * @param {object} root
 * @param {string} path
 * @param {any} value
 * @returns {boolean} Whether the path was valid.
 */
export function setByPath(root, path, value) {
    const parts = splitPath(path);
    if (!parts || !root || typeof root !== 'object') return false;
    let cur = root;
    for (const part of parts.slice(0, -1)) {
        if (!isObj(cur[part])) {
            if (value === undefined) return true;
            cur[part] = {};
        }
        cur = cur[part];
    }
    const leaf = parts[parts.length - 1];
    if (value === undefined) delete cur[leaf];
    else cur[leaf] = value;
    return true;
}

/**
 * Creates a minimal change emitter for building `store.subscribe`.
 * @returns {{ subscribe: (fn: () => void) => (() => void), emit: () => void, size: () => number }}
 */
export function createEmitter() {
    const listeners = new Set();
    return {
        subscribe(fn) {
            if (!isFn(fn)) return () => {};
            listeners.add(fn);
            return () => { listeners.delete(fn); };
        },
        emit() {
            for (const fn of [...listeners]) {
                try {
                    fn();
                } catch (err) {
                    console.error('[settings-schema] listener failed', err);
                }
            }
        },
        size: () => listeners.size,
    };
}

/**
 * Builds a {@link SettingsStore} over a plain settings object the extension
 * owns. `write` may intercept a path (return `true` when handled) to run the
 * extension's own side effects; otherwise the value is written by path.
 * `read` may answer computed paths (return `undefined` to fall through).
 * @param {{ root: () => object, save?: () => void, write?: (path: string, value: any, root: object) => (boolean|void), read?: (path: string, root: object) => any }} options
 * @returns {SettingsStore & { emit: () => void }}
 */
export function createObjectStore({ root, save = null, write = null, read = null }) {
    if (!isFn(root)) throw new TypeError('createObjectStore: "root" must be a function');
    const emitter = createEmitter();
    return {
        get(path) {
            const obj = root() || {};
            if (isFn(read)) {
                const custom = read(path, obj);
                if (custom !== undefined) return custom;
            }
            return getByPath(obj, path);
        },
        set(path, value) {
            const obj = root();
            if (!obj || typeof obj !== 'object') return;
            const handled = isFn(write) ? write(path, value, obj) : false;
            if (handled !== true) setByPath(obj, path, value);
            save?.();
            emitter.emit();
        },
        subscribe: emitter.subscribe,
        emit: emitter.emit,
    };
}

function checkText(errors, where, value, { required = false } = {}) {
    if (value === undefined || value === null) {
        if (required) errors.push(`${where} is required`);
        return;
    }
    if (!isText(value)) errors.push(`${where} must be a string or a function`);
}

function checkFn(errors, where, value) {
    if (value !== undefined && !isFn(value)) errors.push(`${where} must be a function`);
}

function validateField(field, where, errors, seenKeys) {
    if (!isObj(field)) {
        errors.push(`${where} must be an object`);
        return;
    }
    if (!FIELD_TYPES.includes(field.type)) {
        errors.push(`${where}.type "${field.type}" is not one of ${FIELD_TYPES.join(', ')}`);
        return;
    }
    if (KEYLESS_TYPES.has(field.type)) {
        if (field.key !== undefined && !splitPath(field.key)) errors.push(`${where}.key is not a valid dotted path`);
    } else if (!splitPath(field.key)) {
        errors.push(`${where}.key must be a valid dotted path`);
    } else if (seenKeys.has(field.key)) {
        errors.push(`${where}.key "${field.key}" is declared twice`);
    } else {
        seenKeys.add(field.key);
    }
    checkText(errors, `${where}.label`, field.label, { required: field.type !== 'custom' });
    checkText(errors, `${where}.help`, field.help);
    checkText(errors, `${where}.emptyLabel`, field.emptyLabel);
    checkText(errors, `${where}.placeholder`, field.placeholder);
    for (const name of ['describe', 'describeTone', 'validateInput', 'formatDisplay', 'visibleWhen', 'disabledWhen', 'parse']) {
        checkFn(errors, `${where}.${name}`, field[name]);
    }
    if (field.liveCommit !== undefined && typeof field.liveCommit !== 'boolean') errors.push(`${where}.liveCommit must be a boolean`);
    if (field.simple !== undefined && typeof field.simple !== 'boolean') errors.push(`${where}.simple must be a boolean`);
    if (OPTION_TYPES.has(field.type) || field.options !== undefined) {
        if (Array.isArray(field.options)) {
            if (!field.options.length) errors.push(`${where}.options must not be empty`);
            field.options.forEach((opt, i) => {
                if (!isObj(opt) || !['string', 'number', 'boolean'].includes(typeof opt.value)) {
                    errors.push(`${where}.options[${i}] needs a string, number or boolean "value"`);
                } else {
                    checkText(errors, `${where}.options[${i}].label`, opt.label, { required: true });
                }
            });
        } else if (!isFn(field.options)) {
            errors.push(`${where}.options must be an array or a function`);
        }
    }
    if (field.type === 'number' || field.type === 'slider') {
        for (const name of ['min', 'max', 'step']) {
            if (field[name] !== undefined && !Number.isFinite(field[name])) errors.push(`${where}.${name} must be a finite number`);
        }
        if (Number.isFinite(field.min) && Number.isFinite(field.max) && field.min > field.max) errors.push(`${where}.min must not exceed max`);
        if (field.type === 'slider' && (!Number.isFinite(field.min) || !Number.isFinite(field.max))) {
            errors.push(`${where} (slider) needs numeric min and max`);
        }
    }
    if (field.builtin !== undefined && (
        field.type !== 'preset-ref'
        || (!isFn(field.builtin) && !['plugin-only', 'agent-director'].includes(field.builtin))
    )) {
        errors.push(`${where}.builtin must be plugin-only, agent-director, or a function on a preset-ref field`);
    }
    checkText(errors, `${where}.inheritLabel`, field.inheritLabel);
    if (field.type === 'connection-profile' && field.profileKind !== undefined
        && !['chat', 'embedding', 'rerank'].includes(field.profileKind)) {
        errors.push(`${where}.profileKind must be chat, embedding or rerank`);
    }
    if (field.type === 'button' && !isFn(field.run)) errors.push(`${where}.run must be a function`);
    if (field.type === 'custom' && !isFn(field.mount)) errors.push(`${where}.mount must be a function`);
}

/**
 * Validates {@link QuickTiers}. Never throws.
 * @param {any} quick
 * @param {string} [where]
 * @returns {string[]} Error messages (empty when valid).
 */
export function validateQuickTiers(quick, where = 'quickTiers') {
    const errors = [];
    if (!isObj(quick)) return [`${where} must be an object`];
    checkText(errors, `${where}.label`, quick.label);
    checkText(errors, `${where}.help`, quick.help);
    checkText(errors, `${where}.openLabel`, quick.openLabel);
    if (!Array.isArray(quick.tiers) || quick.tiers.length < 2) {
        errors.push(`${where}.tiers must list at least two tiers`);
    } else {
        const ids = new Set();
        quick.tiers.forEach((tier, i) => {
            const at = `${where}.tiers[${i}]`;
            if (!isObj(tier)) {
                errors.push(`${at} must be an object`);
                return;
            }
            if (typeof tier.id !== 'string' || !ID_RE.test(tier.id)) errors.push(`${at}.id is invalid`);
            else if (ids.has(tier.id)) errors.push(`${at}.id "${tier.id}" is declared twice`);
            else ids.add(tier.id);
            checkText(errors, `${at}.label`, tier.label, { required: true });
            checkText(errors, `${at}.status`, tier.status);
            if (tier.requires !== undefined && (!Array.isArray(tier.requires) || tier.requires.some(r => typeof r !== 'string' || !ID_RE.test(r)))) {
                errors.push(`${at}.requires must be an array of declaration ids`);
            }
            if (!isFn(tier.apply)) errors.push(`${at}.apply must be a function`);
        });
        if (quick.offTier !== undefined && !ids.has(quick.offTier)) errors.push(`${where}.offTier must name a declared tier`);
    }
    if (!isFn(quick.detect)) errors.push(`${where}.detect must be a function`);
    for (const name of ['describe', 'capture', 'restore', 'check', 'alerts', 'needsFunctionCalling']) checkFn(errors, `${where}.${name}`, quick[name]);
    if ((quick.capture === undefined) !== (quick.restore === undefined)) {
        errors.push(`${where}.capture and ${where}.restore must be declared together`);
    }
    if (quick.actions !== undefined) {
        if (!Array.isArray(quick.actions)) {
            errors.push(`${where}.actions must be an array`);
        } else {
            quick.actions.forEach((act, i) => {
                const at = `${where}.actions[${i}]`;
                if (!isObj(act) || typeof act.id !== 'string' || !ID_RE.test(act.id)) {
                    errors.push(`${at}.id is invalid`);
                    return;
                }
                checkText(errors, `${at}.label`, act.label, { required: true });
                if (!isFn(act.run)) errors.push(`${at}.run must be a function`);
                checkFn(errors, `${at}.validate`, act.validate);
                checkFn(errors, `${at}.describe`, act.describe);
            });
        }
    }
    if (quick.facets !== undefined) {
        if (!Array.isArray(quick.facets)) {
            errors.push(`${where}.facets must be an array`);
        } else {
            quick.facets.forEach((facet, i) => {
                const at = `${where}.facets[${i}]`;
                if (!isObj(facet) || typeof facet.id !== 'string' || !ID_RE.test(facet.id)) {
                    errors.push(`${at}.id is invalid`);
                    return;
                }
                if (!Array.isArray(facet.options) || !facet.options.length || facet.options.some(o => !isObj(o) || typeof o.id !== 'string')) {
                    errors.push(`${at}.options must be a non-empty array of { id }`);
                }
                if (!isFn(facet.apply)) errors.push(`${at}.apply must be a function`);
                if (!isFn(facet.detect)) errors.push(`${at}.detect must be a function`);
            });
        }
    }
    return errors;
}

/**
 * Validates a {@link SettingsDef}. Never throws. Unknown top-level properties
 * are ignored so a declaration can carry extension-private data.
 * @param {any} def
 * @param {{ maxApiVersion?: number }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateSettingsDef(def, { maxApiVersion = SETTINGS_API_VERSION } = {}) {
    const errors = [];
    if (!isObj(def)) return { ok: false, errors: ['definition must be an object'] };
    if (!Number.isInteger(def.apiVersion) || def.apiVersion < 1) {
        errors.push('apiVersion must be a positive integer');
    } else if (def.apiVersion > maxApiVersion) {
        errors.push(`apiVersion ${def.apiVersion} is newer than the supported version ${maxApiVersion}`);
    }
    if (typeof def.id !== 'string' || !ID_RE.test(def.id)) errors.push('id must match /^[a-z0-9][a-z0-9_.-]{0,63}$/i');
    if (def.extension !== undefined && (typeof def.extension !== 'string' || !def.extension.trim())) errors.push('extension must be a non-empty string');
    checkText(errors, 'title', def.title, { required: true });
    checkText(errors, 'description', def.description);
    for (const name of ['icon', 'tone', 'workspace']) {
        if (def[name] !== undefined && typeof def[name] !== 'string') errors.push(`${name} must be a string`);
    }
    if (def.order !== undefined && !Number.isFinite(def.order)) errors.push('order must be a finite number');
    if (def.advanced !== undefined && typeof def.advanced !== 'boolean') errors.push('advanced must be a boolean');
    if (def.aiTargets !== undefined && def.aiTargets !== false) {
        if (!Array.isArray(def.aiTargets)) {
            errors.push('aiTargets must be false or an array');
        } else {
            def.aiTargets.forEach((entry, i) => {
                if (typeof entry === 'string') {
                    if (!ID_RE.test(entry)) errors.push(`aiTargets[${i}] is invalid`);
                } else if (isObj(entry)) {
                    if (typeof entry.id !== 'string' || !ID_RE.test(entry.id)) errors.push(`aiTargets[${i}].id is invalid`);
                    checkText(errors, `aiTargets[${i}].label`, entry.label);
                } else {
                    errors.push(`aiTargets[${i}] must be a string or an object`);
                }
            });
        }
    }
    if (!isObj(def.store) || !isFn(def.store.get) || !isFn(def.store.set)) {
        errors.push('store must provide get(path) and set(path, value)');
    } else {
        checkFn(errors, 'store.subscribe', def.store.subscribe);
    }
    if (def.master !== undefined) {
        if (!isObj(def.master)) {
            errors.push('master must be an object');
        } else {
            checkText(errors, 'master.label', def.master.label, { required: true });
            const hasKey = def.master.key !== undefined;
            if (hasKey && !splitPath(def.master.key)) errors.push('master.key must be a valid dotted path');
            if (!hasKey && !(isFn(def.master.get) && isFn(def.master.set))) errors.push('master needs a key or both get and set');
            checkFn(errors, 'master.get', def.master.get);
            checkFn(errors, 'master.set', def.master.set);
        }
    }
    checkFn(errors, 'status', def.status);
    checkFn(errors, 'statusTone', def.statusTone);
    if (!Array.isArray(def.groups)) {
        errors.push('groups must be an array');
    } else {
        const groupIds = new Set();
        const seenKeys = new Set();
        def.groups.forEach((group, gi) => {
            const where = `groups[${gi}]`;
            if (!isObj(group)) {
                errors.push(`${where} must be an object`);
                return;
            }
            if (typeof group.id !== 'string' || !ID_RE.test(group.id)) errors.push(`${where}.id is invalid`);
            else if (groupIds.has(group.id)) errors.push(`${where}.id "${group.id}" is declared twice`);
            else groupIds.add(group.id);
            checkText(errors, `${where}.title`, group.title, { required: true });
            checkText(errors, `${where}.help`, group.help);
            checkFn(errors, `${where}.describe`, group.describe);
            checkFn(errors, `${where}.visibleWhen`, group.visibleWhen);
            if (!Array.isArray(group.fields)) {
                errors.push(`${where}.fields must be an array`);
                return;
            }
            group.fields.forEach((field, fi) => validateField(field, `${where}.fields[${fi}]`, errors, seenKeys));
        });
    }
    if (def.links !== undefined) {
        if (!Array.isArray(def.links)) {
            errors.push('links must be an array');
        } else {
            def.links.forEach((link, i) => {
                if (!isObj(link)) {
                    errors.push(`links[${i}] must be an object`);
                    return;
                }
                checkText(errors, `links[${i}].label`, link.label, { required: true });
                if (link.workspace !== undefined && typeof link.workspace !== 'string') errors.push(`links[${i}].workspace must be a string`);
                if (link.open !== undefined && !isObj(link.open)) errors.push(`links[${i}].open must be an object`);
                checkFn(errors, `links[${i}].run`, link.run);
                if (link.workspace === undefined && link.run === undefined && link.open === undefined) {
                    errors.push(`links[${i}] needs workspace, open or run`);
                }
            });
        }
    }
    if (def.quickTiers !== undefined) errors.push(...validateQuickTiers(def.quickTiers));
    if (def.hooks !== undefined && !isObj(def.hooks)) errors.push('hooks must be an object');
    return { ok: errors.length === 0, errors };
}

/** Every field of a declaration, flattened in display order. */
export function listFields(def) {
    return (def?.groups || []).flatMap(group => (group?.fields || []).map(field => ({ group, field })));
}

/**
 * Reads the master switch.
 * @param {SettingsDef} def
 * @returns {boolean | null} `null` when the declaration has no master switch.
 */
export function readMaster(def) {
    const master = def?.master;
    if (!master) return null;
    try {
        return Boolean(isFn(master.get) ? master.get(def.store) : def.store.get(master.key));
    } catch (err) {
        console.warn(`[settings-schema] ${def.id}: master read failed`, err);
        return false;
    }
}

/**
 * Writes the master switch through the declaration.
 * @param {SettingsDef} def
 * @param {boolean} value
 */
export async function writeMaster(def, value) {
    const master = def?.master;
    if (!master) return;
    if (isFn(master.set)) await master.set(def.store, Boolean(value));
    else await def.store.set(master.key, Boolean(value));
}

/**
 * Builds the flat {@link SettingsState} snapshot for a declaration.
 * @param {SettingsDef} def
 * @returns {SettingsState}
 */
export function readState(def) {
    const state = {};
    const read = (path) => {
        try {
            return def.store.get(path);
        } catch (err) {
            console.warn(`[settings-schema] ${def?.id}: store.get("${path}") failed`, err);
            return undefined;
        }
    };
    for (const { field } of listFields(def)) {
        if (field.key && !Object.hasOwn(state, field.key)) state[field.key] = read(field.key);
    }
    if (def?.master?.key && !Object.hasOwn(state, def.master.key)) state[def.master.key] = read(def.master.key);
    Object.defineProperty(state, 'get', { value: read, enumerable: false });
    return state;
}

function safePredicate(fn, state, fallback) {
    if (!isFn(fn)) return fallback;
    try {
        return Boolean(fn(state));
    } catch (err) {
        console.warn('[settings-schema] predicate failed', err);
        return fallback;
    }
}

/**
 * Whether a field or group is visible for this state (and edition).
 * @param {SettingsField|SettingsGroup} item
 * @param {SettingsState} state
 * @param {{ simpleOnly?: boolean, group?: SettingsGroup|null }} [options]
 */
export function isVisible(item, state, { simpleOnly = false, group = null } = {}) {
    if (simpleOnly && group && item.simple !== true && group.simple !== true) return false;
    return safePredicate(item.visibleWhen, state, true);
}

/** Whether a field is disabled for this state. */
export function isDisabled(field, state) {
    return safePredicate(field.disabledWhen, state, false);
}

/** Options of a field, resolved for the state (labels translated). */
export function resolveOptions(field, state) {
    let list = field.options;
    if (isFn(list)) {
        try {
            list = list(state);
        } catch (err) {
            console.warn('[settings-schema] options function failed', err);
            list = [];
        }
    }
    return (Array.isArray(list) ? list : [])
        .filter(isObj)
        .map(opt => ({ value: opt.value, label: resolveText(opt.label, state) }));
}

/** Live status line of a declaration (empty string when none). */
export function readStatus(def, state = readState(def)) {
    return isFn(def?.status) ? resolveText(def.status, state) : '';
}

/**
 * Normalizes a control value for a field and writes it through the store.
 * Numbers are clamped to `min` / `max`; option values keep their declared
 * type; `parse` runs last.
 * @param {SettingsField} field
 * @param {SettingsStore} store
 * @param {any} raw
 * @returns {Promise<any>} The written value.
 */
export async function writeField(field, store, raw, defOrState = null) {
    let value = raw;
    if (field.type === 'toggle') value = Boolean(raw);
    if (field.type === 'number' || field.type === 'slider') {
        const num = Number(raw);
        value = Number.isFinite(num) ? num : (Number.isFinite(field.min) ? field.min : 0);
        if (Number.isFinite(field.min)) value = Math.max(field.min, value);
        if (Number.isFinite(field.max)) value = Math.min(field.max, value);
        const step = field.step ?? 1;
        if (Number.isInteger(step)) {
            value = Math.round(value);
            if (Number.isFinite(field.min)) value = Math.max(field.min, value);
            if (Number.isFinite(field.max)) value = Math.min(field.max, value);
        }
    }
    if (field.options !== undefined && typeof raw === 'string') {
        const read = (p) => {
            try {
                return store.get(p);
            } catch {
                return undefined;
            }
        };
        const baseState = (defOrState && typeof defOrState === 'object' && Array.isArray(defOrState.groups))
            ? readState(defOrState)
            : (defOrState && typeof defOrState === 'object' ? { ...defOrState } : { [field.key]: read(field.key) });
        if (!isFn(baseState.get)) {
            Object.defineProperty(baseState, 'get', { value: read, enumerable: false });
        }
        const stateProxy = new Proxy(baseState, {
            get(target, prop, receiver) {
                if (prop === 'get') return read;
                if (typeof prop === 'string' && !Object.hasOwn(target, prop) && !(prop in Object.prototype)) {
                    return read(prop);
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        const match = resolveOptions(field, stateProxy).find(opt => String(opt.value) === raw);
        if (match) value = match.value;
    }
    if (isFn(field.parse)) value = field.parse(value);
    await store.set(field.key, value);
    return value;
}

/**
 * Subscribes to a declaration's store; returns an unsubscribe function that is
 * always safe to call.
 * @param {SettingsDef} def
 * @param {() => void} listener
 */
export function subscribeDef(def, listener) {
    if (!isFn(def?.store?.subscribe)) return () => {};
    try {
        const off = def.store.subscribe(listener);
        return isFn(off) ? off : () => {};
    } catch (err) {
        console.warn(`[settings-schema] ${def.id}: subscribe failed`, err);
        return () => {};
    }
}

function getRuntimeContext() {
    return globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
}

/** Whether the active runtime context emits `SETTINGS_UPDATED` on persistence success. */
export function hasSettingsPersistenceSignal() {
    const ctx = getRuntimeContext();
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.eventTypes;
    return Boolean(eventSource && typeof eventSource.on === 'function' && eventTypes?.SETTINGS_UPDATED);
}

/**
 * Subscribes to Luker catalog & settings events (`PRESET_*`, `CONNECTION_PROFILE_*`,
 * `SETTINGS_UPDATED`, `APP_READY`) and returns an always-safe unsubscribe function.
 * @param {() => void} listener
 * @param {{ onSettingsUpdated?: (() => void) | null }} [options]
 * @returns {() => void}
 */
export function subscribeContextCatalogEvents(listener, { onSettingsUpdated = null } = {}) {
    const ctx = getRuntimeContext();
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.eventTypes;
    if (!eventSource || typeof eventSource.on !== 'function' || !eventTypes) {
        return () => {};
    }
    const settingsUpdatedEvt = eventTypes.SETTINGS_UPDATED;
    const events = [...new Set([
        eventTypes.APP_READY,
        eventTypes.CONNECTION_PROFILE_CREATED,
        eventTypes.CONNECTION_PROFILE_UPDATED,
        eventTypes.CONNECTION_PROFILE_DELETED,
        eventTypes.PRESET_CHANGED,
        eventTypes.PRESET_DELETED,
        eventTypes.PRESET_RENAMED,
        eventTypes.PRESET_GROUPS_CHANGED,
        eventTypes.OAI_PRESET_CHANGED_AFTER,
        settingsUpdatedEvt,
    ].filter(Boolean))];
    const pairs = [];
    for (const evt of events) {
        const handler = (evt === settingsUpdatedEvt && isFn(onSettingsUpdated))
            ? () => {
                onSettingsUpdated();
                listener();
            }
            : listener;
        eventSource.on(evt, handler);
        pairs.push([evt, handler]);
    }
    return () => {
        for (const [evt, handler] of pairs) {
            if (typeof eventSource.removeListener === 'function') {
                eventSource.removeListener(evt, handler);
            } else if (typeof eventSource.off === 'function') {
                eventSource.off(evt, handler);
            }
        }
    };
}

/**
 * Binds text / number / textarea controls with save-failure draft retention and
 * same-value retry across both native and Workbench settings renderers.
 *
 * State transitions:
 * - `failedDraft`: `commitRaw` threw/returned false; unrelated `SETTINGS_UPDATED`
 *   events never clear it so the user's unsaved draft is not overwritten.
 * - `pendingPersist`: `commitRaw` succeeded while `SETTINGS_UPDATED` tracking is
 *   active, awaiting server confirmation; cleared on `onPersisted` or external
 *   `onStoreUpdate`.
 * - `lastBrowserChangeBaseline`: mirrors the value browsers compare against to
 *   decide whether Enter / blur will emit a native `change` event.
 *
 * @param {HTMLInputElement | HTMLTextAreaElement} inputEl
 * @param {{
 *   multiline?: boolean,
 *   readStoreString: () => string,
 *   commitRaw: (raw: string) => Promise<boolean>,
 *   isDestroyed?: () => boolean,
 *   registerLifecycle: (handler: { onPersisted?: () => void, onStoreUpdate?: () => void }) => () => void,
 * }} opts
 */
export function bindTextCommitControl(inputEl, {
    multiline = false,
    readStoreString,
    commitRaw,
    isDestroyed = () => false,
    registerLifecycle,
}) {
    let pendingPersist = false;
    let failedDraft = false;
    let dirtySinceCommit = false;
    let submittedInFocusSession = false;
    let lastSubmittedValue = null;
    let lastBrowserChangeBaseline = inputEl.value;
    let focusEpoch = 0;
    let inOwnCommit = false;

    const cleanupLifecycle = registerLifecycle({
        onPersisted() {
            // Only clear persistence-pending state; a field whose own store.set
            // failed must keep its unsaved draft when unrelated settings save.
            pendingPersist = false;
        },
        onStoreUpdate() {
            if (!inOwnCommit) {
                failedDraft = false;
                pendingPersist = false;
            }
        },
    });

    const runCommit = async (raw) => {
        if (isDestroyed()) return false;
        const tracksPersistence = hasSettingsPersistenceSignal();
        const epoch = focusEpoch;
        dirtySinceCommit = false;
        if (tracksPersistence) pendingPersist = true;
        inOwnCommit = true;
        try {
            const ok = await commitRaw(raw);
            if (isDestroyed()) return false;
            if (ok) {
                failedDraft = false;
                pendingPersist = tracksPersistence;
            } else {
                failedDraft = true;
                pendingPersist = false;
                if (focusEpoch === epoch) {
                    submittedInFocusSession = false;
                    lastSubmittedValue = null;
                }
            }
            return ok;
        } finally {
            inOwnCommit = false;
        }
    };

    const onFocus = () => {
        focusEpoch++;
        submittedInFocusSession = false;
        dirtySinceCommit = false;
        lastSubmittedValue = null;
        lastBrowserChangeBaseline = inputEl.value;
    };

    const onInput = () => {
        submittedInFocusSession = false;
        dirtySinceCommit = true;
    };

    const onChange = () => {
        const value = inputEl.value;
        lastBrowserChangeBaseline = value;
        // Swallow the browser's deferred blur-time `change` when Ctrl/Cmd+Enter
        // already committed this exact value in the same focus session.
        if (submittedInFocusSession && !dirtySinceCommit && !failedDraft && value === lastSubmittedValue) {
            return;
        }
        submittedInFocusSession = true;
        lastSubmittedValue = value;
        void runCommit(value);
    };

    const onKeydown = (event) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (!multiline && event.key === 'Enter') {
            const value = inputEl.value;
            const browserWillNotFireChange = value === lastBrowserChangeBaseline;
            const needsCommit = failedDraft || pendingPersist || dirtySinceCommit || value !== readStoreString();
            if (browserWillNotFireChange && needsCommit) {
                submittedInFocusSession = true;
                lastSubmittedValue = value;
                void runCommit(value);
            }
        } else if (multiline && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            const value = inputEl.value;
            submittedInFocusSession = true;
            lastSubmittedValue = value;
            void runCommit(value);
        }
    };

    const onBlur = () => {
        focusEpoch++;
        if (isDestroyed()) return;
        const value = inputEl.value;
        const shouldCommit = !submittedInFocusSession && (
            failedDraft
            || pendingPersist
            || dirtySinceCommit
            || value !== readStoreString()
        );
        submittedInFocusSession = false;
        dirtySinceCommit = false;
        lastSubmittedValue = null;
        if (shouldCommit) {
            void runCommit(value);
        }
    };

    inputEl.addEventListener('focus', onFocus);
    inputEl.addEventListener('input', onInput);
    inputEl.addEventListener('change', onChange);
    inputEl.addEventListener('keydown', onKeydown);
    inputEl.addEventListener('blur', onBlur);

    return {
        hasFailedDraft: () => failedDraft,
        runCommit,
        cleanup() {
            inputEl.removeEventListener('focus', onFocus);
            inputEl.removeEventListener('input', onInput);
            inputEl.removeEventListener('change', onChange);
            inputEl.removeEventListener('keydown', onKeydown);
            inputEl.removeEventListener('blur', onBlur);
            cleanupLifecycle();
        },
    };
}

// ---------------------------------------------------------------------------
// Quick tiers
// ---------------------------------------------------------------------------

/** The tier id meaning "off" for a QuickTiers declaration ('' when none). */
export function offTierOf(quick) {
    if (!quick) return '';
    if (quick.offTier) return quick.offTier;
    return quick.tiers?.some(t => t?.id === 'off') ? 'off' : '';
}

/**
 * Detects the current tier through the declaration. Never throws.
 * @param {SettingsDef} def
 * @returns {string} Tier id or `''` (custom).
 */
export function detectQuickTier(def) {
    const quick = def?.quickTiers;
    if (!quick) return '';
    try {
        const id = String(quick.detect(def.store) ?? '');
        return quick.tiers.some(t => t.id === id) ? id : '';
    } catch (err) {
        console.warn(`[settings-schema] ${def.id}: quickTiers.detect failed`, err);
        return '';
    }
}

/**
 * Applies a tier by id.
 * @param {SettingsDef} def
 * @param {string} tierId
 * @returns {Promise<boolean>} `false` when the tier is unknown.
 */
export async function applyQuickTier(def, tierId) {
    const tier = def?.quickTiers?.tiers?.find(t => t.id === tierId);
    if (!tier) return false;
    await tier.apply(def.store);
    return true;
}

/** Tiers a user may pick (hidden ones excluded), labels resolved. */
export function listQuickTierChoices(def) {
    return (def?.quickTiers?.tiers || [])
        .filter(t => !t.hidden)
        .map(t => ({ value: t.id, label: resolveText(t.label) }));
}

/**
 * Plain-language status of the quick tiers.
 * @param {SettingsDef} def
 * @returns {{ tierId: string, enabled: boolean, hidden: boolean, statusText: string }}
 */
export function describeQuickTiers(def) {
    const quick = def?.quickTiers;
    const tierId = detectQuickTier(def);
    const off = offTierOf(quick);
    const tier = quick?.tiers?.find(t => t.id === tierId) || null;
    const enabled = Boolean(quick) && tierId !== off;
    let statusText = '';
    if (isFn(quick?.describe)) {
        statusText = resolveText(() => quick.describe(def.store));
    }
    if (!statusText && tier) statusText = resolveText(tier.status || tier.label);
    return { tierId, enabled, hidden: Boolean(tier?.hidden), statusText };
}

/** Detects a facet option id ('' when unknown). Never throws. */
export function detectFacet(def, facetId) {
    const facet = def?.quickTiers?.facets?.find(f => f.id === facetId);
    if (!facet) return '';
    try {
        return String(facet.detect(def.store) ?? '');
    } catch (err) {
        console.warn(`[settings-schema] ${def.id}: facet ${facetId} detect failed`, err);
        return '';
    }
}

/** Applies a facet option. Returns `false` when the facet or option is unknown. */
export async function applyFacet(def, facetId, optionId) {
    const facet = def?.quickTiers?.facets?.find(f => f.id === facetId);
    if (!facet || !facet.options.some(o => o.id === optionId)) return false;
    await facet.apply(def.store, optionId);
    return true;
}
