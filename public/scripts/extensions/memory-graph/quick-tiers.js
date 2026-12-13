// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Declarative Workbench Simple-edition adapter (`quickTiers` and
// `wasMemoryConfiguredAtStartup`) for Memory Graph. Reuses Memory Graph's
// own settings store, sparse character-card override patcher, and orchestration
// handoff API without duplicating UI or freezing global fields onto cards.

import { isManagedByOrchestration, persistMemorySettings, setManagedByOrchestration } from './api.js';
import {
    getCharacterAdvancedOverrideByAvatar,
    getCharacterSchemaOverrideByAvatar,
    getCurrentAvatar,
    getEffectiveSettings,
    persistCharacterAdvancedOverridePatch,
} from './character-overrides.js';
import { normalizeAdvancedSettings } from './config-iteration/advanced-settings.js';
import { defaultSettings } from './defaults.js';
import { i18n, i18nFormat } from './i18n.js';
import { FILTER_CHANGED_EVENT } from './lens/filter/filter-runtime.js';
import { formatTagList, invalidTokens, parseTagList } from './lens/filter/tag-filter.js';
import {
    getDefaultNodeTypeSchema,
    getSettings,
    invalidateLatestRecallSnapshot,
    normalizeNodeTypeSchema,
    saveMemoryAdvancedSettings,
    setMemorySetting,
    syncGenerationVisibleHistoryRuntimeRegexScripts,
} from './main.js';
import { notifyMemorySettingsChanged } from './settings-events.js';

const TIER_CADENCE = Object.freeze({
    light: Object.freeze({ updateEvery: 4, llmVisibleRecentMessages: 3 }),
    balanced: Object.freeze({ updateEvery: 2, llmVisibleRecentMessages: 5 }),
    fine: Object.freeze({ updateEvery: 1, llmVisibleRecentMessages: 8 }),
});

const FILTER_OPTION_IDS = new Set(['think-only', 'think-and-ui', 'off']);

const ctx = () => globalThis.Luker?.getContext?.() || null;

function captureGlobalOrchestrationSnapshot(settings) {
    if (!settings || typeof settings !== 'object') return null;
    return {
        hadManagedKey: Object.hasOwn(settings, 'managedByOrchestration'),
        managedByOrchestration: settings.managedByOrchestration,
        hadSnapshotKey: Object.hasOwn(settings, 'preOrchestrationSnapshot'),
        preOrchestrationSnapshot: settings.preOrchestrationSnapshot && typeof settings.preOrchestrationSnapshot === 'object'
            ? structuredClone(settings.preOrchestrationSnapshot)
            : settings.preOrchestrationSnapshot,
        switches: {
            enabled: Boolean(settings.enabled),
            autoExtractionEnabled: settings.autoExtractionEnabled !== false,
            autoCompressionEnabled: settings.autoCompressionEnabled !== false,
            recallEnabled: settings.recallEnabled !== false,
        },
    };
}

function restoreGlobalOrchestrationSnapshot(settings, snap) {
    if (!settings || typeof settings !== 'object' || !snap) return;
    if (snap.hadManagedKey) {
        settings.managedByOrchestration = snap.managedByOrchestration;
    } else {
        delete settings.managedByOrchestration;
    }
    if (snap.hadSnapshotKey) {
        settings.preOrchestrationSnapshot = snap.preOrchestrationSnapshot && typeof snap.preOrchestrationSnapshot === 'object'
            ? structuredClone(snap.preOrchestrationSnapshot)
            : snap.preOrchestrationSnapshot;
    } else {
        delete settings.preOrchestrationSnapshot;
    }
    for (const [key, value] of Object.entries(snap.switches)) {
        const current = key === 'enabled' ? Boolean(settings[key]) : settings[key] !== false;
        if (!Object.hasOwn(settings, key) || current !== value) {
            setMemorySetting(key, value);
        }
    }
}

function releaseOrchestrationKeepingEnabled(settings) {
    if (!settings || typeof settings !== 'object' || !settings.managedByOrchestration) return;
    const snapshot = settings.preOrchestrationSnapshot;
    settings.managedByOrchestration = false;
    settings.preOrchestrationSnapshot = null;
    if (snapshot && typeof snapshot === 'object') {
        for (const key of ['autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled']) {
            if (typeof snapshot[key] === 'boolean') {
                setMemorySetting(key, snapshot[key]);
            }
        }
    }
}

