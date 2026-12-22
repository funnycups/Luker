import { localforage } from '../lib.js';
import { characters, event_types, eventSource, main_api, nai_settings, online_status, this_chid } from '../script.js';
import { power_user, registerDebugFunction } from './power-user.js';
import { chat_completion_sources, model_list, oai_settings } from './openai.js';
import { groups, selected_group } from './group-chats.js';
import { getStringHash } from './utils.js';
import { kai_flags, kai_settings } from './kai-settings.js';
import { textgen_types, textgenerationwebui_settings as textgen_settings, getTextGenServer, getTextGenModel } from './textgen-settings.js';
import { getCurrentDreamGenModelTokenizer, getCurrentOpenRouterModelTokenizer, openRouterModels } from './textgen-models.js';
import { clientCountText, clientCountTokens, clientCountTokensBatch, hasClientTokenizer } from './client-tokenizers/index.js';
import { t } from './i18n.js';
export { BYTES_PER_TOKEN as CHARACTERS_PER_TOKEN_RATIO };

export const BYTES_PER_TOKEN = 3.35;
export const TOKENIZER_WARNING_KEY = 'tokenizationWarningShown';
export const TOKENIZER_SUPPORTED_KEY = 'tokenizationSupported';

export const tokenizers = {
    NONE: 0,
    GPT2: 1,
    OPENAI: 2,
    LLAMA: 3,
    NERD: 4,
    NERD2: 5,
    API_CURRENT: 6,
    MISTRAL: 7,
    YI: 8,
    API_TEXTGENERATIONWEBUI: 9,
    API_KOBOLD: 10,
    CLAUDE: 11,
    LLAMA3: 12,
    GEMMA: 13,
    JAMBA: 14,
    QWEN2: 15,
    COMMAND_R: 16,
    NEMO: 17,
    DEEPSEEK: 18,
    COMMAND_A: 19,
    BEST_MATCH: 99,
};

/** Tokenizer setting targets used by the UI, slash commands, and extensions. */
export const tokenizer_settings = {
    COUNTING: 'counting',
    ENCODING: 'encoding',
    BOTH: 'both',
};

const TOKENIZER_SELECTORS = {
    [tokenizer_settings.COUNTING]: '#tokenizer',
    [tokenizer_settings.ENCODING]: '#encoding_tokenizer',
};

const TOKENIZER_MODELS = {
    [tokenizers.GPT2]: 'gpt2',
    [tokenizers.LLAMA]: 'llama',
    [tokenizers.NERD]: 'nerdstash',
    [tokenizers.NERD2]: 'nerdstash_v2',
    [tokenizers.MISTRAL]: 'mistral',
    [tokenizers.YI]: 'yi',
    [tokenizers.CLAUDE]: 'claude',
    [tokenizers.LLAMA3]: 'llama3',
    [tokenizers.GEMMA]: 'gemma',
    [tokenizers.JAMBA]: 'jamba',
    [tokenizers.QWEN2]: 'qwen2',
    [tokenizers.COMMAND_R]: 'command-r',
    [tokenizers.COMMAND_A]: 'command-a',
    [tokenizers.NEMO]: 'nemo',
    [tokenizers.DEEPSEEK]: 'deepseek',
};

// A list of local tokenizers that support encoding and decoding token ids.
export const ENCODE_TOKENIZERS = [
    tokenizers.LLAMA,
    tokenizers.MISTRAL,
    tokenizers.YI,
    tokenizers.LLAMA3,
    tokenizers.GEMMA,
    tokenizers.JAMBA,
    tokenizers.QWEN2,
    tokenizers.COMMAND_R,
    tokenizers.COMMAND_A,
    tokenizers.NEMO,
    tokenizers.DEEPSEEK,
    // uncomment when NovelAI releases Kayra and Clio weights, lol
    //tokenizers.NERD,
    //tokenizers.NERD2,
];

/**
 * A list of Text Completion sources that support remote tokenization.
 * Populated in initTokenziers due to circular dependencies.
 * @type {string[]}
 */
export const TEXTGEN_TOKENIZERS = [];

const TOKENIZER_URLS = {
    [tokenizers.GPT2]: {
        encode: '/api/tokenizers/gpt2/encode',
        decode: '/api/tokenizers/gpt2/decode',
        count: '/api/tokenizers/gpt2/encode',
    },
    [tokenizers.OPENAI]: {
        encode: '/api/tokenizers/openai/encode',
        decode: '/api/tokenizers/openai/decode',
        count: '/api/tokenizers/openai/encode',
    },
    [tokenizers.LLAMA]: {
        encode: '/api/tokenizers/llama/encode',
        decode: '/api/tokenizers/llama/decode',
        count: '/api/tokenizers/llama/encode',
    },
    [tokenizers.NERD]: {
        encode: '/api/tokenizers/nerdstash/encode',
        decode: '/api/tokenizers/nerdstash/decode',
        count: '/api/tokenizers/nerdstash/encode',
    },
    [tokenizers.NERD2]: {
        encode: '/api/tokenizers/nerdstash_v2/encode',
        decode: '/api/tokenizers/nerdstash_v2/decode',
        count: '/api/tokenizers/nerdstash_v2/encode',
    },
    [tokenizers.API_KOBOLD]: {
        count: '/api/tokenizers/remote/kobold/count',
        encode: '/api/tokenizers/remote/kobold/count',
    },
    [tokenizers.MISTRAL]: {
        encode: '/api/tokenizers/mistral/encode',
        decode: '/api/tokenizers/mistral/decode',
        count: '/api/tokenizers/mistral/encode',
    },
    [tokenizers.YI]: {
        encode: '/api/tokenizers/yi/encode',
        decode: '/api/tokenizers/yi/decode',
        count: '/api/tokenizers/yi/encode',
    },
    [tokenizers.CLAUDE]: {
        encode: '/api/tokenizers/claude/encode',
        decode: '/api/tokenizers/claude/decode',
        count: '/api/tokenizers/claude/encode',
    },
    [tokenizers.LLAMA3]: {
        encode: '/api/tokenizers/llama3/encode',
        decode: '/api/tokenizers/llama3/decode',
        count: '/api/tokenizers/llama3/encode',
    },
    [tokenizers.GEMMA]: {
        encode: '/api/tokenizers/gemma/encode',
        decode: '/api/tokenizers/gemma/decode',
        count: '/api/tokenizers/gemma/encode',
    },
    [tokenizers.JAMBA]: {
        encode: '/api/tokenizers/jamba/encode',
        decode: '/api/tokenizers/jamba/decode',
        count: '/api/tokenizers/jamba/encode',
    },
    [tokenizers.QWEN2]: {
        encode: '/api/tokenizers/qwen2/encode',
        decode: '/api/tokenizers/qwen2/decode',
        count: '/api/tokenizers/qwen2/encode',
    },
    [tokenizers.COMMAND_R]: {
        encode: '/api/tokenizers/command-r/encode',
        decode: '/api/tokenizers/command-r/decode',
        count: '/api/tokenizers/command-r/encode',
    },
    [tokenizers.COMMAND_A]: {
        encode: '/api/tokenizers/command-a/encode',
        decode: '/api/tokenizers/command-a/decode',
        count: '/api/tokenizers/command-a/encode',
    },
    [tokenizers.NEMO]: {
        encode: '/api/tokenizers/nemo/encode',
        decode: '/api/tokenizers/nemo/decode',
        count: '/api/tokenizers/nemo/encode',
    },
    [tokenizers.DEEPSEEK]: {
        encode: '/api/tokenizers/deepseek/encode',
        decode: '/api/tokenizers/deepseek/decode',
        count: '/api/tokenizers/deepseek/encode',
    },
    [tokenizers.API_TEXTGENERATIONWEBUI]: {
        encode: '/api/tokenizers/remote/textgenerationwebui/encode',
        count: '/api/tokenizers/remote/textgenerationwebui/encode',
    },
};

