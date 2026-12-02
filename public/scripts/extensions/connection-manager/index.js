import { DOMPurify, Fuse } from '../../../lib.js';

import { activateSendButtons, CONNECT_API_MAP, deactivateSendButtons, event_types, eventSource, getRequestHeaders, main_api, online_status, saveSettingsDebounced } from '../../../script.js';
import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../extensions.js';
import { callGenericPopup, Popup, POPUP_RESULT, POPUP_TYPE } from '../../popup.js';
import { SlashCommand } from '../../slash-commands/SlashCommand.js';
import { SlashCommandAbortController } from '../../slash-commands/SlashCommandAbortController.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from '../../slash-commands/SlashCommandArgument.js';
import { commonEnumProviders, enumIcons } from '../../slash-commands/SlashCommandCommonEnumsProvider.js';
import { SlashCommandDebugController } from '../../slash-commands/SlashCommandDebugController.js';
import { enumTypes, SlashCommandEnumValue } from '../../slash-commands/SlashCommandEnumValue.js';
import { SlashCommandClosure } from '../../slash-commands/SlashCommandClosure.js';
import { SlashCommandParser } from '../../slash-commands/SlashCommandParser.js';
import { SlashCommandScope } from '../../slash-commands/SlashCommandScope.js';
import { collapseSpaces, getUniqueName, isFalseBoolean, isTrueBoolean, uuidv4, waitUntilCondition } from '../../utils.js';
import { t, translate } from '../../i18n.js';
import { getSecretLabelById, readSecretState, secret_state, SECRET_KEYS, writeSecret } from '../../secrets.js';
import { applyProxyProfileEntry, chat_completion_sources, getCurrentProxyProfileEntry, oai_settings, proxies, updateReverseProxyConflictWarning, whenChatCompletionModelListReady } from '../../openai.js';
import { initActionableSingleSelect } from '../../select2-actionable-single.js';
import { buildBulkDeleteConfirmBody } from '../../select2-multiselect.js';
import { showUndoToast } from '../../undo-toast.js';
import { performFuzzySearch } from '/scripts/power-user.js';
import { StreamingDisplay } from '/scripts/streaming-display.js';
import { ConnectionManagerRequestService } from '../shared.js';
import { formatReasoning } from '/scripts/reasoning.js';
import { clampMaxRetries, formatRetryStatusWhitelist, parseRetryStatusWhitelist } from './max-retries.js';
import { clampRequestTimeout } from './request-timeout.js';
import { normalizeNetworkProxyUrl } from './network-proxy.js';
import { clampAutoContinueMaxAttempts } from './auto-continue-truncated.js';
import { resolveChatSourceFromApiAlias, getChatCompletionConnectionProfiles } from './profile-resolver.js';
import { isBuiltinVirtualPreset } from '../../lib/builtin-virtual-presets.js';
import { compactProfile } from './embed-rerank-core.js';
import {
    createEmbeddingProfileStub,
    deleteEmbeddingProfile,
    createRerankProfileStub,
    deleteRerankProfile,
    getEmbeddingSourceDef,
    getRerankSourceDef,
    listEmbeddingProfiles,
    listRerankProfiles,
    mountInlineProfileEditor,
    renderProfileSelect,
    EMBEDDING_MODE_NAME,
    RERANK_MODE_NAME,
} from './embed-rerank.js';
import { createExternalFieldFocuser, mountBehaviorSummary } from '../../lens-shared/behavior-summary.js';
import {
    buildConnPlainTextFcSummary,
    buildConnReliabilitySummary,
    buildConnClaudeCacheSummary,
    buildConnGeminiCacheSummary,
} from './behavior-summary-models.js';

const MODULE_NAME = 'connection-manager';
const NONE = '<None>';
const EMPTY = '<Empty>';

const DEFAULT_SETTINGS = {
    profiles: [],
    selectedProfile: null,
    auxiliaryProfile: '',
    auxiliaryPreset: '',
};

/**
 * 惰性构建工作台快速新建 API 配置所支持的常见接口类型映射表（严格对齐原生 chat_completion_sources 与 SECRET_KEYS）。
 */
let _quickProviderSpecs = null;
function getQuickProviderSpecs() {
    if (!_quickProviderSpecs) {
        _quickProviderSpecs = Object.freeze({
            custom: Object.freeze({
                api: chat_completion_sources.CUSTOM,
                secretKey: SECRET_KEYS.CUSTOM,
                urlField: 'api-url',
                requireUrl: true,
            }),
            openai: Object.freeze({
                api: chat_completion_sources.OPENAI,
                secretKey: SECRET_KEYS.OPENAI,
                urlField: 'base-url',
                requireUrl: false,
            }),
            claude: Object.freeze({
                api: chat_completion_sources.CLAUDE,
                secretKey: SECRET_KEYS.CLAUDE,
                urlField: 'base-url',
                requireUrl: false,
            }),
            makersuite: Object.freeze({
                api: chat_completion_sources.MAKERSUITE,
                secretKey: SECRET_KEYS.MAKERSUITE,
                urlField: 'base-url',
                requireUrl: false,
            }),
            deepseek: Object.freeze({
                api: chat_completion_sources.DEEPSEEK,
                secretKey: SECRET_KEYS.DEEPSEEK,
                urlField: 'base-url',
                requireUrl: false,
            }),
            openrouter: Object.freeze({
                api: chat_completion_sources.OPENROUTER,
                secretKey: SECRET_KEYS.OPENROUTER,
                urlField: 'base-url',
                requireUrl: false,
            }),
        });
    }
    return _quickProviderSpecs;
}

const QUICK_PROVIDER_ALIASES = Object.freeze({
    google: 'makersuite',
    gemini: 'makersuite',
    anthropic: 'claude',
    oai: 'openai',
});

/**
 * 解析快速新建 CC API 的 provider 规格。
 * @param {unknown} provider
 */
function resolveQuickProviderSpec(provider) {
    const raw = String(provider ?? '').trim().toLowerCase();
    const canonical = QUICK_PROVIDER_ALIASES[raw] || raw;
    return getQuickProviderSpecs()[canonical] || null;
}

/**
 * 解析快速新建向量嵌入（embed）配置的 provider 规格（严格对齐 embed-rerank-core.js 真实 source schema）。
 * @param {unknown} provider
 */
function resolveQuickEmbedSpec(provider) {
    const raw = String(provider ?? '').trim().toLowerCase();
    if (!raw) return null;
    if (raw === 'custom') {
        // Luker 原生嵌入架构通过 source='openai' + api-url + proxy-password 承载 OpenAI 兼容中转站
        return {
            source: 'openai',
            probeSource: 'custom',
            requireUrl: true,
            secretKey: SECRET_KEYS.OPENAI,
            defaultUrl: '',
            defaultModel: '',
        };
    }
    const aliases = {
        makersuite: 'palm',
        google: 'palm',
        gemini: 'palm',
        mistralai: 'mistral',
        oai: 'openai',
    };
    const canonical = aliases[raw] || raw;
    const def = getEmbeddingSourceDef(canonical);
    if (!def) return null;
    return {
        source: def.id,
        probeSource: def.id,
        requireUrl: Boolean(def.needsUrl && !def.urlOptional),
        secretKey: def.secretKey || null,
        defaultUrl: '',
        defaultModel: String(def.defaultModel || ''),
    };
}

/**
 * 解析快速新建重排（rerank）配置的 provider 规格（严格对齐 embed-rerank-core.js 真实 source schema）。
 * @param {unknown} provider
 */
function resolveQuickRerankSpec(provider) {
    const raw = String(provider ?? '').trim().toLowerCase();
    if (!raw) return null;
    if (raw === 'siliconflow') {
        return {
            source: 'custom',
            probeSource: 'siliconflow',
            requireUrl: false,
            secretKey: null,
            defaultUrl: 'https://api.siliconflow.cn/v1',
            defaultModel: '',
        };
    }
    const aliases = {
        openai: 'custom',
        oai: 'custom',
    };
    const canonical = aliases[raw] || raw;
    const def = getRerankSourceDef(canonical);
    if (!def) return null;
    return {
        source: def.id,
        probeSource: def.id,
        requireUrl: Boolean(def.needsUrl && !def.urlOptional),
        secretKey: def.secretKey || null,
        defaultUrl: '',
        defaultModel: String(def.defaultModel || ''),
    };
}

/**
 * 校验 http/https 接口地址格式。
 * @param {string} value
 * @returns {boolean}
 */
function isValidHttpUrl(value) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

/**
 * 序列化对外暴露的连接配置摘要（覆盖 cc / embed / rerank，绝不暴露明文 API Key、proxy-password 或 secret-id）。
 * @param {ConnectionProfile | Record<string, any>} profile
 * @param {typeof DEFAULT_SETTINGS} [settings]
 */
function serializePublicProfile(profile, settings = extension_settings.connectionManager) {
    const selectedId = String(settings?.selectedProfile || '');
    const auxiliaryName = String(settings?.auxiliaryProfile || '').trim();
    const id = String(profile?.id || '');
    const name = String(profile?.name || '').trim();
    const mode = resolveProfileMode(profile);
    const api = String(profile?.api || profile?.source || '').trim();
    const source = String(profile?.source || profile?.api || '').trim();
    const apiUrl = String(profile?.['api-url'] || profile?.['base-url'] || '').trim();
    const model = String(profile?.model || '').trim();
    const hasSecret = Boolean(
        String(profile?.['secret-id'] || '').trim()
        || String(profile?.['proxy-password'] || '').trim(),
    );
    const isChatMode = mode === 'cc' || mode === 'tc';
    return {
        id,
        name,
        mode,
        api,
        source,
        apiUrl,
        model,
        hasSecret,
        isMain: isChatMode && Boolean(id) && id === selectedId,
        isAuxiliary: isChatMode && Boolean(name) && name === auxiliaryName,
    };
}

/**
 * 读取指定密钥槽位当前处于 active 状态的 secret id（用于非主聊天写入新密钥后防串 Key 恢复）。
 * @param {string} secretKey
 * @returns {string}
 */
function getActiveSecretIdForKey(secretKey) {
    const entries = secret_state?.[secretKey];
    if (!Array.isArray(entries)) {
        return '';
    }
    const active = entries.find((entry) => entry && entry.active && entry.id);
    return active ? String(active.id) : '';
}

/**
 * 静默将服务端指定密钥槽位的 active 指针恢复回原 secret id，
 * 直接调用 /api/secrets/rotate 并刷新 secret_state，避免触发 $('#main_api').trigger('change') 重连抖动。
 * @param {string} secretKey
 * @param {string} secretId
 * @returns {Promise<boolean>}
 */
async function restoreActiveSecretSilently(secretKey, secretId) {
    if (!secretKey || !secretId) {
        return false;
    }
    try {
        const response = await fetch('/api/secrets/rotate', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key: secretKey, id: secretId }),
        });
        if (!response.ok) {
            console.warn(`[connection-manager] Failed to restore active secret (${secretKey}): HTTP ${response.status}`);
            return false;
        }
        await readSecretState();
        await eventSource.emit(event_types.SECRET_ROTATED, secretKey);
        return true;
    } catch (error) {
        console.warn(`[connection-manager] Failed to restore active secret (${secretKey}):`, error);
        return false;
    }
}

/**
 * 通知工作台刷新视图（用于顶栏插头与工作台 API 设置双向实时同步）。
 */
function notifyWorkbench() {
    try {
        getContext()?.workbench?.notify?.();
    } catch {
        // 静默忽略未挂载工作台时的通知异常
    }
}

// Commands that can record an empty value into the profile
const ALLOW_EMPTY = [
    'start-reply-with',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
];

const CC_COMMANDS = [
    'api',
    // Keep duplicated API application for legacy command sequencing consistency.
    'api',
    'api-url',
    'custom-models',
    'model',
    'proxy',
    'base-url',
    'stop-strings',
    'start-reply-with',
    'reasoning-template',
    'prompt-post-processing',
    'function-calling-plain-text',
    'function-calling-plain-text-error-retry',
    'function-calling-plain-text-error-retry-max-attempts',
    'claude-enable-system-prompt-cache',
    'claude-extended-ttl',
    'claude-caching-at-depth',
    'gemini-enable-system-prompt-cache',
    'gemini-enable-history-cache',
    'gemini-cache-keep-recent-turns',
    'openrouter-providers',
    'openrouter-quantizations',
    'openrouter-allow-fallbacks',
    'openrouter-use-fallback',
    'openrouter-middleout',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
    'secret-id',
];

const TC_COMMANDS = [
    'api',
    'preset',
    'api-url',
    'model',
    'sysprompt',
    'sysprompt-state',
    'instruct',
    'context',
    'instruct-state',
    'tokenizer',
    'stop-strings',
    'start-reply-with',
    'reasoning-template',
    'secret-id',
];

// Pure-data fields stored on embedding-mode profiles. These are NOT slash commands —
// embedding profiles are not "applied" globally; consumers look them up by id and
// hand them to the EmbeddingService. The list is used by normalize / FANCY_NAMES.
const EMBED_COMMANDS = [
    'source',
    'model',
    'api-url',
    'proxy-password',
    'secret-id',
    // Per-provider knobs:
    'jina-late-chunking',
    'jina-dimensions',
    'jina-task',
    'ollama-keep',
    'siliconflow-endpoint',
    'workers-ai-account-id',
    'vertexai-region',
    'vertexai-auth-mode',
    'vertexai-express-project-id',
];

// Pure-data fields stored on rerank-mode profiles.
const RERANK_COMMANDS = [
    'source',
    'model',
    'api-url',
    'proxy-password',
    'secret-id',
];

const FANCY_NAMES = {
    'gemini-enable-history-cache': 'Cache stable Gemini history',
    'gemini-cache-keep-recent-turns': 'Uncached recent Gemini turns',
    'api': 'API',
    'api-url': 'Server URL',
    'preset': 'Settings Preset',
    'model': 'Model',
    'proxy': 'Proxy Preset',
    'proxy-password': 'API Key',
    'base-url': 'Base URL',
    'sysprompt-state': 'Use System Prompt',
    'sysprompt': 'System Prompt Name',
    'instruct-state': 'Instruct Mode',
    'instruct': 'Instruct Template',
    'context': 'Context Template',
    'tokenizer': 'Tokenizer',
    'stop-strings': 'Custom Stopping Strings',
    'start-reply-with': 'Start Reply With',
    'reasoning-template': 'Reasoning Template',
    'prompt-post-processing': 'Prompt Post-Processing',
    'custom-models': 'Custom Models',
    'function-calling-plain-text': 'Plain-text Function Calling',
    'function-calling-plain-text-error-retry': 'Retry malformed plain-text tool calls',
    'function-calling-plain-text-error-retry-max-attempts': 'Plain-text retry attempts',
    'custom-include-body': 'Include Body Parameters',
    'custom-exclude-body': 'Exclude Body Parameters',
    'custom-include-headers': 'Include Request Headers',
    'openrouter-providers': 'OpenRouter Providers',
    'openrouter-quantizations': 'OpenRouter Quantizations',
    'openrouter-allow-fallbacks': 'OpenRouter Allow Fallback Providers',
    'openrouter-use-fallback': 'OpenRouter Allow Fallback Models',
    'openrouter-middleout': 'OpenRouter Middle-out Transform',
    'secret-id': 'Secret',
    'source': 'Source',
    'jina-late-chunking': 'Jina Late Chunking',
    'jina-dimensions': 'Jina Dimensions',
    'jina-task': 'Jina Task',
    'ollama-keep': 'Ollama Keep Loaded',
    'siliconflow-endpoint': 'SiliconFlow Endpoint',
    'workers-ai-account-id': 'Cloudflare Account ID',
    'vertexai-region': 'Vertex AI Region',
    'vertexai-auth-mode': 'Vertex AI Auth Mode',
    'vertexai-express-project-id': 'Vertex AI Express Project',
    'rpm-limit': 'Requests per minute',
    'max-request-retries': 'Max request retries',
    'request-timeout': 'Request timeout',
    'retry-status-whitelist': 'Retry status whitelist',
    'network-proxy': 'Network Proxy',
    'auto-continue-on-truncated': 'Auto-continue on truncated',
    'auto-continue-on-truncated-max-attempts': 'Max auto-continue attempts',
};