function captureCharacterCadenceState(context, avatar = getCurrentAvatar(context), charOverride = null) {
    const targetAvatar = String(avatar || '').trim();
    const override = charOverride || (targetAvatar ? getCharacterAdvancedOverrideByAvatar(context, targetAvatar) : null);
    if (!override) {
        return {
            avatar: targetAvatar,
            hasOverride: false,
        };
    }
    const hasUpdateEvery = Object.hasOwn(override, 'updateEvery');
    const hasVisible = Object.hasOwn(override, 'llmVisibleRecentMessages');
    return {
        avatar: targetAvatar,
        hasOverride: true,
        updateEvery: hasUpdateEvery
            ? { existed: true, value: override.updateEvery }
            : { existed: false },
        llmVisibleRecentMessages: hasVisible
            ? { existed: true, value: override.llmVisibleRecentMessages }
            : { existed: false },
    };
}

async function restoreCharacterCadenceState(context, ccs) {
    if (!ccs || typeof ccs !== 'object' || !ccs.hasOverride || !ccs.avatar) return;
    const currentOverride = getCharacterAdvancedOverrideByAvatar(context, ccs.avatar);
    if (!currentOverride) return;
    const set = {};
    const unset = [];
    for (const key of ['updateEvery', 'llmVisibleRecentMessages']) {
        const rec = ccs[key];
        if (!rec || !rec.existed) {
            if (Object.hasOwn(currentOverride, key)) unset.push(key);
        } else if (!Object.hasOwn(currentOverride, key) || Number(currentOverride[key]) !== Number(rec.value)) {
            set[key] = rec.value;
        }
    }
    if (Object.keys(set).length > 0 || unset.length > 0) {
        const ok = await persistCharacterAdvancedOverridePatch(
            context,
            ccs.avatar,
            { set, unset },
            { requireSaved: true },
        );
        if (ok === false) {
            throw new Error(i18n('Failed to persist character advanced override.'));
        }
    }
}

async function applyCadenceTier(store, cadence) {
    const c = ctx();
    const settings = getSettings();
    if (!settings || typeof settings !== 'object') {
        throw new Error('Memory Graph settings are not initialized.');
    }
    const avatar = getCurrentAvatar(c);
    const charOverride = avatar ? getCharacterAdvancedOverrideByAvatar(c, avatar) : null;
    const globalSnap = captureGlobalOrchestrationSnapshot(settings);

    if (charOverride) {
        const prevCardState = captureCharacterCadenceState(c, avatar, charOverride);
        const ok = await persistCharacterAdvancedOverridePatch(
            c,
            avatar,
            {
                set: {
                    updateEvery: cadence.updateEvery,
                    llmVisibleRecentMessages: cadence.llmVisibleRecentMessages,
                },
            },
            { requireSaved: true },
        );
        if (ok === false) {
            throw new Error(i18n('Failed to persist character advanced override.'));
        }
        try {
            releaseOrchestrationKeepingEnabled(settings);
            if (!settings.enabled) {
                await store.set('enabled', true);
            }
            invalidateLatestRecallSnapshot();
            syncGenerationVisibleHistoryRuntimeRegexScripts();
            notifyMemorySettingsChanged();
            await persistMemorySettings(c);
            return;
        } catch (err) {
            restoreGlobalOrchestrationSnapshot(settings, globalSnap);
            try {
                await restoreCharacterCadenceState(c, prevCardState);
            } catch (rollbackErr) {
                console.error('[memory-graph] Failed to roll back character override after tier save failure', rollbackErr);
            }
            invalidateLatestRecallSnapshot();
            syncGenerationVisibleHistoryRuntimeRegexScripts();
            notifyMemorySettingsChanged();
            throw err;
        }
    }

    const baseGlobals = normalizeAdvancedSettings(settings, defaultSettings);
    try {
        releaseOrchestrationKeepingEnabled(settings);
        if (!settings.enabled) {
            setMemorySetting('enabled', true);
        }
        await saveMemoryAdvancedSettings(
            c,
            {
                ...baseGlobals,
                updateEvery: cadence.updateEvery,
                llmVisibleRecentMessages: cadence.llmVisibleRecentMessages,
            },
            'global',
        );
    } catch (err) {
        restoreGlobalOrchestrationSnapshot(settings, globalSnap);
        invalidateLatestRecallSnapshot();
        syncGenerationVisibleHistoryRuntimeRegexScripts();
        notifyMemorySettingsChanged();
        throw err;
    }
}

/**
 * Whether the user had already configured Memory Graph before onboarding ran.
 * Returns `false` on fresh/default settings.
 */
