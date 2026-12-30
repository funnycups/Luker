// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    clampMaxRetries,
    clampRequestTimeout,
    clampRpmLimit,
    parseProfileBoolean,
    parseProfileStringList,
    resolveChatProfileKnobs,
    resolveProfileMode,
} from './profile-normalization.js';

/**
 * @typedef {object} ProfileDisplayRow
 * @property {string} key Source field key
 * @property {string} labelKey English i18n key for the row label
 * @property {string} value Display text (English fallback when valueKey is set)
 * @property {string} [valueKey] Optional i18n key for translating value
 * @property {boolean} [mono] Whether to render value in monospace
 * @property {boolean} [multiline] Whether to render value as a preformatted block
 */

/**
 * @typedef {object} ProfileDisplayViewModel
 * @property {ProfileDisplayRow[]} summary Primary connection summary rows
 * @property {ProfileDisplayRow[]} details Non-default additional settings rows
 */

const API_DISPLAY_META = Object.freeze({
    openai: { value: 'OpenAI' },
    oai: { value: 'OpenAI' },
    custom: { valueKey: 'Custom (OpenAI-compatible)', value: 'Custom (OpenAI-compatible)' },
    openai_responses: { valueKey: 'OpenAI Responses', value: 'OpenAI Responses' },
    claude: { value: 'Claude' },
    makersuite: { value: 'Google AI Studio' },
    google: { value: 'Google AI Studio' },
    vertexai: { value: 'Google Vertex AI' },
    openrouter: { value: 'OpenRouter' },
    deepseek: { value: 'DeepSeek' },
    xai: { value: 'xAI (Grok)' },
    zai: { value: 'Z.AI (GLM)' },
    mistralai: { value: 'MistralAI' },
    moonshot: { value: 'Moonshot AI' },
    siliconflow: { value: 'SiliconFlow' },
    minimax: { value: 'MiniMax' },
    groq: { value: 'Groq' },
    fireworks: { value: 'Fireworks AI' },
    chutes: { value: 'Chutes' },
    electronhub: { value: 'Electron Hub' },
    nanogpt: { value: 'NanoGPT' },
    cohere: { value: 'Cohere' },
    perplexity: { value: 'Perplexity' },
    pollinations: { value: 'Pollinations' },
    aimlapi: { value: 'AI/ML API' },
    ai21: { value: 'AI21' },
    azure_openai: { value: 'Azure OpenAI' },
    workers_ai: { value: 'Cloudflare Workers AI' },
    togetherai: { value: 'TogetherAI' },
    kobold: { valueKey: 'KoboldAI', value: 'KoboldAI Classic' },
    horde: { valueKey: 'AI Horde', value: 'AI Horde' },
    novel: { valueKey: 'NovelAI', value: 'NovelAI' },
    koboldcpp: { value: 'KoboldCpp' },
    kcpp: { value: 'KoboldCpp' },
    ooba: { value: 'Text Generation WebUI' },
    textgenerationwebui: { value: 'Text Generation WebUI' },
});

const PROMPT_POST_PROCESSING_META = Object.freeze({
    merge: { valueKey: 'prompt_post_processing_merge', value: 'Merge consecutive roles' },
    semi: { valueKey: 'prompt_post_processing_semi', value: 'Semi-strict (alternating roles)' },
    strict: { valueKey: 'prompt_post_processing_strict', value: 'Strict (user first, alternating roles)' },
    single: { valueKey: 'prompt_post_processing_single', value: 'Single user message (no tools)' },
});

const MIDDLEOUT_META = Object.freeze({
    auto: { valueKey: 'Auto', value: 'Auto' },
    on: { valueKey: 'Allow', value: 'Allow' },
    off: { valueKey: 'Forbid', value: 'Forbid' },
});

/**
 * Formats a JSON array or plain string list field for display.
 * Returns an empty string when unset or empty (including `"[]"`).
 * @param {unknown} raw
 * @returns {string}
 */
