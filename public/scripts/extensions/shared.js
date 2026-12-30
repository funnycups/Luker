import { CONNECT_API_MAP, createModelIcon, getRequestHeaders, substituteParams } from '../../script.js';
import { extension_settings, openThirdPartyExtensionMenu } from '../extensions.js';
import { t } from '../i18n.js';
import { applyChatGPTPlanRequestIsolation, isChatGPTPlanProfile } from '../lib/chatgpt-plan.js';
import { oai_settings, proxies, ZAI_ENDPOINT, POLLINATIONS_ENDPOINT, isCustomConnectionTransition } from '../openai.js';
import { SECRET_KEYS, secret_state } from '../secrets.js';
import { getCustomAuth, getProfileCustomConnection, resolveLegacyCustomConnection } from '../custom-providers.js';
import { getPresetManager } from '../preset-manager.js';
import { textgen_types, textgenerationwebui_settings } from '../textgen-settings.js';
import { getTokenCountAsync } from '../tokenizers.js';
import { createThumbnail, isValidUrl } from '../utils.js';
import { acquire as acquireRequestSlot } from './connection-manager/request-throttler.js';
import { withProfileRetry } from './connection-manager/profile-retry.js';
import { getProfileRequestTimeoutMs } from './connection-manager/request-timeout.js';
import { getProfileNetworkProxy } from './connection-manager/network-proxy.js';
import {
    resolveApiUrlSettingsOverrides,
    resolveChatSourceFromAlias,
    resolveProviderConnectionSettingsOverrides,
    supportsBaseUrlOverride,
} from '../lib/connection-field-registry.js';
import {
    isActiveConnectionProfileKeylessCustom,
    isKeylessCustomChatProfile,
    resolveActiveConnectionProfileSecretId,
} from '../lib/openai-prompt-override.js';
import {
    hasAdditionalParametersValue,
    resolveChatProfileKnobs,
    resolveLegacyProxyEntry,
    resolveProfileAdditionalParameters,
} from './connection-manager/profile-normalization.js';

const CAPTION_API_TO_CHAT_SOURCE = Object.freeze({
    openai: 'openai',
    anthropic: 'claude',
    claude: 'claude',
    google: 'makersuite',
    makersuite: 'makersuite',
    vertexai: 'vertexai',
    mistral: 'mistralai',
    mistralai: 'mistralai',
    xai: 'xai',
    zai: 'zai',
    moonshot: 'moonshot',
    custom: 'custom',
    openrouter: 'openrouter',
    groq: 'groq',
    cohere: 'cohere',
    aimlapi: 'aimlapi',
    nanogpt: 'nanogpt',
    electronhub: 'electronhub',
    chutes: 'chutes',
    pollinations: 'pollinations',
    workers_ai: 'workers_ai',
});

function resolveCaptionChatCompletionSource(api) {
    const normalized = String(api || '').trim().toLowerCase();
    if (!normalized) {
        return '';
    }
    return CAPTION_API_TO_CHAT_SOURCE[normalized]
        || resolveChatSourceFromAlias(normalized, { connectApiMap: CONNECT_API_MAP })
        || normalized;
}

/**
 * Resolve the Custom connection settings used for multimodal captioning.
 * While main chat runs on Custom the flat execution fields are authoritative; after
 * switching to another source those fields are cleared and the parked Manual
 * connection in custom_provider_state supplies the endpoint and request metadata.
 * @returns {Record<string, any>}
 */
function resolveCaptionCustomSettings() {
    const state = oai_settings.custom_provider_state;
    if (!state || state.active || oai_settings.chat_completion_source === 'custom') {
        return oai_settings;
    }
    if (state.version !== 1) {
        throw new Error('Unsupported Custom provider state version.');
    }
    const snapshot = resolveLegacyCustomConnection(oai_settings, { api: 'custom' });
    if (!snapshot) {
        return oai_settings;
    }
    return {
        ...oai_settings,
        ...snapshot.settings,
        chat_completion_source: 'custom',
        custom_provider_state: {
            version: 1,
            active: {
                provider: snapshot.provider,
                models: snapshot.models,
                auth: snapshot.auth,
                credential: snapshot.credential,
            },
            manual: null,
            drafts: {},
        },
    };
}

/**
 * Generates a caption for an image using a multimodal model.
 * @param {string} base64Img Base64 encoded image
 * @param {string} prompt Prompt to use for captioning
 * @returns {Promise<string>} Generated caption
 */
