// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Zero-DOM secret key metadata, masking/redaction, lookup, and slash-command
// protocol helpers shared by `public/scripts/secrets.js` and unit tests.

export const SECRET_KEYS = {
    HORDE: 'api_key_horde',
    MANCER: 'api_key_mancer',
    VLLM: 'api_key_vllm',
    APHRODITE: 'api_key_aphrodite',
    TABBY: 'api_key_tabby',
    OPENAI: 'api_key_openai',
    NOVEL: 'api_key_novel',
    CLAUDE: 'api_key_claude',
    DEEPL: 'deepl',
    LIBRE: 'libre',
    LIBRE_URL: 'libre_url',
    LINGVA_URL: 'lingva_url',
    OPENROUTER: 'api_key_openrouter',
    AI21: 'api_key_ai21',
    ONERING_URL: 'oneringtranslator_url',
    DEEPLX_URL: 'deeplx_url',
    MAKERSUITE: 'api_key_makersuite',
    VERTEXAI: 'api_key_vertexai',
    SERPAPI: 'api_key_serpapi',
    MISTRALAI: 'api_key_mistralai',
    TOGETHERAI: 'api_key_togetherai',
    INFERMATICAI: 'api_key_infermaticai',
    DREAMGEN: 'api_key_dreamgen',
    CUSTOM: 'api_key_custom',
    OOBA: 'api_key_ooba',
    NOMICAI: 'api_key_nomicai',
    KOBOLDCPP: 'api_key_koboldcpp',
    LLAMACPP: 'api_key_llamacpp',
    COHERE: 'api_key_cohere',
    JINA: 'api_key_jina',
    PERPLEXITY: 'api_key_perplexity',
    GROQ: 'api_key_groq',
    AZURE_TTS: 'api_key_azure_tts',
    AZURE_OPENAI: 'api_key_azure_openai',
    FEATHERLESS: 'api_key_featherless',
    HUGGINGFACE: 'api_key_huggingface',
    STABILITY: 'api_key_stability',
    CUSTOM_OPENAI_TTS: 'api_key_custom_openai_tts',
    CUSTOM_OPENAI_SD: 'api_key_custom_openai_sd',
    CHUTES: 'api_key_chutes',
    ELECTRONHUB: 'api_key_electronhub',
    NANOGPT: 'api_key_nanogpt',
    TAVILY: 'api_key_tavily',
    BFL: 'api_key_bfl',
    COMFY_RUNPOD: 'api_key_comfy_runpod',
    GENERIC: 'api_key_generic',
    DEEPSEEK: 'api_key_deepseek',
    DEEPSEEK_SEARCH: 'api_key_deepseek_search',
    SERPER: 'api_key_serper',
    BRAVE_SEARCH: 'api_key_brave_search',
    EXA: 'api_key_exa',
    AIMLAPI: 'api_key_aimlapi',
    FALAI: 'api_key_falai',
    XAI: 'api_key_xai',
    FIREWORKS: 'api_key_fireworks',
    VERTEXAI_SERVICE_ACCOUNT: 'vertexai_service_account_json',
    MINIMAX: 'api_key_minimax',
    MINIMAX_GROUP_ID: 'minimax_group_id',
    MOONSHOT: 'api_key_moonshot',
    ZAI: 'api_key_zai',
    ZAI_SEARCH: 'api_key_zai_search',
    SILICONFLOW: 'api_key_siliconflow',
    ELEVENLABS: 'api_key_elevenlabs',
    FISH_AUDIO: 'api_key_fish_audio',
    POLLINATIONS: 'api_key_pollinations',
    VOLCENGINE_APP_ID: 'volcengine_app_id',
    VOLCENGINE_ACCESS_KEY: 'volcengine_access_key',
    WORKERS_AI: 'api_key_workers_ai',
    OPENAI_RESPONSES: 'api_key_openai_responses',
};

const KNOWN_SECRET_KEY_SET = new Set(Object.values(SECRET_KEYS));

