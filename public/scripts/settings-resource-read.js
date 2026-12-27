import { assembleGroupedResourceFields, loadResourceBootstrap, readResourceJson, resourceQuery } from './resource-read.js';
import { assembleJsonFields } from './util/resource-fields.js';
import {
    listThemeDirectory,
    listWorldInfoNames,
    loadAllThemeDocuments,
    loadLazyNamedDocumentEntries,
    loadLazyPresetDocumentEntries,
    loadNamedDocumentEntries,
    loadPresetDocumentEntries,
    loadPresetResources,
    primeNamedDocumentNames,
    readThemeDocument,
    stampNamedDocuments,
} from './named-resource-read.js';

const STARTUP_CATALOG_PRESET_APIS = Object.freeze([
    'novel',
    'openai',
    'textgenerationwebui',
    'kobold',
    'instruct',
    'context',
    'sysprompt',
    'reasoning',
]);

// Mirrors DEFAULT_REASONING_TEMPLATE in reasoning.js without pulling DOM/UI
// dependencies into this pure loader module.
const DEFAULT_REASONING_TEMPLATE_NAME = 'Think XML';

function uniqueNonEmptyStrings(values) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
        const trimmed = typeof value === 'string' ? value.trim() : '';
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            result.push(trimmed);
        }
    }
    return result;
}

export function activePresetApiId(settings) {
    switch (settings?.main_api) {
        case 'openai':
            return 'openai';
        case 'novel':
            return 'novel';
        case 'textgenerationwebui':
            return 'textgenerationwebui';
        case 'kobold':
        case 'koboldhorde':
            return 'kobold';
        default:
            return 'openai';
    }
}

export function selectedPresetNames(settings, { activeApiOnly = false } = {}) {
    const openaiCandidates = uniqueNonEmptyStrings([
        settings?.oai_settings?.global_preset_settings_openai,
        settings?.oai_settings?.preset_settings_openai,
        settings?.preset_settings_openai,
    ]);
    const koboldRaw = settings?.kai_settings?.preset_settings ?? settings?.preset_settings;
    const koboldCandidates = uniqueNonEmptyStrings([koboldRaw]).filter(name => name !== 'gui');

    const full = {
        novel: uniqueNonEmptyStrings([settings?.preset_settings_novel]),
        openai: openaiCandidates.length > 0 ? openaiCandidates : ['Default'],
        textgenerationwebui: uniqueNonEmptyStrings([settings?.textgenerationwebui_settings?.preset]),
        kobold: koboldCandidates,
    };

    if (!activeApiOnly) {
        return full;
    }

    const activeApi = activePresetApiId(settings);
    return {
        novel: activeApi === 'novel' ? full.novel : [],
        // `loadOpenAISettings` inspects the active OpenAI preset body at
        // startup (character-bound restore, alias backfill, reasoning effort),
        // so keep OpenAI's selected preset hydrated regardless of main_api.
        openai: full.openai,
        textgenerationwebui: activeApi === 'textgenerationwebui' ? full.textgenerationwebui : [],
        kobold: activeApi === 'kobold' ? full.kobold : [],
    };
}

export async function loadSettingsDocument({ signal } = {}) {
    while (true) {
        const { account } = await loadResourceBootstrap({ signal });
        const directoryQuery = new URLSearchParams({ account, mode: 'grouped' });
        const directoryUrl = `/api/settings/fields?${directoryQuery}`;
        const groupUrl = (group) => {
            const params = new URLSearchParams({ account, group });
            return `/api/settings/group?${params}`;
        };
        const fieldUrl = (path) => {
            const params = new URLSearchParams({ account, path });
            return `/api/settings/field?${params}`;
        };
        try {
            const { directory, values } = await assembleGroupedResourceFields({ directoryUrl, groupUrl, fieldUrl, signal });
            return assembleJsonFields(directory, values);
        } catch (error) {
            if (error?.name === 'AbortError' && error?.resourceInvalidated === true && !signal?.aborted) {
                continue;
            }
            throw error;
        }
    }
}

async function loadAdvancedPreset(apiId, { signal } = {}) {
    return stampNamedDocuments(await loadPresetDocumentEntries(apiId, { signal }));
}