export async function getMultimodalCaption(base64Img, prompt) {
    const captionApi = extension_settings.caption.multimodal_api || 'openai';
    const captionChatSource = resolveCaptionChatCompletionSource(captionApi);
    const mainChatSource = resolveCaptionChatCompletionSource(oai_settings?.chat_completion_source);
    const isSameProviderAsMainChat = Boolean(captionChatSource && mainChatSource && captionChatSource === mainChatSource);

    const allowCustomEndpoint = supportsBaseUrlOverride(captionChatSource)
        && Boolean(extension_settings.caption.allow_reverse_proxy)
        && isSameProviderAsMainChat;
    const hasReverseProxy = Boolean(String(oai_settings.reverse_proxy || '').trim());
    const hasBaseUrl = Boolean(String(oai_settings.base_url || '').trim());
    if (allowCustomEndpoint && hasReverseProxy && !isValidUrl(oai_settings.reverse_proxy)) {
        throw new Error('Invalid reverse proxy URL configured.');
    }
    if (allowCustomEndpoint && !hasReverseProxy && hasBaseUrl && !isValidUrl(oai_settings.base_url)) {
        throw new Error('Invalid Base URL configured.');
    }
    const useReverseProxy = allowCustomEndpoint && hasReverseProxy;
    const useBaseUrl = allowCustomEndpoint && !hasReverseProxy && hasBaseUrl;
    const customSettings = captionApi === 'custom' ? resolveCaptionCustomSettings() : oai_settings;

    throwIfInvalidModel(useReverseProxy || useBaseUrl, customSettings);

    // OpenRouter has a payload limit of ~2MB. Google is 4MB, but we love democracy.
    // Ooba requires all images to be JPEGs. Koboldcpp just asked nicely.
    const isOllama = captionApi === 'ollama';
    const isLlamaCpp = captionApi === 'llamacpp';
    const isCustom = captionApi === 'custom';
    const isOoba = captionApi === 'ooba';
    const isKoboldCpp = captionApi === 'koboldcpp';
    const isVllm = captionApi === 'vllm';
    const base64Bytes = base64Img.length * 0.75;
    const compressionLimit = 2 * 1024 * 1024;
    const safeMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
    const mimeType = base64Img?.split(';')?.[0]?.split(':')?.[1] || 'image/jpeg';
    const isImage = mimeType.startsWith('image/');
    const thumbnailNeeded = ['google', 'openrouter', 'mistral', 'groq', 'vertexai'].includes(captionApi);
    if ((isImage && thumbnailNeeded && base64Bytes > compressionLimit) || isOoba || isKoboldCpp) {
        const maxSide = 2048;
        base64Img = await createThumbnail(base64Img, maxSide, maxSide);
    } else if (isImage && !safeMimeTypes.includes(mimeType)) {
        base64Img = await createThumbnail(base64Img, null, null);
    }
    if (isOllama && base64Img.startsWith('data:image/')) {
        base64Img = base64Img.split(',')[1];
    }

    const proxyUrl = useReverseProxy ? oai_settings.reverse_proxy : '';
    const proxyPassword = useReverseProxy ? oai_settings.proxy_password : '';
    const baseUrl = useBaseUrl ? oai_settings.base_url : '';
    const activeSecretId = isSameProviderAsMainChat && !useReverseProxy
        ? resolveActiveConnectionProfileSecretId({
            connectionManager: extension_settings?.connectionManager,
            chatCompletionSource: captionChatSource,
            resolveSourceFromAlias: resolveCaptionChatCompletionSource,
        })
        : '';
    const strictSecretId = Boolean(
        isSameProviderAsMainChat
        && (useBaseUrl || (isCustom && Boolean(String(customSettings.custom_url || '').trim())))
        && !useReverseProxy
        && !activeSecretId
        && isActiveConnectionProfileKeylessCustom({
            connectionManager: extension_settings?.connectionManager,
            chatCompletionSource: captionChatSource,
            resolveSourceFromAlias: resolveCaptionChatCompletionSource,
        }),
    );

    const requestBody = {
        image: base64Img,
        prompt: prompt,
        reverse_proxy: proxyUrl,
        proxy_password: proxyPassword,
        ...(baseUrl ? { base_url: baseUrl } : {}),
        ...(activeSecretId ? { secret_id: activeSecretId } : {}),
        ...(strictSecretId ? { strict_secret_id: true } : {}),
        api: captionApi,
        model: extension_settings.caption.multimodal_model || 'gpt-4-turbo',
    };

    // Add Vertex AI specific parameters if using Vertex AI
    if (extension_settings.caption.multimodal_api === 'vertexai') {
        requestBody.vertexai_auth_mode = oai_settings.vertexai_auth_mode;
        requestBody.vertexai_region = oai_settings.vertexai_region;
        requestBody.vertexai_express_project_id = oai_settings.vertexai_express_project_id;
    }

    if (isOllama) {
        if (extension_settings.caption.multimodal_model === 'ollama_current') {
            requestBody.model = textgenerationwebui_settings.ollama_model;
        }

        if (extension_settings.caption.multimodal_model === 'ollama_custom') {
            requestBody.model = extension_settings.caption.ollama_custom_model;
        }

        requestBody.server_url = extension_settings.caption.alt_endpoint_enabled
            ? extension_settings.caption.alt_endpoint_url
            : textgenerationwebui_settings.server_urls[textgen_types.OLLAMA];
    }

    if (isVllm) {
        if (extension_settings.caption.multimodal_model === 'vllm_current') {
            requestBody.model = textgenerationwebui_settings.vllm_model;
        }

        requestBody.server_url = extension_settings.caption.alt_endpoint_enabled
            ? extension_settings.caption.alt_endpoint_url
            : textgenerationwebui_settings.server_urls[textgen_types.VLLM];
    }

    if (isLlamaCpp) {
        if (extension_settings.caption.multimodal_model === 'llamacpp_current') {
            requestBody.model = textgenerationwebui_settings.llamacpp_model;
        }

        requestBody.server_url = extension_settings.caption.alt_endpoint_enabled
            ? extension_settings.caption.alt_endpoint_url
            : textgenerationwebui_settings.server_urls[textgen_types.LLAMACPP];
    }

    if (isOoba) {
        requestBody.server_url = extension_settings.caption.alt_endpoint_enabled
            ? extension_settings.caption.alt_endpoint_url
            : textgenerationwebui_settings.server_urls[textgen_types.OOBA];
    }

    if (isKoboldCpp) {
        requestBody.server_url = extension_settings.caption.alt_endpoint_enabled
            ? extension_settings.caption.alt_endpoint_url
            : textgenerationwebui_settings.server_urls[textgen_types.KOBOLDCPP];
    }

    if (isCustom) {
        if (isCustomConnectionTransition()) throw new Error('A connection profile is still being applied.');
        if (extension_settings.caption.multimodal_model === 'custom_current') {
            requestBody.model = customSettings.custom_model || '';
        }

        if (extension_settings.caption.multimodal_model === 'custom_custom') {
            requestBody.model = extension_settings.caption.custom_model || '';
        }

        requestBody.server_url = customSettings.custom_url;
        requestBody.custom_include_headers = substituteParams(customSettings.custom_include_headers);
        requestBody.custom_include_body = substituteParams(customSettings.custom_include_body);
        requestBody.custom_exclude_body = substituteParams(customSettings.custom_exclude_body);
        requestBody.custom_auth = getCustomAuth(customSettings);
    }

    if (extension_settings.caption.multimodal_api === 'zai') {
        requestBody.zai_endpoint = oai_settings.zai_endpoint || ZAI_ENDPOINT.COMMON;
    }

    if (extension_settings.caption.multimodal_api === 'pollinations') {
        requestBody.pollinations_endpoint = oai_settings.pollinations_endpoint || POLLINATIONS_ENDPOINT.AUTHENTICATED;
    }

    if (extension_settings.caption.multimodal_api === 'workers_ai') {
        requestBody.workers_ai_account_id = oai_settings.workers_ai_account_id;
    }

    function getEndpointUrl() {
        switch (extension_settings.caption.multimodal_api) {
            case 'google':
            case 'vertexai':
                return '/api/google/caption-image';
            case 'anthropic':
                return '/api/anthropic/caption-image';
            case 'ollama':
                return '/api/backends/text-completions/ollama/caption-image';
            default:
                return '/api/openai/caption-image';
        }
    }

    const apiResult = await fetch(getEndpointUrl(), {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(requestBody),
    });

    if (!apiResult.ok) {
        let detail = '';
        try {
            const raw = await apiResult.text();
            if (raw) {
                try {
                    const parsed = JSON.parse(raw);
                    detail = String(parsed?.error?.message || parsed?.error || parsed?.message || '').trim();
                } catch {
                    detail = raw.trim();
                }
            }
        } catch {
            // Unreadable error body falls back to generic message.
        }
        throw new Error(detail
            ? `Failed to caption image via Multimodal API: ${detail}`
            : 'Failed to caption image via Multimodal API.');
    }

    const { caption } = await apiResult.json();
    return String(caption).trim();
}

