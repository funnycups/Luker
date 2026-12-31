// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Pure core factory for card binding preservation on character card replacement.
 */

import { lodash } from '../../lib.js';

const MODULE_NAME = 'card-binding-preservation';
const SLOT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

export const CORE_SLOT_BOUND_PRESETS = 'bound-presets';
export const CORE_SLOT_DEDICATED_PERSONAS = 'dedicated-personas';

function defaultTranslate(strings, ...values) {
    if (!Array.isArray(strings)) {
        return String(strings ?? '');
    }
    return strings.reduce(
        (acc, part, index) => acc + part + (values[index] !== undefined ? String(values[index]) : ''),
        '',
    );
}

export function escapeHtmlText(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

export function buildConflictRowsHtml(conflicts, t = defaultTranslate) {
    return conflicts.map(conflict => `
        <div style="margin-top: 8px;">
            <div><strong>${escapeHtmlText(conflict.label)}</strong></div>
            <div><span style="opacity: 0.85;">${escapeHtmlText(t`Local:`)}</span> ${escapeHtmlText(conflict.localSummary)}</div>
            <div><span style="opacity: 0.85;">${escapeHtmlText(t`New card:`)}</span> ${escapeHtmlText(conflict.cardSummary)}</div>
        </div>`).join('');
}

export function buildConflictCustomInputs(conflicts, t = defaultTranslate) {
    return conflicts.map(conflict => ({
        id: `card-binding-keep-${conflict.slotId}`,
        type: 'checkbox',
        label: `${conflict.label} — ${t`Keep local`}`,
        defaultState: true,
    }));
}

/**
 * @param {object} [deps]
 * @param {() => object} [deps.getContext]
 * @param {Function} [deps.t]
 * @param {(conflicts: object[]) => Promise<object[]>} [deps.promptConflictChoices]
 * @param {(failure: { slotId: string, label: string, error: unknown }) => void} [deps.notifyWriteFailure]
 * @param {(character: object) => any} [deps.readCharacterBoundStateRaw]
 * @param {(characterId: number, state: any) => Promise<void>} [deps.writeCharacterBoundStateById]
 * @param {(character: object) => any[]} [deps.getDedicatedPersonaEntriesFromCharacter]
 * @param {(avatar: string, entries: any[], options?: object) => Promise<void>} [deps.setCharacterDedicatedPersonaEntries]
 * @param {() => Promise<void>} [deps.maybeApplyCharacterBoundPreset]
 * @param {boolean} [deps.registerCoreSlots]
 */
export function createCardBindingPreservationEngine({
    getContext = () => ({}),
    t = defaultTranslate,
    promptConflictChoices = async (conflicts) => conflicts,
    notifyWriteFailure = () => {},
    readCharacterBoundStateRaw = () => ({ presets: [], defaultPresetName: null }),
    writeCharacterBoundStateById = async () => {},
    getDedicatedPersonaEntriesFromCharacter = () => [],
    setCharacterDedicatedPersonaEntries = async () => {},
    maybeApplyCharacterBoundPreset = async () => {},
    registerCoreSlots = true,
} = {}) {
    /** @type {Map<string, object>} insertion-ordered slot registry */
    const slots = new Map();

    function registerCardBindingSlot(descriptor) {
        if (!descriptor || typeof descriptor !== 'object') {
            throw new TypeError(`${MODULE_NAME}: slot descriptor must be an object`);
        }
        if (typeof descriptor.id !== 'string' || !descriptor.id.trim()) {
            throw new TypeError(`${MODULE_NAME}: slot descriptor requires a non-empty string id`);
        }
        if (!SLOT_ID_PATTERN.test(descriptor.id)) {
            throw new TypeError(`${MODULE_NAME}: slot id '${descriptor.id}' must match ${SLOT_ID_PATTERN}`);
        }
        for (const field of ['label', 'read', 'isPresent', 'summarize', 'write']) {
            if (typeof descriptor[field] !== 'function') {
                throw new TypeError(`${MODULE_NAME}: slot '${descriptor.id}' requires a ${field}() function`);
            }
        }
        if (slots.has(descriptor.id)) {
            console.warn(`[${MODULE_NAME}] Overwriting existing slot '${descriptor.id}'`);
        }
        slots.set(descriptor.id, descriptor);
    }

    function listCardBindingSlots() {
        return [...slots.values()];
    }

    function computeCardBindingPreservation(previousCharacter, newCharacter) {
        const silent = [];
        const conflicts = [];
        for (const slot of listCardBindingSlots()) {
            try {
                const localValue = slot.read(previousCharacter);
                const cardValue = slot.read(newCharacter);
                if (!slot.isPresent(localValue)) {
                    continue;
                }
                if (!slot.isPresent(cardValue)) {
                    silent.push({ slotId: slot.id, slot, value: localValue });
                    continue;
                }
                if (lodash.isEqual(localValue, cardValue)) {
                    continue;
                }
                conflicts.push({
                    slotId: slot.id,
                    slot,
                    label: String(slot.label()),
                    localSummary: String(slot.summarize(localValue)),
                    cardSummary: String(slot.summarize(cardValue)),
                    localValue,
                    cardValue,
                });
            } catch (error) {
                console.warn(`[${MODULE_NAME}] slot '${slot.id}' failed to evaluate`, error);
            }
        }
        return { silent, conflicts };
    }

    function resolveSlotLabel(write) {
        try {
            if (typeof write.slot?.label === 'function') {
                return String(write.slot.label());
            }
        } catch {
            return write.slotId;
        }
        return write.slotId;
    }

    async function applyCardBindingPreservation(characterId, writes) {
        const applied = [];
        const failed = [];
        for (const write of writes) {
            try {
                await write.slot.write(characterId, write.value);
                applied.push(write.slotId);
            } catch (error) {
                failed.push({
                    slotId: write.slotId,
                    label: resolveSlotLabel(write),
                    error,
                });
            }
        }
        return { applied, failed };
    }

    async function handlePostReplaceBindings({ context, characterId, previousCharacter, newCharacter }) {
        try {
            if (!previousCharacter) {
                return { wrotePresets: false };
            }
            const ctx = context || getContext();
            const incoming = newCharacter || ctx.characters?.[characterId];
            if (!incoming) {
                return { wrotePresets: false };
            }

            const { silent, conflicts } = computeCardBindingPreservation(previousCharacter, incoming);
            const writes = [...silent];
            if (conflicts.length > 0) {
                const keptConflicts = await promptConflictChoices(conflicts);
                writes.push(...keptConflicts.map(conflict => ({
                    slotId: conflict.slotId,
                    slot: conflict.slot,
                    value: conflict.localValue,
                })));
            }
            if (writes.length === 0) {
                return { wrotePresets: false };
            }

            const { applied, failed } = await applyCardBindingPreservation(characterId, writes);
            for (const failure of failed) {
                console.warn(`[${MODULE_NAME}] slot '${failure.slotId}' failed to write`, failure.error);
                notifyWriteFailure(failure);
            }

            const wrotePresets = applied.includes(CORE_SLOT_BOUND_PRESETS);
            if (wrotePresets) {
                try {
                    await maybeApplyCharacterBoundPreset();
                } catch (error) {
                    console.warn(`[${MODULE_NAME}] failed to refresh the bound preset after replace`, error);
                }
            }
            return { wrotePresets };
        } catch (error) {
            console.error(`[${MODULE_NAME}] post-replace handling failed`, error);
            return { wrotePresets: false };
        }
    }

    if (registerCoreSlots) {
        registerCardBindingSlot({
            id: CORE_SLOT_BOUND_PRESETS,
            label: () => t`Bound chat completion presets`,
            read: character => {
                // Pure normalized read: a detached previous-card clone must not
                // schedule the legacy-shape migration flush, and `_migrated` would
                // make an otherwise-identical legacy binding look like a conflict.
                const state = readCharacterBoundStateRaw(character);
                if (state && typeof state === 'object') {
                    delete state._migrated;
                }
                return state;
            },
            isPresent: state => Array.isArray(state?.presets)
                ? state.presets.length > 0 || Boolean(state.defaultPresetName)
                : false,
            summarize: state => {
                const count = Array.isArray(state?.presets) ? state.presets.length : 0;
                const defaultName = state?.defaultPresetName ? String(state.defaultPresetName) : t`None`;
                return t`${count} preset(s) · default: ${defaultName}`;
            },
            write: (characterId, state) => writeCharacterBoundStateById(characterId, state),
        });

        registerCardBindingSlot({
            id: CORE_SLOT_DEDICATED_PERSONAS,
            label: () => t`Character-dedicated personas`,
            read: character => getDedicatedPersonaEntriesFromCharacter(character),
            isPresent: entries => Array.isArray(entries) && entries.length > 0,
            summarize: entries => t`${entries.length} dedicated persona(s)`,
            write: async (characterId, entries) => {
                const character = getContext().characters?.[characterId];
                if (!character?.avatar) {
                    throw new Error(`${MODULE_NAME}: character not found at index ${characterId}`);
                }
                // restoreRemovedToGlobal must stay false: overlaying the preserved
                // list onto the new card must never leak the new card's personas
                // into the global persona library.
                await setCharacterDedicatedPersonaEntries(character.avatar, entries, { restoreRemovedToGlobal: false });
            },
        });
    }

    return {
        registerCardBindingSlot,
        listCardBindingSlots,
        computeCardBindingPreservation,
        applyCardBindingPreservation,
        handlePostReplaceBindings,
    };
}