const textEncoder = new TextEncoder();
const objectStore = localforage.createInstance({ name: 'SillyTavern_ChatCompletions' });

let tokenCache = {};

/**
 * Guesstimates the token count for a string.
 * @param {string} str String to tokenize.
 * @returns {number} Token count.
 */
export function guesstimate(str) {
    const byteLength = textEncoder.encode(str).length;
    return Math.ceil(byteLength / BYTES_PER_TOKEN);
}

async function loadTokenCache() {
    try {
        console.debug('Chat Completions: loading token cache');
        tokenCache = await objectStore.getItem('tokenCache') || {};
    } catch (e) {
        console.log('Chat Completions: unable to load token cache, using default value', e);
        tokenCache = {};
    }
}

export async function saveTokenCache() {
    try {
        console.debug('Chat Completions: saving token cache');
        await objectStore.setItem('tokenCache', tokenCache);
    } catch (e) {
        console.log('Chat Completions: unable to save token cache', e);
    }
}

const TOKEN_CACHE_FLUSH_DELAY_MS = 1000;
let tokenCacheFlushTimer = null;
let tokenCacheDirty = false;

/**
 * Coalesces token cache writes — every external save trigger only marks the
 * cache dirty; the actual IndexedDB put happens at most once per
 * TOKEN_CACHE_FLUSH_DELAY_MS. tokenCache is a display/budget cache; losing a
 * pending write at unload at worst forces re-tokenizing once on next load.
 */
export function saveTokenCacheDebounced() {
    tokenCacheDirty = true;
    if (tokenCacheFlushTimer) return;
    tokenCacheFlushTimer = setTimeout(() => {
        tokenCacheFlushTimer = null;
        if (!tokenCacheDirty) return;
        tokenCacheDirty = false;
        saveTokenCache().catch((e) => console.warn('saveTokenCacheDebounced: flush failed', e));
    }, TOKEN_CACHE_FLUSH_DELAY_MS);
}

export async function flushTokenCacheSave() {
    if (tokenCacheFlushTimer) {
        clearTimeout(tokenCacheFlushTimer);
        tokenCacheFlushTimer = null;
    }
    if (!tokenCacheDirty) return;
    tokenCacheDirty = false;
    await saveTokenCache();
}

async function resetTokenCache() {
    try {
        console.debug('Chat Completions: resetting token cache');
        Object.keys(tokenCache).forEach(key => delete tokenCache[key]);
        await objectStore.removeItem('tokenCache');
        toastr.success(t`Token cache cleared. Please reload the chat to re-tokenize it.`);
    } catch (e) {
        console.log('Chat Completions: unable to reset token cache', e);
    }
}

/**
 * @typedef {object} Tokenizer
 * @property {number} tokenizerId - The id of the tokenizer option
 * @property {string} tokenizerKey - Internal name/key of the tokenizer
 * @property {string} tokenizerName - Human-readable detailed name of the tokenizer (as displayed in the UI)
 */

/**
 * Gets all tokenizers available to the user.
 * @returns {Tokenizer[]} Tokenizer info.
 */
export function getAvailableTokenizers() {
    const tokenizerOptions = $('#tokenizer').find('option').toArray();
    return tokenizerOptions.map(tokenizerOption => ({
        tokenizerId: Number(tokenizerOption.value),
        tokenizerKey: Object.entries(tokenizers).find(([_, value]) => value === Number(tokenizerOption.value))[0].toLocaleLowerCase(),
        tokenizerName: tokenizerOption.text,
    }));
}

/**
 * Copies the legacy counting selector options into the encoding selector.
 * The legacy selector remains the source of truth for extension compatibility.
 */
export function initTokenizerSelects() {
    const encodingSelect = $(TOKENIZER_SELECTORS[tokenizer_settings.ENCODING]);
    const selected = encodingSelect.val();
    encodingSelect.empty().append($(TOKENIZER_SELECTORS[tokenizer_settings.COUNTING]).find('option').clone());
    if (selected !== null) {
        encodingSelect.val(selected);
    }
}

/**
 * Checks whether a tokenizer is available in the settings UI.
 * @param {number} tokenizerType Tokenizer type.
 * @returns {boolean} Whether the tokenizer can be selected.
 */
export function isSelectableTokenizer(tokenizerType) {
    return getAvailableTokenizers().some(tokenizer => tokenizer.tokenizerId === tokenizerType);
}

/**
 * Gets a tokenizer setting value.
 * @param {string} target Tokenizer setting target.
 * @returns {number} Selected tokenizer type.
 */
function getTokenizerSetting(target) {
    const tokenizerType = target === tokenizer_settings.ENCODING
        ? power_user.encoding_tokenizer
        : power_user.counting_tokenizer;
    return typeof tokenizerType === 'number' ? tokenizerType : tokenizers.BEST_MATCH;
}

/**
 * Gets the counting tokenizer setting.
 * @returns {number} Selected tokenizer type.
 */
export function getCountingTokenizerType() {
    return getTokenizerSetting(tokenizer_settings.COUNTING);
}

/**
 * Gets the encoding tokenizer setting.
 * @returns {number} Selected tokenizer type.
 */
export function getEncodingTokenizerType() {
    return getTokenizerSetting(tokenizer_settings.ENCODING);
}

/**
 * Selects tokenizer if not already selected.
 * @param {number} tokenizerId Tokenizer ID.
 * @param {object} [options] Selection options.
 * @param {string} [options.target] Setting to update.
 */
export function selectTokenizer(tokenizerId, { target = tokenizer_settings.BOTH } = {}) {
    const tokenizer = getAvailableTokenizers().find(tokenizer => tokenizer.tokenizerId === tokenizerId);
    if (!tokenizer) {
        console.warn('Failed to find tokenizer with id', tokenizerId);
        return;
    }
    if (!Object.values(tokenizer_settings).includes(target)) {
        console.warn('Failed to select tokenizer for unknown target', target);
        return;
    }

    const targets = target === tokenizer_settings.BOTH
        ? [tokenizer_settings.COUNTING, tokenizer_settings.ENCODING]
        : [target];
    for (const tokenizerTarget of targets) {
        if (tokenizerId !== getTokenizerSetting(tokenizerTarget)) {
            $(TOKENIZER_SELECTORS[tokenizerTarget]).val(tokenizerId).trigger('change');
        }
    }

    const targetName = target === tokenizer_settings.BOTH
        ? t`Tokenizer`
        : target === tokenizer_settings.COUNTING ? t`Counting Tokenizer` : t`Encoding Tokenizer`;
    toastr.info(`${targetName}: "${tokenizer.tokenizerName}" selected`);
}

/**
 * Gets the friendly name of the current tokenizer.
 * @param {string} forApi API to get the tokenizer for. Defaults to the main API.
 * @param {object} [options] Lookup options.
 * @param {string} [options.target] Setting to describe.
 * @returns {Tokenizer} Tokenizer info
 */