function throwIfInvalidModel(useReverseProxy, customSettings = oai_settings) {
    const altEndpointEnabled = extension_settings.caption.alt_endpoint_enabled;
    const altEndpointUrl = extension_settings.caption.alt_endpoint_url;
    const multimodalModel = extension_settings.caption.multimodal_model;
    const multimodalApi = extension_settings.caption.multimodal_api;

    if (altEndpointEnabled && ['llamacpp', 'ooba', 'koboldcpp', 'vllm', 'ollama'].includes(multimodalApi) && !altEndpointUrl) {
        throw new Error('Secondary endpoint URL is not set.');
    }

    if (multimodalApi === 'openai' && !secret_state[SECRET_KEYS.OPENAI] && !useReverseProxy) {
        throw new Error('OpenAI API key is not set.');
    }

    if (multimodalApi === 'openrouter' && !secret_state[SECRET_KEYS.OPENROUTER] && !useReverseProxy) {
        throw new Error('OpenRouter API key is not set.');
    }

    if (multimodalApi === 'anthropic' && !secret_state[SECRET_KEYS.CLAUDE] && !useReverseProxy) {
        throw new Error('Anthropic (Claude) API key is not set.');
    }

    if (multimodalApi === 'groq' && !secret_state[SECRET_KEYS.GROQ] && !useReverseProxy) {
        throw new Error('Groq API key is not set.');
    }

    if (multimodalApi === 'google' && !secret_state[SECRET_KEYS.MAKERSUITE] && !useReverseProxy) {
        throw new Error('Google AI Studio API key is not set.');
    }

    if (multimodalApi === 'vertexai' && !useReverseProxy) {
        // Check based on authentication mode
        const authMode = oai_settings.vertexai_auth_mode || 'express';

        if (authMode === 'express') {
            // Express mode requires API key
            if (!secret_state[SECRET_KEYS.VERTEXAI]) {
                throw new Error('Google Vertex AI API key is not set for Express mode.');
            }
        } else if (authMode === 'full') {
            // Full mode requires Service Account JSON and region settings
            if (!secret_state[SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT]) {
                throw new Error('Service Account JSON is required for Vertex AI Full mode. Please validate and save your Service Account JSON.');
            }
            if (!oai_settings.vertexai_region) {
                throw new Error('Region is required for Vertex AI Full mode.');
            }
        }
    }

    if (multimodalApi === 'mistral' && !secret_state[SECRET_KEYS.MISTRALAI] && !useReverseProxy) {
        throw new Error('Mistral AI API key is not set.');
    }

    if (multimodalApi === 'cohere' && !secret_state[SECRET_KEYS.COHERE] && !useReverseProxy) {
        throw new Error('Cohere API key is not set.');
    }

    if (multimodalApi === 'xai' && !secret_state[SECRET_KEYS.XAI] && !useReverseProxy) {
        throw new Error('xAI API key is not set.');
    }

    if (multimodalApi === 'ollama' && !textgenerationwebui_settings.server_urls[textgen_types.OLLAMA] && !altEndpointEnabled) {
        throw new Error('Ollama server URL is not set.');
    }

    if (multimodalApi === 'ollama' && multimodalModel === 'ollama_current' && !textgenerationwebui_settings.ollama_model) {
        throw new Error('Ollama model is not set.');
    }

    if (multimodalApi === 'ollama' && multimodalModel === 'ollama_custom' && !extension_settings.caption.ollama_custom_model) {
        throw new Error('Ollama custom model tag is not set.');
    }

    if (multimodalApi === 'llamacpp' && !textgenerationwebui_settings.server_urls[textgen_types.LLAMACPP] && !altEndpointEnabled) {
        throw new Error('LlamaCPP server URL is not set.');
    }

    if (multimodalApi === 'ooba' && !textgenerationwebui_settings.server_urls[textgen_types.OOBA] && !altEndpointEnabled) {
        throw new Error('Text Generation WebUI server URL is not set.');
    }

    if (multimodalApi === 'koboldcpp' && !textgenerationwebui_settings.server_urls[textgen_types.KOBOLDCPP] && !altEndpointEnabled) {
        throw new Error('KoboldCpp server URL is not set.');
    }

    if (multimodalApi === 'vllm' && !textgenerationwebui_settings.server_urls[textgen_types.VLLM] && !altEndpointEnabled) {
        throw new Error('vLLM server URL is not set.');
    }

    if (multimodalApi === 'vllm' && multimodalModel === 'vllm_current' && !textgenerationwebui_settings.vllm_model) {
        throw new Error('vLLM model is not set.');
    }

    if (multimodalApi === 'custom' && !customSettings.custom_url) {
        throw new Error('Custom API URL is not set.');
    }

    if (multimodalApi === 'custom' && multimodalModel === 'custom_custom' && !extension_settings.caption.custom_model) {
        throw new Error('Custom OpenAI-compatible Model ID is not set.');
    }

    if (multimodalApi === 'aimlapi' && !secret_state[SECRET_KEYS.AIMLAPI] && !useReverseProxy) {
        throw new Error('AI/ML API key is not set.');
    }

    if (multimodalApi === 'moonshot' && !secret_state[SECRET_KEYS.MOONSHOT] && !useReverseProxy) {
        throw new Error('Moonshot AI API key is not set.');
    }

    if (multimodalApi === 'nanogpt' && !secret_state[SECRET_KEYS.NANOGPT] && !useReverseProxy) {
        throw new Error('NanoGPT API key is not set.');
    }

    if (multimodalApi === 'electronhub' && !secret_state[SECRET_KEYS.ELECTRONHUB] && !useReverseProxy) {
        throw new Error('Electron Hub API key is not set.');
    }

    if (multimodalApi === 'chutes' && !secret_state[SECRET_KEYS.CHUTES] && !useReverseProxy) {
        throw new Error('Chutes API key is not set.');
    }

    if (multimodalApi === 'zai' && !secret_state[SECRET_KEYS.ZAI] && !useReverseProxy) {
        throw new Error('Z.AI API key is not set.');
    }

    if (multimodalApi === 'pollinations' && oai_settings.pollinations_endpoint !== POLLINATIONS_ENDPOINT.ANONYMOUS && !secret_state[SECRET_KEYS.POLLINATIONS] && !useReverseProxy) {
        throw new Error('Pollinations API key is not set.');
    }

    if (multimodalApi === 'workers_ai' && !useReverseProxy && (!secret_state[SECRET_KEYS.WORKERS_AI] || !oai_settings.workers_ai_account_id)) {
        throw new Error('Workers AI API key or account ID is not set.');
    }
}