/**
 * Prefix of the keys that are saved for one host. The rest of the name is the host.
 * The server only ever sends such a key to that host.
 */
export const HOST_SECRET_PREFIX = 'api_key_host_';

/**
 * Gets the name of the secret that holds the key for a host.
 * @param {string} host Host name, with the port if there is one
 * @returns {string} Secret key name
 */
export function getHostSecretKey(host) {
    return HOST_SECRET_PREFIX + String(host).toLowerCase();
}

/**
 * Checks if a secret key name is a key that is saved for one host.
 * @param {unknown} key Secret key name
 * @returns {boolean} True if it is a host key
 */
export function isHostSecretKey(key) {
    return typeof key === 'string' && key.startsWith(HOST_SECRET_PREFIX) && key.length > HOST_SECRET_PREFIX.length;
}

/**
 * Checks whether a secret key is a registered provider key or a valid host-scoped key.
 * @param {unknown} key
 * @returns {boolean}
 */
export function isValidSecretKey(key) {
    return typeof key === 'string' && (KNOWN_SECRET_KEY_SET.has(key) || isHostSecretKey(key));
}

function isTrueBooleanFlag(arg) {
    return ['on', 'true', '1'].includes(arg?.toString()?.trim()?.toLowerCase());
}

/**
 * Formats a secret value into a short masked suffix safe for summary UIs.
 * Multi-line or structured JSON credentials (e.g. service account JSON) are
 * never echoed inline, and single-line raw values are masked down to the
 * trailing characters even when allowKeysExposure is enabled.
 * @param {unknown} value
 * @returns {string}
 */
export function formatSecretValueForLabel(value) {
    const raw = String(value ?? '').trim();
    if (!raw) {
        return '';
    }
    if (raw.includes('\n') || raw.includes('\r') || raw.startsWith('{') || raw.startsWith('[')) {
        return '';
    }
    if (/^\*{4,}/.test(raw)) {
        return raw;
    }
    const threshold = 10;
    const exposedChars = 3;
    if (raw.length <= threshold) {
        return '*'.repeat(threshold);
    }
    return `${'*'.repeat(threshold - exposedChars)}${raw.slice(-exposedChars)}`;
}

/**
 * Formats a secret record into a safe display label combining label and masked suffix.
 * @param {{ label?: unknown, value?: unknown } | null | undefined} secret
 * @param {string} [noLabelFallback='[No label]']
 * @returns {string}
 */
export function formatSecretSummaryLabel(secret, noLabelFallback = '[No label]') {
    if (!secret || typeof secret !== 'object') {
        return '';
    }
    const label = String(secret.label || '').trim();
    const masked = formatSecretValueForLabel(secret.value);
    if (label && masked) {
        return `${label} (${masked})`;
    }
    return label || masked || noLabelFallback;
}

/**
 * Finds the masked display label of a secret by its ID across all standard
 * secret buckets and any host-scoped buckets present in `secretState`.
 * @param {Record<string, any> | null | undefined} secretState
 * @param {string} id
 * @param {string} [noLabelFallback='[No label]']
 * @returns {string}
 */
export function findSecretLabelById(secretState, id, noLabelFallback = '[No label]') {
    const keys = new Set([...Object.values(SECRET_KEYS), ...Object.keys(secretState || {})]);
    for (const key of keys) {
        const secrets = secretState && Object.hasOwn(secretState, key) ? secretState[key] : undefined;
        if (!Array.isArray(secrets)) {
            continue;
        }
        const secret = secrets.find(s => s.id === id);
        if (secret) {
            return formatSecretSummaryLabel(secret, noLabelFallback);
        }
    }
    return '';
}

/**
 * Returns the masked summary label for the active secret under `key`.
 * @param {Record<string, any> | null | undefined} secretState
 * @param {string} key
 * @param {string} [noLabelFallback='[No label]']
 * @returns {string}
 */