export function wasMemoryConfiguredAtStartup() {
    const c = ctx();
    const mg = getSettings() || c?.extensionSettings?.memory_graph;
    if (mg && typeof mg === 'object') {
        if (mg.enabled === true || mg.managedByOrchestration === true) {
            return true;
        }
        if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length > 0) {
            const currentJson = JSON.stringify(normalizeNodeTypeSchema(mg.nodeTypeSchema));
            const defaultJson = JSON.stringify(normalizeNodeTypeSchema(getDefaultNodeTypeSchema()));
            if (currentJson !== defaultJson) {
                return true;
            }
        }
    }
    const rawTagFilter = c?.extensionSettings?.memory_lens?.tagFilter;
    if (rawTagFilter && typeof rawTagFilter === 'object' && Object.keys(rawTagFilter).length > 0) {
        return true;
    }
    const avatar = getCurrentAvatar(c);
    if (avatar) {
        if (getCharacterSchemaOverrideByAvatar(c, avatar)) return true;
        if (getCharacterAdvancedOverrideByAvatar(c, avatar)) return true;
    }
    return false;
}

/**
 * Builds the `quickTiers` declaration attached to `MEMORY_SETTINGS_DEF`.
 * @param {{ detectFilterMode?: () => string, applyFilterMode?: (mode: string) => void, describeMemoryStatus?: (mg?: object) => string }} [helpers]
 */