/**
 * Check if the WebLLM extension is installed and supported.
 * @returns {boolean} Whether the extension is installed and supported
 */
export function isWebLlmSupported() {
    if (!('gpu' in navigator)) {
        const warningKey = 'webllm_browser_warning_shown';
        if (!sessionStorage.getItem(warningKey)) {
            toastr.error(t`Your browser does not support the WebGPU API. Please use a different browser.`, 'WebLLM', {
                preventDuplicates: true,
                timeOut: 0,
                extendedTimeOut: 0,
            });
            sessionStorage.setItem(warningKey, '1');
        }
        return false;
    }

    if (!('llm' in Luker)) {
        const warningKey = 'webllm_extension_warning_shown';
        if (!sessionStorage.getItem(warningKey)) {
            toastr.error(t`WebLLM extension is not installed. Click here to install it.`, 'WebLLM', {
                timeOut: 0,
                extendedTimeOut: 0,
                preventDuplicates: true,
                onclick: () => openThirdPartyExtensionMenu('https://github.com/SillyTavern/Extension-WebLLM'),
            });
            sessionStorage.setItem(warningKey, '1');
        }
        return false;
    }

    return true;
}

/**
 * Generates text in response to a chat prompt using WebLLM.
 * @param {any[]} messages Messages to use for generating
 * @param {object} params Additional parameters
 * @returns {Promise<string>} Generated response
 */
export async function generateWebLlmChatPrompt(messages, params = {}) {
    if (!isWebLlmSupported()) {
        throw new Error('WebLLM extension is not installed.');
    }

    console.debug('WebLLM chat completion request:', messages, params);
    const engine = Luker.llm;
    const response = await engine.generateChatPrompt(messages, params);
    console.debug('WebLLM chat completion response:', response);
    return response;
}

/**
 * Counts the number of tokens in the provided text using WebLLM's default model.
 * Fallbacks to the current model's tokenizer if WebLLM token count fails.
 * @param {string} text Text to count tokens in
 * @returns {Promise<number>} Number of tokens in the text
 */
export async function countWebLlmTokens(text) {
    if (!isWebLlmSupported()) {
        throw new Error('WebLLM extension is not installed.');
    }

    try {
        const engine = Luker.llm;
        const response = await engine.countTokens(text);
        return response;
    } catch (error) {
        // Fallback to using current model's tokenizer
        return await getTokenCountAsync(text);
    }
}

/**
 * Gets the size of the context in the WebLLM's default model.
 * @returns {Promise<number>} Size of the context in the WebLLM model
 */
export async function getWebLlmContextSize() {
    if (!isWebLlmSupported()) {
        throw new Error('WebLLM extension is not installed.');
    }

    const engine = Luker.llm;
    await engine.loadModel();
    const model = await engine.getCurrentModelInfo();
    return model?.context_size;
}

/**
 * Gets the additional parameters a Connection Profile saved, as a request field.
 * A profile saved before the feature existed has none; the request then uses the ones of its source.
 * @param {object} profile Connection profile
 * @returns {{additional_parameters?: object}} Field to spread into the request data
 */
function getProfileAdditionalParameters(profile, source = '') {
    const saved = profile?.['additional-parameters'];
    if (typeof saved === 'string' && saved.trim()) {
        let parsed;
        try {
            parsed = JSON.parse(saved);
        } catch (error) {
            throw new Error(
                `Invalid JSON in connection profile "${profile?.name || profile?.id || 'unknown'}" additional-parameters: ${error?.message || error}`,
                { cause: error },
            );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(
                `Invalid JSON in connection profile "${profile?.name || profile?.id || 'unknown'}" additional-parameters: expected a JSON object.`,
            );
        }
        if (hasAdditionalParametersValue(parsed)) {
            const substituted = Object.fromEntries(
                Object.entries(parsed).map(([k, v]) => [
                    k,
                    typeof v === 'string' && v ? substituteParams(v) : v,
                ]),
            );
            return { additional_parameters: substituted };
        }
    }

    const resolved = resolveProfileAdditionalParameters(profile, {
        strictJson: true,
        includeLegacyCustomFields: Boolean(source && source !== 'custom'),
    });
    if (!hasAdditionalParametersValue(resolved)) {
        return {};
    }
    return {
        additional_parameters: {
            include_body: resolved.include_body ? substituteParams(resolved.include_body) : '',
            exclude_body: resolved.exclude_body ? substituteParams(resolved.exclude_body) : '',
            include_headers: resolved.include_headers ? substituteParams(resolved.include_headers) : '',
        },
    };
}