function formatListField(raw) {
    const parsed = parseProfileStringList(raw);
    if (parsed !== null) {
        return parsed.join(', ');
    }
    const text = String(raw ?? '').trim();
    if (!text || text === '[]') {
        return '';
    }
    return text;
}

/**
 * Normalizes a non-negative integer attempts count for auto-continue display.
 * @param {unknown} value
 * @returns {number}
 */
function parsePositiveAttempts(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return 0;
    }
    return Math.floor(numeric);
}

/**
 * Sanitizes a pre-formatted secret label so raw multi-line / JSON payloads are
 * never echoed into profile summaries.
 * @param {unknown} secretLabel
 * @param {unknown} fallbackId
 * @returns {string}
 */
function sanitizeSecretDisplay(secretLabel, fallbackId) {
    const label = String(secretLabel ?? '').trim();
    if (label) {
        // Strip parenthesized multi-line or JSON suffix if an external caller passed one.
        const parenIdx = label.indexOf(' (');
        if (parenIdx !== -1 && label.endsWith(')')) {
            const inner = label.slice(parenIdx + 2, -1).trim();
            if (inner.includes('\n') || inner.includes('\r') || inner.startsWith('{') || inner.startsWith('[')) {
                return label.slice(0, parenIdx).trim();
            }
        }
        return label;
    }
    return String(fallbackId ?? '').trim();
}

/**
 * Build a clean default profile name from its active connection metadata.
 * Omits trailing separators when optional parts (such as `preset` in cc mode)
 * are empty.
 * @param {Record<string, any>} profile
 * @returns {string}
 */
export function buildSuggestedProfileName(profile) {
    const source = profile && typeof profile === 'object' ? profile : {};
    const primary = [source.api, source.model]
        .map((part) => String(part ?? '').trim())
        .filter(Boolean)
        .join(' ');
    const preset = String(source.preset ?? '').trim();

    if (primary && preset) {
        return `${primary} - ${preset}`;
    }
    return primary || preset;
}

/**
 * Build structured, user-friendly display rows for a connection profile,
 * split into core connection `summary` rows and non-default `details` rows.
 * Only settings applicable to the profile's mode and provider that differ
 * from canonical defaults are included in `details`.
 *
 * @param {Record<string, any>} profile
 * @param {object} [options]
 * @param {'cc'|'tc'|'embed'|'rerank'} [options.mode]
 * @param {string} [options.chatSource] Canonical chat_completion_source for cc profiles
 * @param {string} [options.secretLabel] Resolved human-readable label for profile['secret-id']
 * @param {Record<string, any>} [options.connectApiMap]
 * @param {string} [options.mainApi]
 * @returns {ProfileDisplayViewModel}
 */