/**
 * A wrapper for the connection manager spinner.
 */
class ConnectionManagerSpinner {
    /**
     * @type {AbortController[]}
     */
    static abortControllers = [];

    /** @type {HTMLElement} */
    spinnerElement;

    /** @type {AbortController} */
    abortController = new AbortController();

    constructor() {
        // @ts-ignore
        this.spinnerElement = document.getElementById('connection_profile_spinner');
        this.abortController = new AbortController();
    }

    start() {
        ConnectionManagerSpinner.abortControllers.push(this.abortController);
        this.spinnerElement.classList.remove('hidden');
    }

    stop() {
        this.spinnerElement.classList.add('hidden');
    }

    isAborted() {
        return this.abortController.signal.aborted;
    }

    static abort() {
        for (const controller of ConnectionManagerSpinner.abortControllers) {
            controller.abort();
        }
        ConnectionManagerSpinner.abortControllers = [];
    }
}

/**
 * Get named arguments for the command callback.
 * @param {object} [args] Additional named arguments
 * @param {string} [args.force] Whether to force setting the value
 * @returns {object} Named arguments
 */
function getNamedArguments(args = {}) {
    // None of the commands here use underscored args, but better safe than sorry
    return {
        _scope: new SlashCommandScope(),
        _abortController: new SlashCommandAbortController(),
        _debugController: new SlashCommandDebugController(),
        _parserFlags: {},
        _hasUnnamedArgument: false,
        quiet: 'true',
        ...args,
    };
}

/** @type {() => SlashCommandEnumValue[]} */
const profilesProvider = () => [
    new SlashCommandEnumValue(NONE),
    ...extension_settings.connectionManager.profiles
        .filter(p => {
            const mode = resolveProfileMode(p);
            return mode === 'cc' || mode === 'tc';
        })
        .map(p => new SlashCommandEnumValue(p.name, null, enumTypes.name, enumIcons.server)),
];

/**
 * @typedef {Object} ConnectionProfile
 * @property {string} id Unique identifier
 * @property {string} mode Mode of the connection profile
 * @property {string} [name] Name of the connection profile
 * @property {string} [api] API
 * @property {string} [preset] Settings Preset
 * @property {string} [model] Model
 * @property {string} [proxy] Proxy Preset
 * @property {string} ['proxy-url'] Reverse proxy URL snapshot
 * @property {string} ['proxy-password'] Reverse proxy password snapshot
 * @property {string} [instruct] Instruct Template
 * @property {string} [context] Context Template
 * @property {string} [instruct-state] Instruct Mode
 * @property {string} [tokenizer] Tokenizer
 * @property {string} [stop-strings] Custom Stopping Strings
 * @property {string} [start-reply-with] Start Reply With
 * @property {string} [reasoning-template] Reasoning Template
 * @property {string} [prompt-post-processing] Prompt Post-Processing
 * @property {string} [custom-models] Custom model IDs list (JSON-encoded array)
 * @property {string} [function-calling-plain-text] Plain-text Function Calling
 * @property {string} [function-calling-plain-text-error-retry] Retry malformed plain-text tool calls
 * @property {string} [function-calling-plain-text-error-retry-max-attempts] Plain-text retry attempts
 * @property {string} [custom-include-body] Include Body Parameters
 * @property {string} [custom-exclude-body] Exclude Body Parameters
 * @property {string} [custom-include-headers] Include Request Headers
 * @property {string} [sysprompt] System Prompt Name
 * @property {string} [sysprompt-state] Use System Prompt
 * @property {string} [api-url] Server URL
 * @property {string} [secret-id] Secret ID
 * @property {number} [rpm-limit] Requests-per-minute limit. 0/missing = no limit.
 * @property {number} [max-request-retries] Network-layer retry count (0-5). 0/missing = disabled.
 * @property {string} [retry-status-whitelist] Comma-separated HTTP status codes / ranges to retry (e.g. "429, 500-599"). Empty/missing = use built-in default set (429 + 5xx).
 * @property {boolean|string} [auto-continue-on-truncated] Auto-continue main chat when finish_reason=length. Missing/false = disabled.
 * @property {number} [auto-continue-on-truncated-max-attempts] Max successive auto-continue attempts (1-10). 0/missing = disabled.
 * @property {string[]} [exclude] Commands to exclude
 */

/**
 * Finds the best match for the search value among "active connection" profiles
 * (cc/tc only). Embed/rerank profiles are not exposed via name lookup since
 * they are not selected through this path.
 * @param {string} value Search value
 * @returns {ConnectionProfile|null} Best match or null
 */
function findProfileByName(value) {
    const candidates = extension_settings.connectionManager.profiles.filter(p => {
        const mode = resolveProfileMode(p);
        return mode === 'cc' || mode === 'tc';
    });

    // Try to find exact match
    const profile = candidates.find(p => p.name === value);

    if (profile) {
        return profile;
    }

    // Try to find fuzzy match
    const fuse = new Fuse(candidates, { keys: ['name'] });
    const results = fuse.search(value);

    if (results.length === 0) {
        return null;
    }

    const bestMatch = results[0];
    return bestMatch.item;
}

/**
 * Parses a profile boolean value.
 * @param {unknown} value
 * @returns {boolean|null}
 */
function parseProfileBoolean(value) {
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = String(value ?? '').trim().toLowerCase();
    if (!normalized) {
        return null;
    }
    if (['true', '1', 'yes', 'on'].includes(normalized)) {
        return true;
    }
    if (['false', '0', 'no', 'off'].includes(normalized)) {
        return false;
    }
    return null;
}

/**
 * Parses a profile integer value used for retry-attempts style knobs.
 * Returns null when input is non-numeric so callers can fall back to a
 * default. Floors to >=1 (0 disables the feature via a separate flag);
 * no upper bound (see `clampMaxRetries` for rationale).
 * @param {unknown} value
 * @returns {number|null}
 */
function parseProfileInteger(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return null;
    }
    return Math.max(1, Math.round(numeric));
}

/**
 * Parses a Claude `cachingAtDepth` value: integer >= 0 (enabled at that depth)
 * or -1 (disabled). Any non-numeric / non-integer input returns null so callers
 * can fall back to a default. Mirrors the clamp on the server side.
 * @param {unknown} value
 * @returns {number|null}
 */
function parseCachingAtDepth(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
        return null;
    }
    return numeric < 0 ? -1 : numeric;
}

function getCommandsForMode(mode) {
    switch (mode) {
        case 'cc': return CC_COMMANDS;
        case 'tc': return TC_COMMANDS;
        case 'embed': return EMBED_COMMANDS;
        case 'rerank': return RERANK_COMMANDS;
        default: return TC_COMMANDS;
    }
}

function resolveProfileMode(profile) {
    const explicitMode = String(profile?.mode || '').trim().toLowerCase();
    if (explicitMode === 'cc' || explicitMode === 'tc' || explicitMode === 'embed' || explicitMode === 'rerank') {
        return explicitMode;
    }

    const apiAlias = String(profile?.api || '').trim().toLowerCase();
    const selectedApi = String(CONNECT_API_MAP?.[apiAlias]?.selected || '').trim().toLowerCase();
    if (selectedApi === 'openai') {
        return 'cc';
    }
    if (selectedApi) {
        return 'tc';
    }

    return main_api === 'openai' ? 'cc' : 'tc';
}

function normalizeConnectionProfile(profile) {
    if (!profile || typeof profile !== 'object') {
        return false;
    }

    let mutated = false;
    const nextMode = resolveProfileMode(profile);
    if (profile.mode !== nextMode) {
        profile.mode = nextMode;
        mutated = true;
    }

    // Legacy cc profiles built before the per-profile custom-models rewire
    // have no 'custom-models' field. Without it, applyConnectionProfile's
    // "!argument → continue" gate would skip the field entirely, leaving
    // the buffer from a previous profile intact — which contradicts every
    // other profile field (base-url / openrouter-providers / …) that
    // always overrides on apply. Backfill to '[]' so legacy profiles read
    // as "this profile declares no custom models" and clear the buffer on
    // apply. Users rebuild inside each profile.
    if (nextMode === 'cc' && !Object.hasOwn(profile, 'custom-models')) {
        profile['custom-models'] = '[]';
        mutated = true;
    }

    if (profile['stop-strings'] === '') {
        delete profile['stop-strings'];
        mutated = true;
    }

    if (Object.hasOwn(profile, 'regex-preset')) {
        delete profile['regex-preset'];
        mutated = true;
    }

    const activeCommands = new Set(getCommandsForMode(nextMode));
    // Strip fields belonging to other modes. Use the union of all foreign-mode fields.
    const allModes = ['cc', 'tc', 'embed', 'rerank'];
    const foreignFields = new Set();
    for (const m of allModes) {
        if (m === nextMode) continue;
        for (const f of getCommandsForMode(m)) {
            if (!activeCommands.has(f)) foreignFields.add(f);
        }
    }

    for (const field of foreignFields) {
        if (Object.hasOwn(profile, field)) {
            delete profile[field];
            mutated = true;
        }
    }

    if (!Array.isArray(profile.exclude)) {
        if (profile.exclude !== undefined) {
            profile.exclude = [];
            mutated = true;
        }
        return mutated;
    }

    const nextExclude = profile.exclude.filter(command => activeCommands.has(command));
    if (nextExclude.length !== profile.exclude.length) {
        profile.exclude = nextExclude;
        mutated = true;
    }

    return mutated;
}

function getCommandsForProfile(profile) {
    return getCommandsForMode(resolveProfileMode(profile));
}

/**
 * Clamps the plain-text retry attempts value.
 * @param {unknown} value
 * @returns {number}
 */
function clampPlainTextRetryAttempts(value) {
    const parsed = parseProfileInteger(value);
    return parsed ?? 3;
}

/**
 * Clamps the RPM-limit value. Non-numeric / negative / NaN -> 0 (disabled).
 * @param {unknown} value
 * @returns {number}
 */
function clampRpmLimit(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
}

/**
 * Sets one command on the connection profile and ensures it is not excluded.
 * @param {ConnectionProfile} profile
 * @param {string} command
 * @param {string} value
 */
function setProfileCommandValue(profile, command, value) {
    profile[command] = value;
    if (!Array.isArray(profile.exclude)) {
        profile.exclude = [];
    }
    profile.exclude = profile.exclude.filter(entry => entry !== command);
}

/**
 * Reads the connection profile from the commands.
 * @param {string} mode Mode of the connection profile
 * @param {ConnectionProfile} profile Connection profile
 * @param {boolean} [cleanUp] Whether to clean up the profile
 */
async function readProfileFromCommands(mode, profile, cleanUp = false) {
    const commands = getCommandsForMode(mode);
    const opposingCommands = mode === 'cc' ? TC_COMMANDS : CC_COMMANDS;
    const excludeList = Array.isArray(profile.exclude) ? profile.exclude : [];
    for (const command of commands) {
        try {
            if (excludeList.includes(command)) {
                continue;
            }

            if (command === 'proxy') {
                const proxyEntry = getCurrentProxyProfileEntry({ persist: true });
                if (proxyEntry.name || proxyEntry.url || proxyEntry.password) {
                    profile.proxy = proxyEntry.name || '';
                    profile['proxy-url'] = proxyEntry.url;
                    profile['proxy-password'] = proxyEntry.password;
                } else {
                    profile.proxy = 'None';
                    delete profile['proxy-url'];
                    delete profile['proxy-password'];
                }
                continue;
            }

            if (command === 'base-url') {
                const value = String(oai_settings.base_url || '').trim();
                if (value) {
                    profile['base-url'] = value;
                } else {
                    delete profile['base-url'];
                }
                continue;
            }

            const allowEmpty = ALLOW_EMPTY.includes(command);
            const args = getNamedArguments();
            const result = await SlashCommandParser.commands[command].callback(args, '');
            if (result || (allowEmpty && result === '')) {
                profile[command] = result;
                continue;
            }
        } catch (error) {
            console.error(`Failed to execute command: ${command}`, error);
        }
    }

    if (cleanUp) {
        for (const command of commands) {
            if (command.endsWith('-state') && profile[command] === 'false') {
                delete profile[command.replace('-state', '')];
            }
        }
        for (const command of opposingCommands) {
            if (commands.includes(command)) {
                continue;
            }

            delete profile[command];
        }
    }
}

/**
 * Creates a new connection profile.
 * @param {string} [forceName] Name of the connection profile
 * @returns {Promise<ConnectionProfile>} Created connection profile
 */
async function createConnectionProfile(forceName = null) {
    const mode = main_api === 'openai' ? 'cc' : 'tc';
    const id = uuidv4();
    /** @type {ConnectionProfile} */
    const profile = {
        id,
        mode,
        exclude: [],
    };

    await readProfileFromCommands(mode, profile);

    const profileForDisplay = makeFancyProfile(profile);
    const template = $(await renderExtensionTemplateAsync(MODULE_NAME, 'profile', { profile: profileForDisplay }));
    template.find('input[name="exclude"]').on('input', function () {
        const fancyName = String($(this).val());
        const keyName = Object.entries(FANCY_NAMES).find(x => x[1] === fancyName)?.[0];
        if (!keyName) {
            console.warn('Key not found for fancy name:', fancyName);
            return;
        }

        if (!Array.isArray(profile.exclude)) {
            profile.exclude = [];
        }

        const excludeState = !$(this).prop('checked');
        if (excludeState) {
            profile.exclude.push(keyName);
        } else {
            const index = profile.exclude.indexOf(keyName);
            index !== -1 && profile.exclude.splice(index, 1);
        }
    });
    const isNameTaken = (n) => extension_settings.connectionManager.profiles.some(p => p.name === n);
    const suggestedName = getUniqueName(collapseSpaces(`${profile.api ?? ''} ${profile.model ?? ''} - ${profile.preset ?? ''}`), isNameTaken);
    let name = forceName ?? await callGenericPopup(template, POPUP_TYPE.INPUT, suggestedName);
    // If it's cancelled, it will be false
    if (!name) {
        return null;
    }
    name = DOMPurify.sanitize(String(name));
    if (!name) {
        toastr.error('Name cannot be empty.');
        return null;
    }

    if (isNameTaken(name) || name === NONE) {
        toastr.error('A profile with the same name already exists.');
        return null;
    }

    if (Array.isArray(profile.exclude)) {
        for (const command of profile.exclude) {
            delete profile[command];
        }
    }

    profile.name = String(name);
    return profile;
}

/**
 * Deletes the selected connection profile.
 * @returns {Promise<void>}
 */
async function deleteConnectionProfile(profileId = extension_settings.connectionManager.selectedProfile) {
    const selectedProfile = String(profileId || '');
    if (!selectedProfile) {
        return false;
    }

    const index = extension_settings.connectionManager.profiles.findIndex(p => p.id === selectedProfile);
    if (index === -1) {
        return false;
    }

    const profile = extension_settings.connectionManager.profiles[index];
    const name = profile.name;
    const confirm = await Popup.show.confirm(t`Are you sure you want to delete the selected profile?`, name);

    if (!confirm) {
        return false;
    }

    const removedName = String(profile.name || '').trim();
    extension_settings.connectionManager.profiles.splice(index, 1);
    if (extension_settings.connectionManager.selectedProfile === selectedProfile) {
        extension_settings.connectionManager.selectedProfile = null;
    }
    let clearedAuxiliary = false;
    if (removedName && extension_settings.connectionManager.auxiliaryProfile === removedName) {
        extension_settings.connectionManager.auxiliaryProfile = '';
        clearedAuxiliary = true;
    }
    saveSettingsDebounced();

    await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, profile);
    if (clearedAuxiliary) {
        await eventSource.emit(event_types.SETTINGS_UPDATED);
    }
    return true;
}