export function getFriendlyTokenizerName(forApi, { target = tokenizer_settings.COUNTING } = {}) {
    if (!forApi) {
        forApi = main_api;
    }

    const selectedTokenizerType = getTokenizerSetting(target);
    const tokenizerOption = getAvailableTokenizers().find(tokenizer => tokenizer.tokenizerId === selectedTokenizerType);
    let tokenizerId = selectedTokenizerType;
    let tokenizerName = tokenizerOption?.tokenizerName ?? '';

    if (tokenizerId === tokenizers.BEST_MATCH) {
        tokenizerId = getTokenizerBestMatch(forApi);

        switch (tokenizerId) {
            case tokenizers.API_KOBOLD:
                tokenizerName = 'API (KoboldAI Classic)';
                break;
            case tokenizers.API_TEXTGENERATIONWEBUI:
                tokenizerName = 'API (Text Completion)';
                break;
            default:
                tokenizerName = getAvailableTokenizers().find(tokenizer => tokenizer.tokenizerId === tokenizerId)?.tokenizerName ?? '';
                break;
        }
    }

    tokenizerName = forApi == 'openai' && selectedTokenizerType === tokenizers.BEST_MATCH
        ? getTokenizerModel()
        : tokenizerName;

    tokenizerId = forApi == 'openai' && selectedTokenizerType === tokenizers.BEST_MATCH
        ? tokenizers.OPENAI
        : tokenizerId;

    const tokenizerKey = Object.entries(tokenizers).find(([_, value]) => value === tokenizerId)?.[0]?.toLocaleLowerCase() ?? '';

    return { tokenizerName, tokenizerKey, tokenizerId };
}

/**
 * Gets the best tokenizer for the current API.
 * @param {string} forApi API to get the tokenizer for. Defaults to the main API.
 * @returns {number} Tokenizer type.
 */
export function getTokenizerBestMatch(forApi) {
    if (!forApi) {
        forApi = main_api;
    }

    if (forApi === 'novel') {
        if (nai_settings.model_novel.includes('clio')) {
            return tokenizers.NERD;
        }
        if (nai_settings.model_novel.includes('kayra')) {
            return tokenizers.NERD2;
        }
        if (nai_settings.model_novel.includes('erato')) {
            return tokenizers.LLAMA3;
        }
    }
    if (forApi === 'kobold' || forApi === 'textgenerationwebui' || forApi === 'koboldhorde') {
        // Try to use the API tokenizer if possible:
        // - API must be connected
        // - Kobold must pass a version check
        // - Tokenizer haven't reported an error previously
        const hasTokenizerError = sessionStorage.getItem(TOKENIZER_WARNING_KEY);
        const hasValidEndpoint = sessionStorage.getItem(TOKENIZER_SUPPORTED_KEY);
        const isConnected = online_status !== 'no_connection';
        const isTokenizerSupported = TEXTGEN_TOKENIZERS.includes(textgen_settings.type) && (textgen_settings.type !== textgen_types.OOBA || hasValidEndpoint);

        if (!hasTokenizerError && isConnected) {
            if (forApi === 'kobold' && kai_flags.can_use_tokenization) {
                return tokenizers.API_KOBOLD;
            }

            if (forApi === 'textgenerationwebui' && isTokenizerSupported) {
                return tokenizers.API_TEXTGENERATIONWEBUI;
            }
            if (forApi === 'textgenerationwebui' && textgen_settings.type === textgen_types.OPENROUTER) {
                return getCurrentOpenRouterModelTokenizer();
            }
            if (forApi === 'textgenerationwebui' && textgen_settings.type === textgen_types.DREAMGEN) {
                return getCurrentDreamGenModelTokenizer();
            }
        }

        if (forApi === 'textgenerationwebui') {
            const model = String(getTextGenModel() || online_status).toLowerCase();
            if (model.includes('llama3') || model.includes('llama-3')) {
                return tokenizers.LLAMA3;
            }
            if (model.includes('mistral') || model.includes('mixtral')) {
                return tokenizers.MISTRAL;
            }
            if (model.includes('gemma')) {
                return tokenizers.GEMMA;
            }
            if (model.includes('nemo') || model.includes('pixtral')) {
                return tokenizers.NEMO;
            }
            if (model.includes('deepseek')) {
                return tokenizers.DEEPSEEK;
            }
            if (model.includes('yi')) {
                return tokenizers.YI;
            }
            if (model.includes('jamba')) {
                return tokenizers.JAMBA;
            }
            if (model.includes('command-r')) {
                return tokenizers.COMMAND_R;
            }
            if (model.includes('command-a')) {
                return tokenizers.COMMAND_A;
            }
            if (model.includes('qwen2')) {
                return tokenizers.QWEN2;
            }
        }

        return tokenizers.LLAMA;
    }

    return tokenizers.NONE;
}

// Get the current remote tokenizer API based on the current text generation API.
function currentRemoteTokenizerAPI() {
    switch (main_api) {
        case 'kobold':
            return tokenizers.API_KOBOLD;
        case 'textgenerationwebui':
            return tokenizers.API_TEXTGENERATIONWEBUI;
        default:
            return tokenizers.NONE;
    }
}

/**
 * Resolves Best Match to a concrete tokenizer type.
 * @param {number} tokenizerType Selected tokenizer type.
 * @param {string} [forApi] API used for Best Match resolution.
 * @returns {number} Concrete tokenizer type.
 */
function resolveTokenizerType(tokenizerType, forApi = main_api) {
    return tokenizerType === tokenizers.BEST_MATCH ? getTokenizerBestMatch(forApi) : tokenizerType;
}

/**
 * Gets the model-specific cache suffix used by remote tokenizers.
 * @param {number} tokenizerType Tokenizer type.
 * @returns {string} Cache suffix.
 */
function getTokenizerModelHash(tokenizerType) {
    return tokenizerType === tokenizers.API_TEXTGENERATIONWEBUI
        ? getStringHash(getTextGenModel() || online_status).toString()
        : '';
}

/**
 * Calls the underlying tokenizer model to the token count for a string.
 * @param {number} type Tokenizer type.
 * @param {string} str String to tokenize.
 * @returns {number} Token count.
 */
function callTokenizer(type, str) {
    if (type === tokenizers.NONE) return guesstimate(str);
    if (power_user.fast_token_preview) return guesstimate(str);

    switch (type) {
        case tokenizers.API_CURRENT:
            return callTokenizer(currentRemoteTokenizerAPI(), str);
        case tokenizers.API_KOBOLD:
            return countTokensFromKoboldAPI(str);
        case tokenizers.API_TEXTGENERATIONWEBUI:
            return countTokensFromTextgenAPI(str);
        default: {
            const endpointUrl = TOKENIZER_URLS[type]?.count;
            if (!endpointUrl) {
                console.warn('Unknown tokenizer type', type);
                return apiFailureTokenCount(str);
            }
            return countTokensFromServer(endpointUrl, str);
        }
    }
}

/**
 * Calls the underlying tokenizer model to the token count for a string.
 * @param {number} type Tokenizer type.
 * @param {string} str String to tokenize.
 * @returns {Promise<number>} Token count.
 */
// Maps the local tokenizer enum to model names used by client-tokenizers/index.js.
// Covers all enum values whose tokenization is implemented client-side.
const TOKENIZER_TYPE_TO_CLIENT_MODEL = {
    [tokenizers.LLAMA3]: 'llama3',
    [tokenizers.CLAUDE]: 'claude',
    [tokenizers.QWEN2]: 'qwen2',
    [tokenizers.COMMAND_R]: 'command-r',
    [tokenizers.COMMAND_A]: 'command-a',
    [tokenizers.NEMO]: 'nemo',
    [tokenizers.DEEPSEEK]: 'deepseek',
    [tokenizers.LLAMA]: 'llama',
    [tokenizers.MISTRAL]: 'mistral',
    [tokenizers.YI]: 'yi',
    [tokenizers.GEMMA]: 'gemma',
    [tokenizers.JAMBA]: 'jamba',
    [tokenizers.NERD]: 'nerdstash',
    [tokenizers.NERD2]: 'nerdstash_v2',
};