export function buildConnectionProfileViewModel(profile, options = {}) {
    const source = profile && typeof profile === 'object' ? profile : {};
    const mode = options.mode || resolveProfileMode(source, {
        connectApiMap: options.connectApiMap,
        mainApi: options.mainApi,
    });
    const apiAlias = String(source.api ?? '').trim().toLowerCase();
    const chatSource = String(options.chatSource || (mode === 'cc' ? apiAlias : '')).trim().toLowerCase();

    /** @type {ProfileDisplayRow[]} */
    const summary = [];
    /** @type {ProfileDisplayRow[]} */
    const details = [];

    const rawApi = String(source.api ?? '').trim();
    if (rawApi) {
        const meta = API_DISPLAY_META[apiAlias];
        summary.push({
            key: 'api',
            labelKey: 'API',
            value: meta?.value ?? rawApi,
            ...(meta?.valueKey ? { valueKey: meta.valueKey } : {}),
        });
    }

    if (chatSource === 'openai_responses' && Object.hasOwn(source, 'responses-auth')) {
        const value = source['responses-auth'] === 'chatgpt' ? 'ChatGPT plan' : 'API Key';
        summary.push({
            key: 'responses-auth',
            labelKey: 'Responses access',
            value,
            valueKey: value,
        });
    }

    const model = String(source.model ?? '').trim();
    if (model) {
        summary.push({
            key: 'model',
            labelKey: 'Model',
            value: model,
            mono: true,
        });
    }

    const baseUrl = String(source['base-url'] ?? '').trim();
    if (baseUrl) {
        summary.push({
            key: 'base-url',
            labelKey: 'Base URL',
            value: baseUrl,
            mono: true,
        });
    }

    const apiUrl = String(source['api-url'] ?? '').trim();
    if (apiUrl) {
        let labelKey = 'Server URL';
        let mono = true;
        if (chatSource === 'vertexai') {
            labelKey = 'Vertex AI Region';
            mono = false;
        } else if (chatSource === 'zai') {
            labelKey = 'Z.AI Endpoint';
            mono = false;
        }
        summary.push({
            key: 'api-url',
            labelKey,
            value: apiUrl,
            mono,
        });
    }

    const rawProxy = String(source.proxy ?? '').trim();
    const hasCustomProxy = Boolean(rawProxy) && rawProxy.toLowerCase() !== 'none';
    if (hasCustomProxy) {
        summary.push({
            key: 'proxy',
            labelKey: 'Proxy Preset',
            value: rawProxy,
        });
    }

    const proxyUrl = String(source['proxy-url'] ?? '').trim();
    if (proxyUrl && !baseUrl) {
        summary.push({
            key: 'proxy-url',
            labelKey: 'Proxy URL',
            value: proxyUrl,
            mono: true,
        });
    }

    const secretDisplay = sanitizeSecretDisplay(options.secretLabel, source['secret-id']);
    if (secretDisplay) {
        summary.push({
            key: 'secret-id',
            labelKey: 'Secret',
            value: secretDisplay,
        });
    }

    if (mode === 'tc') {
        const preset = String(source.preset ?? '').trim();
        if (preset) {
            summary.push({
                key: 'preset',
                labelKey: 'Settings Preset',
                value: preset,
            });
        }

        const reasoningTemplate = String(source['reasoning-template'] ?? '').trim();
        if (reasoningTemplate) {
            details.push({
                key: 'reasoning-template',
                labelKey: 'Reasoning Template',
                value: reasoningTemplate,
            });
        }

        const instructEnabled = parseProfileBoolean(source['instruct-state']) ?? Boolean(String(source.instruct ?? '').trim());
        const instruct = String(source.instruct ?? '').trim();
        if (instructEnabled && instruct) {
            details.push({
                key: 'instruct',
                labelKey: 'Instruct Template',
                value: instruct,
            });
        }

        const contextTemplate = String(source.context ?? '').trim();
        if (contextTemplate) {
            details.push({
                key: 'context',
                labelKey: 'Context Template',
                value: contextTemplate,
            });
        }

        const syspromptEnabled = parseProfileBoolean(source['sysprompt-state']) ?? Boolean(String(source.sysprompt ?? '').trim());
        const sysprompt = String(source.sysprompt ?? '').trim();
        if (syspromptEnabled && sysprompt) {
            details.push({
                key: 'sysprompt',
                labelKey: 'System Prompt',
                value: sysprompt,
            });
        }

        const tokenizer = String(source.tokenizer ?? '').trim();
        if (tokenizer) {
            details.push({
                key: 'tokenizer',
                labelKey: 'Tokenizer',
                value: tokenizer,
            });
        }

        const stopStrings = formatListField(source['stop-strings']);
        if (stopStrings) {
            details.push({
                key: 'stop-strings',
                labelKey: 'Custom Stopping Strings',
                value: stopStrings,
                mono: true,
            });
        }

        const startReplyWith = String(source['start-reply-with'] ?? '');
        if (startReplyWith.trim()) {
            details.push({
                key: 'start-reply-with',
                labelKey: 'Start Reply With',
                value: startReplyWith,
                multiline: startReplyWith.includes('\n'),
            });
        }

        return { summary, details };
    }

    if (mode !== 'cc') {
        return { summary, details };
    }

    const knobs = resolveChatProfileKnobs(source);

    const reasoningTemplate = String(source['reasoning-template'] ?? '').trim();
    if (reasoningTemplate) {
        details.push({
            key: 'reasoning-template',
            labelKey: 'Reasoning Template',
            value: reasoningTemplate,
        });
    }

    if (knobs.customPromptPostProcessing) {
        const meta = PROMPT_POST_PROCESSING_META[knobs.customPromptPostProcessing];
        details.push({
            key: 'prompt-post-processing',
            labelKey: 'Prompt Post-Processing',
            value: meta?.value ?? knobs.customPromptPostProcessing,
            ...(meta?.valueKey ? { valueKey: meta.valueKey } : {}),
        });
    }

    const customModels = formatListField(source['custom-models']);
    if (customModels) {
        details.push({
            key: 'custom-models',
            labelKey: 'Custom Models',
            value: customModels,
            mono: true,
        });
    }

    const stopStrings = formatListField(source['stop-strings']);
    if (stopStrings) {
        details.push({
            key: 'stop-strings',
            labelKey: 'Custom Stopping Strings',
            value: stopStrings,
            mono: true,
        });
    }

    const startReplyWith = String(source['start-reply-with'] ?? '');
    if (startReplyWith.trim()) {
        details.push({
            key: 'start-reply-with',
            labelKey: 'Start Reply With',
            value: startReplyWith,
            multiline: startReplyWith.includes('\n'),
        });
    }

    if (knobs.customIncludeBody.trim()) {
        details.push({
            key: 'custom-include-body',
            labelKey: 'Include Body Parameters',
            value: knobs.customIncludeBody.trim(),
            multiline: true,
        });
    }

    if (knobs.customExcludeBody.trim()) {
        details.push({
            key: 'custom-exclude-body',
            labelKey: 'Exclude Body Parameters',
            value: knobs.customExcludeBody.trim(),
            multiline: true,
        });
    }

    if (knobs.customIncludeHeaders.trim()) {
        details.push({
            key: 'custom-include-headers',
            labelKey: 'Include Request Headers',
            value: knobs.customIncludeHeaders.trim(),
            multiline: true,
        });
    }

    if (knobs.plainTextFunctionCalling) {
        details.push({
            key: 'function-calling-plain-text',
            labelKey: 'Plain-text Function Calling',
            valueKey: 'Enabled',
            value: 'Enabled',
        });
        if (knobs.plainTextFunctionCallingErrorRetry) {
            details.push({
                key: 'function-calling-plain-text-error-retry',
                labelKey: 'Retry malformed plain-text tool calls',
                valueKey: 'Enabled',
                value: 'Enabled',
            });
            details.push({
                key: 'function-calling-plain-text-error-retry-max-attempts',
                labelKey: 'Plain-text retry attempts',
                value: String(knobs.plainTextFunctionCallingErrorRetryMaxAttempts),
            });
        }
    }

    if (chatSource === 'claude' || chatSource === 'openrouter') {
        if (knobs.claudeEnableSystemPromptCache) {
            details.push({
                key: 'claude-enable-system-prompt-cache',
                labelKey: 'Claude system prompt cache',
                valueKey: 'Enabled',
                value: 'Enabled',
            });
        }
        if (knobs.claudeExtendedTtl) {
            details.push({
                key: 'claude-extended-ttl',
                labelKey: 'Claude 1h cache TTL',
                valueKey: 'Enabled',
                value: 'Enabled',
            });
        }
        if (knobs.claudeCachingAtDepth >= 0) {
            details.push({
                key: 'claude-caching-at-depth',
                labelKey: 'Claude cache history depth',
                value: String(knobs.claudeCachingAtDepth),
            });
        }
    }

    if (chatSource === 'openrouter') {
        if (knobs.geminiEnableSystemPromptCache) {
            details.push({
                key: 'gemini-enable-system-prompt-cache',
                labelKey: 'Gemini system prompt cache',
                valueKey: 'Enabled',
                value: 'Enabled',
            });
        }
        if (knobs.geminiEnableHistoryCache) {
            details.push({
                key: 'gemini-enable-history-cache',
                labelKey: 'Gemini history cache',
                valueKey: 'Enabled',
                value: 'Enabled',
            });
            details.push({
                key: 'gemini-cache-keep-recent-turns',
                labelKey: 'Gemini uncached recent turns',
                value: String(knobs.geminiCacheKeepRecentTurns),
            });
        }
        if (knobs.openrouterProviders.length > 0) {
            details.push({
                key: 'openrouter-providers',
                labelKey: 'Model Providers',
                value: knobs.openrouterProviders.join(', '),
            });
        }
        if (knobs.openrouterQuantizations.length > 0) {
            details.push({
                key: 'openrouter-quantizations',
                labelKey: 'Model Quantizations',
                value: knobs.openrouterQuantizations.join(', '),
            });
        }
        if (!knobs.openrouterAllowFallbacks) {
            details.push({
                key: 'openrouter-allow-fallbacks',
                labelKey: 'Allow fallback providers',
                valueKey: 'Disabled',
                value: 'Disabled',
            });
        }
        if (knobs.openrouterUseFallback) {
            details.push({
                key: 'openrouter-use-fallback',
                labelKey: 'Allow fallback models',
                valueKey: 'Enabled',
                value: 'Enabled',
            });
        }
        if (knobs.openrouterMiddleout !== 'on') {
            const meta = MIDDLEOUT_META[knobs.openrouterMiddleout];
            details.push({
                key: 'openrouter-middleout',
                labelKey: 'Middle-out Transform',
                value: meta?.value ?? knobs.openrouterMiddleout,
                ...(meta?.valueKey ? { valueKey: meta.valueKey } : {}),
            });
        }
    }

    const rpmLimit = clampRpmLimit(source['rpm-limit']);
    if (rpmLimit > 0) {
        details.push({
            key: 'rpm-limit',
            labelKey: 'Requests per minute',
            value: String(rpmLimit),
        });
    }

    const maxRetries = clampMaxRetries(source['max-request-retries']);
    if (maxRetries > 0) {
        details.push({
            key: 'max-request-retries',
            labelKey: 'Max request retries',
            value: String(maxRetries),
        });
        const whitelist = String(source['retry-status-whitelist'] ?? '').trim();
        if (whitelist) {
            details.push({
                key: 'retry-status-whitelist',
                labelKey: 'Retry status whitelist',
                value: whitelist,
                mono: true,
            });
        }
    }

    const requestTimeout = clampRequestTimeout(source['request-timeout']);
    if (requestTimeout > 0) {
        details.push({
            key: 'request-timeout',
            labelKey: 'Request timeout',
            value: `${requestTimeout}s`,
        });
    }

    const networkProxy = String(source['network-proxy'] ?? '').trim();
    if (networkProxy) {
        details.push({
            key: 'network-proxy',
            labelKey: 'Network Proxy',
            value: networkProxy,
            mono: true,
        });
    }

    const autoContinueEnabled = parseProfileBoolean(source['auto-continue-on-truncated']) === true;
    const autoContinueAttempts = parsePositiveAttempts(source['auto-continue-on-truncated-max-attempts']);
    if (autoContinueEnabled && autoContinueAttempts > 0) {
        details.push({
            key: 'auto-continue-on-truncated',
            labelKey: 'Auto-continue when the response is truncated',
            valueKey: 'Enabled',
            value: 'Enabled',
        });
        details.push({
            key: 'auto-continue-on-truncated-max-attempts',
            labelKey: 'Max auto-continue attempts',
            value: String(autoContinueAttempts),
        });
    }

    return { summary, details };
}