/**
 * Deletes several connection profiles behind one confirm, with one merged undo.
 *
 * `CONNECTION_PROFILE_LOADED, <None>` is emitted on commit rather than up
 * front: emitting it immediately would churn every downstream consumer on a
 * delete the user may still undo.
 * @param {string[]} profileIds Profile ids to remove
 * @param {() => Promise<void>|void} refresh Re-renders the picker, details panel, and buttons
 * @returns {Promise<void>}
 */
async function deleteConnectionProfilesWithUndo(profileIds, refresh) {
    const requested = new Set((Array.isArray(profileIds) ? profileIds : [])
        .map((profileId) => String(profileId || ''))
        .filter(Boolean));
    const removed = extension_settings.connectionManager.profiles
        .filter((profile) => requested.has(profile.id));
    if (!removed.length) {
        return;
    }

    const selectedId = extension_settings.connectionManager.selectedProfile;
    const wasSelected = removed.some((profile) => profile.id === selectedId);
    const previousAuxiliary = String(extension_settings.connectionManager.auxiliaryProfile || '').trim();
    const removedAuxiliary = Boolean(previousAuxiliary) && removed.some((profile) => String(profile.name || '').trim() === previousAuxiliary);
    const snapshots = structuredClone(removed);

    for (let index = extension_settings.connectionManager.profiles.length - 1; index >= 0; index--) {
        if (requested.has(extension_settings.connectionManager.profiles[index].id)) {
            extension_settings.connectionManager.profiles.splice(index, 1);
        }
    }
    if (wasSelected) {
        extension_settings.connectionManager.selectedProfile = null;
    }
    if (removedAuxiliary) {
        extension_settings.connectionManager.auxiliaryProfile = '';
    }
    saveSettingsDebounced();

    await refresh();

    showUndoToast({
        message: t`Connection profiles deleted.`,
        onUndo: async () => {
            extension_settings.connectionManager.profiles.push(...snapshots);
            if (wasSelected) {
                extension_settings.connectionManager.selectedProfile = selectedId;
            }
            if (removedAuxiliary && !extension_settings.connectionManager.auxiliaryProfile) {
                extension_settings.connectionManager.auxiliaryProfile = previousAuxiliary;
            }
            saveSettingsDebounced();
            await refresh();

            if (wasSelected) {
                const restored = extension_settings.connectionManager.profiles
                    .find((profile) => profile.id === selectedId);
                if (restored) {
                    // Emitting the event only tells consumers which profile is
                    // *named* as active; the connection itself is applied by
                    // running the profile's commands. Without this the picker
                    // shows the restored profile while the live connection is
                    // still whatever the user picked in the meantime.
                    await applyConnectionProfile(restored);
                }
                await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, restored?.name || NONE);
            }
            if (removedAuxiliary) {
                await eventSource.emit(event_types.SETTINGS_UPDATED);
            }
            notifyWorkbench();
        },
        onCommit: async () => {
            for (const profile of snapshots) {
                await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, profile);
            }
            // Only announce `<None>` when nothing has been selected since the
            // delete. If the user picked another profile during the undo
            // window, that profile is already applied and announcing `<None>`
            // would tell every consumer the connection was cleared.
            if (wasSelected && !extension_settings.connectionManager.selectedProfile) {
                await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
            }
            if (removedAuxiliary) {
                await eventSource.emit(event_types.SETTINGS_UPDATED);
            }
            notifyWorkbench();
        },
    });
}

/**
 * Formats the connection profile for display.
 * @param {ConnectionProfile} profile Connection profile
 * @returns {Object} Fancy profile
 */
function makeFancyProfile(profile) {
    return Object.entries(FANCY_NAMES).reduce((acc, [key, value]) => {
        const allowEmpty = ALLOW_EMPTY.includes(key);
        if (!profile[key]) {
            if (profile[key] === '' && allowEmpty) {
                acc[value] = EMPTY;
            }
            return acc;
        }

        // UUID is not very useful in the UI, so we replace it with a label (if available)
        if (key === 'secret-id') {
            const label = getSecretLabelById(profile[key]);
            if (label) {
                acc[value] = label;
                return acc;
            }
        }

        acc[value] = profile[key];
        return acc;
    }, {});
}

/**
 * Applies the connection profile.
 * @param {ConnectionProfile} profile Connection profile
 * @returns {Promise<void>}
 */
async function applyConnectionProfile(profile) {
    if (!profile) {
        return;
    }

    const normalized = normalizeConnectionProfile(profile);
    if (normalized) {
        saveSettingsDebounced();
    }

    const mode = resolveProfileMode(profile);
    // Embedding/rerank profiles are pure data — they're not "applied" globally.
    // Consumers look them up by id when they need to embed or rerank.
    if (mode === 'embed' || mode === 'rerank') {
        return;
    }

    // Abort any ongoing profile application
    ConnectionManagerSpinner.abort();

    const commands = getCommandsForMode(mode);
    const spinner = new ConnectionManagerSpinner();
    spinner.start();

    for (const command of commands) {
        if (spinner.isAborted()) {
            throw new Error('Profile application aborted');
        }

        if (command === 'proxy' && (Object.hasOwn(profile, 'proxy-url') || Object.hasOwn(profile, 'proxy-password'))) {
            applyProxyProfileEntry({
                name: String(profile.proxy || ''),
                url: String(profile['proxy-url'] || ''),
                password: String(profile['proxy-password'] || ''),
            });
            continue;
        }

        if (command === 'base-url') {
            const value = String(profile['base-url'] || '').trim();
            oai_settings.base_url = value;
            $('#openai_base_url').val(value);
            $('.reverse_proxy_warning').toggle(oai_settings.reverse_proxy !== '' || oai_settings.base_url !== '');
            updateReverseProxyConflictWarning();
            continue;
        }

        const argument = profile[command];
        const allowEmpty = ALLOW_EMPTY.includes(command);
        if (!argument && !(allowEmpty && argument === '')) {
            continue;
        }
        try {
            // The /api command upstream of us triggers #chat_completion_source.change,
            // which fires an async /status fetch (populates the model dropdown) that
            // completes independently of this loop's await chain. If we let /model
            // run before that fetch settles, modelCallback sees a stale (or
            // datalist-only) option list and — even without Fuse fuzzy fallback —
            // has to append the model as a custom entry when it's actually a
            // real, remote model id. Waiting here lets exact-match win and keeps
            // custom-entry semantics reserved for genuinely unknown ids.
            if (command === 'model' && mode === 'cc') {
                try {
                    await whenChatCompletionModelListReady();
                } catch (waitError) {
                    console.warn('Model list readiness wait failed; proceeding with /model', waitError);
                }
                if (spinner.isAborted()) {
                    throw new Error('Profile application aborted');
                }
            }
            const args = getNamedArguments(allowEmpty ? { force: 'true' } : {});
            await SlashCommandParser.commands[command].callback(args, argument);
        } catch (error) {
            console.error(`Failed to execute command: ${command} ${argument}`, error);
        }
    }

    spinner.stop();
}

/**
 * Updates the selected connection profile.
 * @param {ConnectionProfile} profile Connection profile
 * @returns {Promise<void>}
 */
async function updateConnectionProfile(profile) {
    const currentMode = resolveProfileMode(profile);
    // Embedding/rerank profiles cannot be "snapshotted" from current global state —
    // they are edited directly through their dedicated form.
    if (currentMode === 'embed' || currentMode === 'rerank') {
        return;
    }
    profile.mode = main_api === 'openai' ? 'cc' : 'tc';
    await readProfileFromCommands(profile.mode, profile, true);
}

/**
 * Renders the connection profile details.
 * @param {HTMLSelectElement} profiles Select element containing connection profiles
 */
function renderConnectionProfiles(profiles) {
    profiles.innerHTML = '';
    const noneOption = document.createElement('option');

    noneOption.value = '';
    noneOption.textContent = NONE;
    noneOption.selected = !extension_settings.connectionManager.selectedProfile;
    profiles.appendChild(noneOption);

    // The main API-drawer picker only governs the active chat connection.
    // Embedding/rerank profiles live in the same registry but are managed by
    // their consumer plugins (vectors, memory-graph) — keep them out of this list.
    const visibleProfiles = extension_settings.connectionManager.profiles
        .filter(p => {
            const mode = resolveProfileMode(p);
            return mode === 'cc' || mode === 'tc';
        })
        .sort((a, b) => a.name.localeCompare(b.name));

    for (const profile of visibleProfiles) {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = profile.name;
        option.selected = profile.id === extension_settings.connectionManager.selectedProfile;
        profiles.appendChild(option);
    }

    // If the persisted selection points at an embed/rerank profile (data drift),
    // fall back to <None> in the UI without mutating storage.
    const persistedId = extension_settings.connectionManager.selectedProfile || '';
    const persistedVisible = visibleProfiles.some(p => p.id === persistedId);
    profiles.value = persistedVisible ? persistedId : '';
    if ($(profiles).data('select2')) {
        $(profiles).trigger('change.select2');
    }
}

/**
 * Renders the content of the details element.
 * @param {HTMLElement} detailsContent Content element of the details
 */
async function renderDetailsContent(detailsContent) {
    detailsContent.innerHTML = '';
    if (detailsContent.classList.contains('hidden')) {
        return;
    }
    const selectedProfile = extension_settings.connectionManager.selectedProfile;
    const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
    if (profile) {
        const profileForDisplay = makeFancyProfile(profile);
        const templateParams = { profile: profileForDisplay };
        if (Array.isArray(profile.exclude) && profile.exclude.length > 0) {
            templateParams.omitted = profile.exclude.map(e => FANCY_NAMES[e]).join(', ');
        }
        const template = await renderExtensionTemplateAsync(MODULE_NAME, 'view', templateParams);
        detailsContent.innerHTML = template;
    } else {
        detailsContent.textContent = t`No profile selected`;
    }
}

/**
 * Callback for the /profile-genstream command
 * Generates text using Connection Manager with streaming display support.
 * @param {object} args Named arguments
 * @param {string} value Unnamed argument (the prompt)
 * @returns {Promise<string>} The generated text, optionally with formatted reasoning
 */
async function generateStreamCallback(args, value) {
    if (!value) {
        console.warn('WARN: No argument provided for /profile-genstream command');
        return '';
    }

    // Check if Connection Manager is available
    const context = getContext();
    if (context.extensionSettings.disabledExtensions.includes('connection-manager')) {
        toastr.error(t`Connection Manager is required for /profile-genstream. Use /gen or /genraw instead.`);
        return '';
    }

    const profileIdOrName = args?.profile;
    const includeReasoning = isTrueBoolean(args?.reasoning);
    const systemPrompt = typeof args?.system == 'string' ? args.system : '';
    const maxTokens = Number(args?.length ?? 2048) || 2048;
    const lock = isTrueBoolean(args?.lock);
    const generatingLabel = typeof args?.generating === 'string' ? args.generating : 'Generating...';
    const completedLabel = typeof args?.completed === 'string' ? args.completed : 'Generated';
    const enableStop = !isFalseBoolean(args?.stop);
    const onStopClosure = args?.onStop instanceof SlashCommandClosure ? args.onStop : null;
    const onCompleteClosure = args?.onComplete instanceof SlashCommandClosure ? args.onComplete : null;

    // Parse delay: 'infinite' or negative = null (stay open), number = delay in ms
    let completeDelay = 3000; // Default 3 seconds
    if (args?.delay !== undefined) {
        if (typeof args.delay === 'string' && args.delay.toLowerCase() === 'infinite') {
            completeDelay = null; // Stay until user closes
        } else {
            const parsed = Number(args.delay);
            if (!isNaN(parsed) && parsed >= 0) {
                completeDelay = parsed;
            } else if (!isNaN(parsed) && parsed < 0) {
                completeDelay = null; // Negative = infinite
            }
        }
    }

    // Create abort controller for stop functionality (when stop is enabled)
    const abortController = enableStop ? new AbortController() : null;

    // Compose the stop handler: abort the request + optionally invoke user closure
    const onStopHandler = enableStop ? async () => {
        abortController.abort();
        if (onStopClosure) {
            try {
                const localClosure = onStopClosure.getCopy();
                localClosure.onProgress = () => { };
                await localClosure.execute();
            } catch (e) {
                console.error('[GenStream] Error executing onStop closure', e);
            }
        }
    } : null;

    try {
        if (lock) {
            deactivateSendButtons();
        }

        // Determine which profile to use
        // Use the currently selected profile if no profile specified
        let effectiveProfileId = context.extensionSettings.connectionManager.selectedProfile;

        const profiles = context.extensionSettings.connectionManager.profiles;

        if (profileIdOrName) {
            // Use try to find profile by id first, then fuse search
            const profile = profiles.find(p => p.id === profileIdOrName);
            if (profile) {
                effectiveProfileId = profile.id;
            } else {
                const keys = [
                    { name: 'name', weight: 10 },
                ];
                const fuseResults = performFuzzySearch('profile', profiles, keys, profileIdOrName);
                if (fuseResults.length > 0) {
                    effectiveProfileId = fuseResults[0].item.id;
                } else {
                    toastr.warning(t`Connection profile not found: ${profileIdOrName}`);
                    return '';
                }
            }
        }

        if (!effectiveProfileId) {
            toastr.error(t`No connection profile specified or selected. Use profile= argument or select a profile in Connection Manager.`);
            return '';
        }

        // Create streaming display
        const display = new StreamingDisplay();
        display.show({
            label: generatingLabel,
            icon: ConnectionManagerRequestService.getProfileIcon(effectiveProfileId),
            onStop: onStopHandler,
        });

        const messages = [
            ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
            { role: 'user', content: value },
        ];

        let finalText = '';
        let finalReasoning = '';

        /** Gets the final (if requested, formatted) text to return for this command @returns {string} */
        function buildResultText() {
            // Format output with reasoning if requested
            if (includeReasoning && finalReasoning) {
                const { formatted } = formatReasoning(finalReasoning, finalText);
                return formatted;
            }

            return finalText;
        }

        try {
            // Attempt streaming first
            const streamResponse = await ConnectionManagerRequestService.sendRequest(
                effectiveProfileId,
                messages,
                maxTokens,
                { extractData: true, includePreset: true, stream: true, signal: abortController?.signal ?? undefined },
            );

            if (typeof streamResponse === 'function') {
                const generator = streamResponse();
                for await (const chunk of generator) {
                    finalText = chunk.text;
                    finalReasoning = chunk.state?.reasoning || '';
                    display.updateReasoning(finalReasoning);
                    display.updateContent(finalText);
                }
            } else {
                // Non-streaming fallback within the try block
                const extracted = streamResponse;
                finalText = extracted?.content || '';
                finalReasoning = extracted?.reasoning || '';
                if (finalReasoning) {
                    display.updateReasoning(finalReasoning);
                }
                display.updateContent(finalText);
            }
        } catch (error) {
            // If the user clicked stop, don't retry — show stopped state and return empty
            if (abortController?.signal?.aborted) {
                display.markStopped({ label: `${generatingLabel} [Stopped]` });
                return buildResultText();
            }

            console.warn('[Slash Commands] Streaming failed, falling back to non-streaming:', error);
            display.hide({ instant: true });

            // Retry with non-streaming
            const response = await ConnectionManagerRequestService.sendRequest(
                effectiveProfileId,
                messages,
                maxTokens,
                { extractData: true, includePreset: true, stream: false },
            );

            const extracted = /** @type {import('../../custom-request.js').ExtractedData} */ (response);
            finalText = extracted?.content || '';
            finalReasoning = extracted?.reasoning || '';

            // Show quick non-streaming display
            display.show({
                label: generatingLabel,
                icon: ConnectionManagerRequestService.getProfileIcon(effectiveProfileId),
            });
            if (finalReasoning) {
                display.updateReasoning(finalReasoning);
            }
            display.updateContent(finalText);
        }

        // Mark as complete with delay (null = stay open until user closes)
        display.complete({ label: completedLabel, delay: completeDelay });

        // Invoke onComplete closure if provided
        if (onCompleteClosure) {
            try {
                const localClosure = onCompleteClosure.getCopy();
                localClosure.onProgress = () => { };
                await localClosure.execute();
            } catch (e) {
                console.error('[GenStream] Error executing onComplete closure', e);
            }
        }

        if (!finalText) {
            toastr.warning(t`Generation returned empty result`);
            return '';
        }

        return buildResultText();
    } catch (err) {
        console.error('Error on /genstream generation', err);
        toastr.error(err.message, t`API Error`, { preventDuplicates: true });
        return '';
    } finally {
        if (lock) {
            activateSendButtons();
        }
    }
}