export function getActiveSecretLabelFromState(secretState, key, noLabelFallback = '[No label]') {
    const selectedSecret = secretState && Object.hasOwn(secretState, key) ? secretState[key] : undefined;
    if (Array.isArray(selectedSecret)) {
        const activeSecret = selectedSecret.find(x => x.active);
        if (!activeSecret) {
            return '';
        }
        return formatSecretSummaryLabel(activeSecret, noLabelFallback);
    }
    return '';
}

/**
 * Returns sanitized `{ id, label }` summary entries for all stored secrets under `key`
 * (shared by input datalists and slash-command enum providers).
 * @param {Record<string, any> | null | undefined} secretState
 * @param {string} key
 * @param {string} [noLabelFallback='[No label]']
 * @returns {Array<{ id: string, label: string }>}
 */
export function buildSecretSummaryEntries(secretState, key, noLabelFallback = '[No label]') {
    const secrets = secretState && Object.hasOwn(secretState, key) ? secretState[key] : undefined;
    if (!Array.isArray(secrets)) {
        return [];
    }
    return secrets.map(secret => ({
        id: secret.id,
        label: formatSecretSummaryLabel(secret, noLabelFallback),
    }));
}

/**
 * Pure protocol execution for `/secret-write`.
 * Accepts any valid provider key (including empty buckets) or host-scoped key,
 * rejects unknown/unsafe keys, validates non-empty values unless `empty=true`,
 * and delegates persistence to `writeSecret`.
 *
 * @param {object} params
 * @param {Record<string, any> | null | undefined} params.args
 * @param {unknown} params.value
 * @param {() => string | null} params.resolveSecretKey
 * @param {() => string} params.getDefaultLabel
 * @param {(key: string, value: string, label: string, options: { allowEmpty: boolean }) => Promise<string | null>} params.writeSecret
 * @returns {Promise<{ ok: true, id: string, quiet: boolean, key: string } | { ok: false, id: '', quiet: boolean, reason: 'missing_key' | 'invalid_key' | 'missing_value' | 'write_failed', key: string }>}
 */
export async function executeSecretWriteCommand({
    args,
    value,
    resolveSecretKey,
    getDefaultLabel,
    writeSecret,
}) {
    const quiet = isTrueBooleanFlag(args?.quiet);
    const allowEmpty = isTrueBooleanFlag(args?.empty);
    const key = args?.key?.toString()?.trim() || resolveSecretKey();

    if (!key) {
        return { ok: false, id: '', quiet, reason: 'missing_key', key: '' };
    }

    if (!isValidSecretKey(key)) {
        return { ok: false, id: '', quiet, reason: 'invalid_key', key };
    }

    const valueStr = value?.toString()?.trim() ?? '';
    if (!valueStr && !allowEmpty) {
        return { ok: false, id: '', quiet, reason: 'missing_value', key };
    }

    const label = args?.label?.toString()?.trim() || getDefaultLabel();
    const id = await writeSecret(key, valueStr, label, { allowEmpty });
    if (!id) {
        return { ok: false, id: '', quiet, reason: 'write_failed', key };
    }

    return { ok: true, id, quiet, key };
}

/**
 * Pure protocol execution for `/secret-delete`.
 * Resolves custom provider bindings to their underlying secret bucket, verifies
 * the target secret exists in `secretState`, and delegates deletion to `deleteSecret`
 * (never mutating custom credential bindings instead of deleting).
 *
 * @param {object} params
 * @param {Record<string, any> | null | undefined} params.args
 * @param {unknown} params.value
 * @param {Record<string, any> | null | undefined} params.secretState
 * @param {() => string | null} params.resolveSecretKey
 * @param {{ mode?: string, key?: string, id?: string } | null} [params.customBinding=null]
 * @param {(key: string, id: string) => Promise<void>} params.deleteSecret
 * @returns {Promise<{ ok: true, id: string, quiet: boolean, key: string } | { ok: false, id: '', quiet: boolean, reason: 'missing_key' | 'no_saved_secrets' | 'secret_not_found' | 'no_active_secret', key: string, requestedId?: string }>}
 */