export function createMemoryQuickTiers({ detectFilterMode, applyFilterMode, describeMemoryStatus } = {}) {
    const detectFilter = (store) => (
        typeof detectFilterMode === 'function'
            ? detectFilterMode()
            : String(store?.get?.('tagFilter.mode') || '')
    );

    const applyFilter = async (store, optionId) => {
        if (store && typeof store.set === 'function') {
            await store.set('tagFilter.mode', optionId);
        } else if (typeof applyFilterMode === 'function') {
            applyFilterMode(optionId);
            notifyMemorySettingsChanged();
        }
        await persistMemorySettings(ctx());
    };

    const describeActive = (eff) => {
        if (typeof describeMemoryStatus === 'function') {
            return describeMemoryStatus(eff);
        }
        const updateEvery = Math.max(1, Math.floor(Number(eff?.updateEvery) || 2));
        const visible = Math.max(0, Math.floor(Number(eff?.llmVisibleRecentMessages) || 0));
        return [
            i18nFormat('Extract every ${0} turns', updateEvery),
            visible > 0 ? i18nFormat('Keep latest ${0} messages', visible) : i18n('Keep full history'),
        ].join(' · ');
    };

    return Object.freeze({
        label: () => i18n('Memory Graph'),
        offTier: 'off',
        help: () => i18n('Automatically track characters, events and facts across long chats'),
        openLabel: () => i18n('Open Memory Graph'),
        tiers: [
            {
                id: 'off',
                label: () => i18n('Off'),
                status: () => i18n('Off'),
                async apply(store) {
                    const c = ctx();
                    const settings = getSettings();
                    const globalSnap = captureGlobalOrchestrationSnapshot(settings);
                    try {
                        // Release orchestration ownership without re-enabling standalone auto-tasks.
                        if (settings && typeof settings === 'object' && settings.managedByOrchestration) {
                            settings.managedByOrchestration = false;
                            settings.preOrchestrationSnapshot = null;
                        }
                        await store.set('enabled', false);
                        await persistMemorySettings(c);
                    } catch (err) {
                        restoreGlobalOrchestrationSnapshot(settings, globalSnap);
                        invalidateLatestRecallSnapshot();
                        notifyMemorySettingsChanged();
                        throw err;
                    }
                },
            },
            {
                id: 'light',
                label: () => i18n('Thrifty'),
                status: () => i18n('Thrifty'),
                apply: (store) => applyCadenceTier(store, TIER_CADENCE.light),
            },
            {
                id: 'balanced',
                label: () => i18n('Balanced'),
                status: () => i18n('Balanced'),
                apply: (store) => applyCadenceTier(store, TIER_CADENCE.balanced),
            },
            {
                id: 'fine',
                label: () => i18n('Fine'),
                status: () => i18n('Fine'),
                apply: (store) => applyCadenceTier(store, TIER_CADENCE.fine),
            },
            {
                id: 'managed',
                label: () => i18n('Managed by orchestration'),
                status: () => i18n('Managed by orchestration'),
                hidden: true,
                async apply() {
                    await setManagedByOrchestration(true, { ensureEnabled: true });
                },
            },
        ],
        detect(store) {
            const settings = getSettings();
            const enabled = store ? Boolean(store.get('enabled')) : Boolean(settings?.enabled);
            if (!enabled) return 'off';
            if (isManagedByOrchestration()) return 'managed';
            const eff = getEffectiveSettings(ctx(), settings);
            const updateEvery = Number(eff?.updateEvery ?? defaultSettings.updateEvery);
            const visible = Number(eff?.llmVisibleRecentMessages ?? defaultSettings.llmVisibleRecentMessages);
            for (const [tierId, spec] of Object.entries(TIER_CADENCE)) {
                if (updateEvery === spec.updateEvery && visible === spec.llmVisibleRecentMessages) {
                    return tierId;
                }
            }
            return '';
        },
        describe(store) {
            const settings = getSettings();
            const enabled = store ? Boolean(store.get('enabled')) : Boolean(settings?.enabled);
            if (!enabled) return i18n('Off');
            if (isManagedByOrchestration()) return i18n('Managed by orchestration');
            const eff = getEffectiveSettings(ctx(), settings);
            return describeActive({ ...(settings || {}), ...(eff || {}), enabled: true });
        },
        facets: [
            {
                id: 'filter',
                label: () => i18n('Tag filter'),
                options: [
                    { id: 'think-only', label: () => i18n('Only strip thinking') },
                    { id: 'think-and-ui', label: () => i18n('Strip thinking & status bars') },
                    { id: 'off', label: () => i18n('No tag filter') },
                ],
                detect(store) {
                    const mode = detectFilter(store);
                    return FILTER_OPTION_IDS.has(mode) ? mode : '';
                },
                apply: (store, optionId) => applyFilter(store, optionId),
            },
        ],
        actions: [
            {
                id: 'ignore-tags',
                label: () => i18n('Ignore tags'),
                validate(value) {
                    if (typeof value !== 'string' || !value.trim()) return false;
                    return parseTagList(value).length > 0 && invalidTokens(value).length === 0;
                },
                describe(value) {
                    const tags = parseTagList(value);
                    const formatted = formatTagList(tags) || String(value || '').trim();
                    return i18nFormat('Ignore ${0} tags during memory extraction', formatted);
                },
                async run(store, value) {
                    if (typeof value !== 'string' || !value.trim()) {
                        throw new Error(i18n('Please provide valid tag names to ignore.'));
                    }
                    const incoming = parseTagList(value);
                    if (!incoming.length || invalidTokens(value).length > 0) {
                        throw new Error(i18n('Please provide valid tag names to ignore.'));
                    }
                    const c = ctx();
                    const raw = c?.extensionSettings?.memory_lens?.tagFilter;
                    if (raw && typeof raw === 'object' && raw.enabled === false) {
                        raw.enabled = true;
                    }
                    const currentBlack = String(store.get('tagFilter.black') || '');
                    const combined = parseTagList(`${currentBlack}, ${formatTagList(incoming)}`);
                    await store.set('tagFilter.black', formatTagList(combined));
                    await persistMemorySettings(c);
                },
            },
        ],
        capture(store) {
            const c = ctx();
            const settings = getSettings() || {};
            const avatar = getCurrentAvatar(c);
            const charOverride = avatar ? getCharacterAdvancedOverrideByAvatar(c, avatar) : null;
            const rawTagFilter = c?.extensionSettings?.memory_lens?.tagFilter;
            const characterCadenceState = captureCharacterCadenceState(c, avatar, charOverride);

            return {
                enabled: store ? Boolean(store.get('enabled')) : Boolean(settings.enabled),
                updateEvery: Number(settings.updateEvery ?? defaultSettings.updateEvery),
                llmVisibleRecentMessages: Number(settings.llmVisibleRecentMessages ?? defaultSettings.llmVisibleRecentMessages),
                autoExtractionEnabled: settings.autoExtractionEnabled !== false,
                autoCompressionEnabled: settings.autoCompressionEnabled !== false,
                recallEnabled: settings.recallEnabled !== false,
                managedByOrchestration: Boolean(settings.managedByOrchestration),
                preOrchestrationSnapshot: settings.preOrchestrationSnapshot && typeof settings.preOrchestrationSnapshot === 'object'
                    ? structuredClone(settings.preOrchestrationSnapshot)
                    : null,
                tagFilter: rawTagFilter && typeof rawTagFilter === 'object'
                    ? structuredClone(rawTagFilter)
                    : undefined,
                characterCadenceState,
            };
        },
        async restore(_store, patch) {
            if (!patch || typeof patch !== 'object') return;
            const c = ctx();
            const settings = getSettings();

            if (settings && typeof settings === 'object') {
                if (Object.hasOwn(patch, 'managedByOrchestration')) {
                    settings.managedByOrchestration = Boolean(patch.managedByOrchestration);
                }
                if (Object.hasOwn(patch, 'preOrchestrationSnapshot')) {
                    settings.preOrchestrationSnapshot = patch.preOrchestrationSnapshot && typeof patch.preOrchestrationSnapshot === 'object'
                        ? structuredClone(patch.preOrchestrationSnapshot)
                        : null;
                }

                for (const key of ['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled']) {
                    if (!Object.hasOwn(patch, key) || typeof patch[key] !== 'boolean') continue;
                    const current = key === 'enabled' ? Boolean(settings[key]) : settings[key] !== false;
                    if (!Object.hasOwn(settings, key) || current !== patch[key]) {
                        setMemorySetting(key, patch[key]);
                    }
                }

                const globalCadencePatch = {};
                if (Object.hasOwn(patch, 'updateEvery') && Number.isFinite(Number(patch.updateEvery))) {
                    const nextEvery = Math.max(1, Math.floor(Number(patch.updateEvery)));
                    if (Number(settings.updateEvery ?? defaultSettings.updateEvery) !== nextEvery) {
                        globalCadencePatch.updateEvery = nextEvery;
                    }
                }
                if (Object.hasOwn(patch, 'llmVisibleRecentMessages') && Number.isFinite(Number(patch.llmVisibleRecentMessages))) {
                    const nextVisible = Math.max(0, Math.floor(Number(patch.llmVisibleRecentMessages)));
                    if (Number(settings.llmVisibleRecentMessages ?? defaultSettings.llmVisibleRecentMessages) !== nextVisible) {
                        globalCadencePatch.llmVisibleRecentMessages = nextVisible;
                    }
                }
                if (Object.keys(globalCadencePatch).length > 0) {
                    const baseGlobals = normalizeAdvancedSettings(settings, defaultSettings);
                    await saveMemoryAdvancedSettings(c, { ...baseGlobals, ...globalCadencePatch }, 'global');
                }
            }

            if (Object.hasOwn(patch, 'characterCadenceState')) {
                await restoreCharacterCadenceState(c, patch.characterCadenceState);
            }

            if (Object.hasOwn(patch, 'tagFilter')) {
                if (c?.extensionSettings) {
                    if (patch.tagFilter === undefined || patch.tagFilter === null) {
                        if (c.extensionSettings.memory_lens && Object.hasOwn(c.extensionSettings.memory_lens, 'tagFilter')) {
                            delete c.extensionSettings.memory_lens.tagFilter;
                        }
                    } else if (typeof patch.tagFilter === 'object') {
                        c.extensionSettings.memory_lens ||= {};
                        c.extensionSettings.memory_lens.tagFilter = structuredClone(patch.tagFilter);
                    }
                    c.saveSettingsDebounced?.();
                    try {
                        globalThis.dispatchEvent?.(new CustomEvent(FILTER_CHANGED_EVENT));
                    } catch { /* non-browser */ }
                }
            }

            invalidateLatestRecallSnapshot();
            syncGenerationVisibleHistoryRuntimeRegexScripts();
            notifyMemorySettingsChanged();
            await persistMemorySettings(c);
        },
        check() {
            const settings = getSettings();
            if (!settings || typeof settings !== 'object') {
                return { ok: false, missing: ['memory_graph'] };
            }
            return { ok: true, missing: [] };
        },
        alerts(store) {
            const settings = getSettings();
            const enabled = store ? Boolean(store.get('enabled')) : Boolean(settings?.enabled);
            if (!enabled) return [];

            const out = [];
            if (settings?.recallMethod === 'rag' && !String(settings?.embeddingProfileId || '').trim()) {
                out.push({
                    id: 'missing-embedding-profile',
                    tone: 'warn',
                    text: () => i18n('Vector recall is selected, but no embedding profile is configured.'),
                });
            }
            if (
                !isManagedByOrchestration()
                && settings?.autoExtractionEnabled === false
                && settings?.autoCompressionEnabled === false
                && settings?.recallEnabled === false
            ) {
                out.push({
                    id: 'all-auto-tasks-off',
                    tone: 'warn',
                    text: () => i18n('Memory Graph is enabled, but auto extraction, compression, and recall are all turned off.'),
                    action: {
                        label: () => i18n('Enable auto tasks'),
                        run: async () => {
                            setMemorySetting('autoExtractionEnabled', true);
                            setMemorySetting('autoCompressionEnabled', true);
                            setMemorySetting('recallEnabled', true);
                            await persistMemorySettings(ctx());
                        },
                    },
                });
            }
            return out;
        },
    });
}