/**
 * Luker one-shot migration: collapse legacy proxy fields onto the unified
 * base-url + secret-store path. Safe to call repeatedly — uses a marker on
 * `extension_settings.connectionManager` to skip after the first run.
 */
async function migrateProxyToBaseUrl() {
    const settings = extension_settings.connectionManager;
    if (settings._proxyToBaseUrlMigrated) {
        return;
    }
    // The marker is synced with the settings, so it holds no per-device time.
    if (settings._proxyToBaseUrlMigratedAt) {
        delete settings._proxyToBaseUrlMigratedAt;
        settings._proxyToBaseUrlMigrated = true;
        saveSettingsDebounced();
        return;
    }

    if (Array.isArray(settings.profiles)) {
        for (const profile of settings.profiles) {
            try {
                const profileMode = resolveProfileMode(profile);
                if (profileMode !== 'cc') {
                    continue;
                }

                const proxyUrl = String(profile['proxy-url'] || '').trim();
                const proxyPassword = String(profile['proxy-password'] || '');
                const proxyPreset = proxies.find((preset) => preset.name === profile.proxy);
                // Mirror the wire consumers exactly: profile-resolver and
                // ConnectionManagerRequestService use the live preset whenever
                // the profile names one (even when its fields are empty) and
                // only fall back to the profile snapshot otherwise. The
                // migration must persist the credential the profile actually
                // sent, not a snapshot the wire never used.
                const effectiveProxyUrl = proxyPreset ? String(proxyPreset.url || '').trim() : proxyUrl;
                const effectiveProxyPassword = proxyPreset ? String(proxyPreset.password || '') : proxyPassword;

                if (!effectiveProxyUrl && !effectiveProxyPassword) {
                    continue;
                }

                if (effectiveProxyUrl && !profile['base-url']) {
                    profile['base-url'] = effectiveProxyUrl;
                }

                if (effectiveProxyPassword) {
                    const chatSource = resolveChatSourceFromApiAlias(profile.api);
                    const sourceKey = Object.entries(chat_completion_sources)
                        .find(([, value]) => value === chatSource)?.[0];
                    const secretKey = sourceKey ? SECRET_KEYS[sourceKey] : null;

                    if (!secretKey) {
                        // Unresolvable API alias — keep the legacy fields so the
                        // proxy credential is not silently dropped.
                        continue;
                    }

                    const label = `${profile.name || 'Profile'} proxy key`;
                    let newSecretId = null;
                    try {
                        newSecretId = await writeSecret(secretKey, effectiveProxyPassword, label, { allowEmpty: false });
                    } catch (err) {
                        console.warn('[base-url migration] failed to write secret for profile', profile?.name, err);
                        continue;
                    }
                    if (!newSecretId) {
                        // writeSecret returned null without throwing (server
                        // error). Keep the legacy fields rather than deleting
                        // the only copy of the credential.
                        continue;
                    }
                    if (profile['secret-id'] && profile['secret-id'] !== newSecretId) {
                        profile._luker_migration_conflict = true;
                    }
                    // The proxy password is the credential the profile
                    // actually used before migration; point the profile at
                    // it instead of any stale secret selection.
                    profile['secret-id'] = newSecretId;
                }

                delete profile.proxy;
                delete profile['proxy-url'];
                delete profile['proxy-password'];
            } catch (err) {
                console.warn('[base-url migration] profile migration failed', profile?.name, err);
            }
        }
    }

    try {
        const globalUrl = String(oai_settings.reverse_proxy || '').trim();
        const globalPassword = String(oai_settings.proxy_password || '');
        if (globalUrl || globalPassword) {
            if (globalUrl && !oai_settings.base_url) {
                oai_settings.base_url = globalUrl;
            }
            if (globalPassword) {
                const currentSource = oai_settings.chat_completion_source;
                const sourceKey = Object.entries(chat_completion_sources)
                    .find(([, value]) => value === currentSource)?.[0];
                const secretKey = sourceKey ? SECRET_KEYS[sourceKey] : null;
                if (secretKey) {
                    try {
                        await writeSecret(secretKey, globalPassword, 'Migrated proxy key', { allowEmpty: false });
                    } catch (err) {
                        console.warn('[base-url migration] failed to write global proxy password to secret store', err);
                    }
                }
            }
            oai_settings.reverse_proxy = '';
            oai_settings.proxy_password = '';
        }
    } catch (err) {
        console.warn('[base-url migration] global oai_settings migration failed', err);
    }

    settings._proxyToBaseUrlMigrated = true;
    saveSettingsDebounced();
}