async function loadStartupResourceCatalog({ signal } = {}) {
    const query = await resourceQuery({}, { signal });
    const { value } = await readResourceJson(`/api/resources/catalog?${query}`, { signal });
    const validPresets = value?.presets && typeof value.presets === 'object' && !Array.isArray(value.presets)
        && STARTUP_CATALOG_PRESET_APIS.every((apiId) => Array.isArray(value.presets[apiId]));
    const validWorldInfo = value?.worldInfo && typeof value.worldInfo === 'object' && !Array.isArray(value.worldInfo)
        && Array.isArray(value.worldInfo.names)
        && Array.isArray(value.worldInfo.items);
    const validThemes = value?.themes && typeof value.themes === 'object' && !Array.isArray(value.themes)
        && Array.isArray(value.themes.names)
        && Array.isArray(value.themes.builtin)
        && Array.isArray(value.themes.user);
    if (!validPresets || !validWorldInfo || !validThemes
        || !Array.isArray(value?.movingUI)
        || !Array.isArray(value?.quickReplies)) {
        throw new Error('Startup resource catalog response has an invalid shape.');
    }
    return value;
}

export async function loadSettingsEnvelope({ bootstrap = false, signal } = {}) {
    const metadata = await loadResourceBootstrap({ signal });
    const [settingsDocument, catalog] = bootstrap
        ? await Promise.all([
            loadSettingsDocument({ signal }),
            loadStartupResourceCatalog({ signal }),
        ])
        : [await loadSettingsDocument({ signal }), null];
    if (bootstrap) {
        primeNamedDocumentNames('quickReplies', catalog.quickReplies);
    } else {
        primeNamedDocumentNames('quickReplies', null);
    }
    const selected = selectedPresetNames(settingsDocument, { activeApiOnly: bootstrap });
    const selectedThemeName = typeof settingsDocument?.power_user?.theme === 'string'
        ? settingsDocument.power_user.theme
        : '';
    const rawThemeSource = settingsDocument?.power_user?.theme_source;
    const selectedThemeSource = (rawThemeSource === 'builtin' || rawThemeSource === 'user')
        ? rawThemeSource
        : undefined;
    const selectedInstructNames = uniqueNonEmptyStrings([settingsDocument?.power_user?.instruct?.preset]);
    const selectedContextNames = uniqueNonEmptyStrings([settingsDocument?.power_user?.context?.preset]);
    const selectedSyspromptNames = uniqueNonEmptyStrings([settingsDocument?.power_user?.sysprompt?.name]);
    const rawReasoningName = settingsDocument?.power_user?.reasoning?.name;
    const selectedReasoningNames = rawReasoningName === undefined
        ? [DEFAULT_REASONING_TEMPLATE_NAME]
        : uniqueNonEmptyStrings([rawReasoningName]);

    const [
        presetData,
        world_names,
        themeData,
        movingUIPresets,
        quickReplyEntries,
        instruct,
        context,
        sysprompt,
        reasoning,
    ] = await Promise.all([
        loadPresetResources({
            selected,
            complete: !bootstrap,
            prefetchedCatalog: bootstrap ? catalog.presets : null,
            signal,
        }),
        bootstrap ? Promise.resolve(catalog.worldInfo.names) : listWorldInfoNames({ signal }),
        bootstrap
            ? (selectedThemeName
                ? readThemeDocument(selectedThemeName, { source: selectedThemeSource, signal })
                : Promise.resolve(null)
            ).then(async (initialTheme) => {
                const directory = catalog.themes;
                let activeTheme = initialTheme;
                if (!activeTheme && selectedThemeName && selectedThemeSource) {
                    const builtinList = Array.isArray(directory?.builtin) ? directory.builtin : [];
                    const builtinSet = new Set(builtinList);
                    const userList = Array.isArray(directory?.user)
                        ? directory.user
                        : (Array.isArray(directory?.names) ? directory.names.filter(n => !builtinSet.has(n)) : []);
                    const hasRequested = selectedThemeSource === 'user'
                        ? userList.includes(selectedThemeName)
                        : builtinSet.has(selectedThemeName);
                    const fallbackSource = selectedThemeSource === 'user' ? 'builtin' : 'user';
                    const hasFallback = fallbackSource === 'builtin'
                        ? builtinSet.has(selectedThemeName)
                        : userList.includes(selectedThemeName);
                    if (!hasRequested && hasFallback) {
                        activeTheme = await readThemeDocument(selectedThemeName, { source: fallbackSource, signal });
                    }
                }
                return { directory, activeTheme };
            })
            : listThemeDirectory({ signal }).then(async (directory) => ({
                directory,
                themes: await loadAllThemeDocuments(directory, { signal }),
            })),
        bootstrap
            ? loadLazyNamedDocumentEntries('movingUI', [], { prefetchedNames: catalog.movingUI, signal })
            : loadNamedDocumentEntries('movingUI', { signal, usePrimed: false }).then(stampNamedDocuments),
        bootstrap ? [] : loadNamedDocumentEntries('quickReplies', { signal, usePrimed: false }),
        bootstrap
            ? loadLazyPresetDocumentEntries('instruct', selectedInstructNames, { prefetchedNames: catalog.presets.instruct, signal })
            : loadAdvancedPreset('instruct', { signal }),
        bootstrap
            ? loadLazyPresetDocumentEntries('context', selectedContextNames, { prefetchedNames: catalog.presets.context, signal })
            : loadAdvancedPreset('context', { signal }),
        bootstrap
            ? loadLazyPresetDocumentEntries('sysprompt', selectedSyspromptNames, { prefetchedNames: catalog.presets.sysprompt, signal })
            : loadAdvancedPreset('sysprompt', { signal }),
        bootstrap
            ? loadLazyPresetDocumentEntries('reasoning', selectedReasoningNames, { prefetchedNames: catalog.presets.reasoning, signal })
            : loadAdvancedPreset('reasoning', { signal }),
    ]);

    const themeDirectory = themeData.directory;
    const resolveDocSource = (doc) => {
        if (doc?.source === 'builtin' || doc?.source === 'user') {
            return doc.source;
        }
        return doc?.builtin === true ? 'builtin' : 'user';
    };
    const builtinNames = Array.from(new Set(Array.isArray(themeDirectory.builtin) ? themeDirectory.builtin : []))
        .filter(name => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));
    const builtinSet = new Set(builtinNames);
    const rawUserNames = Array.isArray(themeDirectory.user) ? themeDirectory.user : [];
    const fallbackUserNames = Array.isArray(themeDirectory.names)
        ? themeDirectory.names.filter(name => !builtinSet.has(name))
        : [];
    const userNames = Array.from(new Set([...rawUserNames, ...fallbackUserNames]))
        .filter(name => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));

    let themes;
    let activeTheme = null;
    if (bootstrap) {
        if (themeData.activeTheme) {
            const activeSource = resolveDocSource(themeData.activeTheme);
            activeTheme = {
                ...themeData.activeTheme,
                source: activeSource,
                builtin: activeSource === 'builtin',
            };
        }
        const activeSource = activeTheme ? resolveDocSource(activeTheme) : null;
        themes = [
            ...userNames.map((name) => {
                if (activeTheme && activeTheme.name === name && activeSource === 'user') {
                    return activeTheme;
                }
                return { name, source: 'user', builtin: false, _summary: true };
            }),
            ...builtinNames.map((name) => {
                if (activeTheme && activeTheme.name === name && activeSource === 'builtin') {
                    return activeTheme;
                }
                return { name, source: 'builtin', builtin: true, _summary: true };
            }),
        ].sort((a, b) => a.name.localeCompare(b.name) || (resolveDocSource(a) === 'user' ? -1 : 1));
    } else {
        themes = Array.isArray(themeData.themes) ? themeData.themes : [];
        if (selectedThemeName) {
            if (selectedThemeSource) {
                activeTheme = themes.find(t => t?.name === selectedThemeName && resolveDocSource(t) === selectedThemeSource)
                    ?? themes.find(t => t?.name === selectedThemeName)
                    ?? null;
            } else {
                activeTheme = themes.find(t => t?.name === selectedThemeName && resolveDocSource(t) === 'user')
                    ?? themes.find(t => t?.name === selectedThemeName)
                    ?? null;
            }
        }
    }

    return {
        ...presetData,
        settings: JSON.stringify(settingsDocument),
        world_names,
        ...(bootstrap ? { world_info_items: catalog.worldInfo.items } : {}),
        themes,
        theme_directory: themeDirectory,
        active_theme: activeTheme,
        movingUIPresets,
        quickReplyPresets: bootstrap ? [] : stampNamedDocuments(quickReplyEntries),
        instruct,
        context,
        sysprompt,
        reasoning,
        enable_extensions: metadata.enable_extensions,
        enable_extensions_auto_update: metadata.enable_extensions_auto_update,
        enable_accounts: metadata.enable_accounts,
        request_compression: metadata.request_compression,
    };
}