// Raw-text local tokenizers whose server endpoints (/encode) return pure BPE token counts without chat framing.
const TOKENIZER_TYPE_TO_RAW_CLIENT_MODEL = {
    [tokenizers.OPENAI]: 'gpt-3.5-turbo',
    [tokenizers.GPT2]: 'gpt2',
};

function callTokenizerAsync(type, str) {
    return new Promise(resolve => {
        if (type === tokenizers.NONE) {
            return resolve(guesstimate(str));
        }

        if (power_user.fast_token_preview) {
            return resolve(guesstimate(str));
        }

        const rawClientModel = TOKENIZER_TYPE_TO_RAW_CLIENT_MODEL[type];
        if (rawClientModel && hasClientTokenizer(rawClientModel)) {
            clientCountText(rawClientModel, str).then(count => {
                if (typeof count === 'number' && Number.isFinite(count)) {
                    return resolve(count);
                }
                callServerTokenizer(type, str, resolve);
            });
            return;
        }

        const clientModel = TOKENIZER_TYPE_TO_CLIENT_MODEL[type];
        if (clientModel && hasClientTokenizer(clientModel)) {
            clientCountTokens(clientModel, { role: 'user', content: str }).then(count => {
                if (typeof count === 'number' && Number.isFinite(count)) {
                    return resolve(count);
                }
                // Adapter returned null — fall through to HTTP path
                callServerTokenizer(type, str, resolve);
            });
            return;
        }

        callServerTokenizer(type, str, resolve);
    });
}

function callServerTokenizer(type, str, resolve) {
    switch (type) {
        case tokenizers.API_CURRENT:
            return callTokenizerAsync(currentRemoteTokenizerAPI(), str).then(resolve);
        case tokenizers.API_KOBOLD:
            return countTokensFromKoboldAPI(str, resolve);
        case tokenizers.API_TEXTGENERATIONWEBUI:
            return countTokensFromTextgenAPI(str, resolve);
        default: {
            const endpointUrl = TOKENIZER_URLS[type]?.count;
            if (!endpointUrl) {
                console.warn('Unknown tokenizer type', type);
                return resolve(apiFailureTokenCount(str));
            }
            return countTokensFromServer(endpointUrl, str, resolve);
        }
    }
}

/**
 * Returns the fixed per-call wrapper overhead added by `getTokenCountAsync(str)`
 * for the active tokenizer/model (such as OpenAI chat message framing tokens),
 * or 0 when counting raw text directly.
 * @returns {Promise<number>} Framing token overhead per `getTokenCountAsync` call.
 */
export async function getTokenCountFramingOverheadAsync() {
    const selectedTokenizerType = getCountingTokenizerType();
    if (main_api === 'openai' && selectedTokenizerType === tokenizers.BEST_MATCH) {
        return countTokensOpenAIAsync({ content: '' }, true);
    }
    return 0;
}

/**
 * Gets the token count for a string using the current model tokenizer.
 * @param {string} str String to tokenize
 * @param {number | undefined} padding Optional padding tokens. Defaults to 0.
 * @returns {Promise<number>} Token count.
 */
export async function getTokenCountAsync(str, padding = undefined) {
    if (typeof str !== 'string' || !str?.length) {
        return 0;
    }

    const selectedTokenizerType = getCountingTokenizerType();
    let tokenizerType = selectedTokenizerType;

    if (main_api === 'openai') {
        if (selectedTokenizerType === tokenizers.BEST_MATCH && padding === power_user.token_padding) {
            // For main "shadow" prompt building
            tokenizerType = tokenizers.NONE;
        } else if (selectedTokenizerType === tokenizers.BEST_MATCH) {
            // For extensions and WI
            return counterWrapperOpenAIAsync(str);
        }
    }

    tokenizerType = resolveTokenizerType(tokenizerType);
    const modelHash = getTokenizerModelHash(tokenizerType);

    if (padding === undefined) {
        padding = 0;
    }

    const cacheObject = getTokenCacheObject();
    const hash = getStringHash(str);
    const cacheKey = `${tokenizerType}-${hash}${modelHash}+${padding}`;

    if (typeof cacheObject[cacheKey] === 'number') {
        return cacheObject[cacheKey];
    }

    const result = (await callTokenizerAsync(tokenizerType, str)) + padding;

    if (isNaN(result)) {
        console.warn('Token count calculation returned NaN');
        return 0;
    }

    cacheObject[cacheKey] = result;
    return result;
}

/**
 * Gets the token count for a string using the current model tokenizer.
 * @param {string} str String to tokenize
 * @param {number | undefined} padding Optional padding tokens. Defaults to 0.
 * @returns {number} Token count.
 * @deprecated Use getTokenCountAsync instead.
 */
export function getTokenCount(str, padding = undefined) {
    if (typeof str !== 'string' || !str?.length) {
        return 0;
    }

    const selectedTokenizerType = getCountingTokenizerType();
    let tokenizerType = selectedTokenizerType;

    if (main_api === 'openai') {
        if (selectedTokenizerType === tokenizers.BEST_MATCH && padding === power_user.token_padding) {
            // For main "shadow" prompt building
            tokenizerType = tokenizers.NONE;
        } else if (selectedTokenizerType === tokenizers.BEST_MATCH) {
            // For extensions and WI
            return counterWrapperOpenAI(str);
        }
    }

    tokenizerType = resolveTokenizerType(tokenizerType);
    const modelHash = getTokenizerModelHash(tokenizerType);

    if (padding === undefined) {
        padding = 0;
    }

    const cacheObject = getTokenCacheObject();
    const hash = getStringHash(str);
    const cacheKey = `${tokenizerType}-${hash}${modelHash}+${padding}`;

    if (typeof cacheObject[cacheKey] === 'number') {
        return cacheObject[cacheKey];
    }

    const result = callTokenizer(tokenizerType, str) + padding;

    if (isNaN(result)) {
        console.warn('Token count calculation returned NaN');
        return 0;
    }

    cacheObject[cacheKey] = result;
    return result;
}

/**
 * Gets the token count for a string using the OpenAI tokenizer.
 * @param {string} text Text to tokenize.
 * @returns {number} Token count.
 * @deprecated Use counterWrapperOpenAIAsync instead.
 */
function counterWrapperOpenAI(text) {
    const message = { content: text };
    return countTokensOpenAI(message, true);
}

/**
 * Gets the token count for a string using the OpenAI tokenizer.
 * @param {string} text Text to tokenize.
 * @returns {Promise<number>} Token count.
 */
function counterWrapperOpenAIAsync(text) {
    const message = { content: text };
    return countTokensOpenAIAsync(message, true);
}

/**
 * Gets the token counts for strings using the OpenAI tokenizer.
 * @param {string[]} texts Texts to tokenize.
 * @returns {Promise<number[]>} Token counts.
 */
async function counterWrapperOpenAIMultiAsync(texts) {
    const messages = texts.map(text => ({ content: text }));
    return countTokensOpenAIItemsAsync(messages, true);
}

/**
 * Gets the tokenizer model for an explicit tokenizer or the active Chat Completion model.
 * @param {object} [options] Lookup options.
 * @param {number} [options.tokenizerType] Explicit tokenizer type.
 * @returns {string|null} Tokenizer model, or null when the type cannot encode locally.
 */