export async function init() {
    extension_settings.connectionManager = extension_settings.connectionManager || structuredClone(DEFAULT_SETTINGS);

    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (extension_settings.connectionManager[key] === undefined) {
            extension_settings.connectionManager[key] = DEFAULT_SETTINGS[key];
        }
    }
    // 规范化全局后台打杂模型与预设覆写为去首尾空格字符串
    extension_settings.connectionManager.auxiliaryProfile = String(extension_settings.connectionManager.auxiliaryProfile || '').trim();
    extension_settings.connectionManager.auxiliaryPreset = String(extension_settings.connectionManager.auxiliaryPreset || '').trim();

    // Luker: fully decouple connection profiles from chat-completion presets and regex presets.
    // Legacy profiles might still carry stale fields or invalid mode metadata.
    // The proxy→base-url migration must run BEFORE normalization: for cc
    // profiles `proxy-password` is a foreign-mode field (embed/rerank) and
    // normalization would delete it before the migration could preserve it.
    await migrateProxyToBaseUrl();

    let migrated = false;
    if (Array.isArray(extension_settings.connectionManager.profiles)) {
        for (const profile of extension_settings.connectionManager.profiles) {
            migrated = normalizeConnectionProfile(profile) || migrated;
        }
    }
    if (migrated) {
        saveSettingsDebounced();
    }
    const container = document.getElementById('rm_api_block');
    const settings = await renderExtensionTemplateAsync(MODULE_NAME, 'settings');
    container.insertAdjacentHTML('afterbegin', settings);

    /** @type {HTMLSelectElement} */
    // @ts-ignore
    const profiles = document.getElementById('connection_profiles');
    const detailsContent = document.getElementById('connection_profile_details_content');
    const viewDetails = document.getElementById('view_connection_profile');
    const plainTextFunctionCallingToggle = document.getElementById('connection_profile_function_calling_plain_text');
    const plainTextFunctionCallingErrorRetryToggle = document.getElementById('connection_profile_function_calling_plain_text_error_retry');
    const plainTextFunctionCallingRetryAttemptsInput = document.getElementById('connection_profile_function_calling_plain_text_error_retry_max_attempts');
    const rpmLimitInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_rpm_limit'));
    const maxRequestRetriesInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_max_request_retries'));
    const requestTimeoutInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_request_timeout'));
    const retryStatusWhitelistInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_retry_status_whitelist'));
    const networkProxyInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_network_proxy'));
    const autoContinueOnTruncatedToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_auto_continue_on_truncated'));
    const autoContinueOnTruncatedMaxAttemptsInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_auto_continue_on_truncated_max_attempts'));
    const claudeEnableSystemPromptCacheToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_claude_enable_system_prompt_cache'));
    const claudeExtendedTtlToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_claude_extended_ttl'));
    const claudeCachingAtDepthInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_claude_caching_at_depth'));
    const geminiEnableSystemPromptCacheToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_gemini_enable_system_prompt_cache'));
    let refreshBehaviorSummaries = () => {};
    const geminiEnableHistoryCacheToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_gemini_enable_history_cache'));
    const geminiCacheKeepRecentTurnsInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_gemini_cache_keep_recent_turns'));
    renderConnectionProfiles(profiles);
    initActionableSingleSelect(profiles, {
        searchInputPlaceholder: t`Search...`,
        deleteButtonTitle: t`Delete a connection profile`,
        canDelete: ({ value }) => Boolean(value),
        onDelete: async ({ value }) => {
            const deletedSelected = extension_settings.connectionManager.selectedProfile === value;
            const deleted = await deleteConnectionProfile(value);
            if (!deleted) {
                return;
            }

            renderConnectionProfiles(profiles);
            await renderDetailsContent(detailsContent);
            toggleProfileSpecificButtons();

            if (deletedSelected) {
                await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
            }
        },
        onBulkDelete: async (items) => {
            const ids = items.map((item) => item.value).filter(Boolean);
            if (!ids.length) {
                return;
            }

            const names = ids.map((id) => extension_settings.connectionManager.profiles
                .find((profile) => profile.id === id)?.name || id);
            const confirmed = await Popup.show.confirm(
                t`Delete the selected connection profiles?`,
                `${buildBulkDeleteConfirmBody(names)}<br><br>${t`This action is irreversible!`}`,
            );
            if (!confirmed) {
                return;
            }

            const refreshProfileUi = async () => {
                renderConnectionProfiles(profiles);
                await renderDetailsContent(detailsContent);
                toggleProfileSpecificButtons();
            };
            await deleteConnectionProfilesWithUndo(ids, refreshProfileUi);
        },
        bulkDeleteButtonTitle: t`Delete a connection profile`,
        selectAllTitle: t`Select all`,
        selectedLabel: t`Selected`,
    });

    /**
     * @returns {ConnectionProfile|null}
     */
    function getSelectedProfile() {
        const selectedProfileId = extension_settings.connectionManager.selectedProfile;
        return extension_settings.connectionManager.profiles.find(p => p.id === selectedProfileId) || null;
    }

    function syncProfileEditorControls() {
        if (!plainTextFunctionCallingToggle || !plainTextFunctionCallingErrorRetryToggle || !plainTextFunctionCallingRetryAttemptsInput) {
            return;
        }
        const profile = getSelectedProfile();
        const globalValue = Boolean(oai_settings.function_calling_plain_text);
        const globalRetryValue = Boolean(oai_settings.function_calling_plain_text_error_retry);
        const globalRetryAttempts = clampPlainTextRetryAttempts(oai_settings.function_calling_plain_text_error_retry_max_attempts);
        const profileMode = profile ? resolveProfileMode(profile) : '';
        const supported = !profile || profileMode === 'cc';
        const parsed = profileMode === 'cc' && profile
            ? parseProfileBoolean(profile['function-calling-plain-text'])
            : null;
        const parsedRetry = profileMode === 'cc' && profile
            ? parseProfileBoolean(profile['function-calling-plain-text-error-retry'])
            : null;
        const parsedRetryAttempts = profileMode === 'cc' && profile
            ? parseProfileInteger(profile['function-calling-plain-text-error-retry-max-attempts'])
            : null;
        const plainTextEnabled = parsed ?? globalValue;
        const retryEnabled = parsedRetry ?? globalRetryValue;

        plainTextFunctionCallingToggle.disabled = !supported;
        plainTextFunctionCallingToggle.checked = plainTextEnabled;
        plainTextFunctionCallingErrorRetryToggle.disabled = !supported || !plainTextEnabled;
        plainTextFunctionCallingErrorRetryToggle.checked = retryEnabled;
        plainTextFunctionCallingRetryAttemptsInput.disabled = !supported || !plainTextEnabled || !retryEnabled;
        plainTextFunctionCallingRetryAttemptsInput.value = String(parsedRetryAttempts ?? globalRetryAttempts);

        if (rpmLimitInput) {
            const supportedForRpm = !!profile && (profileMode === 'cc' || profileMode === 'tc');
            const rpmValue = profile ? clampRpmLimit(profile['rpm-limit']) : 0;
            rpmLimitInput.disabled = !supportedForRpm;
            if (document.activeElement !== rpmLimitInput) {
                rpmLimitInput.value = String(rpmValue);
            }
        }

        if (maxRequestRetriesInput) {
            const supportedForRetries = !!profile && (profileMode === 'cc' || profileMode === 'tc');
            const retriesValue = profile ? clampMaxRetries(profile['max-request-retries']) : 0;
            maxRequestRetriesInput.disabled = !supportedForRetries;
            if (document.activeElement !== maxRequestRetriesInput) {
                maxRequestRetriesInput.value = String(retriesValue);
            }
        }

        if (requestTimeoutInput) {
            const supportedForTimeout = !!profile && (profileMode === 'cc' || profileMode === 'tc');
            const timeoutValue = profile ? clampRequestTimeout(profile['request-timeout']) : 0;
            requestTimeoutInput.disabled = !supportedForTimeout;
            if (document.activeElement !== requestTimeoutInput) {
                requestTimeoutInput.value = String(timeoutValue);
            }
        }

        if (retryStatusWhitelistInput) {
            const supportedForWhitelist = !!profile && (profileMode === 'cc' || profileMode === 'tc');
            const whitelistValue = profile ? parseRetryStatusWhitelist(profile['retry-status-whitelist']) : [];
            retryStatusWhitelistInput.disabled = !supportedForWhitelist;
            if (document.activeElement !== retryStatusWhitelistInput) {
                retryStatusWhitelistInput.value = formatRetryStatusWhitelist(whitelistValue);
            }
        }

        if (networkProxyInput) {
            const supportedForNetworkProxy = !!profile && profileMode === 'cc';
            networkProxyInput.disabled = !supportedForNetworkProxy;
            if (document.activeElement !== networkProxyInput) {
                networkProxyInput.value = supportedForNetworkProxy ? String(profile['network-proxy'] ?? '') : '';
            }
        }

        if (autoContinueOnTruncatedToggle) {
            const supportedForAC = !!profile && (profileMode === 'cc' || profileMode === 'tc');
            const rawFlag = profile ? profile['auto-continue-on-truncated'] : null;
            const enabled = rawFlag === true || rawFlag === 'true';
            autoContinueOnTruncatedToggle.disabled = !supportedForAC;
            autoContinueOnTruncatedToggle.checked = enabled;
            if (autoContinueOnTruncatedMaxAttemptsInput) {
                const rawAttempts = profile ? profile['auto-continue-on-truncated-max-attempts'] : null;
                const attempts = clampAutoContinueMaxAttempts(rawAttempts) || 3;
                autoContinueOnTruncatedMaxAttemptsInput.removeAttribute('max');
                autoContinueOnTruncatedMaxAttemptsInput.disabled = !supportedForAC || !enabled;
                if (document.activeElement !== autoContinueOnTruncatedMaxAttemptsInput) {
                    autoContinueOnTruncatedMaxAttemptsInput.value = String(attempts);
                }
            }
        }

        const ccGate = !profile || profileMode === 'cc';
        if (claudeEnableSystemPromptCacheToggle) {
            const fromProfile = profile && profileMode === 'cc'
                ? parseProfileBoolean(profile['claude-enable-system-prompt-cache'])
                : null;
            claudeEnableSystemPromptCacheToggle.disabled = !ccGate;
            claudeEnableSystemPromptCacheToggle.checked = fromProfile ?? Boolean(oai_settings.claude_enable_system_prompt_cache);
        }
        if (claudeExtendedTtlToggle) {
            const fromProfile = profile && profileMode === 'cc'
                ? parseProfileBoolean(profile['claude-extended-ttl'])
                : null;
            claudeExtendedTtlToggle.disabled = !ccGate;
            claudeExtendedTtlToggle.checked = fromProfile ?? Boolean(oai_settings.claude_extended_ttl);
        }
        if (claudeCachingAtDepthInput) {
            const fromProfile = profile && profileMode === 'cc'
                ? parseCachingAtDepth(profile['claude-caching-at-depth'])
                : null;
            claudeCachingAtDepthInput.disabled = !ccGate;
            if (document.activeElement !== claudeCachingAtDepthInput) {
                const fallback = parseCachingAtDepth(oai_settings.claude_caching_at_depth) ?? -1;
                claudeCachingAtDepthInput.value = String(fromProfile ?? fallback);
            }
        }
        if (geminiEnableSystemPromptCacheToggle) {
            const fromProfile = profile && profileMode === 'cc'
                ? parseProfileBoolean(profile['gemini-enable-system-prompt-cache'])
                : null;
            geminiEnableSystemPromptCacheToggle.disabled = !ccGate;
            geminiEnableSystemPromptCacheToggle.checked = fromProfile ?? Boolean(oai_settings.gemini_enable_system_prompt_cache);
        }
        if (geminiEnableHistoryCacheToggle && geminiCacheKeepRecentTurnsInput) {
            const fromProfile = profile && profileMode === 'cc'
                ? parseProfileBoolean(profile['gemini-enable-history-cache']) : null;
            const enabled = fromProfile ?? Boolean(oai_settings.gemini_enable_history_cache);
            geminiEnableHistoryCacheToggle.disabled = !ccGate;
            geminiEnableHistoryCacheToggle.checked = enabled;
            geminiCacheKeepRecentTurnsInput.disabled = !ccGate || !enabled;
            if (document.activeElement !== geminiCacheKeepRecentTurnsInput) {
                geminiCacheKeepRecentTurnsInput.value = String(profile?.['gemini-cache-keep-recent-turns']
                    ?? oai_settings.gemini_cache_keep_recent_turns ?? 2);
            }
        }
        refreshBehaviorSummaries();
    }

    async function applySelectedProfileMutation(mutator) {
        const profile = getSelectedProfile();
        if (!profile || resolveProfileMode(profile) !== 'cc') {
            syncProfileEditorControls();
            return false;
        }

        const oldProfile = structuredClone(profile);
        mutator(profile);

        try {
            await applyConnectionProfile(profile);
        } catch (error) {
            console.error('Failed to apply profile after plain-text function calling change', error);
        }

        saveSettingsDebounced();
        await renderDetailsContent(detailsContent);
        await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
        syncProfileEditorControls();
        return true;
    }

    function toggleProfileSpecificButtons() {
        const profileId = extension_settings.connectionManager.selectedProfile;
        const profileSpecificButtons = ['update_connection_profile', 'reload_connection_profile', 'delete_connection_profile'];
        profileSpecificButtons.forEach(id => document.getElementById(id).classList.toggle('disabled', !profileId));
        syncProfileEditorControls();
    }
    toggleProfileSpecificButtons();

    const externalFieldFocuser = createExternalFieldFocuser();
    const focusPostProcessingSelect = () => externalFieldFocuser.focus(document.getElementById('custom_prompt_post_processing'));

    const advancedDrawerContent = container.querySelector('.connection_profile_tab_panel[data-mode="chat"] .inline-drawer-content');
    const summaryHandles = [];
    if (advancedDrawerContent) {
        const getProfileModeState = () => {
            const profile = getSelectedProfile();
            return {
                hasProfile: Boolean(profile),
                profileMode: profile ? resolveProfileMode(profile) : '',
            };
        };

        const plainTextAnchor = plainTextFunctionCallingToggle?.closest('.checkbox_label') || advancedDrawerContent;
        summaryHandles.push(mountBehaviorSummary({
            id: 'conn-plain-text-fc',
            root: advancedDrawerContent,
            anchor: plainTextAnchor,
            position: plainTextAnchor === advancedDrawerContent ? 'prepend' : 'before',
            ariaLabel: translate('Plain-text function calling behavior summary'),
            fields: {
                plainText: { selector: '#connection_profile_function_calling_plain_text', highlight: '.checkbox_label' },
                errorRetry: { selector: '#connection_profile_function_calling_plain_text_error_retry', highlight: '.checkbox_label' },
                maxAttempts: { selector: '#connection_profile_function_calling_plain_text_error_retry_max_attempts', highlight: '#connection_profile_function_calling_plain_text_retry_attempts_block' },
            },
            readState: (rootEl) => ({
                ...getProfileModeState(),
                plainText: Boolean(rootEl.querySelector('#connection_profile_function_calling_plain_text')?.checked),
                errorRetry: Boolean(rootEl.querySelector('#connection_profile_function_calling_plain_text_error_retry')?.checked),
                maxAttempts: clampPlainTextRetryAttempts(rootEl.querySelector('#connection_profile_function_calling_plain_text_error_retry_max_attempts')?.value),
                translate,
            }),
            build: buildConnPlainTextFcSummary,
        }));

        const reliabilityAnchor = advancedDrawerContent.querySelector('#connection_profile_rpm_limit_block') || advancedDrawerContent;
        summaryHandles.push(mountBehaviorSummary({
            id: 'conn-reliability',
            root: advancedDrawerContent,
            anchor: reliabilityAnchor,
            position: reliabilityAnchor === advancedDrawerContent ? 'append' : 'before',
            ariaLabel: translate('Reliability, throttling, network and auto-continue behavior summary'),
            fields: {
                rpmLimit: { selector: '#connection_profile_rpm_limit', highlight: '#connection_profile_rpm_limit_block' },
                maxRequestRetries: { selector: '#connection_profile_max_request_retries', highlight: '#connection_profile_max_request_retries_block' },
                retryStatusWhitelist: { selector: '#connection_profile_retry_status_whitelist', highlight: '#connection_profile_retry_status_whitelist_block' },
                requestTimeout: { selector: '#connection_profile_request_timeout', highlight: '#connection_profile_request_timeout_block' },
                networkProxy: { selector: '#connection_profile_network_proxy', highlight: '#connection_profile_network_proxy_block' },
                autoContinueOnTruncated: { selector: '#connection_profile_auto_continue_on_truncated', highlight: '.checkbox_label' },
                autoContinueMaxAttempts: { selector: '#connection_profile_auto_continue_on_truncated_max_attempts', highlight: '#connection_profile_auto_continue_truncated_max_attempts_block' },
            },
            readState: (rootEl) => ({
                ...getProfileModeState(),
                rpmLimit: clampRpmLimit(rootEl.querySelector('#connection_profile_rpm_limit')?.value),
                maxRequestRetries: clampMaxRetries(rootEl.querySelector('#connection_profile_max_request_retries')?.value),
                retryStatusWhitelist: formatRetryStatusWhitelist(parseRetryStatusWhitelist(rootEl.querySelector('#connection_profile_retry_status_whitelist')?.value)),
                requestTimeout: clampRequestTimeout(rootEl.querySelector('#connection_profile_request_timeout')?.value),
                networkProxy: String(rootEl.querySelector('#connection_profile_network_proxy')?.value ?? '').trim(),
                autoContinueOnTruncated: Boolean(rootEl.querySelector('#connection_profile_auto_continue_on_truncated')?.checked),
                autoContinueMaxAttempts: clampAutoContinueMaxAttempts(rootEl.querySelector('#connection_profile_auto_continue_on_truncated_max_attempts')?.value) || 3,
                translate,
            }),
            build: buildConnReliabilitySummary,
        }));

        const claudeBlock = advancedDrawerContent.querySelector('#connection_profile_claude_cache_block');
        if (claudeBlock) {
            const claudeHeading = claudeBlock.querySelector('h4');
            summaryHandles.push(mountBehaviorSummary({
                id: 'conn-claude-cache',
                root: advancedDrawerContent,
                anchor: claudeHeading || claudeBlock,
                position: claudeHeading ? 'after' : 'prepend',
                ariaLabel: translate('Claude prompt caching behavior summary'),
                fields: {
                    enableSystemPromptCache: { selector: '#connection_profile_claude_enable_system_prompt_cache', highlight: '.checkbox_label' },
                    extendedTtl: { selector: '#connection_profile_claude_extended_ttl', highlight: '.checkbox_label' },
                    cachingAtDepth: { selector: '#connection_profile_claude_caching_at_depth', highlight: '.flex-container' },
                },
                readState: (rootEl) => {
                    const sourceEl = /** @type {HTMLSelectElement|null} */ (document.getElementById('chat_completion_source'));
                    const postEl = /** @type {HTMLSelectElement|null} */ (document.getElementById('custom_prompt_post_processing'));
                    return {
                        ...getProfileModeState(),
                        source: String(sourceEl?.value || oai_settings.chat_completion_source || ''),
                        enableSystemPromptCache: Boolean(rootEl.querySelector('#connection_profile_claude_enable_system_prompt_cache')?.checked),
                        extendedTtl: Boolean(rootEl.querySelector('#connection_profile_claude_extended_ttl')?.checked),
                        cachingAtDepth: parseCachingAtDepth(rootEl.querySelector('#connection_profile_claude_caching_at_depth')?.value) ?? -1,
                        postProcessing: postEl ? String(postEl.value ?? '') : String(oai_settings.custom_prompt_post_processing ?? ''),
                        canActivatePostProcessing: Boolean(postEl),
                        translate,
                    };
                },
                build: buildConnClaudeCacheSummary,
                onTokenActivate: (fields) => {
                    if (fields.includes('postProcessing')) {
                        return focusPostProcessingSelect();
                    }
                    return false;
                },
            }));
        }

        const geminiBlock = advancedDrawerContent.querySelector('#connection_profile_gemini_cache_block');
        if (geminiBlock) {
            const geminiHeading = geminiBlock.querySelector('h4');
            summaryHandles.push(mountBehaviorSummary({
                id: 'conn-gemini-cache',
                root: advancedDrawerContent,
                anchor: geminiHeading || geminiBlock,
                position: geminiHeading ? 'after' : 'prepend',
                ariaLabel: translate('OpenRouter Gemini prompt caching behavior summary'),
                fields: {
                    enableSystemPromptCache: { selector: '#connection_profile_gemini_enable_system_prompt_cache', highlight: '.checkbox_label' },
                    enableHistoryCache: { selector: '#connection_profile_gemini_enable_history_cache', highlight: '.checkbox_label' },
                    keepRecentTurns: { selector: '#connection_profile_gemini_cache_keep_recent_turns', highlight: '.flex-container' },
                },
                readState: (rootEl) => {
                    const rawTurns = Number(rootEl.querySelector('#connection_profile_gemini_cache_keep_recent_turns')?.value);
                    return {
                        ...getProfileModeState(),
                        enableSystemPromptCache: Boolean(rootEl.querySelector('#connection_profile_gemini_enable_system_prompt_cache')?.checked),
                        enableHistoryCache: Boolean(rootEl.querySelector('#connection_profile_gemini_enable_history_cache')?.checked),
                        keepRecentTurns: Number.isFinite(rawTurns) && rawTurns >= 1 ? Math.floor(rawTurns) : 2,
                        translate,
                    };
                },
                build: buildConnGeminiCacheSummary,
            }));
        }

        refreshBehaviorSummaries = () => {
            for (const handle of summaryHandles) {
                handle.refresh();
            }
        };
    }

    if (plainTextFunctionCallingToggle && plainTextFunctionCallingErrorRetryToggle && plainTextFunctionCallingRetryAttemptsInput) {
        plainTextFunctionCallingToggle.addEventListener('input', async () => {
            const profile = getSelectedProfile();
            if (!profile) {
                oai_settings.function_calling_plain_text = !!plainTextFunctionCallingToggle.checked;
                saveSettingsDebounced();
                syncProfileEditorControls();
                return;
            }
            if (resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }

            await applySelectedProfileMutation((selectedProfile) => {
                setProfileCommandValue(selectedProfile, 'function-calling-plain-text', plainTextFunctionCallingToggle.checked ? 'true' : 'false');
            });
        });

        plainTextFunctionCallingErrorRetryToggle.addEventListener('input', async () => {
            const profile = getSelectedProfile();
            if (!profile) {
                oai_settings.function_calling_plain_text_error_retry = !!plainTextFunctionCallingErrorRetryToggle.checked;
                saveSettingsDebounced();
                syncProfileEditorControls();
                return;
            }
            if (resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }

            await applySelectedProfileMutation((selectedProfile) => {
                setProfileCommandValue(selectedProfile, 'function-calling-plain-text-error-retry', plainTextFunctionCallingErrorRetryToggle.checked ? 'true' : 'false');
            });
        });

        plainTextFunctionCallingRetryAttemptsInput.addEventListener('input', async () => {
            const value = clampPlainTextRetryAttempts(plainTextFunctionCallingRetryAttemptsInput.value);
            plainTextFunctionCallingRetryAttemptsInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                oai_settings.function_calling_plain_text_error_retry_max_attempts = value;
                saveSettingsDebounced();
                syncProfileEditorControls();
                return;
            }
            if (resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }

            await applySelectedProfileMutation((selectedProfile) => {
                setProfileCommandValue(selectedProfile, 'function-calling-plain-text-error-retry-max-attempts', String(value));
            });
        });
    }

    const wireProfileBoundCheckbox = (toggle, oaiKey, profileKey) => {
        if (!toggle) return;
        toggle.addEventListener('input', async () => {
            const profile = getSelectedProfile();
            if (!profile) {
                oai_settings[oaiKey] = !!toggle.checked;
                saveSettingsDebounced();
                syncProfileEditorControls();
                return;
            }
            if (resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }
            await applySelectedProfileMutation((selectedProfile) => {
                setProfileCommandValue(selectedProfile, profileKey, toggle.checked ? 'true' : 'false');
            });
        });
    };

    wireProfileBoundCheckbox(claudeEnableSystemPromptCacheToggle, 'claude_enable_system_prompt_cache', 'claude-enable-system-prompt-cache');
    wireProfileBoundCheckbox(claudeExtendedTtlToggle, 'claude_extended_ttl', 'claude-extended-ttl');
    wireProfileBoundCheckbox(geminiEnableSystemPromptCacheToggle, 'gemini_enable_system_prompt_cache', 'gemini-enable-system-prompt-cache');
    wireProfileBoundCheckbox(geminiEnableHistoryCacheToggle, 'gemini_enable_history_cache', 'gemini-enable-history-cache');

    geminiCacheKeepRecentTurnsInput?.addEventListener('change', async () => {
        if (!geminiCacheKeepRecentTurnsInput.reportValidity()) return;
        const turns = geminiCacheKeepRecentTurnsInput.valueAsNumber;
        if (!Number.isInteger(turns) || turns < 1) return;
        const profile = getSelectedProfile();
        if (!profile) {
            oai_settings.gemini_cache_keep_recent_turns = turns;
            saveSettingsDebounced();
            syncProfileEditorControls();
        } else if (resolveProfileMode(profile) === 'cc') {
            await applySelectedProfileMutation(selectedProfile => {
                setProfileCommandValue(selectedProfile, 'gemini-cache-keep-recent-turns', String(turns));
            });
        }
    });

    if (claudeCachingAtDepthInput) {
        claudeCachingAtDepthInput.addEventListener('change', async () => {
            const parsed = parseCachingAtDepth(claudeCachingAtDepthInput.value);
            const value = parsed ?? -1;
            claudeCachingAtDepthInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                oai_settings.claude_caching_at_depth = value;
                saveSettingsDebounced();
                syncProfileEditorControls();
                return;
            }
            if (resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }
            await applySelectedProfileMutation((selectedProfile) => {
                setProfileCommandValue(selectedProfile, 'claude-caching-at-depth', String(value));
            });
        });
    }

    if (rpmLimitInput) {
        rpmLimitInput.addEventListener('change', async () => {
            const value = clampRpmLimit(rpmLimitInput.value);
            rpmLimitInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            const oldProfile = structuredClone(profile);
            if (value <= 0) {
                delete profile['rpm-limit'];
            } else {
                profile['rpm-limit'] = value;
            }
            saveSettingsDebounced();
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            syncProfileEditorControls();
        });
    }

    if (maxRequestRetriesInput) {
        maxRequestRetriesInput.addEventListener('change', async () => {
            const value = clampMaxRetries(maxRequestRetriesInput.value);
            maxRequestRetriesInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            const oldProfile = structuredClone(profile);
            if (value <= 0) {
                delete profile['max-request-retries'];
            } else {
                profile['max-request-retries'] = value;
            }
            saveSettingsDebounced();
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            syncProfileEditorControls();
        });
    }

    if (requestTimeoutInput) {
        requestTimeoutInput.addEventListener('change', async () => {
            const value = clampRequestTimeout(requestTimeoutInput.value);
            requestTimeoutInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            const oldProfile = structuredClone(profile);
            if (value <= 0) {
                delete profile['request-timeout'];
            } else {
                profile['request-timeout'] = value;
            }
            saveSettingsDebounced();
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            syncProfileEditorControls();
        });
    }

    if (networkProxyInput) {
        networkProxyInput.addEventListener('change', async () => {
            const profile = getSelectedProfile();
            if (!profile || resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }

            let value;
            try {
                value = normalizeNetworkProxyUrl(networkProxyInput.value);
            } catch (error) {
                const detail = String(error?.message || '');
                console.warn('[connection-manager] Invalid network proxy:', detail);
                toastr.error(detail.startsWith('Unsupported proxy protocol')
                    ? t`Unsupported network proxy protocol. Use HTTP, HTTPS, SOCKS, or PAC.`
                    : t`Invalid network proxy URL.`);
                syncProfileEditorControls();
                return;
            }

            networkProxyInput.value = value;
            const oldProfile = structuredClone(profile);
            if (value) {
                profile['network-proxy'] = value;
            } else {
                delete profile['network-proxy'];
            }
            saveSettingsDebounced();
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            syncProfileEditorControls();
        });
    }

    if (retryStatusWhitelistInput) {
        retryStatusWhitelistInput.addEventListener('change', async () => {
            const entries = parseRetryStatusWhitelist(retryStatusWhitelistInput.value);
            const normalized = formatRetryStatusWhitelist(entries);
            retryStatusWhitelistInput.value = normalized;

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            const oldProfile = structuredClone(profile);
            if (!normalized) {
                delete profile['retry-status-whitelist'];
            } else {
                profile['retry-status-whitelist'] = normalized;
            }
            // Any legacy blacklist field on this profile is now dead weight —
            // drop it so future reads don't emit the deprecation warning and
            // the persisted profile matches the new schema.
            if ('retry-status-blacklist' in profile) {
                delete profile['retry-status-blacklist'];
            }
            saveSettingsDebounced();
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            syncProfileEditorControls();
        });
    }

    if (autoContinueOnTruncatedToggle) {
        autoContinueOnTruncatedToggle.addEventListener('change', async () => {
            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            const oldProfile = structuredClone(profile);
            const enabled = !!autoContinueOnTruncatedToggle.checked;
            if (enabled) {
                profile['auto-continue-on-truncated'] = true;
                // Ensure a sane default attempts value on first enable.
                if (!clampAutoContinueMaxAttempts(profile['auto-continue-on-truncated-max-attempts'])) {
                    profile['auto-continue-on-truncated-max-attempts'] = 3;
                }
            } else {
                delete profile['auto-continue-on-truncated'];
            }
            saveSettingsDebounced();
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            syncProfileEditorControls();
        });
    }

    if (autoContinueOnTruncatedMaxAttemptsInput) {
        autoContinueOnTruncatedMaxAttemptsInput.addEventListener('change', async () => {
            const value = clampAutoContinueMaxAttempts(autoContinueOnTruncatedMaxAttemptsInput.value) || 1;
            autoContinueOnTruncatedMaxAttemptsInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            const oldProfile = structuredClone(profile);
            profile['auto-continue-on-truncated-max-attempts'] = value;
            saveSettingsDebounced();
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            syncProfileEditorControls();
        });
    }

    // Refresh function calling controls when main API changes (cc <-> tc)
    eventSource.on(event_types.MAIN_API_CHANGED, () => {
        syncProfileEditorControls();
    });

    // The global `[data-source]` toggler in openai.js only runs on
    // `#chat_completion_source` change events. Our settings template renders
    // asynchronously and misses the initial pass, so source-gated cache blocks
    // stay visible regardless of source until the user switches. Apply our own
    // toggle once at init and re-run when the source changes.
    const cacheBlocks = [
        document.getElementById('connection_profile_claude_cache_block'),
        document.getElementById('connection_profile_gemini_cache_block'),
    ].filter(Boolean);
    const applyCacheBlockVisibility = () => {
        const currentSource = oai_settings.chat_completion_source;
        for (const block of cacheBlocks) {
            const validSources = String(block.dataset.source || '').split(',').map(s => s.trim()).filter(Boolean);
            block.style.display = validSources.includes(currentSource) ? '' : 'none';
        }
    };
    applyCacheBlockVisibility();
    $('#chat_completion_source').on('change', applyCacheBlockVisibility);
    $('#chat_completion_source').on('change', syncProfileEditorControls);
    $('#custom_prompt_post_processing').on('input change', syncProfileEditorControls);

    [
        event_types.OAI_PRESET_CHANGED_AFTER,
        event_types.PRESET_CHANGED,
        event_types.SETTINGS_UPDATED,
        event_types.CONNECTION_PROFILE_LOADED,
        event_types.APP_READY,
    ].forEach((evt) => {
        if (!evt) return;
        eventSource.on(evt, () => {
            applyCacheBlockVisibility();
            syncProfileEditorControls();
        });
    });

    /**
     * 共享主聊天连接切换逻辑（供顶栏插头下拉与公开扩展 API 共同复用）。
     * @param {string} profileId
     * @param {{ syncSelect?: boolean }} [options]
     * @returns {Promise<ConnectionProfile | null>}
     */
    async function applySelectedMainProfile(profileId, { syncSelect = false } = {}) {
        const nextId = String(profileId || '').trim();
        extension_settings.connectionManager.selectedProfile = nextId || null;
        saveSettingsDebounced();
        if (syncSelect) {
            renderConnectionProfiles(profiles);
        }
        await renderDetailsContent(detailsContent);

        toggleProfileSpecificButtons();

        // 选择 <None> 清空绑定
        if (!nextId) {
            await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
            notifyWorkbench();
            return null;
        }

        const profile = extension_settings.connectionManager.profiles.find(p => p.id === nextId);

        if (!profile) {
            console.log(`Profile not found: ${nextId}`);
            notifyWorkbench();
            return null;
        }

        await applyConnectionProfile(profile);
        applyCacheBlockVisibility();
        syncProfileEditorControls();
        await renderDetailsContent(detailsContent);
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
        notifyWorkbench();
        return profile;
    }

    $(profiles).on('change', async function () {
        await applySelectedMainProfile(String(profiles.value || ''), { syncSelect: false });
    });

    const reloadButton = document.getElementById('reload_connection_profile');
    reloadButton.addEventListener('click', async () => {
        const selectedProfile = extension_settings.connectionManager.selectedProfile;
        const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
        if (!profile) {
            console.log('No profile selected');
            return;
        }
        await applyConnectionProfile(profile);
        applyCacheBlockVisibility();
        syncProfileEditorControls();
        await renderDetailsContent(detailsContent);
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
        toastr.success('Connection profile reloaded', '', { timeOut: 1500 });
    });

    const createButton = document.getElementById('create_connection_profile');
    createButton.addEventListener('click', async () => {
        const profile = await createConnectionProfile();
        if (!profile) {
            return;
        }
        extension_settings.connectionManager.profiles.push(profile);
        extension_settings.connectionManager.selectedProfile = profile.id;
        saveSettingsDebounced();
        renderConnectionProfiles(profiles);
        await renderDetailsContent(detailsContent);
        toggleProfileSpecificButtons();
        await eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
    });

    const updateButton = document.getElementById('update_connection_profile');
    updateButton.addEventListener('click', async () => {
        const selectedProfile = extension_settings.connectionManager.selectedProfile;
        const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
        if (!profile) {
            console.log('No profile selected');
            return;
        }
        const oldProfile = structuredClone(profile);
        await updateConnectionProfile(profile);
        await renderDetailsContent(detailsContent);
        saveSettingsDebounced();
        toggleProfileSpecificButtons();
        await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
        toastr.success('Connection profile updated', '', { timeOut: 1500 });
    });

    const deleteButton = document.getElementById('delete_connection_profile');
    deleteButton.addEventListener('click', async () => {
        const deleted = await deleteConnectionProfile();
        if (!deleted) {
            return;
        }
        renderConnectionProfiles(profiles);
        await renderDetailsContent(detailsContent);
        toggleProfileSpecificButtons();
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
    });

    const editButton = document.getElementById('edit_connection_profile');
    editButton.addEventListener('click', async () => {
        const selectedProfile = extension_settings.connectionManager.selectedProfile;
        const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
        if (!profile) {
            console.log('No profile selected');
            return;
        }
        if (!Array.isArray(profile.exclude)) {
            profile.exclude = [];
        }

        let saveChanges = false;
        const sortByViewOrder = (a, b) => Object.keys(FANCY_NAMES).indexOf(a) - Object.keys(FANCY_NAMES).indexOf(b);
        const commands = getCommandsForProfile(profile);
        const settings = commands.slice().sort(sortByViewOrder).reduce((acc, command) => {
            const fancyName = FANCY_NAMES[command];
            acc[fancyName] = !profile.exclude.includes(command);
            return acc;
        }, {});
        const template = $(await renderExtensionTemplateAsync(MODULE_NAME, 'edit', { name: profile.name, settings }));
        let newName = await callGenericPopup(template, POPUP_TYPE.INPUT, profile.name, {
            customButtons: [{
                text: t`Save and Update`,
                classes: ['popup-button-ok'],
                result: POPUP_RESULT.AFFIRMATIVE,
                action: () => {
                    saveChanges = true;
                },
            }],
        });

        // If it's cancelled, it will be false
        if (!newName) {
            return;
        }
        newName = DOMPurify.sanitize(String(newName));
        if (!newName) {
            toastr.error('Name cannot be empty.');
            return;
        }

        if (profile.name !== newName && extension_settings.connectionManager.profiles.some(p => p.name === newName)) {
            toastr.error('A profile with the same name already exists.');
            return;
        }

        const newExcludeList = template.find('input[name="exclude"]:not(:checked)').map(function () {
            return Object.entries(FANCY_NAMES).find(x => x[1] === String($(this).val()))?.[0];
        }).get();

        const oldProfile = structuredClone(profile);
        const excludeListChanged = newExcludeList.length !== profile.exclude.length || !newExcludeList.every(e => profile.exclude.includes(e));
        if (excludeListChanged) {
            profile.exclude = newExcludeList;
            for (const command of newExcludeList) {
                delete profile[command];
            }
            if (!saveChanges) {
                toastr.info('Press "Update" to record them into the profile.', 'Included settings list updated');
            }
        }
        // "Save and Update" must always re-snapshot from live oai_settings,
        // even when the exclude list is unchanged. Otherwise fields that
        // are only mutable through side dialogs (Additional Parameters,
        // proxy, etc.) get silently dropped: the user edits them, hits
        // "Save and Update" expecting a snapshot, but nothing is written
        // to the profile — and the next profile switch clobbers the live
        // value from oai_settings.
        if (saveChanges) {
            await updateConnectionProfile(profile);
        }

        if (profile.name !== newName) {
            if (extension_settings.connectionManager.auxiliaryProfile === profile.name) {
                extension_settings.connectionManager.auxiliaryProfile = newName;
            }
            toastr.success('Connection profile renamed.');
            profile.name = newName;
        }

        saveSettingsDebounced();
        await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
        renderConnectionProfiles(profiles);
        await renderDetailsContent(detailsContent);
        toggleProfileSpecificButtons();
    });

    viewDetails.addEventListener('click', async () => {
        viewDetails.classList.toggle('active');
        detailsContent.classList.toggle('hidden');
        await renderDetailsContent(detailsContent);
    });

    // ---- Mode tabs (Chat / Embedding / Rerank) ----
    const tabButtons = Array.from(document.querySelectorAll('#rm_api_block .connection_profile_mode_tab'));
    const tabPanels = Array.from(document.querySelectorAll('#rm_api_block .connection_profile_tab_panel'));
    const rmApiBlock = document.getElementById('rm_api_block');
    function setActiveMode(mode) {
        tabButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.mode === mode));
        tabPanels.forEach(panel => {
            const matches = panel.dataset.mode === mode;
            if (matches) panel.removeAttribute('hidden');
            else panel.setAttribute('hidden', '');
        });
        // Embed/Rerank tabs aren't chat connections — hide the chat API panel
        // siblings inside #rm_api_block so users don't conflate them with the
        // currently-edited profile. CSS rule lives in style.css.
        rmApiBlock?.classList.toggle('hide-chat-api', mode !== 'chat');
    }
    tabButtons.forEach(btn => {
        btn.addEventListener('click', () => setActiveMode(btn.dataset.mode));
    });

    // ---- Embedding & Rerank tab pickers ----
    // Selection inside these tabs is purely "which profile to edit" — it is
    // never a globally active connection. Consumer plugins (vectors, memory-graph)
    // pick their own profile via their own dropdown. Editing happens inline below
    // the picker; saves persist on field blur.
    /** @type {HTMLSelectElement} */
    // @ts-ignore
    const embedSelect = document.getElementById('connection_profiles_embed');
    /** @type {HTMLSelectElement} */
    // @ts-ignore
    const rerankSelect = document.getElementById('connection_profiles_rerank');
    const embedEditor = document.getElementById('connection_profile_embed_editor');
    const rerankEditor = document.getElementById('connection_profile_rerank_editor');
    let editingEmbedId = '';
    let editingRerankId = '';

    function updateEmbedActions() {
        document.getElementById('delete_embedding_profile')?.classList.toggle('disabled', !editingEmbedId);
    }
    function updateRerankActions() {
        document.getElementById('delete_rerank_profile')?.classList.toggle('disabled', !editingRerankId);
    }
    function mountEmbedEditor() {
        mountInlineProfileEditor(embedEditor, 'embed', editingEmbedId, {
            onChange: () => {
                if (embedSelect) renderProfileSelect(embedSelect, 'embed', editingEmbedId);
            },
        });
    }
    function mountRerankEditor() {
        mountInlineProfileEditor(rerankEditor, 'rerank', editingRerankId, {
            onChange: () => {
                if (rerankSelect) renderProfileSelect(rerankSelect, 'rerank', editingRerankId);
            },
        });
    }
    function refreshEmbedSelect() {
        if (!embedSelect) return;
        renderProfileSelect(embedSelect, 'embed', editingEmbedId);
        editingEmbedId = String(embedSelect.value || '');
        mountEmbedEditor();
        updateEmbedActions();
    }
    function refreshRerankSelect() {
        if (!rerankSelect) return;
        renderProfileSelect(rerankSelect, 'rerank', editingRerankId);
        editingRerankId = String(rerankSelect.value || '');
        mountRerankEditor();
        updateRerankActions();
    }

    embedSelect?.addEventListener('change', () => {
        editingEmbedId = String(embedSelect.value || '');
        mountEmbedEditor();
        updateEmbedActions();
    });
    rerankSelect?.addEventListener('change', () => {
        editingRerankId = String(rerankSelect.value || '');
        mountRerankEditor();
        updateRerankActions();
    });

    document.getElementById('create_embedding_profile')?.addEventListener('click', () => {
        const profile = createEmbeddingProfileStub();
        editingEmbedId = profile.id;
        refreshEmbedSelect();
    });
    document.getElementById('delete_embedding_profile')?.addEventListener('click', async () => {
        if (!editingEmbedId) return;
        const ok = await deleteEmbeddingProfile(editingEmbedId);
        if (ok) {
            editingEmbedId = '';
            refreshEmbedSelect();
        }
    });

    document.getElementById('create_rerank_profile')?.addEventListener('click', () => {
        const profile = createRerankProfileStub();
        editingRerankId = profile.id;
        refreshRerankSelect();
    });
    document.getElementById('delete_rerank_profile')?.addEventListener('click', async () => {
        if (!editingRerankId) return;
        const ok = await deleteRerankProfile(editingRerankId);
        if (ok) {
            editingRerankId = '';
            refreshRerankSelect();
        }
    });

    // External mutations (chat tab CRUD, slash commands, migrations): refresh
    // dropdowns to pick up new/deleted/renamed profiles. Don't remount the
    // inline editor — the user may be mid-edit, and the inline editor itself
    // emits CONNECTION_PROFILE_UPDATED on every field change.
    [event_types.CONNECTION_PROFILE_CREATED, event_types.CONNECTION_PROFILE_UPDATED, event_types.CONNECTION_PROFILE_DELETED].forEach(evt => {
        eventSource.on(evt, () => {
            if (embedSelect) renderProfileSelect(embedSelect, 'embed', editingEmbedId);
            if (rerankSelect) renderProfileSelect(rerankSelect, 'rerank', editingRerankId);
            notifyWorkbench();
        });
    });

    refreshEmbedSelect();
    refreshRerankSelect();

    // ---- 面向工作台「API 设置」的公开扩展 API（与原版顶栏插头 100% 双向同步） ----
    /**
     * 按 mode 列出连接配置摘要：不传 mode 默认保持返回 cc（向后兼容），支持 'cc' | 'embed' | 'rerank' | 'all'。
     * @param {{ mode?: 'cc' | 'embed' | 'rerank' | 'all' }} [options]
     */
    function listProfiles({ mode = 'cc' } = {}) {
        const cm = extension_settings.connectionManager || DEFAULT_SETTINGS;
        const normalizedMode = String(mode || 'cc').trim().toLowerCase();
        const sortByName = (a, b) => String(a?.name || '').localeCompare(String(b?.name || ''));

        if (normalizedMode === EMBEDDING_MODE_NAME) {
            return listEmbeddingProfiles()
                .filter((p) => String(p?.name || '').trim())
                .sort(sortByName)
                .map((profile) => serializePublicProfile(profile, cm));
        }
        if (normalizedMode === RERANK_MODE_NAME) {
            return listRerankProfiles()
                .filter((p) => String(p?.name || '').trim())
                .sort(sortByName)
                .map((profile) => serializePublicProfile(profile, cm));
        }
        if (normalizedMode === 'all') {
            return [
                ...getChatCompletionConnectionProfiles(),
                ...listEmbeddingProfiles().filter((p) => String(p?.name || '').trim()),
                ...listRerankProfiles().filter((p) => String(p?.name || '').trim()),
            ]
                .sort(sortByName)
                .map((profile) => serializePublicProfile(profile, cm));
        }
        return getChatCompletionConnectionProfiles()
            .map((profile) => serializePublicProfile(profile, cm));
    }

    function getState() {
        const cm = extension_settings.connectionManager || DEFAULT_SETTINGS;
        return {
            selectedProfileId: String(cm.selectedProfile || ''),
            auxiliaryProfile: String(cm.auxiliaryProfile || '').trim(),
            auxiliaryPreset: String(cm.auxiliaryPreset || '').trim(),
            profiles: listProfiles({ mode: 'cc' }),
            embedProfiles: listProfiles({ mode: EMBEDDING_MODE_NAME }),
            rerankProfiles: listProfiles({ mode: RERANK_MODE_NAME }),
        };
    }

    /**
     * 切换顶栏插头当前主聊天连接（传空串或 <None> 清空绑定）。
     * @param {string} [profileIdOrName]
     */
    async function selectMainProfile(profileIdOrName = '') {
        const target = String(profileIdOrName ?? '').trim();
        if (!target || target === NONE) {
            await applySelectedMainProfile('', { syncSelect: true });
            return { ok: true, profile: null };
        }

        const cm = extension_settings.connectionManager;
        const candidates = (Array.isArray(cm?.profiles) ? cm.profiles : []).filter((p) => {
            const mode = resolveProfileMode(p);
            return mode === 'cc' || mode === 'tc';
        });
        const matched = candidates.find((p) => p.id === target)
            || candidates.find((p) => String(p.name || '').trim() === target)
            || null;
        if (!matched) {
            return { ok: false, error: t`Profile not found.` };
        }

        try {
            const applied = await applySelectedMainProfile(matched.id, { syncSelect: true });
            return { ok: true, profile: applied ? serializePublicProfile(applied, cm) : null };
        } catch (error) {
            console.warn('[connection-manager] selectMainProfile failed:', error);
            return { ok: false, error: t`Failed to apply profile.` };
        }
    }

    /**
     * 更新全局后台打杂模型与/或后台预设覆写，落盘并通知工作台与所有监听方。
     * @param {{ profileName?: string, presetName?: string }} [options]
     */
    async function setAuxiliaryConfig(options = {}) {
        const cm = extension_settings.connectionManager;
        if (options && Object.hasOwn(options, 'profileName') && options.profileName !== undefined) {
            cm.auxiliaryProfile = String(options.profileName ?? '').trim();
        }
        if (options && Object.hasOwn(options, 'presetName') && options.presetName !== undefined) {
            const rawPreset = String(options.presetName ?? '').trim();
            cm.auxiliaryPreset = isBuiltinVirtualPreset(rawPreset) ? '' : rawPreset;
        }
        saveSettingsDebounced();
        await eventSource.emit(event_types.SETTINGS_UPDATED);
        notifyWorkbench();
        return {
            ok: true,
            auxiliaryProfile: cm.auxiliaryProfile,
            auxiliaryPreset: cm.auxiliaryPreset,
        };
    }

    /**
     * 经服务端安全代理探测远端模型列表（支持未保存的草稿参数与已保存的 profileId，绝不落盘临时密钥）。
     * @param {{ mode?: 'cc' | 'embed' | 'rerank', provider?: string, apiUrl?: string, apiKey?: string, profileId?: string }} [input]
     * @returns {Promise<{ ok: true, models: string[] } | { ok: false, error: string }>}
     */
    async function fetchModels(input = {}) {
        const cm = extension_settings.connectionManager;
        const targetProfileId = String(input?.profileId ?? '').trim();

        let resolvedMode = String(input?.mode || 'cc').trim().toLowerCase();
        if (resolvedMode !== EMBEDDING_MODE_NAME && resolvedMode !== RERANK_MODE_NAME) {
            resolvedMode = 'cc';
        }
        let resolvedProvider = String(input?.provider ?? '').trim();
        let resolvedUrl = String(input?.apiUrl ?? '').trim();
        let resolvedKey = String(input?.apiKey ?? '').trim();
        let resolvedSecretId = '';
        let networkProxy = '';
        let siliconflowEndpoint = '';

        if (targetProfileId) {
            const existing = (Array.isArray(cm?.profiles) ? cm.profiles : [])
                .find((p) => p?.id === targetProfileId)
                || (Array.isArray(cm?.profiles) ? cm.profiles : [])
                    .find((p) => String(p?.name || '').trim() === targetProfileId)
                || null;
            if (!existing) {
                return { ok: false, error: t`Profile not found.` };
            }
            const existingMode = resolveProfileMode(existing);
            resolvedMode = existingMode === EMBEDDING_MODE_NAME || existingMode === RERANK_MODE_NAME ? existingMode : 'cc';
            resolvedProvider = String(existing.api || existing.source || '').trim();
            resolvedUrl = String(existing['api-url'] || existing['base-url'] || '').trim();
            if (!resolvedKey) {
                resolvedKey = String(existing['proxy-password'] || '').trim();
            }
            resolvedSecretId = String(existing['secret-id'] || '').trim();
            networkProxy = String(existing['network-proxy'] || '').trim();
            siliconflowEndpoint = String(existing['siliconflow-endpoint'] || '').trim();
        }

        if (!resolvedProvider) {
            return { ok: false, error: t`Please select a provider first.` };
        }

        let probeSource = '';
        let requireUrl = false;
        let requireKeyIfNoUrl = false;

        if (resolvedMode === EMBEDDING_MODE_NAME) {
            const spec = resolveQuickEmbedSpec(resolvedProvider);
            if (!spec) {
                return { ok: false, error: t`Unsupported provider: ${resolvedProvider}` };
            }
            if (spec.source === 'transformers' || spec.source === 'webllm' || spec.source === 'koboldcpp' || spec.source === 'nomicai' || spec.source === 'workers_ai' || spec.source === 'vertexai') {
                return { ok: false, error: t`Model list is not supported for this provider.` };
            }
            probeSource = spec.probeSource;
            requireUrl = spec.requireUrl;
            requireKeyIfNoUrl = Boolean(spec.secretKey);
        } else if (resolvedMode === RERANK_MODE_NAME) {
            const spec = resolveQuickRerankSpec(resolvedProvider);
            if (!spec) {
                return { ok: false, error: t`Unsupported provider: ${resolvedProvider}` };
            }
            probeSource = spec.probeSource;
            if (!resolvedUrl && spec.defaultUrl) {
                resolvedUrl = spec.defaultUrl;
            }
            requireUrl = spec.requireUrl;
            requireKeyIfNoUrl = Boolean(spec.secretKey);
        } else {
            const spec = resolveQuickProviderSpec(resolvedProvider);
            if (spec) {
                probeSource = spec.api;
                requireUrl = spec.requireUrl;
                requireKeyIfNoUrl = spec.api !== chat_completion_sources.CUSTOM;
            } else {
                // 兼容已保存的其他 CC 厂商配置探测
                probeSource = resolveChatSourceFromApiAlias(resolvedProvider, resolvedProvider.toLowerCase());
                requireUrl = probeSource === chat_completion_sources.CUSTOM;
                requireKeyIfNoUrl = probeSource !== chat_completion_sources.CUSTOM;
            }
        }

        if (requireUrl && !resolvedUrl) {
            return { ok: false, error: t`API URL is required for this provider.` };
        }
        if (resolvedUrl && !isValidHttpUrl(resolvedUrl)) {
            return { ok: false, error: t`Invalid API URL. Please include http:// or https://.` };
        }
        if (requireKeyIfNoUrl && !resolvedUrl && !resolvedKey && !resolvedSecretId && !targetProfileId) {
            return { ok: false, error: t`API key is required to fetch models.` };
        }

        try {
            const resp = await fetch('/api/backends/chat-completions/probe-models', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    mode: resolvedMode,
                    chat_completion_source: probeSource,
                    custom_url: resolvedUrl,
                    api_key: resolvedKey,
                    secret_id: resolvedSecretId,
                    allow_saved_secret: Boolean(targetProfileId),
                    ...(networkProxy ? { network_proxy: networkProxy } : {}),
                    ...(siliconflowEndpoint ? { siliconflow_endpoint: siliconflowEndpoint } : {}),
                }),
            });

            let data = null;
            try {
                data = await resp.json();
            } catch {
                data = null;
            }

            if (!resp.ok || data?.error) {
                const status = Number(data?.status || resp.status || 0);
                if (status === 401 || status === 403) {
                    return { ok: false, error: t`Authentication failed. Please check your API key.` };
                }
                if (status === 404) {
                    return { ok: false, error: t`Models endpoint not found (404). Please check your API URL.` };
                }
                if (status === 504) {
                    return { ok: false, error: t`Fetching models timed out. Please check your network or API URL.` };
                }
                if (status === 400 && String(data?.message || '').toLowerCase().includes('api key')) {
                    return { ok: false, error: t`API key is required to fetch models.` };
                }
                if (status === 400 && String(data?.message || '').toLowerCase().includes('not supported')) {
                    return { ok: false, error: t`Model list is not supported for this provider.` };
                }
                return { ok: false, error: t`Failed to fetch models (HTTP ${status || 'ERR'}).` };
            }

            const models = Array.isArray(data?.models)
                ? data.models.map((item) => String(item || '').trim()).filter(Boolean)
                : [];
            return { ok: true, models };
        } catch (error) {
            console.warn('[connection-manager] fetchModels request failed:', error);
            return { ok: false, error: t`Network error while fetching models.` };
        }
    }

    /**
     * 快速新建连接配置（支持 cc 对话 / embed 向量嵌入 / rerank 重排），安全写入密钥并双向同步顶栏插头。
     * @param {{ mode?: 'cc' | 'embed' | 'rerank', name?: string, provider?: string, apiUrl?: string, apiKey?: string, model?: string, assignTo?: 'main' | 'auxiliary' | 'both' | 'none' }} [input]
     */
    async function createQuickProfile(input = {}) {
        const cm = extension_settings.connectionManager;
        const rawName = DOMPurify.sanitize(String(input?.name ?? '')).trim();
        if (!rawName) {
            return { ok: false, error: t`Name cannot be empty.` };
        }
        if (rawName === NONE || cm.profiles.some((p) => String(p?.name || '').trim() === rawName)) {
            return { ok: false, error: t`A profile with the same name already exists.` };
        }

        const rawMode = String(input?.mode || 'cc').trim().toLowerCase();
        const targetMode = rawMode === EMBEDDING_MODE_NAME || rawMode === RERANK_MODE_NAME ? rawMode : 'cc';
        const rawProvider = String(input?.provider ?? '').trim();
        const trimmedUrl = String(input?.apiUrl ?? '').trim();
        const trimmedModel = String(input?.model ?? '').trim();
        const trimmedKey = String(input?.apiKey ?? '').trim();

        // ---- embed / rerank 配置：严格按原版 embed-rerank-core.js + src/vectors/* 契约入库 ----
        if (targetMode === EMBEDDING_MODE_NAME || targetMode === RERANK_MODE_NAME) {
            const spec = targetMode === EMBEDDING_MODE_NAME
                ? resolveQuickEmbedSpec(rawProvider)
                : resolveQuickRerankSpec(rawProvider);
            if (!spec) {
                const providerLabel = rawProvider || '(empty)';
                return { ok: false, error: t`Unsupported provider: ${providerLabel}` };
            }

            const effectiveUrl = trimmedUrl || spec.defaultUrl || '';
            if (spec.requireUrl && !effectiveUrl) {
                return { ok: false, error: t`API URL is required for this provider.` };
            }
            if (effectiveUrl && !isValidHttpUrl(effectiveUrl)) {
                return { ok: false, error: t`Invalid API URL. Please include http:// or https://.` };
            }

            const effectiveModel = trimmedModel || spec.defaultModel || '';
            /** @type {Record<string, any>} */
            const profile = {
                id: uuidv4(),
                mode: targetMode,
                name: rawName,
                source: spec.source,
            };
            if (effectiveModel) {
                profile.model = effectiveModel;
            }

            if (effectiveUrl) {
                // Luker 向量/重排后端约定：指定 api-url（reverse_proxy）时使用 proxy-password 鉴权
                profile['api-url'] = effectiveUrl;
                if (trimmedKey) {
                    profile['proxy-password'] = trimmedKey;
                }
            } else if (trimmedKey && spec.secretKey) {
                // 官方默认端点写入服务端密钥库，并静默恢复原 active secret，绝不串主聊天 Key
                const prevActiveSecretId = getActiveSecretIdForKey(spec.secretKey);
                let secretId = '';
                try {
                    const writtenId = await writeSecret(spec.secretKey, trimmedKey, rawName, { allowEmpty: false });
                    if (!writtenId) {
                        return { ok: false, error: t`Failed to store API key in server secret store.` };
                    }
                    secretId = String(writtenId);
                } catch (error) {
                    console.warn('[connection-manager] createQuickProfile writeSecret failed:', error);
                    return { ok: false, error: t`Failed to store API key in server secret store.` };
                }
                if (prevActiveSecretId && prevActiveSecretId !== secretId) {
                    await restoreActiveSecretSilently(spec.secretKey, prevActiveSecretId);
                }
                profile['secret-id'] = secretId;
            }

            compactProfile(profile, targetMode);
            cm.profiles.push(/** @type {ConnectionProfile} */ (profile));
            saveSettingsDebounced();
            if (targetMode === EMBEDDING_MODE_NAME && embedSelect) {
                renderProfileSelect(embedSelect, EMBEDDING_MODE_NAME, editingEmbedId);
            } else if (targetMode === RERANK_MODE_NAME && rerankSelect) {
                renderProfileSelect(rerankSelect, RERANK_MODE_NAME, editingRerankId);
            }
            await eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
            notifyWorkbench();
            return { ok: true, profile: serializePublicProfile(profile, cm) };
        }

        // ---- cc（Chat Completion）配置 ----
        const spec = resolveQuickProviderSpec(rawProvider);
        if (!spec) {
            const providerLabel = rawProvider || '(empty)';
            return { ok: false, error: t`Unsupported provider: ${providerLabel}` };
        }

        if (spec.requireUrl && !trimmedUrl) {
            return { ok: false, error: t`API URL is required for OpenAI-compatible provider.` };
        }
        if (trimmedUrl && !isValidHttpUrl(trimmedUrl)) {
            return { ok: false, error: t`Invalid API URL. Please include http:// or https://.` };
        }

        const assign = String(input?.assignTo ?? 'none').trim().toLowerCase();
        const shouldPreserveActiveSecret = assign !== 'main' && assign !== 'both';
        let secretId = '';
        if (trimmedKey) {
            // 服务端 writeSecret 会把新密钥设为当前槽位 active；若本次并非设为主聊天（仅后台/备用），
            // 必须先记下原 active secret id 并在写入后静默恢复，防止同类型多中转站串 Key 导致主聊天 401。
            const prevActiveSecretId = shouldPreserveActiveSecret
                ? getActiveSecretIdForKey(spec.secretKey)
                : '';
            try {
                const writtenId = await writeSecret(spec.secretKey, trimmedKey, rawName, { allowEmpty: false });
                if (!writtenId) {
                    return { ok: false, error: t`Failed to store API key in server secret store.` };
                }
                secretId = String(writtenId);
            } catch (error) {
                console.warn('[connection-manager] createQuickProfile writeSecret failed:', error);
                return { ok: false, error: t`Failed to store API key in server secret store.` };
            }
            if (shouldPreserveActiveSecret && prevActiveSecretId && prevActiveSecretId !== secretId) {
                await restoreActiveSecretSilently(spec.secretKey, prevActiveSecretId);
            }
        }

        /** @type {ConnectionProfile} */
        const profile = {
            id: uuidv4(),
            mode: 'cc',
            name: rawName,
            api: spec.api,
            'custom-models': (spec.api === chat_completion_sources.CUSTOM && trimmedModel)
                ? JSON.stringify([trimmedModel])
                : '[]',
            exclude: [],
        };
        if (trimmedModel) {
            profile.model = trimmedModel;
        }
        if (trimmedUrl) {
            profile[spec.urlField] = trimmedUrl;
        }
        if (secretId) {
            profile['secret-id'] = secretId;
        }
        normalizeConnectionProfile(profile);

        cm.profiles.push(profile);
        saveSettingsDebounced();
        renderConnectionProfiles(profiles);
        await eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);

        if (assign === 'auxiliary' || assign === 'both') {
            await setAuxiliaryConfig({ profileName: profile.name });
        }
        if (assign === 'main' || assign === 'both') {
            const switched = await selectMainProfile(profile.id);
            if (!switched.ok) {
                console.warn('[connection-manager] createQuickProfile created profile but failed to activate as main:', switched.error);
            }
        } else if (assign !== 'auxiliary') {
            notifyWorkbench();
        }

        return { ok: true, profile: serializePublicProfile(profile, cm) };
    }

    /**
     * 删除指定 ID 的连接配置（支持 cc / tc / embed / rerank），若命中当前主聊天或后台模型则同步清零，并刷新插头与工作台。
     * @param {string} profileId
     * @param {{ confirm?: boolean }} [options]
     */
    async function deleteProfile(profileId, { confirm = false } = {}) {
        const targetId = String(profileId ?? '').trim();
        if (!targetId) {
            return { ok: false, error: t`Profile ID is required.` };
        }

        const cm = extension_settings.connectionManager;
        const index = cm.profiles.findIndex((p) => p.id === targetId);
        if (index === -1) {
            return { ok: false, error: t`Profile not found.` };
        }

        const profile = cm.profiles[index];
        if (confirm) {
            const approved = await Popup.show.confirm(t`Are you sure you want to delete the selected profile?`, profile.name);
            if (!approved) {
                return { ok: false, cancelled: true };
            }
        }

        const removedMode = resolveProfileMode(profile);
        const removedName = String(profile.name || '').trim();
        const wasMain = cm.selectedProfile === targetId;
        const wasAuxiliary = (removedMode === 'cc' || removedMode === 'tc')
            && Boolean(removedName)
            && cm.auxiliaryProfile === removedName;

        cm.profiles.splice(index, 1);
        if (wasMain) {
            cm.selectedProfile = null;
        }
        if (wasAuxiliary) {
            cm.auxiliaryProfile = '';
        }
        saveSettingsDebounced();

        if (removedMode === EMBEDDING_MODE_NAME) {
            if (editingEmbedId === targetId) {
                editingEmbedId = '';
            }
            refreshEmbedSelect();
        } else if (removedMode === RERANK_MODE_NAME) {
            if (editingRerankId === targetId) {
                editingRerankId = '';
            }
            refreshRerankSelect();
        } else {
            renderConnectionProfiles(profiles);
            await renderDetailsContent(detailsContent);
            toggleProfileSpecificButtons();
        }

        await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, profile);
        if (wasMain) {
            await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
        }
        if (wasAuxiliary) {
            await eventSource.emit(event_types.SETTINGS_UPDATED);
        }
        notifyWorkbench();

        return { ok: true, id: profile.id, name: removedName, mode: removedMode, wasMain, wasAuxiliary };
    }

    /**
     * 展开顶栏插头抽屉（#rm_api_block）并切到指定页签（默认 Chat 页签），供高级配置直达。
     * @param {'chat' | 'embed' | 'rerank'} [mode='chat']
     */
    function openPlugDrawer(mode = 'chat') {
        const panel = rmApiBlock || document.getElementById('rm_api_block');
        const iconEl = document.getElementById('API-status-top');
        const toggleEl = iconEl?.closest?.('.drawer-toggle') || iconEl;
        if (!panel && !toggleEl) {
            return false;
        }
        if (panel && !panel.classList.contains('openDrawer')) {
            if (iconEl) {
                iconEl.click();
            } else if (toggleEl) {
                toggleEl.click();
            }
        }
        const targetTab = mode === EMBEDDING_MODE_NAME || mode === RERANK_MODE_NAME ? mode : 'chat';
        setActiveMode(targetTab);
        return true;
    }

    getContext()?.registerExtensionApi?.(MODULE_NAME, {
        listProfiles,
        getState,
        selectMainProfile,
        setAuxiliaryConfig,
        fetchModels,
        createQuickProfile,
        deleteProfile,
        openPlugDrawer,
    });

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile',
        helpString: 'Switch to a connection profile or return the name of the current profile in no argument is provided. Use <code>&lt;None&gt;</code> to switch to no profile.',
        returns: 'name of the profile',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Name of the connection profile',
                enumProvider: profilesProvider,
                isRequired: false,
            }),
        ],
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'await',
                description: 'Wait for the connection profile to be applied before returning.',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'true',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'timeout',
                description: 'Maximum time to wait for the API connection to be established, in milliseconds. Set to 0 to disable. Only applies when await=true.',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
                defaultValue: '2000',
            }),
        ],
        callback: async (args, value) => {
            if (!value || typeof value !== 'string') {
                const selectedProfile = extension_settings.connectionManager.selectedProfile;
                const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
                if (!profile) {
                    return NONE;
                }
                return profile.name;
            }

            if (value === NONE) {
                profiles.selectedIndex = 0;
                profiles.dispatchEvent(new Event('change'));
                return NONE;
            }

            const profile = findProfileByName(value);

            if (!profile) {
                return '';
            }

            const shouldAwait = !isFalseBoolean(String(args?.await));
            const awaitPromise = new Promise((resolve) => eventSource.once(event_types.CONNECTION_PROFILE_LOADED, resolve));

            profiles.selectedIndex = Array.from(profiles.options).findIndex(o => o.value === profile.id);
            profiles.dispatchEvent(new Event('change'));

            if (shouldAwait) {
                await awaitPromise;

                // We should also await the connection to be established
                const parsedTimeout = parseInt(args?.timeout?.toString());
                const timeout = !isNaN(parsedTimeout) ? Math.max(0, parsedTimeout) : 2000;
                if (timeout > 0) {
                    await waitUntilCondition(() => online_status !== 'no_connection', timeout, 100, { rejectOnTimeout: false });
                }
            }

            return profile.name;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-list',
        helpString: 'List all connection profile names.',
        returns: 'list of profile names',
        callback: () => JSON.stringify(extension_settings.connectionManager.profiles.map(p => p.name)),
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-create',
        returns: 'name of the new profile',
        helpString: 'Create a new connection profile using the current settings.',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'name of the new connection profile',
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        callback: async (_args, name) => {
            if (!name || typeof name !== 'string') {
                toastr.warning('Please provide a name for the new connection profile.');
                return '';
            }
            const profile = await createConnectionProfile(name);
            if (!profile) {
                return '';
            }
            extension_settings.connectionManager.profiles.push(profile);
            extension_settings.connectionManager.selectedProfile = profile.id;
            saveSettingsDebounced();
            renderConnectionProfiles(profiles);
            await renderDetailsContent(detailsContent);
            await eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
            return profile.name;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-update',
        helpString: 'Update the selected connection profile.',
        callback: async () => {
            const selectedProfile = extension_settings.connectionManager.selectedProfile;
            const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
            if (!profile) {
                toastr.warning('No profile selected.');
                return '';
            }
            const oldProfile = structuredClone(profile);
            await updateConnectionProfile(profile);
            await renderDetailsContent(detailsContent);
            saveSettingsDebounced();
            await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
            return profile.name;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-get',
        helpString: 'Get the details of the connection profile. Returns the selected profile if no argument is provided.',
        returns: 'object of the selected profile',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Name of the connection profile',
                enumProvider: profilesProvider,
                isRequired: false,
            }),
        ],
        callback: async (_args, value) => {
            if (!value || typeof value !== 'string') {
                const selectedProfile = extension_settings.connectionManager.selectedProfile;
                const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
                if (!profile) {
                    return '';
                }
                return JSON.stringify(profile);
            }

            const profile = findProfileByName(value);
            if (!profile) {
                return '';
            }
            return JSON.stringify(profile);
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-genstream',
        callback: generateStreamCallback,
        returns: t`generated text`,
        namedArgumentList: [
            new SlashCommandNamedArgument(
                'lock', t`lock user input during generation`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'off', commonEnumProviders.boolean('onOff')(),
            ),
            SlashCommandNamedArgument.fromProps({
                name: 'profile',
                description: t`connection profile ID to use for generation`,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: commonEnumProviders.connectionProfiles(),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'reasoning',
                description: t`include formatted reasoning in the output`,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumProvider: commonEnumProviders.boolean('trueFalse'),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'system',
                description: t`system prompt at the start`,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'length',
                description: t`API response length in tokens`,
                typeList: [ARGUMENT_TYPE.NUMBER],
                defaultValue: '2048',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'generating',
                description: t`label/title for the generation display`,
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: 'Generating...',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'completed',
                description: t`updated label/title for when generation completes`,
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: 'Generated',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'delay',
                description: t`auto-hide delay in ms after generation completes. Use "infinite" or negative to keep until manually closed`,
                typeList: [ARGUMENT_TYPE.NUMBER],
                defaultValue: '3000',
                enumList: [
                    new SlashCommandEnumValue('infinite', 'Keep the streaming display open until manually closed', 'command', '♾️'),
                    new SlashCommandEnumValue('any delay in seconds', null, 'number', '⌚', () => true, input => input),
                ],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'stop',
                description: t`show a stop button on the streaming display that aborts generation when clicked`,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'true',
                enumProvider: commonEnumProviders.boolean('trueFalse'),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'onStop',
                description: t`closure to execute when the stop button is clicked (in addition to aborting the request)`,
                typeList: [ARGUMENT_TYPE.CLOSURE],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'onComplete',
                description: t`closure to execute after generation completes successfully`,
                typeList: [ARGUMENT_TYPE.CLOSURE],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'prompt',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
            }),
        ],
        helpString: `
            <div>
                ${t`Generates text using Connection Manager with streaming display. Shows live generation progress including reasoning (thinking) and content.`}
            </div>
            <div>
                ${t`Requires Connection Manager extension. Uses the currently selected profile or the specified profile= argument.`}
            </div>
            <div>
                ${t`Use reasoning=true to include formatted reasoning in the output (using the defined reasoning template). This can be parsed later with /reasoning-parse.`}
            </div>
            <div>
                ${t`Use delay to control auto-hide behavior: number (ms), "infinite", or negative to keep the display open until manually closed. The display shows a green LED when complete.`}
            </div>
            <div>
                ${t`A stop button is shown by default (stop=true). Click it to abort generation and return whatever was streamed so far. Use stop=false to hide the stop button.`}
            </div>
            <div>
                ${t`Use onStop and onComplete closures for custom behavior when generation is stopped or completes.`}
            </div>
            <div>
                ${t`Example: <pre><code>/profile-genstream profile=my-profile-id reasoning=true Summarize the following text</code></pre>`}
            </div>
            <div>
                ${t`Example with infinite display: <pre><code>/profile-genstream delay=infinite Tell me a story</code></pre>`}
            </div>
            <div>
                ${t`Example with custom stop handler: <pre><code>/profile-genstream onStop={: /echo "Generation stopped!" :} Tell me a story</code></pre>`}
            </div>
        `,
    }));
}