export async function executeSecretDeleteCommand({
    args,
    value,
    secretState,
    resolveSecretKey,
    customBinding = null,
    deleteSecret,
}) {
    const quiet = isTrueBooleanFlag(args?.quiet);
    let id = value?.toString()?.trim();
    let key = args?.key?.toString()?.trim() || resolveSecretKey();

    if (!args?.key && customBinding) {
        key = customBinding.mode === 'reference' && customBinding.key
            ? customBinding.key
            : (key || SECRET_KEYS.CUSTOM);
        if (!id && customBinding.id) {
            id = customBinding.id;
        }
    }

    if (!key) {
        return { ok: false, id: '', quiet, reason: 'missing_key', key: '' };
    }

    const secrets = secretState && Object.hasOwn(secretState, key) ? secretState[key] : undefined;
    if (!Array.isArray(secrets) || secrets.length === 0) {
        return { ok: false, id: '', quiet, reason: 'no_saved_secrets', key };
    }

    const savedSecret = id
        ? (secrets.find(s => s.id === id) ?? secrets.find(s => s.label === id))
        : secrets.find(s => s.active);
    if (!savedSecret) {
        return {
            ok: false,
            id: '',
            quiet,
            reason: id ? 'secret_not_found' : 'no_active_secret',
            key,
            requestedId: id || '',
        };
    }

    await deleteSecret(key, savedSecret.id);
    return { ok: true, id: savedSecret.id, quiet, key };
}

/**
 * Collects Connection Profile names referencing each secret ID and resolves any
 * currently bound managed Custom credential.
 *
 * @param {ReadonlyArray<Record<string, any>> | null | undefined} profiles
 * @param {{ mode?: unknown, key?: unknown, id?: unknown } | null | undefined} [customActiveCredential=null]
 * @returns {{
 *   usageBySecretId: Map<string, string[]>,
 *   customBound: { key: string, id: string } | null,
 * }}
 */
export function collectSecretProfileUsages(profiles, customActiveCredential = null) {
    /** @type {Map<string, string[]>} */
    const usageBySecretId = new Map();

    if (Array.isArray(profiles)) {
        for (const profile of profiles) {
            if (!profile || typeof profile !== 'object') {
                continue;
            }
            const profileName = String(profile.name ?? '').trim() || String(profile.id ?? '').trim();
            if (!profileName) {
                continue;
            }

            const referencedIds = new Set();
            const directId = String(profile['secret-id'] ?? '').trim();
            if (directId) {
                referencedIds.add(directId);
            }

            const customCred = profile['custom-connection']?.credential;
            if (customCred && typeof customCred === 'object' && (customCred.mode === 'reference' || customCred.mode === 'legacy-custom')) {
                const customId = String(customCred.id ?? '').trim();
                if (customId) {
                    referencedIds.add(customId);
                }
            }

            for (const secretId of referencedIds) {
                let list = usageBySecretId.get(secretId);
                if (!list) {
                    list = [];
                    usageBySecretId.set(secretId, list);
                }
                if (!list.includes(profileName)) {
                    list.push(profileName);
                }
            }
        }
    }

    let customBound = null;
    if (customActiveCredential && typeof customActiveCredential === 'object') {
        if (customActiveCredential.mode === 'reference') {
            const key = String(customActiveCredential.key ?? '').trim();
            const id = String(customActiveCredential.id ?? '').trim();
            if (key && id) {
                customBound = { key, id };
            }
        } else if (customActiveCredential.mode === 'legacy-custom') {
            const id = String(customActiveCredential.id ?? '').trim();
            if (id) {
                customBound = { key: SECRET_KEYS.CUSTOM, id };
            }
        }
    }

    return { usageBySecretId, customBound };
}