const dropdownCleanupMap = new WeakMap();

/**
 * It uses the profiles to send a generate request to the API.
 */
export class ConnectionManagerRequestService {
    static defaultSendRequestParams = {
        stream: false,
        signal: null,
        extractData: true,
        includePreset: true,
        includeInstruct: true,
        instructSettings: {},
        presetName: '',
    };

    static getAllowedTypes() {
        return {
            openai: t`Chat Completion`,
            textgenerationwebui: t`Text Completion`,
        };
    }

    /**
     * @param {string} profileId
     * @param {string | (import('../custom-request.js').ChatCompletionMessage & {ignoreInstruct?: boolean})[]} prompt
     * @param {number} maxTokens
     * @param {Object} custom
     * @param {boolean?} [custom.stream=false]
     * @param {AbortSignal?} [custom.signal]
     * @param {boolean?} [custom.extractData=true]
     * @param {boolean?} [custom.includePreset=true]
     * @param {boolean?} [custom.includeInstruct=true]
     * @param {Partial<InstructSettings>?} [custom.instructSettings] Override instruct settings
     * @param {Record<string, any>} [overridePayload] - Override payload for the request
     * @returns {Promise<import('../custom-request.js').ExtractedData | (() => AsyncGenerator<import('../custom-request.js').StreamResponse>)>} If not streaming, returns extracted data; if streaming, returns a function that creates an AsyncGenerator
     */
    static async sendRequest(profileId, prompt, maxTokens, custom = this.defaultSendRequestParams, overridePayload = {}) {
        const { stream, signal, extractData, includePreset, includeInstruct, instructSettings, presetName: explicitPresetName } = {
            ...this.defaultSendRequestParams,
            ...custom,
        };

        const context = Luker.getContext();
        if (context.extensionSettings.disabledExtensions.includes('connection-manager')) {
            throw new Error('Connection Manager is not available');
        }

        const profile = this.getProfile(profileId);
        const selectedApiMap = this.validateProfile(profile);

        if (signal?.aborted) {
            throw (typeof DOMException === 'function'
                ? new DOMException('Aborted', 'AbortError')
                : Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }

        const requestTimeoutMs = getProfileRequestTimeoutMs(profile);
        const requestTimeoutFields = requestTimeoutMs > 0
            ? { luker_generation: { ...(overridePayload?.luker_generation || {}), request_timeout_ms: requestTimeoutMs } }
            : {};

        const rpmLimit = Number(profile['rpm-limit']) || 0;
        if (rpmLimit > 0) {
            await acquireRequestSlot(profileId, rpmLimit, { signal, label: profile.name || profileId });
        }

        const retryProfileName = String(profile.name || '').trim();
        const trimmedExplicitPreset = String(explicitPresetName || '').trim();

        try {
            switch (selectedApiMap.selected) {
                case 'openai': {
                    if (!selectedApiMap.source) {
                        throw new Error(`API type ${selectedApiMap.selected} does not support chat completions`);
                    }

                    const legacyProxy = resolveLegacyProxyEntry(profile, proxies);
                    const knobs = resolveChatProfileKnobs(profile);
                    const apiUrlFields = resolveApiUrlSettingsOverrides(selectedApiMap.source, profile['api-url']);
                    const providerFields = resolveProviderConnectionSettingsOverrides(profile, selectedApiMap.source);

                    const messages = Array.isArray(prompt) ? prompt : [{ role: 'user', content: prompt }];
                    const activePresetName = String(
                        oai_settings?.preset_settings_openai
                        || context.getPresetManager?.('openai')?.getSelectedPresetName?.()
                        || '',
                    ).trim();
                    const resolvedPresetName = includePreset
                        ? (trimmedExplicitPreset || activePresetName || undefined)
                        : undefined;

                    const applyPlainTextToolsEnvelope = (payload) => {
                        if (knobs.plainTextFunctionCalling
                            && Array.isArray(payload.tools)
                            && payload.tools.length > 0
                            && !payload.luker_plain_text_tools) {
                            const toolChoice = payload.tool_choice !== undefined
                                ? structuredClone(payload.tool_choice)
                                : 'auto';
                            const requiredFunctionName = String(
                                toolChoice?.function?.name
                                || toolChoice?.name
                                || '',
                            ).trim();
                            payload.luker_plain_text_tools = {
                                mode: 'prompt_xml',
                                tools: structuredClone(payload.tools),
                                toolChoice,
                                protocolStyle: 'json_schema',
                                requiredFunctionName,
                                retry: {
                                    enabled: knobs.plainTextFunctionCallingErrorRetry,
                                    maxAttempts: knobs.plainTextFunctionCallingErrorRetryMaxAttempts,
                                },
                            };
                            delete payload.tools;
                            delete payload.tool_choice;
                        }
                    };

                    let customConnection = getProfileCustomConnection(profile);
                    if (customConnection === null) {
                        if (!overridePayload.custom_connection) throw new Error('This profile excludes its Custom connection. Supply a complete custom_connection override.');
                        customConnection = overridePayload.custom_connection;
                    } else if (customConnection === undefined && selectedApiMap.source === 'custom') {
                        const preset = includePreset ? getPresetManager('openai')?.getCompletionPresetByName(resolvedPresetName || profile.preset) : {};
                        const customSecrets = Array.isArray(secret_state[SECRET_KEYS.CUSTOM]) ? secret_state[SECRET_KEYS.CUSTOM] : [];
                        const hasBoundProfileSecret = Boolean(String(profile['secret-id'] || '').trim());
                        customConnection = resolveLegacyCustomConnection(
                            oai_settings,
                            profile,
                            preset ?? {},
                            hasBoundProfileSecret ? (customSecrets.find(item => item.active)?.id ?? null) : null,
                        );
                    }
                    if (customConnection) {
                        const overrides = { ...overridePayload };
                        delete overrides.custom_connection;
                        const customPayload = {
                            stream,
                            messages,
                            max_tokens: maxTokens,
                            chat_completion_source: 'custom',
                            custom_url: customConnection?.settings?.custom_url,
                            base_url: String(profile['base-url'] || ''),
                            reverse_proxy: legacyProxy.url,
                            proxy_password: legacyProxy.password,
                            network_proxy: getProfileNetworkProxy(profile) || undefined,
                            ...getProfileAdditionalParameters(profile, 'custom'),
                            ...overrides,
                            ...requestTimeoutFields,
                        };
                        applyPlainTextToolsEnvelope(customPayload);
                        return await withProfileRetry(
                            () => context.ChatCompletionService.processRequest(
                                customPayload,
                                {
                                    presetName: resolvedPresetName,
                                    customConnection,
                                },
                                extractData,
                                signal,
                            ),
                            {
                                profileName: retryProfileName,
                                signal,
                                label: 'connection-manager-request',
                            },
                        );
                    }

                    const isPlanProfile = selectedApiMap.source === 'openai_responses' && isChatGPTPlanProfile(profile);
                    const strictChatSecretId = !legacyProxy.url && isKeylessCustomChatProfile(profile);
                    const requestPayload = {
                        stream,
                        messages,
                        max_tokens: maxTokens,
                        model: profile.model,
                        chat_completion_source: selectedApiMap.source,
                        ...getProfileAdditionalParameters(profile, selectedApiMap.source),
                        secret_id: profile['secret-id'],
                        ...(strictChatSecretId ? { strict_secret_id: true } : {}),
                        base_url: String(profile['base-url'] || ''),
                        ...apiUrlFields,
                        ...providerFields,
                        reverse_proxy: legacyProxy.url,
                        proxy_password: legacyProxy.password,
                        network_proxy: getProfileNetworkProxy(profile) || undefined,
                        custom_prompt_post_processing: knobs.customPromptPostProcessing,
                        claude_enable_system_prompt_cache: knobs.claudeEnableSystemPromptCache,
                        claude_extended_ttl: knobs.claudeExtendedTtl,
                        claude_caching_at_depth: knobs.claudeCachingAtDepth,
                        gemini_enable_system_prompt_cache: knobs.geminiEnableSystemPromptCache,
                        gemini_enable_history_cache: knobs.geminiEnableHistoryCache,
                        gemini_cache_keep_recent_turns: knobs.geminiCacheKeepRecentTurns,
                        provider: knobs.openrouterProviders,
                        quantizations: knobs.openrouterQuantizations,
                        allow_fallbacks: knobs.openrouterAllowFallbacks,
                        use_fallback: knobs.openrouterUseFallback,
                        middleout: knobs.openrouterMiddleout,
                        custom_include_body: knobs.customIncludeBody,
                        custom_exclude_body: knobs.customExcludeBody,
                        custom_include_headers: knobs.customIncludeHeaders,
                        ...overridePayload,
                        ...(isPlanProfile ? { model: profile.model, chat_completion_source: selectedApiMap.source, responses_auth: 'chatgpt' } : {}),
                        ...requestTimeoutFields,
                    };

                    if (isPlanProfile) {
                        applyChatGPTPlanRequestIsolation(requestPayload);
                    } else {
                        // Substitute macros on custom request parameters uniformly so both
                        // profile-level and caller override templates resolve consistently.
                        for (const field of ['custom_include_body', 'custom_exclude_body', 'custom_include_headers']) {
                            const rawVal = requestPayload[field];
                            requestPayload[field] = typeof rawVal === 'string' && rawVal
                                ? substituteParams(rawVal)
                                : String(rawVal ?? '');
                        }
                    }

                    // Translate profile plain-text function-calling knobs into the
                    // authoritative backend `luker_plain_text_tools` envelope (matching
                    // openai.js) and never emit obsolete `function_calling_plain_text*` fields.
                    applyPlainTextToolsEnvelope(requestPayload);

                    return await withProfileRetry(
                        () => context.ChatCompletionService.processRequest(
                            requestPayload,
                            { presetName: resolvedPresetName },
                            extractData,
                            signal,
                        ),
                        {
                            profileName: retryProfileName,
                            signal,
                            label: 'connection-manager-request',
                        },
                    );
                }
                case 'textgenerationwebui': {
                    if (!selectedApiMap.type) {
                        throw new Error(`API type ${selectedApiMap.selected} does not support text completions`);
                    }

                    const strictTcSecretId = !String(profile['secret-id'] || '').trim()
                        && Boolean(String(profile['api-url'] || '').trim());
                    const tcPayload = {
                        stream,
                        prompt,
                        max_tokens: maxTokens,
                        model: profile.model,
                        api_type: selectedApiMap.type,
                        api_server: profile['api-url'],
                        secret_id: profile['secret-id'],
                        ...(strictTcSecretId ? { strict_secret_id: true } : {}),
                        ...overridePayload,
                        ...requestTimeoutFields,
                    };
                    const tcOptions = {
                        instructName: includeInstruct ? profile.instruct : undefined,
                        presetName: includePreset ? (trimmedExplicitPreset || profile.preset || undefined) : undefined,
                        instructSettings: includeInstruct ? instructSettings : undefined,
                    };

                    return await withProfileRetry(
                        () => context.TextCompletionService.processRequest(tcPayload, tcOptions, extractData, signal),
                        {
                            profileName: retryProfileName,
                            signal,
                            label: 'connection-manager-request',
                        },
                    );
                }
                default: {
                    throw new Error(`Unknown API type ${selectedApiMap.selected}`);
                }
            }
        } catch (error) {
            if (error?.name === 'AbortError' || error?.code === 20) {
                throw error;
            }
            const detail = String(error?.message || '').trim();
            throw new Error(detail ? `API request failed: ${detail}` : 'API request failed', { cause: error });
        }
    }

    /**
    * If using text completion, return a formatted prompt string given an array of messages, a given profile ID, and optional instruct settings.
    * If using chat completion, simply return the given prompt as-is.
    * @param {ChatCompletionMessage[]} prompt An array of prompt messages.
    * @param {string} profileId ID of a given connection profile (from which to infer a completion preset).
    * @param {InstructSettings} instructSettings optional instruct settings
    */
    static constructPrompt(prompt, profileId, instructSettings = null) {
        const context = Luker.getContext();
        const profile = this.getProfile(profileId);
        const selectedApiMap = this.validateProfile(profile);
        const instructName = profile.instruct;

        switch (selectedApiMap.selected) {
            case 'openai': {
                if (!selectedApiMap.source) {
                    throw new Error(`API type ${selectedApiMap.selected} does not support chat completions`);
                }
                return prompt;
            }
            case 'textgenerationwebui': {
                if (!selectedApiMap.type) {
                    throw new Error(`API type ${selectedApiMap.selected} does not support text completions`);
                }
                return context.TextCompletionService.constructPrompt(prompt, instructName, instructSettings);
            }
            default: {
                throw new Error(`Unknown API type ${selectedApiMap.selected}`);
            }
        }
    }

    /**
     * Respects allowed types.
     * @returns {import('./connection-manager/index.js').ConnectionProfile[]}
     */
    static getSupportedProfiles() {
        const context = Luker.getContext();
        if (context.extensionSettings.disabledExtensions.includes('connection-manager')) {
            throw new Error('Connection Manager is not available');
        }

        const profiles = context.extensionSettings.connectionManager.profiles;
        return profiles.filter((p) => this.isProfileSupported(p));
    }

    /**
     * Return profile data given the profile ID
     * @param {string} profileId
     * @returns {import('./connection-manager/index.js').ConnectionProfile?} [profile]
     * @throws {Error}
     */
    static getProfile(profileId) {
        const profile = Luker.getContext().extensionSettings.connectionManager.profiles.find((p) => p.id === profileId);
        if (!profile) throw new Error(`Profile not found (ID: ${profileId})`);
        return profile;
    }

    /**
     * Creates a model icon Image element for the given profile (or the currently selected profile).
     * Returns null if the profile is not found, has no API, or Connection Manager is unavailable.
     * @param {string} [profileId] - Profile ID. If omitted, uses the currently selected profile.
     * @returns {HTMLImageElement | null}
     */
    static getProfileIcon(profileId) {
        if ((Luker.getContext()).extensionSettings.disabledExtensions.includes('connection-manager')) {
            return null;
        }

        const id = profileId ?? (Luker.getContext()).extensionSettings.connectionManager.selectedProfile;
        if (!id) return null;

        try {
            const profile = this.getProfile(id);
            if (!profile?.api) return null;
            return createModelIcon(profile.api, profile.model);
        } catch {
            return null;
        }
    }

    /**
     * @param {import('./connection-manager/index.js').ConnectionProfile?} [profile]
     * @returns {boolean}
     */
    static isProfileSupported(profile) {
        if (!profile || !profile.api) {
            return false;
        }

        const apiMap = CONNECT_API_MAP[profile.api];
        if (!apiMap || !Object.hasOwn(this.getAllowedTypes(), apiMap.selected)) {
            return false;
        }

        // Some providers not need model, like koboldcpp. But I don't want to check by provider.
        switch (apiMap.selected) {
            case 'openai':
                return !!apiMap.source;
            case 'textgenerationwebui':
                return !!apiMap.type;
        }

        return false;
    }

    /**
     * @param {import('./connection-manager/index.js').ConnectionProfile?} [profile]
     * @return {import('../slash-commands.js').ConnectAPIMap}
     * @throws {Error}
     */
    static validateProfile(profile) {
        if (!profile) {
            throw new Error('Could not find profile.');
        }
        if (!profile.api) {
            throw new Error('Select a connection profile that has an API');
        }

        const context = Luker.getContext();
        const selectedApiMap = context.CONNECT_API_MAP[profile.api];
        if (!selectedApiMap) {
            throw new Error(`Unknown API type ${profile.api}`);
        }
        if (!Object.hasOwn(this.getAllowedTypes(), selectedApiMap.selected)) {
            throw new Error(`API type ${selectedApiMap.selected} is not supported. Supported types: ${Object.values(this.getAllowedTypes()).join(', ')}`);
        }

        return selectedApiMap;
    }

    /**
     * Create profiles dropdown and updates select element accordingly. Use onChange, onCreate, unUpdate, onDelete callbacks for custom behaviour. e.g updating extension settings.
     * @param {string} selector
     * @param {string} initialSelectedProfileId
     * @param {(profile?: import('./connection-manager/index.js').ConnectionProfile) => Promise<void> | void} onChange - 3 cases. 1- When user selects new profile. 2- When user deletes selected profile. 3- When user updates selected profile.
     * @param {(profile: import('./connection-manager/index.js').ConnectionProfile) => Promise<void> | void} onCreate
     * @param {(oldProfile: import('./connection-manager/index.js').ConnectionProfile, newProfile: import('./connection-manager/index.js').ConnectionProfile) => Promise<void> | void} unUpdate
     * @param {(profile: import('./connection-manager/index.js').ConnectionProfile) => Promise<void> | void} onDelete
     */
    static handleDropdown(
        selector,
        initialSelectedProfileId,
        onChange = () => { },
        onCreate = () => { },
        unUpdate = () => { },
        onDelete = () => { },
    ) {
        const context = Luker.getContext();
        if (context.extensionSettings.disabledExtensions.includes('connection-manager')) {
            throw new Error('Connection Manager is not available');
        }

        /**
         * @type {JQuery<HTMLSelectElement>}
         */
        const dropdown = $(selector);

        if (!dropdown || !dropdown.length) {
            throw new Error(`Could not find dropdown with selector ${selector}`);
        }

        const selectEl = dropdown[0];
        if (selectEl && typeof selectEl === 'object') {
            dropdownCleanupMap.get(selectEl)?.();
        }

        dropdown.empty();

        // Create default option using document.createElement
        const defaultOption = document.createElement('option');
        defaultOption.value = '';
        defaultOption.textContent = 'Select a Connection Profile';
        defaultOption.dataset.i18n = 'Select a Connection Profile';
        dropdown.append(defaultOption);

        const profiles = context.extensionSettings.connectionManager.profiles;

        // Create optgroups using document.createElement
        const groups = {};
        for (const [apiType, groupLabel] of Object.entries(this.getAllowedTypes())) {
            const optgroup = document.createElement('optgroup');
            optgroup.label = groupLabel;
            groups[apiType] = optgroup;
        }

        const sortedProfilesByGroup = {};
        for (const apiType of Object.keys(this.getAllowedTypes())) {
            sortedProfilesByGroup[apiType] = [];
        }

        for (const profile of profiles) {
            if (this.isProfileSupported(profile)) {
                const apiMap = CONNECT_API_MAP[profile.api];
                if (sortedProfilesByGroup[apiMap.selected]) {
                    sortedProfilesByGroup[apiMap.selected].push(profile);
                }
            }
        }

        // Sort each group alphabetically and add to dropdown
        for (const [apiType, groupProfiles] of Object.entries(sortedProfilesByGroup)) {
            if (groupProfiles.length === 0) continue;

            groupProfiles.sort((a, b) => a.name.localeCompare(b.name));

            const group = groups[apiType];
            for (const profile of groupProfiles) {
                const option = document.createElement('option');
                option.value = profile.id;
                option.textContent = profile.name;
                group.appendChild(option);
            }
        }

        for (const group of Object.values(groups)) {
            if (group.children.length > 0) {
                dropdown.append(group);
            }
        }

        const selectedProfile = profiles.find((p) => p.id === initialSelectedProfileId);
        if (selectedProfile) {
            dropdown.val(selectedProfile.id);
        }

        const removeProfileOptions = (profileId) => {
            if (!selectEl?.querySelectorAll) return;
            for (const opt of Array.from(selectEl.querySelectorAll('option'))) {
                if (opt.value !== profileId || opt === defaultOption) continue;
                const parent = opt.parentElement;
                opt.remove();
                if (parent?.tagName === 'OPTGROUP' && parent.children.length === 0) {
                    parent.remove();
                }
            }
        };

        const appendOptionToGroup = (group, profile) => {
            if (!group) return;
            const option = document.createElement('option');
            option.value = profile.id;
            option.textContent = profile.name;
            group.appendChild(option);
            if (!group.parentElement) {
                dropdown.append(group);
            }
        };

        const handleCreated = async (profile) => {
            if (!this.isProfileSupported(profile)) {
                return;
            }
            const group = groups[CONNECT_API_MAP[profile.api].selected];
            appendOptionToGroup(group, profile);
            await onCreate(profile);
        };

        const notifySelectChanged = () => {
            if (typeof selectEl?.dispatchEvent === 'function' && typeof Event === 'function') {
                selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
                dropdown.trigger('change');
            }
        };

        const handleUpdated = async (oldProfile, newProfile) => {
            const currentSelected = dropdown.val();
            const isSelectedProfile = currentSelected === oldProfile.id;
            await unUpdate(oldProfile, newProfile);

            removeProfileOptions(oldProfile.id);

            if (!this.isProfileSupported(newProfile)) {
                if (isSelectedProfile) {
                    dropdown.val('');
                    notifySelectChanged();
                }
                return;
            }

            const group = groups[CONNECT_API_MAP[newProfile.api].selected];
            appendOptionToGroup(group, newProfile);

            if (isSelectedProfile) {
                dropdown.val(newProfile.id);
                notifySelectChanged();
            }
        };

        const handleDeleted = async (profile) => {
            const currentSelected = dropdown.val();
            const isSelectedProfile = currentSelected === profile.id;
            removeProfileOptions(profile.id);

            if (!this.isProfileSupported(profile)) {
                return;
            }

            if (isSelectedProfile) {
                dropdown.val('');
                notifySelectChanged();
            }

            await onDelete(profile);
        };

        const handleSelectChange = async () => {
            const profileId = dropdown.val();
            const profile = context.extensionSettings.connectionManager.profiles.find((p) => p.id === profileId);
            await onChange(profile);
        };

        context.eventSource.on(context.eventTypes.CONNECTION_PROFILE_CREATED, handleCreated);
        context.eventSource.on(context.eventTypes.CONNECTION_PROFILE_UPDATED, handleUpdated);
        context.eventSource.on(context.eventTypes.CONNECTION_PROFILE_DELETED, handleDeleted);

        if (selectEl?.addEventListener) {
            selectEl.addEventListener('change', handleSelectChange);
        } else {
            dropdown.on('change', handleSelectChange);
        }

        if (selectEl && typeof selectEl === 'object') {
            const detachEvent = (evt, fn) => {
                if (typeof context.eventSource?.removeListener === 'function') {
                    context.eventSource.removeListener(evt, fn);
                } else if (typeof context.eventSource?.off === 'function') {
                    context.eventSource.off(evt, fn);
                }
            };
            dropdownCleanupMap.set(selectEl, () => {
                detachEvent(context.eventTypes.CONNECTION_PROFILE_CREATED, handleCreated);
                detachEvent(context.eventTypes.CONNECTION_PROFILE_UPDATED, handleUpdated);
                detachEvent(context.eventTypes.CONNECTION_PROFILE_DELETED, handleDeleted);
                if (selectEl?.removeEventListener) {
                    selectEl.removeEventListener('change', handleSelectChange);
                } else if (typeof dropdown.off === 'function') {
                    dropdown.off('change', handleSelectChange);
                }
            });
        }
    }
}
