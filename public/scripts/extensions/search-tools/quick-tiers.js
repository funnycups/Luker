// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Declarative Workbench Simple-edition adapter (`quickTiers` and
// `wasSearchConfiguredAtStartup`) for Search Tools. Reuses Search Tools' own
// settings store and `SEARCH_PROVIDERS` table without DOM manipulation.

import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { i18n as defaultI18n, i18nFormat as defaultI18nFormat } from './i18n.js';
import { SEARCH_PROVIDERS, getSearchProviderDefinition } from './providers.js';

const DEFAULT_KEYED_PROVIDER_ID = 'tavily';
const DEFAULT_FREE_PROVIDER_ID = 'ddg';

function isObj(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveSearchRoot(getSettings, getContext) {
    const liveCtx = getContext?.();
    if (liveCtx && isObj(liveCtx.extensionSettings)) {
        const fromCtx = liveCtx.extensionSettings.search_tools;
        return isObj(fromCtx) ? fromCtx : null;
    }
    const fromFn = typeof getSettings === 'function' ? getSettings() : null;
    return isObj(fromFn) ? fromFn : null;
}

function providerHasSecret(definition, liveCtx, hasConfiguredSecret) {
    if (!definition?.secretKey) return false;
    const secretState = liveCtx?.secrets?.state;
    if (isObj(secretState) && Object.hasOwn(secretState, definition.secretKey)) {
        const val = secretState[definition.secretKey];
        return Array.isArray(val) ? val.length > 0 : Boolean(val);
    }
    return typeof hasConfiguredSecret === 'function'
        ? Boolean(hasConfiguredSecret(definition.secretKey))
        : false;
}

function readSearxngBaseUrl(store, settings) {
    const raw = store ? store.get('providers.searxng.baseUrl') : settings?.providers?.searxng?.baseUrl;
    return String(raw || '').trim();
}

function captureRollbackSnapshot(settings) {
    if (!isObj(settings)) return null;
    return {
        hadEnabled: Object.hasOwn(settings, 'enabled'),
        enabled: settings.enabled,
        hadPreRequestEnabled: Object.hasOwn(settings, 'preRequestEnabled'),
        preRequestEnabled: settings.preRequestEnabled,
        hadProvider: Object.hasOwn(settings, 'provider'),
        provider: settings.provider,
    };
}

function restoreRollbackSnapshot(settings, snap) {
    if (!isObj(settings) || !snap) return;
    if (snap.hadEnabled) settings.enabled = snap.enabled;
    else delete settings.enabled;
    if (snap.hadPreRequestEnabled) settings.preRequestEnabled = snap.preRequestEnabled;
    else delete settings.preRequestEnabled;
    if (snap.hadProvider) settings.provider = snap.provider;
    else delete settings.provider;
}

async function persistSearchSettings(liveCtx, translate) {
    if (typeof liveCtx?.saveSettings === 'function') {
        const outcome = await liveCtx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || translate('Failed to save the settings')));
        }
        return outcome;
    }
    liveCtx?.saveSettingsDebounced?.();
    return undefined;
}

/**
 * Whether the user had already enabled Search Tools (main tools or pre-request
 * agent) before onboarding ran.
 */
export function wasSearchConfiguredAtStartup({ getSettings, getContext } = {}) {
    const settings = resolveSearchRoot(getSettings, getContext);
    return Boolean(settings?.enabled || settings?.preRequestEnabled);
}

/**
 * Builds the `quickTiers` declaration attached to the Search Tools `SettingsDef`.
 */