/**
 * Builds the zero-DOM view model for the modernized Secret Key Manager modal,
 * covering current-provider vs all-providers views, search filtering, Connection
 * Profile reference badges, managed Custom credential binding state, and unused-key
 * detection.
 *
 * @param {object} params
 * @param {Record<string, any> | null | undefined} params.secretState
 * @param {string | null} [params.scopeKey=null]
 * @param {'current' | 'all'} [params.viewScope='current']
 * @param {string} [params.searchQuery='']
 * @param {ReadonlyArray<Record<string, any>> | null | undefined} [params.profiles=[]]
 * @param {{ mode?: unknown, key?: unknown, id?: unknown } | null | undefined} [params.customActiveCredential=null]
 * @param {boolean} [params.isManagedCustomActive=false]
 * @param {ReadonlyArray<string>} [params.customCredentialKeys=[]]
 * @param {(key: string) => string} [params.resolveProviderName]
 * @param {string} [params.noLabelFallback='[No label]']
 */
export function buildSecretManagerViewModel({
    secretState,
    scopeKey = null,
    viewScope = 'current',
    searchQuery = '',
    profiles = [],
    customActiveCredential = null,
    isManagedCustomActive = false,
    customCredentialKeys = [],
    resolveProviderName = (k) => k,
    noLabelFallback = '[No label]',
} = {}) {
    const state = secretState && typeof secretState === 'object' ? secretState : {};
    const normalizedScopeKey = typeof scopeKey === 'string' && scopeKey.trim() && isValidSecretKey(scopeKey.trim())
        ? scopeKey.trim()
        : null;
    const effectiveViewScope = !normalizedScopeKey || viewScope === 'all' ? 'all' : 'current';
    const normalizedQuery = String(searchQuery ?? '').trim().toLowerCase();
    const customKeySet = new Set(Array.isArray(customCredentialKeys) ? customCredentialKeys : []);

    const { usageBySecretId, customBound } = collectSecretProfileUsages(profiles, customActiveCredential);

    const candidateKeys = new Set([
        ...Object.values(SECRET_KEYS),
        ...Object.keys(state),
    ]);
    /** @type {string[]} */
    const nonEmptyKeys = [];
    let totalAllCount = 0;

    for (const key of candidateKeys) {
        if (!isValidSecretKey(key)) {
            continue;
        }
        const entries = Object.hasOwn(state, key) && Array.isArray(state[key]) ? state[key] : [];
        if (entries.length > 0) {
            nonEmptyKeys.push(key);
            totalAllCount += entries.length;
        }
    }

    nonEmptyKeys.sort((a, b) => {
        if (normalizedScopeKey) {
            if (a === normalizedScopeKey) return -1;
            if (b === normalizedScopeKey) return 1;
        }
        const nameA = String(resolveProviderName(a) || a);
        const nameB = String(resolveProviderName(b) || b);
        return nameA.localeCompare(nameB) || a.localeCompare(b);
    });

    const currentScopeEntries = normalizedScopeKey && Object.hasOwn(state, normalizedScopeKey) && Array.isArray(state[normalizedScopeKey])
        ? state[normalizedScopeKey]
        : [];
    const currentScopeCount = currentScopeEntries.length;

    /** @type {string[]} */
    let targetKeys;
    if (effectiveViewScope === 'current' && normalizedScopeKey) {
        targetKeys = [normalizedScopeKey];
    } else if (normalizedScopeKey && !nonEmptyKeys.includes(normalizedScopeKey)) {
        targetKeys = [normalizedScopeKey, ...nonEmptyKeys];
    } else {
        targetKeys = [...nonEmptyKeys];
    }

    const groups = [];
    const visibleItems = [];

    for (const bucketKey of targetKeys) {
        const rawList = Object.hasOwn(state, bucketKey) && Array.isArray(state[bucketKey]) ? state[bucketKey] : [];
        const providerName = String(resolveProviderName(bucketKey) || bucketKey);
        const usesManagedCustomSelection = Boolean(
            isManagedCustomActive
            && normalizedScopeKey === SECRET_KEYS.CUSTOM
            && customKeySet.has(bucketKey),
        );

        const bucketItems = [];
        for (const secret of rawList) {
            if (!secret || typeof secret !== 'object' || typeof secret.id !== 'string' || !secret.id) {
                continue;
            }
            const rawLabel = String(secret.label ?? '').trim();
            const label = rawLabel || noLabelFallback;
            const maskedValue = formatSecretValueForLabel(secret.value);
            const isBucketActive = Boolean(secret.active);
            const isCustomBound = Boolean(customBound && customBound.key === bucketKey && customBound.id === secret.id);
            const isSelected = usesManagedCustomSelection ? isCustomBound : isBucketActive;
            const selectAction = usesManagedCustomSelection ? 'bind-custom' : 'rotate';
            const usedByProfiles = usageBySecretId.get(secret.id) ? [...usageBySecretId.get(secret.id)] : [];
            const isUnused = !isBucketActive && !isCustomBound && usedByProfiles.length === 0;

            if (normalizedQuery) {
                const haystack = [
                    label,
                    maskedValue,
                    providerName,
                    bucketKey,
                    ...usedByProfiles,
                ].join(' ').toLowerCase();
                if (!haystack.includes(normalizedQuery)) {
                    continue;
                }
            }

            const itemVm = {
                compoundKey: `${bucketKey}::${secret.id}`,
                key: bucketKey,
                id: secret.id,
                providerName,
                label,
                rawLabel,
                maskedValue,
                isBucketActive,
                isCustomBound,
                isSelected,
                selectAction,
                usedByProfiles,
                isUnused,
            };
            bucketItems.push(itemVm);
            visibleItems.push(itemVm);
        }

        if (effectiveViewScope === 'current' || bucketItems.length > 0) {
            groups.push({
                key: bucketKey,
                providerName,
                totalInBucket: rawList.length,
                items: bucketItems,
            });
        }
    }

    return {
        scopeKey: normalizedScopeKey,
        effectiveViewScope,
        totalAllCount,
        nonEmptyBucketCount: nonEmptyKeys.length,
        currentScopeCount,
        customBound,
        groups,
        visibleItems,
        unusedVisibleItems: visibleItems.filter(item => item.isUnused),
    };
}

