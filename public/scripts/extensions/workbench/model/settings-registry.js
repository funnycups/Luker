// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Registry behind the public `registerSettings()` API. Holds every extension
// settings declaration (lens-shared/settings-schema), validates the
// Workbench-specific `hooks`, and relays store changes to Workbench
// subscribers. Never throws to callers: registration failures return null.

import { SETTINGS_API_VERSION, subscribeDef, validateSettingsDef } from '../../../lens-shared/settings-schema/core.js';

const isFn = (v) => typeof v === 'function';
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const SLOT_ID_RE = /^[a-z][a-zA-Z0-9_-]{0,47}$/;
const PACK_KIND_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Validates the Workbench integration hooks of a declaration.
 * @param {any} hooks
 * @returns {string[]} Error messages.
 */
export function validateWorkbenchHooks(hooks) {
    const errors = [];
    if (hooks === undefined) return errors;
    if (!isObj(hooks)) return ['hooks must be an object'];
    if (hooks.wasConfiguredAtStartup !== undefined && !isFn(hooks.wasConfiguredAtStartup)) {
        errors.push('hooks.wasConfiguredAtStartup must be a function');
    }
    if (hooks.runPanelProducer !== undefined && !isFn(hooks.runPanelProducer)) {
        errors.push('hooks.runPanelProducer must be a function');
    }
    if (hooks.askSnapshot !== undefined && !isFn(hooks.askSnapshot)) {
        errors.push('hooks.askSnapshot must be a function');
    }
    if (hooks.isActive !== undefined && !isFn(hooks.isActive)) {
        errors.push('hooks.isActive must be a function');
    }
    if (hooks.aiSlots !== undefined) {
        if (!Array.isArray(hooks.aiSlots)) {
            errors.push('hooks.aiSlots must be an array');
        } else {
            const ids = new Set();
            hooks.aiSlots.forEach((slot, i) => {
                const at = `hooks.aiSlots[${i}]`;
                if (!isObj(slot) || typeof slot.id !== 'string' || !SLOT_ID_RE.test(slot.id)) {
                    errors.push(`${at}.id is invalid`);
                    return;
                }
                if (ids.has(slot.id)) errors.push(`${at}.id "${slot.id}" is declared twice`);
                ids.add(slot.id);
                if (typeof slot.label !== 'string' && !isFn(slot.label)) errors.push(`${at}.label is required`);
                if (slot.connection === undefined && slot.preset === undefined) errors.push(`${at} needs connection or preset`);
                if (slot.connection !== undefined && (!isObj(slot.connection) || typeof slot.connection.key !== 'string'
                    || !['chat', 'embedding', 'rerank'].includes(slot.connection.kind || 'chat'))) {
                    errors.push(`${at}.connection must be { key, kind?: chat|embedding|rerank }`);
                }
                if (slot.preset !== undefined && (!isObj(slot.preset) || typeof slot.preset.key !== 'string')) {
                    errors.push(`${at}.preset must be { key }`);
                }
            });
        }
    }
    if (hooks.backup !== undefined) {
        const b = hooks.backup;
        if (!isObj(b) || !Array.isArray(b.sections) || !b.sections.length || b.sections.some(s => typeof s !== 'string' || !SLOT_ID_RE.test(s))) {
            errors.push('hooks.backup.sections must be a non-empty array of ids');
        }
        for (const name of ['export', 'normalize', 'import']) {
            if (!isFn(b?.[name])) errors.push(`hooks.backup.${name} must be a function`);
        }
        for (const name of ['presetRefs', 'remapPresetRefs', 'summary']) {
            if (b?.[name] !== undefined && !isFn(b[name])) errors.push(`hooks.backup.${name} must be a function`);
        }
    }
    if (hooks.presetPack !== undefined) {
        const p = hooks.presetPack;
        if (!isObj(p) || typeof p.kind !== 'string' || !PACK_KIND_RE.test(p.kind) || p.kind === 'bundle') {
            errors.push('hooks.presetPack.kind is invalid');
        }
        for (const name of ['validate', 'extract', 'apply', 'describe']) {
            if (!isFn(p?.[name])) errors.push(`hooks.presetPack.${name} must be a function`);
        }
        for (const name of ['presetRefs', 'remapPresetRefs', 'readFeature', 'writeFeature']) {
            if (p?.[name] !== undefined && !isFn(p[name])) errors.push(`hooks.presetPack.${name} must be a function`);
        }
    }
    return errors;
}

/**
 * @param {{ onChange?: () => void, onExternalChange?: () => void, open?: (opts: object) => any }} [options]
 */
export function createSettingsRegistry({ onChange = () => {}, onExternalChange = onChange, open = null } = {}) {
    /** @type {Map<string, { def: object, seq: number, token: symbol, off: () => void }>} */
    const entries = new Map();
    let seq = 0;
    const lastErrors = new Map();

    function changed() {
        try {
            onChange();
        } catch (err) {
            console.error('[workbench/settings] change listener failed', err);
        }
    }

    function externalChanged() {
        try {
            onExternalChange();
        } catch (err) {
            console.error('[workbench/settings] external change listener failed', err);
        }
    }

    /**
     * @param {any} def
     * @returns {{ id: string, unregister: () => void, refresh: () => void, open: (opts?: object) => Promise<any> } | null}
     */
    function register(def) {
        try {
            const result = validateSettingsDef(def, { maxApiVersion: SETTINGS_API_VERSION });
            const errors = [...result.errors, ...validateWorkbenchHooks(def?.hooks)];
            const id = typeof def?.id === 'string' ? def.id : '';
            if (!errors.length && entries.has(id) && entries.get(id).def !== def) {
                errors.push(`id "${id}" is already registered`);
            }
            if (errors.length) {
                lastErrors.set(id || '(unknown)', errors);
                console.warn(`[workbench] registerSettings rejected "${id || '(unknown)'}":`, errors);
                return null;
            }
            lastErrors.delete(id);
            const existing = entries.get(id);
            if (existing) existing.off();
            const token = Symbol(id);
            const off = subscribeDef(def, externalChanged);
            entries.set(id, { def, seq: existing ? existing.seq : ++seq, token, off });
            changed();
            return Object.freeze({
                id,
                unregister() {
                    const cur = entries.get(id);
                    if (cur?.token !== token) return;
                    cur.off();
                    entries.delete(id);
                    changed();
                },
                refresh: () => externalChanged(),
                open: (opts = {}) => (isFn(open) ? Promise.resolve(open({ page: 'plugins', settings: id, ...opts })) : Promise.resolve(null)),
            });
        } catch (err) {
            console.error('[workbench] registerSettings failed', err);
            return null;
        }
    }

    function list({ withQuickTiers = false, withHook = '' } = {}) {
        return [...entries.values()]
            .sort((a, b) => {
                const ao = Number.isFinite(a.def.order) ? a.def.order : 100;
                const bo = Number.isFinite(b.def.order) ? b.def.order : 100;
                return ao !== bo ? ao - bo : a.seq - b.seq;
            })
            .map(e => e.def)
            .filter(def => (!withQuickTiers || def.quickTiers) && (!withHook || def.hooks?.[withHook] !== undefined));
    }

    return {
        register,
        list,
        get: (id) => entries.get(id)?.def || null,
        has: (id) => entries.has(id),
        errorsFor: (id) => lastErrors.get(id) || null,
        reset() {
            for (const e of entries.values()) e.off();
            entries.clear();
            lastErrors.clear();
        },
    };
}