export function getTokenizerModel({ tokenizerType = tokenizers.BEST_MATCH } = {}) {
    if (Object.hasOwn(TOKENIZER_MODELS, tokenizerType)) {
        return TOKENIZER_MODELS[tokenizerType];
    }
    if (![tokenizers.BEST_MATCH, tokenizers.OPENAI].includes(tokenizerType)) {
        return null;
    }

    // OpenAI models always provide their own tokenizer
    if (oai_settings.chat_completion_source == chat_completion_sources.OPENAI) {
        return oai_settings.openai_model || 'gpt-3.5-turbo';
    }

    const turboTokenizer = 'gpt-3.5-turbo';
    const gpt4Tokenizer = 'gpt-4';
    const gpt4oTokenizer = 'gpt-4o';
    const gpt2Tokenizer = 'gpt2';
    const claudeTokenizer = 'claude';
    const llamaTokenizer = 'llama';
    const llama3Tokenizer = 'llama3';
    const mistralTokenizer = 'mistral';
    const yiTokenizer = 'yi';
    const gemmaTokenizer = 'gemma';
    const jambaTokenizer = 'jamba';
    const qwen2Tokenizer = 'qwen2';
    const commandRTokenizer = 'command-r';
    const commandATokenizer = 'command-a';
    const nemoTokenizer = 'nemo';
    const deepseekTokenizer = 'deepseek';

    if (oai_settings.chat_completion_source == chat_completion_sources.AZURE_OPENAI) {
        return oai_settings.azure_openai_model || turboTokenizer;
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.DEEPSEEK) {
        return deepseekTokenizer;
    }

    // And for OpenRouter (if not a site model, then it's impossible to determine the tokenizer)
    if (main_api == 'openai' && oai_settings.chat_completion_source == chat_completion_sources.OPENROUTER && oai_settings.openrouter_model ||
        main_api == 'textgenerationwebui' && textgen_settings.type === textgen_types.OPENROUTER && textgen_settings.openrouter_model) {
        const model = main_api == 'openai'
            ? model_list.find(x => x.id === oai_settings.openrouter_model)
            : openRouterModels.find(x => x.id === textgen_settings.openrouter_model);

        if (model?.architecture?.tokenizer === 'Llama2') {
            return llamaTokenizer;
        } else if (model?.architecture?.tokenizer === 'Llama3') {
            return llama3Tokenizer;
        } else if (model?.architecture?.tokenizer === 'Mistral') {
            return mistralTokenizer;
        } else if (model?.architecture?.tokenizer === 'Yi') {
            return yiTokenizer;
        } else if (model?.architecture?.tokenizer === 'Gemini') {
            return gemmaTokenizer;
        } else if (model?.architecture?.tokenizer === 'Qwen') {
            return qwen2Tokenizer;
        } else if (model?.architecture?.tokenizer === 'Cohere') {
            if (model?.id && model?.id.includes('command-a')) {
                return commandATokenizer;
            }
            return commandRTokenizer;
        } else if (oai_settings.openrouter_model.includes('gpt-4o')) {
            return gpt4oTokenizer;
        } else if (oai_settings.openrouter_model.includes('gpt-4')) {
            return gpt4Tokenizer;
        } else if (oai_settings.openrouter_model.includes('gpt-3.5-turbo')) {
            return turboTokenizer;
        } else if (oai_settings.openrouter_model.includes('claude')) {
            return claudeTokenizer;
        } else if (oai_settings.openrouter_model.includes('GPT-NeoXT')) {
            return gpt2Tokenizer;
        } else if (oai_settings.openrouter_model.includes('jamba')) {
            return jambaTokenizer;
        } else if (oai_settings.openrouter_model.includes('deepseek')) {
            return deepseekTokenizer;
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.ELECTRONHUB && oai_settings.electronhub_model) {
        if (oai_settings.electronhub_model.includes('gpt-4o') || oai_settings.electronhub_model.includes('gpt-5') || oai_settings.electronhub_model.includes('gpt-6')) {
            return gpt4oTokenizer;
        } else if (oai_settings.electronhub_model.includes('gpt-4.1') || oai_settings.electronhub_model.includes('gpt-4.5')) {
            return gpt4oTokenizer;
        } else if (oai_settings.electronhub_model.includes('gpt-4')) {
            return gpt4Tokenizer;
        } else if (oai_settings.electronhub_model.includes('gpt-3.5-turbo')) {
            return turboTokenizer;
        } else if (oai_settings.electronhub_model.includes('claude')) {
            return claudeTokenizer;
        } else if (oai_settings.electronhub_model.includes('jamba')) {
            return jambaTokenizer;
        } else if (oai_settings.electronhub_model.includes('deepseek') || oai_settings.electronhub_model.includes('sonar-reasoning') || oai_settings.electronhub_model.includes('r1')) {
            return deepseekTokenizer;
        } else if (oai_settings.electronhub_model.includes('qwen')) {
            return qwen2Tokenizer;
        } else if (oai_settings.electronhub_model.includes('gemma')) {
            return gemmaTokenizer;
        } else if (oai_settings.electronhub_model.includes('mistral')) {
            return mistralTokenizer;
        } else if (oai_settings.electronhub_model.includes('yi')) {
            return yiTokenizer;
        } else if (oai_settings.electronhub_model.includes('llama3') || oai_settings.electronhub_model.includes('llama-3') || oai_settings.electronhub_model.startsWith('l3')) {
            return llama3Tokenizer;
        } else if (oai_settings.electronhub_model.includes('llama')) {
            return llamaTokenizer;
        } else if (oai_settings.electronhub_model.includes('command-a')) {
            return commandATokenizer;
        } else if (oai_settings.electronhub_model.includes('command-r')) {
            return commandRTokenizer;
        } else if (oai_settings.electronhub_model.includes('nemo')) {
            return nemoTokenizer;
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CHUTES && oai_settings.chutes_model) {
        const model = oai_settings.chutes_model.toLowerCase();

        if (model.includes('deepseek') || model.includes('mai-ds')) {
            return deepseekTokenizer;
        } else if (model.includes('qwen') || model.includes('qwq') || model.includes('tongyi') || model.includes('kimi')) {
            return qwen2Tokenizer;
        } else if (model.includes('llama') || model.includes('longcat') || model.includes('hermes')) {
            return llama3Tokenizer;
        } else if (model.includes('gemma')) {
            return gemmaTokenizer;
        } else if (model.includes('nemo')) {
            return nemoTokenizer;
        } else if (model.includes('mistral')) {
            return mistralTokenizer;
        } else if (model.includes('gpt-oss')) {
            return gpt4oTokenizer;
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.MINIMAX) {
        // MiniMax uses a proprietary tokenizer; fall back to a coarse OpenAI estimation.
        return 'gpt-3.5-turbo';
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.WORKERS_AI && oai_settings.workers_ai_model) {
        const model = oai_settings.workers_ai_model.toLowerCase();

        if (model.includes('deepseek')) {
            return deepseekTokenizer;
        } else if (model.includes('qwen') || model.includes('qwq') || model.includes('kimi')) {
            return qwen2Tokenizer;
        } else if (model.includes('llama-3') || model.includes('llama-4')) {
            return llama3Tokenizer;
        } else if (model.includes('llama')) {
            return llamaTokenizer;
        } else if (model.includes('gemma')) {
            return gemmaTokenizer;
        } else if (model.includes('mistral')) {
            return mistralTokenizer;
        } else if (model.includes('phi')) {
            return turboTokenizer;
        } else if (model.includes('gpt-oss')) {
            return gpt4oTokenizer;
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.COHERE) {
        if (oai_settings.cohere_model.includes('command-a')) {
            return commandATokenizer;
        }
        return commandRTokenizer;
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.MAKERSUITE) {
        return gemmaTokenizer;
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.VERTEXAI) {
        return gemmaTokenizer;
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.AI21) {
        return jambaTokenizer;
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CLAUDE) {
        return claudeTokenizer;
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.MISTRALAI) {
        if (oai_settings.mistralai_model.includes('nemo') || oai_settings.mistralai_model.includes('pixtral')) {
            return nemoTokenizer;
        }
        return mistralTokenizer;
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CUSTOM) {
        return oai_settings.custom_model || turboTokenizer;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.PERPLEXITY) {
        if (oai_settings.perplexity_model.includes('sonar-reasoning') || oai_settings.perplexity_model.includes('r1-1776')) {
            return deepseekTokenizer;
        }
        if (oai_settings.perplexity_model.includes('llama-3') || oai_settings.perplexity_model.includes('llama3')) {
            return llama3Tokenizer;
        }
        if (oai_settings.perplexity_model.includes('llama')) {
            return llamaTokenizer;
        }
        if (oai_settings.perplexity_model.includes('mistral') || oai_settings.perplexity_model.includes('mixtral')) {
            return mistralTokenizer;
        }
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.GROQ) {
        if (oai_settings.groq_model.includes('qwen')) {
            return qwen2Tokenizer;
        }
        if (oai_settings.groq_model.includes('llama-3') || oai_settings.groq_model.includes('llama3')) {
            return llama3Tokenizer;
        }
        if (oai_settings.groq_model.includes('mistral') || oai_settings.groq_model.includes('mixtral')) {
            return mistralTokenizer;
        }
        if (oai_settings.groq_model.includes('gemma')) {
            return gemmaTokenizer;
        }
    }

    // Default to Turbo 3.5
    return turboTokenizer;
}

/**
 * Resolves the tokenizer used for Chat Completion counts.
 * @returns {{model: string|null, tokenizerType: number}} Counting configuration.
 */
function getChatCompletionCountingConfig() {
    if (power_user.fast_token_preview) {
        return { model: null, tokenizerType: tokenizers.NONE };
    }

    const selectedTokenizerType = getCountingTokenizerType();
    const resolvedTokenizerType = resolveTokenizerType(selectedTokenizerType, 'openai');
    const tokenizerType = resolvedTokenizerType === tokenizers.API_CURRENT
        ? currentRemoteTokenizerAPI()
        : resolvedTokenizerType;
    const model = selectedTokenizerType === tokenizers.BEST_MATCH
        ? getTokenizerModel()
        : getTokenizerModel({ tokenizerType });
    return { model, tokenizerType };
}

/**
 * Converts a Chat Completion message into the plain-text shape used by local tokenizers.
 * @param {object} message Chat Completion message.
 * @returns {string} Flattened message text.
 */
function flattenTokenizerMessage(message) {
    return Object.values(message).join('\n\n');
}

/**
 * @param {any[] | Object} messages
 * @deprecated Use countTokensOpenAIAsync instead.
 */
export function countTokensOpenAI(messages, full = false) {
    const { model, tokenizerType } = getChatCompletionCountingConfig();
    const tokenizerEndpoint = model ? `/api/tokenizers/openai/count?model=${encodeURIComponent(model)}` : null;
    const cacheObject = getTokenCacheObject();

    if (!Array.isArray(messages)) {
        messages = [messages];
    }

    let token_count = 0;

    for (const message of messages) {
        if (model === 'claude') {
            full = true;
        }

        const hash = getStringHash(JSON.stringify(message));
        const cacheKey = `${model ?? `local-${tokenizerType}`}-${hash}`;
        const cachedCount = cacheObject[cacheKey];

        if (typeof cachedCount === 'number') {
            token_count += cachedCount;
        } else if (!tokenizerEndpoint) {
            const count = callTokenizer(tokenizerType, flattenTokenizerMessage(message));
            token_count += count;
            cacheObject[cacheKey] = count;
        } else {
            jQuery.ajax({
                async: false,
                type: 'POST', //
                url: tokenizerEndpoint,
                data: JSON.stringify([message]),
                dataType: 'json',
                contentType: 'application/json',
                success: function (data) {
                    token_count += Number(data.token_count);
                    cacheObject[cacheKey] = Number(data.token_count);
                },
            });
        }
    }

    if (model && !full) token_count -= 2;

    return token_count;
}

/**
 * Gets cached or fetched raw OpenAI token counts for one or more messages.
 * @param {object[]|object} messages
 * @param {string} model
 * @returns {Promise<{ rawCounts: number[], totalRawCount: number }>} Raw token counts.
 */
async function getOpenAITokenCountsRawAsync(messages, model) {
    const encodedModel = encodeURIComponent(model);
    const tokenizerEndpoint = `/api/tokenizers/openai/count?model=${encodedModel}`;
    const tokenizerBatchEndpoint = `/api/tokenizers/openai/count-batch?model=${encodedModel}`;
    const cacheObject = getTokenCacheObject();

    if (!Array.isArray(messages)) {
        messages = [messages];
    }

    const rawCounts = new Array(messages.length).fill(0);
    const uncachedMessages = [];
    const uncachedIndices = [];
    const uncachedCacheKeys = [];

    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        const hash = getStringHash(JSON.stringify(message));
        const cacheKey = `${model}-${hash}`;
        const cachedCount = cacheObject[cacheKey];

        if (typeof cachedCount === 'number') {
            rawCounts[i] = cachedCount;
        } else {
            uncachedMessages.push(message);
            uncachedIndices.push(i);
            uncachedCacheKeys.push(cacheKey);
        }
    }

    if (uncachedMessages.length > 0) {
        const fillFromCounts = (counts) => {
            for (let i = 0; i < uncachedMessages.length; i++) {
                const count = Number(counts[i]);
                rawCounts[uncachedIndices[i]] = count;
                cacheObject[uncachedCacheKeys[i]] = count;
            }
        };

        let handled = false;
        if (hasClientTokenizer(model)) {
            const counts = await clientCountTokensBatch(model, uncachedMessages);
            if (Array.isArray(counts) && counts.length === uncachedMessages.length
                && counts.every(c => typeof c === 'number' && Number.isFinite(c))) {
                fillFromCounts(counts);
                handled = true;
            }
        }

        if (!handled) {
            try {
                const batchData = await jQuery.ajax({
                    async: true,
                    type: 'POST',
                    url: tokenizerBatchEndpoint,
                    data: JSON.stringify(uncachedMessages),
                    dataType: 'json',
                    contentType: 'application/json',
                });

                if (!Array.isArray(batchData?.token_counts) || batchData.token_counts.length !== uncachedMessages.length) {
                    throw new Error('Token batch response is malformed.');
                }

                fillFromCounts(batchData.token_counts);
            } catch (error) {
                console.warn('Failed to batch count OpenAI tokens, falling back to per-message requests.', error);
                for (let i = 0; i < uncachedMessages.length; i++) {
                    const message = uncachedMessages[i];
                    const data = await jQuery.ajax({
                        async: true,
                        type: 'POST',
                        url: tokenizerEndpoint,
                        data: JSON.stringify([message]),
                        dataType: 'json',
                        contentType: 'application/json',
                    });

                    const count = Number(data.token_count);
                    rawCounts[uncachedIndices[i]] = count;
                    cacheObject[uncachedCacheKeys[i]] = count;
                }
            }
        }
    }

    return {
        rawCounts,
        totalRawCount: rawCounts.reduce((sum, count) => sum + Number(count || 0), 0),
    };
}

/**
 * Normalizes a raw OpenAI token count into the externally expected count.
 * @param {number} count Raw token count.
 * @param {boolean} full Whether to include the full wrapper tokens.
 * @returns {number} Normalized token count.
 */
function normalizeOpenAITokenCount(count, full) {
    return Number(count) - (full ? 1 : 3);
}

/**
 * Returns the per-item OpenAI token counts for messages.
 * @param {object[]|object} messages
 * @param {boolean} full
 * @returns {Promise<number[]>} Token counts for each message as if counted individually.
 */
export async function countTokensOpenAIItemsAsync(messages, full = false) {
    const { model, tokenizerType } = getChatCompletionCountingConfig();
    if (!model) {
        const messageList = Array.isArray(messages) ? messages : [messages];
        return Promise.all(messageList.map(message => callTokenizerAsync(tokenizerType, flattenTokenizerMessage(message))));
    }
    const effectiveFull = full || model === 'claude';
    const { rawCounts } = await getOpenAITokenCountsRawAsync(messages, model);

    return rawCounts.map(count => normalizeOpenAITokenCount(count, effectiveFull));
}

/**
 * Returns the token count for a message using the OpenAI tokenizer.
 * @param {object[]|object} messages
 * @param {boolean} full
 * @returns {Promise<number>} Token count.
 */
export async function countTokensOpenAIAsync(messages, full = false) {
    const { model, tokenizerType } = getChatCompletionCountingConfig();
    if (!model) {
        const messageList = Array.isArray(messages) ? messages : [messages];
        const counts = await Promise.all(messageList.map(message => callTokenizerAsync(tokenizerType, flattenTokenizerMessage(message))));
        return counts.reduce((sum, count) => sum + count, 0);
    }
    const effectiveFull = full || model === 'claude';
    const { totalRawCount } = await getOpenAITokenCountsRawAsync(messages, model);

    return totalRawCount - (effectiveFull ? 1 : 3);
}

/**
 * Gets the token counts for strings using the current model tokenizer.
 * @param {string[]} values Strings to tokenize.
 * @param {number | undefined} padding Optional padding tokens. Defaults to 0.
 * @returns {Promise<number[]>} Token counts.
 */
export async function getTokenCountsAsync(values, padding = undefined) {
    if (!Array.isArray(values) || values.length === 0) {
        return [];
    }

    const counts = new Array(values.length).fill(0);
    const validValues = [];
    const validIndices = [];

    for (let i = 0; i < values.length; i++) {
        const value = values[i];
        if (typeof value !== 'string' || !value.length) {
            continue;
        }

        validValues.push(value);
        validIndices.push(i);
    }

    if (validValues.length === 0) {
        return counts;
    }

    const validCounts = (main_api === 'openai' && padding !== power_user.token_padding)
        ? await counterWrapperOpenAIMultiAsync(validValues)
        : await Promise.all(validValues.map(value => getTokenCountAsync(value, padding)));

    for (let i = 0; i < validIndices.length; i++) {
        counts[validIndices[i]] = validCounts[i];
    }

    return counts;
}

/**
 * Gets the token cache object for the current chat.
 * @returns {Object} Token cache object for the current chat.
 */
function getTokenCacheObject() {
    let chatId = 'undefined';

    try {
        if (selected_group) {
            chatId = groups.find(x => x.id == selected_group)?.chat_id;
        } else if (this_chid !== undefined) {
            chatId = characters[this_chid].chat;
        }
    } catch {
        console.log('No character / group selected. Using default cache item');
    }

    if (typeof tokenCache[chatId] !== 'object') {
        tokenCache[chatId] = {};
    }

    return tokenCache[String(chatId)];
}

/**
 * Count tokens using the server API.
 * @param {string} endpoint API endpoint.
 * @param {string} str String to tokenize.
 * @param {function} [resolve] Promise resolve function.s
 * @returns {number} Token count.
 */
function countTokensFromServer(endpoint, str, resolve) {
    const isAsync = typeof resolve === 'function';
    let tokenCount = 0;

    jQuery.ajax({
        async: isAsync,
        type: 'POST',
        url: endpoint,
        data: JSON.stringify({ text: str }),
        dataType: 'json',
        contentType: 'application/json',
        success: function (data) {
            if (typeof data.count === 'number') {
                tokenCount = data.count;
            } else {
                tokenCount = apiFailureTokenCount(str);
            }

            isAsync && resolve(tokenCount);
        },
        error: function () {
            tokenCount = apiFailureTokenCount(str);
            isAsync && resolve(tokenCount);
        },
    });

    return tokenCount;
}

/**
 * Count tokens using the AI provider's API.
 * @param {string} str String to tokenize.
 * @param {function} [resolve] Promise resolve function.
 * @returns {number} Token count.
 */
function countTokensFromKoboldAPI(str, resolve) {
    const isAsync = typeof resolve === 'function';
    let tokenCount = 0;

    jQuery.ajax({
        async: isAsync,
        type: 'POST',
        url: TOKENIZER_URLS[tokenizers.API_KOBOLD].count,
        data: JSON.stringify({
            text: str,
            url: kai_settings.api_server,
        }),
        dataType: 'json',
        contentType: 'application/json',
        success: function (data) {
            if (typeof data.count === 'number') {
                tokenCount = data.count;
            } else {
                tokenCount = apiFailureTokenCount(str);
            }

            isAsync && resolve(tokenCount);
        },
        error: function () {
            tokenCount = apiFailureTokenCount(str);
            isAsync && resolve(tokenCount);
        },
    });

    return tokenCount;
}

function getTextgenAPITokenizationParams(str) {
    return {
        text: str,
        api_type: textgen_settings.type,
        url: getTextGenServer(),
        model: getTextGenModel(),
    };
}

/**
 * Count tokens using the AI provider's API.
 * @param {string} str String to tokenize.
 * @param {function} [resolve] Promise resolve function.
 * @returns {number} Token count.
 */
function countTokensFromTextgenAPI(str, resolve) {
    const isAsync = typeof resolve === 'function';
    let tokenCount = 0;

    jQuery.ajax({
        async: isAsync,
        type: 'POST',
        url: TOKENIZER_URLS[tokenizers.API_TEXTGENERATIONWEBUI].count,
        data: JSON.stringify(getTextgenAPITokenizationParams(str)),
        dataType: 'json',
        contentType: 'application/json',
        success: function (data) {
            if (typeof data.count === 'number') {
                tokenCount = data.count;
            } else {
                tokenCount = apiFailureTokenCount(str);
            }

            isAsync && resolve(tokenCount);
        },
        error: function () {
            tokenCount = apiFailureTokenCount(str);
            isAsync && resolve(tokenCount);
        },
    });

    return tokenCount;
}

function apiFailureTokenCount(str) {
    console.error('Error counting tokens');
    let shouldTryAgain = false;

    if (!sessionStorage.getItem(TOKENIZER_WARNING_KEY)) {
        const bestMatchBefore = getTokenizerBestMatch(main_api);
        sessionStorage.setItem(TOKENIZER_WARNING_KEY, String(true));
        const bestMatchAfter = getTokenizerBestMatch(main_api);
        if ([tokenizers.API_TEXTGENERATIONWEBUI, tokenizers.API_KOBOLD].includes(bestMatchBefore) && bestMatchBefore !== bestMatchAfter) {
            shouldTryAgain = true;
        }
    }

    // Only try again if we guarantee not to be looped by the same error
    if (shouldTryAgain && getCountingTokenizerType() === tokenizers.BEST_MATCH) {
        return getTokenCount(str);
    }

    return guesstimate(str);
}

/**
 * Calls the underlying tokenizer model to encode a string to tokens.
 * @param {string} endpoint API endpoint.
 * @param {string} str String to tokenize.
 * @param {function} [resolve] Promise resolve function.
 * @returns {number[]} Array of token ids.
 */
function getTextTokensFromServer(endpoint, str, resolve) {
    const isAsync = typeof resolve === 'function';
    let ids = [];
    jQuery.ajax({
        async: isAsync,
        type: 'POST',
        url: endpoint,
        data: JSON.stringify({ text: str }),
        dataType: 'json',
        contentType: 'application/json',
        success: function (data) {
            ids = data.ids;

            // Don't want to break reverse compatibility, so sprinkle in some of the JS magic
            if (Array.isArray(data.chunks)) {
                Object.defineProperty(ids, 'chunks', { value: data.chunks });
            }

            isAsync && resolve(ids);
        },
        error: function (jqXHR) {
            console.error('Failed to encode tokens via server API:', endpoint, jqXHR?.status);
            isAsync && resolve(ids);
        },
    });
    return ids;
}

/**
 * Calls the AI provider's tokenize API to encode a string to tokens.
 * @param {string} str String to tokenize.
 * @param {function} [resolve] Promise resolve function.
 * @returns {number[]} Array of token ids.
 */
function getTextTokensFromTextgenAPI(str, resolve) {
    const isAsync = typeof resolve === 'function';
    let ids = [];
    jQuery.ajax({
        async: isAsync,
        type: 'POST',
        url: TOKENIZER_URLS[tokenizers.API_TEXTGENERATIONWEBUI].encode,
        data: JSON.stringify(getTextgenAPITokenizationParams(str)),
        dataType: 'json',
        contentType: 'application/json',
        success: function (data) {
            ids = data.ids;
            isAsync && resolve(ids);
        },
        error: function (jqXHR) {
            console.error('Failed to encode tokens via textgen API:', jqXHR?.status);
            isAsync && resolve(ids);
        },
    });
    return ids;
}

/**
 * Calls the AI provider's tokenize API to encode a string to tokens.
 * @param {string} str String to tokenize.
 * @param {function} [resolve] Promise resolve function.
 * @returns {number[]} Array of token ids.
 */
function getTextTokensFromKoboldAPI(str, resolve) {
    const isAsync = typeof resolve === 'function';
    let ids = [];

    jQuery.ajax({
        async: isAsync,
        type: 'POST',
        url: TOKENIZER_URLS[tokenizers.API_KOBOLD].encode,
        data: JSON.stringify({
            text: str,
            url: kai_settings.api_server,
        }),
        dataType: 'json',
        contentType: 'application/json',
        success: function (data) {
            ids = data.ids;
            isAsync && resolve(ids);
        },
        error: function (jqXHR) {
            console.error('Failed to encode tokens via Kobold API:', jqXHR?.status);
            isAsync && resolve(ids);
        },
    });

    return ids;
}

/**
 * Calls the underlying tokenizer model to decode token ids to text.
 * @param {string} endpoint API endpoint.
 * @param {number[]} ids Array of token ids
 * @param {function} [resolve] Promise resolve function.
 * @returns {({ text: string, chunks?: string[] })} Decoded token text as a single string and individual chunks (if available).
 */
function decodeTextTokensFromServer(endpoint, ids, resolve) {
    const isAsync = typeof resolve === 'function';
    let text = '';
    let chunks = [];
    jQuery.ajax({
        async: isAsync,
        type: 'POST',
        url: endpoint,
        data: JSON.stringify({ ids: ids }),
        dataType: 'json',
        contentType: 'application/json',
        success: function (data) {
            text = data.text;
            chunks = data.chunks;
            isAsync && resolve({ text, chunks });
        },
        error: function (jqXHR) {
            console.error('Failed to decode tokens via server API:', endpoint, jqXHR?.status);
            isAsync && resolve({ text, chunks });
        },
    });
    return { text, chunks };
}

/**
 * Encodes a string to tokens using the server API.
 * @param {number} tokenizerType Tokenizer type.
 * @param {string} str String to tokenize.
 * @returns {number[]} Array of token ids.
 */
export function getTextTokens(tokenizerType, str) {
    switch (tokenizerType) {
        case tokenizers.API_CURRENT:
            return getTextTokens(currentRemoteTokenizerAPI(), str);
        case tokenizers.API_TEXTGENERATIONWEBUI:
            return getTextTokensFromTextgenAPI(str);
        case tokenizers.API_KOBOLD:
            return getTextTokensFromKoboldAPI(str);
        default: {
            const tokenizerEndpoints = TOKENIZER_URLS[tokenizerType];
            if (!tokenizerEndpoints) {
                apiFailureTokenCount(str);
                console.warn('Unknown tokenizer type', tokenizerType);
                return [];
            }
            let endpointUrl = tokenizerEndpoints.encode;
            if (!endpointUrl) {
                apiFailureTokenCount(str);
                console.warn('This tokenizer type does not support encoding', tokenizerType);
                return [];
            }
            if (tokenizerType === tokenizers.OPENAI) {
                endpointUrl += `?model=${getTokenizerModel()}`;
            }
            return getTextTokensFromServer(endpointUrl, str);
        }
    }
}

/**
 * Decodes token ids to text using the server API.
 * @param {number} tokenizerType Tokenizer type.
 * @param {number[]} ids Array of token ids
 * @returns {({ text: string, chunks?: string[] })} Decoded token text as a single string and individual chunks (if available).
 */
export function decodeTextTokens(tokenizerType, ids) {
    // Currently, neither remote API can decode, but this may change in the future. Put this guard here to be safe
    if (tokenizerType === tokenizers.API_CURRENT) {
        return decodeTextTokens(tokenizers.NONE, ids);
    }
    const tokenizerEndpoints = TOKENIZER_URLS[tokenizerType];
    if (!tokenizerEndpoints) {
        console.warn('Unknown tokenizer type', tokenizerType);
        return { text: '', chunks: [] };
    }
    let endpointUrl = tokenizerEndpoints.decode;
    if (!endpointUrl) {
        console.warn('This tokenizer type does not support decoding', tokenizerType);
        return { text: '', chunks: [] };
    }
    if (tokenizerType === tokenizers.OPENAI) {
        endpointUrl += `?model=${getTokenizerModel()}`;
    }
    return decodeTextTokensFromServer(endpointUrl, ids);
}

export async function initTokenizers() {
    initTokenizerSelects();

    TEXTGEN_TOKENIZERS.push(
        textgen_types.OOBA,
        textgen_types.TABBY,
        textgen_types.KOBOLDCPP,
        textgen_types.LLAMACPP,
        textgen_types.VLLM,
        textgen_types.APHRODITE,
    );
    eventSource.on(event_types.ONLINE_STATUS_CHANGED, async () => {
        // Clear tokenizer warning when (re)connecting to an LLM backend that supports tokenization
        if (main_api === 'textgenerationwebui' && TEXTGEN_TOKENIZERS.includes(textgen_settings.type)) {
            sessionStorage.removeItem(TOKENIZER_WARNING_KEY);
        }
    });
    // On chat switch, drop per-chat token sub-caches except the active one.
    // Without eviction tokenCache accumulates one sub-cache per chat opened
    // in the session — heap snapshots in long sessions showed 8k+ entries
    // pinned under a single stale chat name (~200 KB each). The IndexedDB
    // copy is refreshed by the next saveTokenCacheDebounced() flush, so
    // dropping in-memory state is sufficient.
    eventSource.on(event_types.CHAT_CHANGED, (newChatId) => {
        if (!tokenCache || typeof tokenCache !== 'object') return;
        const keepKey = newChatId != null ? String(newChatId) : null;
        for (const key of Object.keys(tokenCache)) {
            if (key !== keepKey) {
                delete tokenCache[key];
            }
        }
    });
    await loadTokenCache();
    registerDebugFunction('resetTokenCache', 'Reset token cache', 'Purges the calculated token counts. Use this if you want to force a full re-tokenization of all chats or suspect the token counts are wrong.', resetTokenCache);
}