export function createSearchToolsQuickTiers({
    getSettings,
    getContext,
    getProviderDefinition = getSearchProviderDefinition,
    hasConfiguredSecret = null,
    normalizeProvider = (value) => getSearchProviderDefinition(value).id,
    runBatch = null,
    syncSharedLorebook = null,
    onChanged = null,
    i18n = defaultI18n,
    i18nFormat = defaultI18nFormat,
} = {}) {
    async function applyFields(store, patch) {
        const liveCtx = getContext?.() || null;
        const settings = resolveSearchRoot(getSettings, getContext);
        if (!settings) {
            throw new Error('Search Tools settings are not initialized.');
        }
        const snap = captureRollbackSnapshot(settings);
        const touchedToggle = Object.hasOwn(patch, 'enabled') || Object.hasOwn(patch, 'preRequestEnabled');
        let persisted = false;
        let syncStarted = false;

        const writeTargetFields = async () => {
            const fieldNormalizers = [
                ['provider', normalizeProvider],
                ['enabled', Boolean],
                ['preRequestEnabled', Boolean],
            ];
            for (const [key, normalize] of fieldNormalizers) {
                if (!Object.hasOwn(patch, key)) continue;
                const nextValue = normalize(patch[key]);
                if (typeof store?.set === 'function') {
                    await store.set(key, nextValue);
                } else {
                    settings[key] = nextValue;
                }
            }
        };

        try {
            if (typeof runBatch === 'function') {
                await runBatch(writeTargetFields);
            } else {
                await writeTargetFields();
            }
            await persistSearchSettings(liveCtx, i18n);
            persisted = true;
            if (touchedToggle && typeof syncSharedLorebook === 'function') {
                syncStarted = true;
                await syncSharedLorebook(liveCtx);
            }
            onChanged?.();
        } catch (err) {
            restoreRollbackSnapshot(settings, snap);
            if (persisted) {
                await persistSearchSettings(liveCtx, i18n).catch((rollbackErr) => {
                    console.error('[search-tools] Failed to roll back persisted settings after tier failure', rollbackErr);
                });
            }
            if (syncStarted && typeof syncSharedLorebook === 'function') {
                await Promise.resolve(syncSharedLorebook(liveCtx)).catch((rollbackErr) => {
                    console.error('[search-tools] Failed to roll back shared lorebook selection after tier failure', rollbackErr);
                });
            }
            onChanged?.();
            throw err;
        }
    }

    function currentProviderDef(store, settings) {
        const rawProvider = store ? store.get('provider') : settings?.provider;
        const providerId = normalizeProvider(rawProvider);
        return getProviderDefinition(providerId);
    }

    function chooseFreeProvider(store, settings) {
        const current = currentProviderDef(store, settings);
        if (current?.id === 'ddg') return 'ddg';
        if (current?.id === 'searxng' && readSearxngBaseUrl(store, settings)) return 'searxng';
        return DEFAULT_FREE_PROVIDER_ID;
    }

    function chooseProKeyProvider(store, settings, liveCtx) {
        const current = currentProviderDef(store, settings);
        if (current?.secretKey && providerHasSecret(current, liveCtx, hasConfiguredSecret)) {
            return current.id;
        }
        const configuredKeyed = SEARCH_PROVIDERS.find(
            provider => provider.secretKey !== null && providerHasSecret(provider, liveCtx, hasConfiguredSecret),
        );
        return configuredKeyed ? configuredKeyed.id : DEFAULT_KEYED_PROVIDER_ID;
    }

    return Object.freeze({
        label: () => i18n('Web Search'),
        offTier: 'off',
        help: () => i18n('Let the AI look up online information when needed'),
        openLabel: () => i18n('Open Web Search'),
        tiers: [
            {
                id: 'off',
                label: () => i18n('Off'),
                status: () => i18n('Off'),
                apply: (store) => applyFields(store, {
                    enabled: false,
                    preRequestEnabled: false,
                }),
            },
            {
                id: 'free-auto',
                label: () => i18n('Free (no key)'),
                status: () => i18n('Free (no key)'),
                apply: (store) => {
                    const settings = resolveSearchRoot(getSettings, getContext);
                    return applyFields(store, {
                        enabled: true,
                        provider: chooseFreeProvider(store, settings),
                    });
                },
            },
            {
                id: 'pro-key',
                label: () => i18n('API key search'),
                status: () => i18n('API key search'),
                apply: (store) => {
                    const settings = resolveSearchRoot(getSettings, getContext);
                    const liveCtx = getContext?.() || null;
                    return applyFields(store, {
                        enabled: true,
                        provider: chooseProKeyProvider(store, settings, liveCtx),
                    });
                },
            },
        ],
        detect(store) {
            const settings = resolveSearchRoot(getSettings, getContext);
            const enabled = Boolean(store ? store.get('enabled') : settings?.enabled);
            const preRequestEnabled = Boolean(store ? store.get('preRequestEnabled') : settings?.preRequestEnabled);
            if (!enabled && !preRequestEnabled) return 'off';
            if (!enabled) return '';
            const def = currentProviderDef(store, settings);
            if (!def?.secretKey) {
                if (def?.id === 'searxng') {
                    return readSearxngBaseUrl(store, settings) ? 'free-auto' : '';
                }
                return def?.id === 'ddg' ? 'free-auto' : '';
            }
            return 'pro-key';
        },
        describe(store) {
            const settings = resolveSearchRoot(getSettings, getContext);
            const liveCtx = getContext?.() || null;
            const enabled = Boolean(store ? store.get('enabled') : settings?.enabled);
            const preRequestEnabled = Boolean(store ? store.get('preRequestEnabled') : settings?.preRequestEnabled);
            if (!enabled && !preRequestEnabled) return i18n('Off');
            const def = currentProviderDef(store, settings);
            const missingNote = def?.secretKey && !providerHasSecret(def, liveCtx, hasConfiguredSecret)
                ? i18n('API key not configured')
                : (def?.id === 'searxng' && !readSearxngBaseUrl(store, settings) ? i18n('Instance URL not configured') : '');
            return [
                i18n(def.label),
                preRequestEnabled ? i18n('Search before reply') : '',
                missingNote,
            ].filter(Boolean).join(' · ');
        },
        needsFunctionCalling(store) {
            const settings = resolveSearchRoot(getSettings, getContext);
            return Boolean(store ? store.get('enabled') : settings?.enabled);
        },
        capture(store) {
            const settings = resolveSearchRoot(getSettings, getContext) || {};
            const enabled = Boolean(store ? store.get('enabled') : settings.enabled);
            const preRequestEnabled = Boolean(store ? store.get('preRequestEnabled') : settings.preRequestEnabled);
            const rawProvider = store ? store.get('provider') : settings.provider;
            return {
                enabled,
                preRequestEnabled,
                provider: normalizeProvider(rawProvider),
            };
        },
        async restore(store, patch) {
            if (!isObj(patch)) return;
            const restoreFields = [
                ['provider', DEFAULT_FREE_PROVIDER_ID, normalizeProvider],
                ['enabled', false, Boolean],
                ['preRequestEnabled', false, Boolean],
            ];
            const normalized = {};
            for (const [key, fallback, normalize] of restoreFields) {
                if (!Object.hasOwn(patch, key)) continue;
                normalized[key] = patch[key] === undefined ? fallback : normalize(patch[key]);
            }
            if (Object.keys(normalized).length === 0) return;
            await applyFields(store, normalized);
        },
        check() {
            const settings = resolveSearchRoot(getSettings, getContext);
            if (!settings) {
                return { ok: false, missing: ['search_tools'] };
            }
            return { ok: true, missing: [] };
        },
        alerts(store) {
            const settings = resolveSearchRoot(getSettings, getContext);
            const liveCtx = getContext?.() || null;
            const enabled = Boolean(store ? store.get('enabled') : settings?.enabled);
            const preRequestEnabled = Boolean(store ? store.get('preRequestEnabled') : settings?.preRequestEnabled);
            if (!enabled && !preRequestEnabled) return [];

            const out = [];
            const def = currentProviderDef(store, settings);
            const wb = getWorkbenchApi(liveCtx);
            const openSettingsAction = typeof wb?.open === 'function'
                ? (labelKey) => ({
                    label: () => i18n(labelKey),
                    run: () => wb.open({ page: 'plugins', settings: 'search-tools', chrome: 'focused' }),
                })
                : undefined;

            if (def?.secretKey && !providerHasSecret(def, liveCtx, hasConfiguredSecret)) {
                out.push({
                    id: 'missing-api-key',
                    tone: 'warn',
                    text: () => i18nFormat('${0} requires an API key before web search can run.', i18n(def.label)),
                    action: openSettingsAction?.('Configure API key'),
                });
            }
            if (def?.id === 'searxng' && !readSearxngBaseUrl(store, settings)) {
                out.push({
                    id: 'missing-searxng-url',
                    tone: 'warn',
                    text: () => i18n('SearXNG requires an instance URL before web search can run.'),
                    action: openSettingsAction?.('Open search settings'),
                });
            }
            return out;
        },
    });
}