/**
 * Determines whether deleting a batch of secrets alters the effective credential
 * of the active main API connection or active managed Custom binding.
 *
 * @param {object} params
 * @param {ReadonlyArray<{ key?: unknown, id?: unknown }>} params.deletedItems
 * @param {string | null | undefined} params.mainApiKey
 * @param {string | null | undefined} params.previousActiveId
 * @param {string | null | undefined} params.nextActiveId
 * @param {{ key: string, id: string } | null | undefined} [params.customBound=null]
 * @returns {{ shouldReconnectMainApi: boolean, deletedActiveCustomBinding: boolean }}
 */
export function shouldReconnectMainApiAfterSecretDeletion({
    deletedItems,
    mainApiKey,
    previousActiveId,
    nextActiveId,
    customBound = null,
}) {
    const list = Array.isArray(deletedItems) ? deletedItems : [];
    const deletedSet = new Set(
        list.map(item => `${String(item?.key ?? '').trim()}::${String(item?.id ?? '').trim()}`),
    );
    const deletedActiveCustomBinding = Boolean(
        customBound?.key
        && customBound?.id
        && deletedSet.has(`${customBound.key}::${customBound.id}`),
    );
    const normalizedMainKey = String(mainApiKey ?? '').trim();
    const touchedMainKey = Boolean(
        normalizedMainKey
        && list.some(item => String(item?.key ?? '').trim() === normalizedMainKey),
    );
    const mainActiveChanged = touchedMainKey && String(previousActiveId ?? '') !== String(nextActiveId ?? '');

    return {
        shouldReconnectMainApi: Boolean(deletedActiveCustomBinding || mainActiveChanged),
        deletedActiveCustomBinding,
    };
}
