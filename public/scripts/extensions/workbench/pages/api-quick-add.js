// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Section 2 inline Quick-Add connection form with capability-driven fields,
// cancellable draft model-list probing, and Connection Manager handoff.

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../../lens-shared/util.js';
import { button, link, pillTag, segmented, select } from '../ui/components.js';
import { icon } from '../icons.js';
import { CHATGPT_USAGE_URL, resolveExternalAuthTransport } from '../../../lib/chatgpt-plan.js';
import { createChatGPTPlanClient } from '../../../lib/chatgpt-plan-client.js';

const MODE_OPTIONS = [
    { value: 'chat', label: () => i18n('Chat') },
    { value: 'embed', label: () => i18n('Embedding') },
    { value: 'rerank', label: () => i18n('Rerank') },
];

const LOCAL_PROVIDER_IDS = new Set([
    'ollama',
    'llamacpp',
    'vllm',
    'koboldcpp',
    'transformers',
    'webllm',
]);

const PROBE_ERROR_KEYS = {
    invalid_url: 'Server URL must be a valid http:// or https:// URL.',
    url_credentials_forbidden: 'Server URL must not contain embedded usernames or passwords.',
    invalid_proxy_url: 'Invalid network proxy URL.',
    auth_failed: 'Authentication failed. Check your API key and endpoint.',
    endpoint_not_found: 'Model list endpoint was not found at this URL.',
    response_too_large: 'Model list response exceeds the 10 MiB size limit.',
    invalid_json: 'Model endpoint did not return valid JSON.',
    connection_failed: 'Failed to connect to the model endpoint.',
    unsupported_source: 'Model listing is not supported for this provider.',
    missing_api_key: 'API key is required to fetch models for this provider.',
    missing_url: 'Server URL is required for this provider.',
    invalid_request: 'Invalid model probe request parameters.',
    webllm_unavailable: 'WebLLM is not available in this browser.',
    unavailable: 'Connection Manager is not available yet',
    aborted: 'Model fetch cancelled.',
};

/**
 * Translate a draft model-probe error code into a localized UI message.
 *
 * @param {string} code
 * @param {{ status?: number }} [extra]
 * @returns {string}
 */
export function translateProbeErrorCode(code, extra = {}) {
    const norm = String(code || '').trim();
    if (norm === 'upstream_http_error' || /^http_\d+$/.test(norm)) {
        const status = Number(extra?.status || (norm.startsWith('http_') ? norm.slice(5) : 0));
        if (Number.isFinite(status) && status > 0) {
            return i18nFormat('Model endpoint returned HTTP ${0}.', status);
        }
        return i18n('Model endpoint returned an HTTP error.');
    }
    const key = PROBE_ERROR_KEYS[norm];
    return key ? i18n(key) : i18n('Failed to fetch model list.');
}

function isLoopbackHostname(hostname) {
    const bare = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!bare) return false;
    if (bare === 'localhost' || bare.endsWith('.localhost') || bare === 'ip6-localhost' || bare === 'ip6-loopback') {
        return true;
    }
    if (bare === '::1' || bare === '::' || bare === '0.0.0.0') return true;
    if (/^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(bare)) return true;
    return false;
}

/**
 * Determine whether a provider or entered URL targets a local loopback service.
 *
 * @param {object | null} provider
 * @param {string} apiUrl
 * @returns {boolean}
 */
export function isLocalProviderOrEndpoint(provider, apiUrl) {
    if (provider && LOCAL_PROVIDER_IDS.has(String(provider.id || '').trim())) {
        return true;
    }
    const trimmed = String(apiUrl || '').trim();
    if (!trimmed) return false;
    try {
        return isLoopbackHostname(new URL(trimmed).hostname);
    } catch {
        return false;
    }
}

/**
 * Validate a Quick-Add draft before initiating a remote model-list probe.
 *
 * @param {{ mode?: string, provider?: object | null, apiUrl?: string }} spec
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateDraftForProbe({ provider, apiUrl = '' } = {}) {
    if (!provider) {
        return { ok: false, message: translateProbeErrorCode('unsupported_source') };
    }
    if (provider.supportsModelList === false) {
        return { ok: false, message: translateProbeErrorCode('unsupported_source') };
    }
    const cleanUrl = String(apiUrl || '').trim();
    if (provider.requiresUrl && !cleanUrl) {
        return { ok: false, message: translateProbeErrorCode('missing_url') };
    }
    if (cleanUrl) {
        if (!provider.supportsUrlOverride) {
            return { ok: false, message: translateProbeErrorCode('invalid_request') };
        }
        let parsed;
        try {
            parsed = new URL(cleanUrl);
        } catch {
            return { ok: false, message: translateProbeErrorCode('invalid_url') };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { ok: false, message: translateProbeErrorCode('invalid_url') };
        }
        if (parsed.username !== '' || parsed.password !== '') {
            return { ok: false, message: translateProbeErrorCode('url_credentials_forbidden') };
        }
    }
    return { ok: true };
}

function parseNonNegativeInt(raw) {
    const n = Number(String(raw ?? '').trim());
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
}

function parseNonNegativeFinite(raw) {
    const str = String(raw ?? '').trim();
    if (!str) return 0;
    const n = Number(str);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n;
}

function parsePositiveIntOrDefault(raw, fallback = 3) {
    const str = String(raw ?? '').trim();
    if (!str) return fallback;
    const n = Number(str);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.round(n);
}

function defaultApiBridge(app) {
    const callRead = (name, ...args) => {
        if (typeof app?.[name] === 'function') return app[name](...args);
        if (typeof app?.source?.[name] === 'function') return app.source[name](...args);
        return null;
    };
    const callWrite = async (name, ...args) => {
        if (typeof app?.[name] === 'function') return app[name](...args);
        if (typeof app?.source?.[name] === 'function') {
            if (typeof app?.runExclusiveWrite === 'function') {
                const run = await app.runExclusiveWrite(() => app.source[name](...args));
                if (run.busy) return { ok: false, busy: true, error: i18n('Another change is in progress — please wait a moment') };
                return run.value;
            }
            return app.source[name](...args);
        }
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    };
    return {
        getQuickProviderCatalog: (mode) => callRead('getQuickProviderCatalog', mode) || [],
        listSavedSecrets: (secretKey) => callRead('listSavedSecrets', secretKey) || [],
        openSecretManager: (secretKey = null) => callRead('openSecretManager', secretKey) ?? Promise.resolve(false),
        listModelsForDraft: (spec, opts) => callRead('listModelsForDraft', spec, opts)
            ?? Promise.resolve({ ok: false, code: 'unavailable', message: 'Connection Manager is not available yet' }),
        createQuickApiProfile: (spec) => callWrite('createQuickApiProfile', spec),
        updateQuickApiProfile: (spec) => callWrite('updateQuickApiProfile', spec),
        openPlugDrawer: (mode, profileId = '') => {
            if (typeof app?.openPlugDrawer === 'function') {
                return profileId ? app.openPlugDrawer(mode, profileId) : app.openPlugDrawer(mode);
            }
            if (typeof app?.openConnectionManager === 'function') return app.openConnectionManager();
            return false;
        },
        getRequestHeaders: () => {
            const ctx = app?.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
            const headers = typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
            return { 'Content-Type': 'application/json', ...headers };
        },
    };
}

/**
 * Inline Quick-Add and inline-edit form controller for Chat, Embedding, and Rerank connections.
 *
 * @param {object} app
 * @param {{
 *   hasChatProfiles?: () => boolean,
 *   onCreated?: (profile: object, spec: object) => void,
 *   onUpdated?: (profile: object, spec: object) => void,
 *   onCancel?: () => void,
 *   initialMode?: 'chat' | 'embed' | 'rerank',
 * }} [options]
 */
export function createApiQuickAddForm(app, {
    hasChatProfiles = () => false,
    onCreated = null,
    onUpdated = null,
    onCancel = null,
    initialMode = 'chat',
} = {}) {
    const bridge = defaultApiBridge(app);
    const el = h('div', { class: 'wb-api-form-slot' });

    let openState = false;
    let intent = 'create';
    let editingId = '';
    let editingOriginalName = '';
    let editingProfileMode = 'cc';
    let editingHasSecret = false;
    let editingIsCatalog = true;
    let editingRawSource = '';
    let editingInitialProvider = '';
    let editingInitialAuth = 'api_key';
    let alternateModel = '';
    let editingInitialNetworkProxy = '';
    let advancedOpen = false;
    let submitting = false;
    let fetchingModels = false;
    let probeController = null;
    let fetchedModels = null;
    let fetchError = '';
    let modelFilter = '';
    let formError = '';
    let destroyed = false;
    let providerSelectControl = null;
    let secretSelectControl = null;
    let planAccountsSignature = '';

    const draft = {
        mode: initialMode === 'embed' || initialMode === 'rerank' ? initialMode : 'chat',
        provider: '',
        responsesAuth: 'api_key',
        name: '',
        apiUrl: '',
        apiKey: '',
        secretId: '',
        model: '',
        assignAs: 'none',
        plainTextFunctionCalling: false,
        plainTextErrorRetry: false,
        plainTextRetryMaxAttempts: '3',
        rpmLimit: '',
        maxRequestRetries: '',
        requestTimeout: '',
        networkProxy: '',
    };

    function createInlineChatGPTPanel() {
        const statusDot = h('span', { class: 'wb-dot' });
        const statusText = h('span', { class: 'wb-api-chatgpt-status', dataset: { apiChatgptStatus: 'true' } });
        const statusRow = h('div', { class: 'wb-api-chatgpt-status-row', role: 'status', 'aria-live': 'polite' },
            statusDot,
            statusText);

        const callbackInput = h('input', {
            type: 'text',
            class: 'wb-api-input',
            autocomplete: 'off',
            placeholder: i18n('Paste the redirected URL here'),
            dataset: { apiChatgptCallback: 'true' },
            onKeydown: (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    submitManualCallback();
                }
            },
        });
        const completeBtn = button(i18n('Complete sign-in'), () => {
            submitManualCallback();
        }, { small: true, primary: true, className: 'wb-api-chatgpt-complete' });
        completeBtn.dataset.apiChatgptComplete = 'true';

        const manualRow = h('div', { class: 'wb-api-chatgpt-manual', hidden: true, dataset: { apiChatgptManual: 'true' } },
            callbackInput,
            completeBtn);

        const accountSelect = h('select', {
            class: 'lw-select',
            hidden: true,
            'aria-label': i18n('ChatGPT account'),
            dataset: { apiChatgptAccount: 'true' },
            onChange: () => {
                void planClient.switchAccount(accountSelect.value);
            },
        });

        const loginBtn = h('button', {
            type: 'button',
            class: 'wb-api-chatgpt-login',
            text: i18n('Continue with ChatGPT'),
            dataset: { apiChatgptLogin: 'true' },
            onClick: () => {
                const accountId = !accountSelect.hidden ? accountSelect.value : undefined;
                void planClient.signIn({ newAccount: false, accountId });
            },
        });

        const otherBtn = button(i18n('Use another ChatGPT account'), () => {
            void planClient.signIn({ newAccount: true });
        }, { small: true, className: 'wb-api-chatgpt-other' });
        otherBtn.hidden = true;
        otherBtn.dataset.apiChatgptOther = 'true';

        const logoutBtn = button(i18n('Sign out'), () => {
            void planClient.signOut();
        }, { small: true, ghost: true, className: 'wb-api-chatgpt-logout' });
        logoutBtn.hidden = true;
        logoutBtn.dataset.apiChatgptLogout = 'true';

        const usageLink = h('a', {
            class: 'wb-link wb-api-chatgpt-usage',
            href: CHATGPT_USAGE_URL,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: i18n('Manage usage'),
            dataset: { apiChatgptUsage: 'true' },
            onClick: (e) => {
                const transport = resolveExternalAuthTransport(globalThis.window);
                if (transport === 'ios_bridge' || transport === 'harmony_bridge') {
                    e.preventDefault();
                    e.stopPropagation();
                    planClient.openUsage();
                }
            },
        });

        const actionsRow = h('div', { class: 'wb-api-chatgpt-actions' },
            loginBtn,
            otherBtn,
            logoutBtn,
            usageLink);

        const noteEl = h('div', {
            class: 'wb-note wb-api-chatgpt-note',
            text: i18n('Per OpenAI guidelines, this is for personal local or self-hosted use only. Your API keys and custom endpoints stay separate.'),
        });

        const root = h('div', {
            class: 'wb-api-chatgpt-box wb-api-field-full',
            dataset: { apiChatgptPanel: 'true' },
        }, statusRow, manualRow, accountSelect, actionsRow, noteEl);

        function submitManualCallback() {
            const rawUrl = String(callbackInput.value || '').trim();
            if (!rawUrl) {
                planClient.setMessage(i18n('Paste the full redirected URL from your browser first.'));
                callbackInput.focus();
                return;
            }
            void planClient.completeManualSignIn(rawUrl);
        }

        function resetTransient() {
            planAccountsSignature = '';
            callbackInput.value = '';
        }

        function render(state) {
            const locked = submitting || state.busy;
            statusDot.className = `wb-dot ${state.ready ? 'is-ready' : (state.pending ? 'is-pending' : '')}`.trim();
            statusText.textContent = state.message;

            manualRow.hidden = !state.pending;
            if (!state.pending) callbackInput.value = '';
            callbackInput.disabled = locked;
            completeBtn.disabled = locked;

            loginBtn.hidden = state.ready || state.pending;
            loginBtn.disabled = locked;

            accountSelect.hidden = state.pending || state.accounts.length < 2;
            accountSelect.disabled = locked || state.pending;
            const nextSignature = accountSelect.hidden
                ? ''
                : `${state.selected}|${state.accounts.map(entry => `${entry.id}:${entry.label}`).join('\n')}`;
            if (nextSignature !== planAccountsSignature) {
                planAccountsSignature = nextSignature;
                accountSelect.replaceChildren();
                if (!accountSelect.hidden) {
                    for (const entry of state.accounts) {
                        accountSelect.add(new Option(entry.label, entry.id, false, entry.id === state.selected));
                    }
                }
            }

            otherBtn.hidden = state.pending || state.accounts.length === 0;
            otherBtn.disabled = locked;

            logoutBtn.hidden = !state.connected && !state.pending;
            logoutBtn.disabled = submitting || state.signingOut;
            logoutBtn.textContent = state.pending ? i18n('Cancel sign-in') : i18n('Sign out');
        }

        return { root, render, resetTransient };
    }

    const planClient = createChatGPTPlanClient({
        getHeaders: () => bridge.getRequestHeaders(),
        translate: key => i18n(key),
        onStateChange: (state) => {
            planPanel.render(state);
        },
        onConnected: () => {
            app?.toast?.(i18n('You\'re using your ChatGPT plan'));
            if (openState && usesChatGPTPlan() && !submitting) {
                fetchError = '';
                fetchedModels = null;
                void handleFetchModels();
            }
        },
        onSwitched: ({ state }) => {
            resetModelProbeState();
            if (state.ready && openState && usesChatGPTPlan() && !submitting) {
                void handleFetchModels();
            } else if (openState) {
                paint();
            }
        },
        onSignedOut: () => {
            resetModelProbeState();
            if (openState) paint();
        },
    });
    const planPanel = createInlineChatGPTPanel();

    function syncChatGPTPlanActive() {
        const active = openState && usesChatGPTPlan();
        const changed = planClient.setEnabled(active);
        if (active && changed) {
            planPanel.resetTransient();
            void planClient.check(false);
        }
    }

    function catalogFor(mode) {
        const list = bridge.getQuickProviderCatalog(mode);
        return Array.isArray(list) ? list : [];
    }

    function currentProvider(catalog = catalogFor(draft.mode)) {
        if (intent === 'edit' && !editingIsCatalog) {
            return null;
        }
        return catalog.find(p => p.id === draft.provider) || catalog[0] || null;
    }

    function isResponsesProvider() {
        return draft.mode === 'chat' && draft.provider === 'openai_responses';
    }

    function usesChatGPTPlan() {
        return isResponsesProvider() && draft.responsesAuth === 'chatgpt';
    }

    // Hidden manual fields must not leak into plan probes or saves, even when
    // toggling an existing API-key connection to ChatGPT plan.
    function buildConnectionFields({ clearUrl = false } = {}) {
        if (usesChatGPTPlan()) return { responsesAuth: 'chatgpt' };
        const trimmedUrl = draft.apiUrl.trim();
        const trimmedKey = draft.apiKey.trim();
        const trimmedSecretId = !trimmedKey && (draft.mode === 'chat' || !trimmedUrl)
            ? String(draft.secretId || '').trim()
            : '';
        return {
            ...(isResponsesProvider() ? { responsesAuth: 'api_key' } : {}),
            ...(clearUrl || trimmedUrl ? { apiUrl: trimmedUrl } : {}),
            ...(trimmedKey ? { apiKey: trimmedKey } : {}),
            ...(trimmedSecretId ? { secretId: trimmedSecretId } : {}),
        };
    }

    function abortModelProbe() {
        if (probeController) {
            probeController.abort();
            probeController = null;
        }
        fetchingModels = false;
    }

    function resetModelProbeState() {
        abortModelProbe();
        fetchedModels = null;
        fetchError = '';
        modelFilter = '';
    }

    function resetDraft(nextMode = draft.mode) {
        resetModelProbeState();
        const safeMode = nextMode === 'embed' || nextMode === 'rerank' ? nextMode : 'chat';
        const catalog = catalogFor(safeMode);
        const first = catalog[0] || null;
        intent = 'create';
        editingId = '';
        editingOriginalName = '';
        editingProfileMode = safeMode === 'chat' ? 'cc' : safeMode;
        editingHasSecret = false;
        editingIsCatalog = true;
        editingRawSource = '';
        editingInitialProvider = '';
        editingInitialAuth = 'api_key';
        alternateModel = '';
        editingInitialNetworkProxy = '';
        advancedOpen = false;
        draft.mode = safeMode;
        draft.provider = first?.id || '';
        draft.responsesAuth = 'api_key';
        draft.name = '';
        draft.apiUrl = '';
        draft.apiKey = '';
        draft.secretId = '';
        draft.model = first?.defaultModel || '';
        draft.assignAs = safeMode === 'chat' ? (hasChatProfiles() ? 'auxiliary' : 'main') : 'none';
        draft.plainTextFunctionCalling = false;
        draft.plainTextErrorRetry = false;
        draft.plainTextRetryMaxAttempts = '3';
        draft.rpmLimit = '';
        draft.maxRequestRetries = '';
        draft.requestTimeout = '';
        draft.networkProxy = '';
        formError = '';
    }

    function loadEditDraft(profile, mode) {
        resetModelProbeState();
        const safeMode = mode === 'embed' || mode === 'rerank' ? mode : 'chat';
        const catalog = catalogFor(safeMode);
        const rawSource = String(profile?.api || profile?.source || '').trim();
        const rawProfileMode = String(profile?.mode || (safeMode === 'chat' ? 'cc' : safeMode)).trim().toLowerCase();
        const inCatalog = catalog.some(p => p.id === rawSource);

        intent = 'edit';
        editingId = String(profile?.id || '');
        editingOriginalName = String(profile?.name || '').trim();
        editingProfileMode = rawProfileMode || (safeMode === 'chat' ? 'cc' : safeMode);
        editingHasSecret = Boolean(profile?.hasSecret);
        editingRawSource = rawSource;
        editingIsCatalog = safeMode === 'chat'
            ? (editingProfileMode !== 'tc' && inCatalog)
            : inCatalog;
        editingInitialProvider = editingIsCatalog ? rawSource : '';
        editingInitialNetworkProxy = String(profile?.networkProxy || '').trim();
        advancedOpen = false;

        draft.mode = safeMode;
        draft.provider = editingIsCatalog ? rawSource : '';
        draft.responsesAuth = isResponsesProvider() && profile?.responsesAuth === 'chatgpt' ? 'chatgpt' : 'api_key';
        editingInitialAuth = draft.responsesAuth;
        alternateModel = '';
        draft.name = editingOriginalName;
        draft.apiUrl = String(profile?.apiUrl || '').trim();
        const loadedProvider = currentProvider();
        if (editingIsCatalog && loadedProvider && !loadedProvider.supportsUrlOverride) {
            draft.apiUrl = '';
        }
        draft.apiKey = '';
        draft.secretId = '';
        draft.model = String(profile?.model || '').trim();
        draft.assignAs = 'none';
        draft.plainTextFunctionCalling = Boolean(profile?.plainTextFunctionCalling);
        draft.plainTextErrorRetry = Boolean(profile?.plainTextErrorRetry);
        draft.plainTextRetryMaxAttempts = String(parsePositiveIntOrDefault(profile?.plainTextRetryMaxAttempts, 3));
        draft.rpmLimit = Number(profile?.rpmLimit) > 0 ? String(Math.floor(Number(profile.rpmLimit))) : '';
        draft.maxRequestRetries = Number(profile?.maxRequestRetries) > 0 ? String(Math.floor(Number(profile.maxRequestRetries))) : '';
        draft.requestTimeout = Number(profile?.requestTimeout) > 0 ? String(Number(profile.requestTimeout)) : '';
        draft.networkProxy = String(profile?.networkProxy || '').trim();
        formError = '';
    }

    function syncDetailsOpenState() {
        const advDetails = el.querySelector('details[data-api-advanced="true"]');
        if (advDetails) {
            advancedOpen = Boolean(advDetails.open);
        }
    }

    function selectProvider(providerId) {
        syncDetailsOpenState();
        const prevProvider = currentProvider();
        resetModelProbeState();
        if (usesChatGPTPlan()) {
            draft.apiUrl = '';
            draft.apiKey = '';
            draft.secretId = '';
            draft.networkProxy = '';
            draft.model = '';
        }
        draft.responsesAuth = 'api_key';
        draft.secretId = '';
        alternateModel = '';
        draft.provider = String(providerId || '');
        const nextProvider = currentProvider();
        if (!draft.model || (prevProvider && draft.model === (prevProvider.defaultModel || ''))) {
            draft.model = nextProvider?.defaultModel || '';
        }
        if (nextProvider && !nextProvider.supportsUrlOverride) {
            draft.apiUrl = '';
        }
        formError = '';
        syncChatGPTPlanActive();
        paint();
    }

    function selectResponsesAuth(auth) {
        if (submitting || auth === draft.responsesAuth) return;
        syncDetailsOpenState();
        resetModelProbeState();
        draft.responsesAuth = auth === 'chatgpt' ? 'chatgpt' : 'api_key';
        if (draft.responsesAuth === 'chatgpt') {
            draft.secretId = '';
        }
        [draft.model, alternateModel] = [alternateModel, draft.model];
        formError = '';
        syncChatGPTPlanActive();
        paint();
    }

    function canForwardEditingProfileForProbe() {
        return Boolean(
            intent === 'edit'
            && editingId
            && !usesChatGPTPlan()
            && draft.responsesAuth === editingInitialAuth
            && !draft.apiKey.trim()
            && !String(draft.secretId || '').trim()
            && draft.provider === editingInitialProvider,
        );
    }

    async function handleFetchModels() {
        if (submitting || fetchingModels) return;
        syncDetailsOpenState();
        const provider = currentProvider();
        const forwardEditingProfile = canForwardEditingProfileForProbe();
        const check = validateDraftForProbe({
            mode: draft.mode,
            provider,
            apiUrl: usesChatGPTPlan() ? '' : draft.apiUrl,
        });
        if (!check.ok) {
            fetchError = check.message;
            fetchedModels = null;
            paint();
            return;
        }

        abortModelProbe();
        const controller = new AbortController();
        probeController = controller;
        fetchingModels = true;
        fetchError = '';
        fetchedModels = null;
        paint();

        try {
            const draftNetworkProxy = String(draft.networkProxy || '').trim();
            const includeDraftNetworkProxy = draft.mode === 'chat'
                && !usesChatGPTPlan()
                && (Boolean(draftNetworkProxy) || (forwardEditingProfile && Boolean(editingInitialNetworkProxy)));
            const res = await bridge.listModelsForDraft({
                mode: draft.mode,
                source: provider.id,
                ...buildConnectionFields(),
                ...(forwardEditingProfile ? { profileId: editingId } : {}),
                ...(includeDraftNetworkProxy ? { networkProxy: draftNetworkProxy } : {}),
            }, { signal: controller.signal });

            if (destroyed || probeController !== controller || controller.signal.aborted) {
                return;
            }
            probeController = null;
            fetchingModels = false;

            if (res?.ok) {
                fetchedModels = (Array.isArray(res.models) ? res.models : [])
                    .map(m => String(typeof m === 'string' ? m : (m?.id || m?.name || '')).trim())
                    .filter(Boolean);
            } else if (res?.code !== 'aborted') {
                fetchError = usesChatGPTPlan() && res?.message
                    ? String(res.message)
                    : translateProbeErrorCode(res?.code, { status: res?.status });
            }
            paint();
        } catch (err) {
            if (destroyed || probeController !== controller || controller.signal.aborted || err?.name === 'AbortError') {
                return;
            }
            probeController = null;
            fetchingModels = false;
            fetchError = translateProbeErrorCode(err?.code || 'connection_failed', { status: err?.status });
            paint();
        }
    }

    function buildChatAdvancedPayload() {
        const isCc = intent === 'create' || editingProfileMode !== 'tc';
        return {
            ...(isCc ? {
                plainTextFunctionCalling: Boolean(draft.plainTextFunctionCalling),
                plainTextErrorRetry: Boolean(draft.plainTextErrorRetry),
                plainTextRetryMaxAttempts: parsePositiveIntOrDefault(draft.plainTextRetryMaxAttempts, 3),
            } : {}),
            rpmLimit: parseNonNegativeInt(draft.rpmLimit),
            maxRequestRetries: parseNonNegativeInt(draft.maxRequestRetries),
            requestTimeout: parseNonNegativeFinite(draft.requestTimeout),
            ...(isCc && !usesChatGPTPlan() ? { networkProxy: String(draft.networkProxy || '').trim() } : {}),
        };
    }

    async function handleSubmit() {
        if (submitting) return;
        syncDetailsOpenState();
        const isEdit = intent === 'edit';
        const provider = currentProvider();
        if ((!isEdit || editingIsCatalog) && !provider) {
            formError = i18n('Please select a provider.');
            paint();
            return;
        }
        const name = draft.name.trim();
        if (!name) {
            formError = i18n('Connection name is required.');
            paint();
            return;
        }
        if (usesChatGPTPlan() && !draft.model.trim()) {
            formError = i18n('Enter or pick a model ID');
            paint();
            return;
        }
        const apiUrl = draft.apiUrl.trim();
        if ((!isEdit || editingIsCatalog) && provider?.requiresUrl && !apiUrl) {
            formError = translateProbeErrorCode('missing_url');
            paint();
            return;
        }

        submitting = true;
        formError = '';
        paint();

        const modelTrimmed = draft.model.trim();
        const fallbackError = isEdit
            ? i18n('Failed to update API connection')
            : i18n('Failed to save API connection');

        const spec = isEdit
            ? {
                id: editingId,
                mode: draft.mode,
                name,
                ...(editingIsCatalog && provider ? { source: provider.id, ...buildConnectionFields({ clearUrl: true }) } : {}),
                model: modelTrimmed,
                ...(draft.mode === 'chat' ? { advanced: buildChatAdvancedPayload() } : {}),
            }
            : {
                mode: draft.mode,
                name,
                source: provider.id,
                ...buildConnectionFields(),
                ...(modelTrimmed ? { model: modelTrimmed } : {}),
                assignAs: draft.mode === 'chat' ? draft.assignAs : 'none',
                ...(draft.mode === 'chat' ? { advanced: buildChatAdvancedPayload() } : {}),
            };

        try {
            const res = isEdit
                ? await bridge.updateQuickApiProfile(spec)
                : await bridge.createQuickApiProfile(spec);
            if (destroyed) return;
            if (res?.ok) {
                openState = false;
                const savedMode = draft.mode;
                resetDraft(savedMode);
                syncChatGPTPlanActive();
                app?.toast?.(isEdit
                    ? i18nFormat('Updated connection "${0}"', name)
                    : i18nFormat('Added connection "${0}"', name));
                if (isEdit) {
                    onUpdated?.(res.profile, spec);
                } else {
                    onCreated?.(res.profile, spec);
                }
                paint();
                return;
            }
            const errMsg = String(res?.error || fallbackError);
            if (!isEdit && res?.profile) {
                openState = false;
                resetDraft(draft.mode);
                syncChatGPTPlanActive();
                app?.toast?.(errMsg, { error: true });
                onCreated?.(res.profile, spec);
                paint();
                return;
            }
            formError = errMsg;
            app?.toast?.(errMsg, { error: true });
        } catch (err) {
            if (destroyed) return;
            const errMsg = String(err?.message || err || fallbackError);
            formError = errMsg;
            app?.toast?.(errMsg, { error: true });
        } finally {
            submitting = false;
            if (!destroyed) paint();
        }
    }

    function buildChatAdvancedSection() {
        if (draft.mode !== 'chat') return null;
        const isCc = intent === 'create' || editingProfileMode !== 'tc';
        const hasConfigured = Boolean(
            (isCc && draft.plainTextFunctionCalling)
            || parseNonNegativeInt(draft.rpmLimit) > 0
            || parseNonNegativeInt(draft.maxRequestRetries) > 0
            || parseNonNegativeFinite(draft.requestTimeout) > 0
            || (isCc && !usesChatGPTPlan() && String(draft.networkProxy || '').trim()),
        );

        const ptToggleEl = isCc
            ? h('label', { class: 'wb-api-check' },
                h('input', {
                    type: 'checkbox',
                    checked: Boolean(draft.plainTextFunctionCalling),
                    disabled: submitting,
                    dataset: { apiField: 'plainTextFunctionCalling' },
                    onChange: (e) => {
                        syncDetailsOpenState();
                        draft.plainTextFunctionCalling = Boolean(e.target.checked);
                        paint();
                    },
                }),
                h('span', { text: i18n('Plain-text Function Calling') }))
            : null;

        const ptRetryEl = isCc && draft.plainTextFunctionCalling
            ? h('label', { class: 'wb-api-check wb-api-check-sub' },
                h('input', {
                    type: 'checkbox',
                    checked: Boolean(draft.plainTextErrorRetry),
                    disabled: submitting,
                    dataset: { apiField: 'plainTextErrorRetry' },
                    onChange: (e) => {
                        syncDetailsOpenState();
                        draft.plainTextErrorRetry = Boolean(e.target.checked);
                        paint();
                    },
                }),
                h('span', { text: i18n('Retry malformed plain-text tool calls') }))
            : null;

        const ptAttemptsEl = isCc && draft.plainTextFunctionCalling && draft.plainTextErrorRetry
            ? h('label', { class: 'wb-api-field wb-api-field-sub' },
                h('span', { class: 'wb-api-label', text: i18n('Plain-text retry attempts') }),
                h('input', {
                    type: 'number',
                    min: '1',
                    step: '1',
                    class: 'wb-api-input',
                    value: draft.plainTextRetryMaxAttempts,
                    disabled: submitting,
                    dataset: { apiField: 'plainTextRetryMaxAttempts' },
                    onInput: (e) => { draft.plainTextRetryMaxAttempts = e.target.value; },
                }))
            : null;

        const rpmField = h('label', { class: 'wb-api-field' },
            h('span', { class: 'wb-api-label', text: i18n('Requests per minute (0 = unlimited)') }),
            h('input', {
                type: 'number',
                min: '0',
                step: '1',
                class: 'wb-api-input',
                value: draft.rpmLimit,
                placeholder: '0',
                disabled: submitting,
                dataset: { apiField: 'rpmLimit' },
                onInput: (e) => { draft.rpmLimit = e.target.value; },
            }));

        const timeoutField = h('label', { class: 'wb-api-field' },
            h('span', { class: 'wb-api-label', text: i18n('Request timeout (seconds, 0 = disabled)') }),
            h('input', {
                type: 'number',
                min: '0',
                step: 'any',
                class: 'wb-api-input',
                value: draft.requestTimeout,
                placeholder: '0',
                disabled: submitting,
                dataset: { apiField: 'requestTimeout' },
                onInput: (e) => { draft.requestTimeout = e.target.value; },
            }));

        const retriesField = h('label', { class: 'wb-api-field' },
            h('span', { class: 'wb-api-label', text: i18n('Max request retries') }),
            h('input', {
                type: 'number',
                min: '0',
                step: '1',
                class: 'wb-api-input',
                value: draft.maxRequestRetries,
                placeholder: '0',
                disabled: submitting,
                dataset: { apiField: 'maxRequestRetries' },
                onInput: (e) => { draft.maxRequestRetries = e.target.value; },
            }));

        const proxyField = isCc && !usesChatGPTPlan()
            ? h('label', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label', text: i18n('Network Proxy') }),
                h('input', {
                    type: 'text',
                    class: 'wb-api-input',
                    value: draft.networkProxy,
                    placeholder: 'http://127.0.0.1:7890',
                    autocomplete: 'off',
                    disabled: submitting,
                    dataset: { apiField: 'networkProxy' },
                    onInput: (e) => { draft.networkProxy = e.target.value; },
                }))
            : null;

        return h('details', {
            class: 'wb-api-adv-opt wb-api-field-full',
            open: advancedOpen || null,
            dataset: { apiAdvanced: 'true' },
            onToggle: (e) => { advancedOpen = Boolean(e.target.open); },
        },
        h('summary', { class: 'wb-api-url-sum' },
            icon('chevronRight', { size: 13, className: 'wb-api-aux-chev' }),
            h('span', { text: i18n('Advanced options') }),
            isCc && draft.plainTextFunctionCalling
                ? pillTag(i18n('Plain-text FC'), 'ok')
                : (hasConfigured ? pillTag(i18n('Configured'), '') : null)),
        h('div', { class: 'wb-api-adv-body' },
            ptToggleEl,
            ptRetryEl,
            ptAttemptsEl,
            h('div', { class: 'wb-api-adv-grid' },
                rpmField,
                timeoutField,
                retriesField,
                proxyField)));
    }

    function paint() {
        providerSelectControl?.destroy?.();
        providerSelectControl = null;
        secretSelectControl?.destroy?.();
        secretSelectControl = null;
        clear(el);
        if (!openState) return;

        const isEdit = intent === 'edit';
        const catalog = catalogFor(draft.mode);
        const provider = currentProvider(catalog);
        if ((!isEdit || editingIsCatalog) && provider && draft.provider !== provider.id) {
            draft.provider = provider.id;
        }

        const headerRowEl = isEdit
            ? h('div', { class: 'wb-api-mode-row wb-api-edit-head' },
                h('span', {
                    class: 'wb-api-edit-title',
                    text: i18nFormat('Editing "${0}"', editingOriginalName || draft.name || i18n('Unnamed connection')),
                }),
                link(
                    i18n('Open Connection Manager'),
                    () => bridge.openPlugDrawer(draft.mode, editingId),
                    { iconName: 'plug' },
                ))
            : h('div', { class: 'wb-api-mode-row' },
                segmented(
                    MODE_OPTIONS.map(opt => ({ value: opt.value, label: opt.label(), disabled: submitting })),
                    draft.mode,
                    (nextMode) => {
                        if (submitting) return;
                        resetDraft(nextMode);
                        syncChatGPTPlanActive();
                        paint();
                    },
                    { ariaLabel: i18n('Connection type'), className: 'wb-api-mode-seg' },
                ),
                link(i18n('More providers in Connection Manager'), () => bridge.openPlugDrawer(draft.mode), { iconName: 'plug' }));

        let providerFieldEl = null;
        if (!isEdit || editingIsCatalog) {
            const providerSelect = select(
                catalog.map(p => ({ value: p.id, label: p.label })),
                provider ? provider.id : draft.provider,
                (val) => selectProvider(val),
                {
                    ariaLabel: i18n('Provider'),
                    dataset: { apiField: 'provider' },
                    disabled: submitting,
                },
            );
            providerSelectControl = providerSelect;
            providerFieldEl = h('label', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label', text: i18n('Provider') }),
                providerSelect);
        } else {
            providerFieldEl = h('div', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label', text: i18n('Provider') }),
                h('div', { class: 'wb-api-readonly', text: editingRawSource || editingProfileMode }),
                h('div', { class: 'wb-note', text: i18n('Provider and endpoint for this connection are managed in Connection Manager.') }));
        }

        const nameInput = h('input', {
            type: 'text',
            class: 'wb-api-input',
            value: draft.name,
            placeholder: i18n('e.g. Fast Flash Helper'),
            autocomplete: 'off',
            dataset: { apiField: 'name' },
            disabled: submitting,
            onInput: (e) => { draft.name = e.target.value; },
        });

        const plan = usesChatGPTPlan();
        let authFieldEl = null;
        if (isResponsesProvider() && (provider?.supportsChatGPTPlan || plan)) {
            const authSeg = segmented(
                [
                    { value: 'api_key', label: i18n('API Key'), disabled: submitting },
                    { value: 'chatgpt', label: i18n('ChatGPT plan'), disabled: submitting },
                ],
                draft.responsesAuth,
                (val) => selectResponsesAuth(val),
                { ariaLabel: i18n('Responses access'), className: 'wb-api-auth-seg' },
            );
            authSeg.dataset.apiField = 'responsesAuth';
            authSeg.dataset.value = draft.responsesAuth;
            const segButtons = authSeg.querySelectorAll('.lw-seg-btn');
            if (segButtons[0]) segButtons[0].dataset.responsesAuth = 'api_key';
            if (segButtons[1]) segButtons[1].dataset.responsesAuth = 'chatgpt';
            authFieldEl = h('div', { class: 'wb-api-field wb-api-field-full' },
                h('span', { class: 'wb-api-label', text: i18n('Responses access') }),
                authSeg);
        }
        let planPanelEl = null;
        if (plan) {
            planPanel.render(planClient.getState());
            planPanelEl = planPanel.root;
        }

        const urlInput = !plan && (!isEdit || editingIsCatalog) && provider?.supportsUrlOverride
            ? h('input', {
                type: 'url',
                class: 'wb-api-input',
                value: draft.apiUrl,
                placeholder: provider.defaultUrl || (provider.id === 'ollama' ? 'http://localhost:11434' : 'https://api.example.com/v1'),
                autocomplete: 'off',
                dataset: { apiField: 'apiUrl' },
                disabled: submitting,
                onInput: (e) => { draft.apiUrl = e.target.value; },
            })
            : null;

        let urlFieldEl = null;
        if (urlInput && provider.requiresUrl) {
            urlFieldEl = h('label', { class: 'wb-api-field wb-api-field-full' },
                h('span', { class: 'wb-api-label' },
                    h('span', { text: i18n('Server URL') }),
                    h('span', { class: 'wb-api-req', text: i18n('Required') })),
                urlInput);
        } else if (urlInput && provider.supportsUrlOverride) {
            urlFieldEl = h('details', {
                class: 'wb-api-url-opt wb-api-field-full',
                open: Boolean(draft.apiUrl.trim()) || null,
            },
            h('summary', { class: 'wb-api-url-sum' },
                icon('chevronRight', { size: 13, className: 'wb-api-aux-chev' }),
                h('span', { text: i18n('Custom server or proxy URL (optional)') })),
            h('div', { class: 'wb-api-url-body' },
                urlInput,
                provider.defaultUrl
                    ? h('div', { class: 'wb-note', text: i18nFormat('Leave blank for official endpoint: ${0}', provider.defaultUrl) })
                    : null));
        }

        const showKeyField = Boolean(!plan && (!isEdit || editingIsCatalog) && provider && (provider.requiresKey || provider.secretKey || provider.supportsUrlOverride));
        const canReuseSavedSecrets = Boolean(
            showKeyField
            && provider?.secretKey
            && (draft.mode === 'chat' || !draft.apiUrl.trim()),
        );
        const savedSecrets = canReuseSavedSecrets ? bridge.listSavedSecrets(provider.secretKey) : [];
        if (draft.secretId && !savedSecrets.some(entry => entry.id === draft.secretId)) {
            draft.secretId = '';
        }

        let savedSecretSelectEl = null;
        if (savedSecrets.length > 0) {
            const defaultOptionLabel = isEdit && editingHasSecret
                ? i18n('Keep current saved key (or enter a new one)')
                : i18n('Enter a new key (or leave blank)');
            savedSecretSelectEl = select(
                [
                    { value: '', label: defaultOptionLabel },
                    ...savedSecrets.map(entry => ({
                        value: entry.id,
                        label: entry.active ? `${entry.label} ★` : entry.label,
                    })),
                ],
                draft.secretId,
                (val) => {
                    syncDetailsOpenState();
                    draft.secretId = String(val || '');
                    if (draft.secretId) {
                        draft.apiKey = '';
                    }
                    paint();
                },
                {
                    ariaLabel: i18n('Saved API key'),
                    dataset: { apiField: 'secretId' },
                    disabled: submitting,
                },
            );
            secretSelectControl = savedSecretSelectEl;
        }

        const keyPlaceholder = isEdit && editingHasSecret
            ? i18n('Saved — leave blank to keep current key')
            : (provider?.requiresKey ? i18n('Paste your API key') : i18n('Optional — leave blank if not needed'));
        const keyInput = showKeyField && !draft.secretId
            ? h('input', {
                type: 'password',
                class: 'wb-api-input',
                value: draft.apiKey,
                placeholder: keyPlaceholder,
                autocomplete: 'new-password',
                dataset: { apiField: 'apiKey' },
                disabled: submitting,
                onInput: (e) => { draft.apiKey = e.target.value; },
            })
            : null;

        let manageKeysBtn = null;
        if (showKeyField && provider?.secretKey) {
            manageKeysBtn = button(
                i18n('Manage keys'),
                async () => {
                    syncDetailsOpenState();
                    await bridge.openSecretManager(provider.secretKey);
                    if (!destroyed) paint();
                },
                { iconName: 'key', small: true, ghost: true, disabled: submitting, className: 'wb-api-manage-keys-btn' },
            );
            manageKeysBtn.dataset.apiManageKeys = 'true';
        }

        const keyFieldEl = showKeyField
            ? h('div', { class: 'wb-api-field' },
                h('div', { class: `wb-api-label${manageKeysBtn ? ' wb-api-label-between' : ''}` },
                    h('span', { text: i18n('API Key') }),
                    manageKeysBtn),
                savedSecretSelectEl,
                keyInput)
            : null;

        const modelPlaceholder = provider?.defaultModel
            ? i18nFormat('e.g. ${0}', provider.defaultModel)
            : i18n('Enter or pick a model ID');
        const modelInput = h('input', {
            type: 'text',
            class: 'wb-api-input',
            value: draft.model,
            placeholder: modelPlaceholder,
            autocomplete: 'off',
            dataset: { apiField: 'model' },
            disabled: submitting,
            onInput: (e) => { draft.model = e.target.value; },
        });

        let fetchControlEl = null;
        let cancelFetchBtn = null;
        if ((!isEdit || editingIsCatalog) && provider && provider.supportsModelList !== false) {
            if (fetchingModels) {
                fetchControlEl = h('span', { class: 'wb-note', text: i18n('Fetching…') });
                cancelFetchBtn = button(i18n('Cancel'), () => {
                    syncDetailsOpenState();
                    abortModelProbe();
                    paint();
                }, {
                    small: true,
                    ghost: true,
                    className: 'wb-api-cancel-fetch-btn',
                });
                cancelFetchBtn.dataset.apiCancelFetch = 'true';
            } else {
                fetchControlEl = button(i18n('Fetch models'), () => { void handleFetchModels(); }, {
                    iconName: 'refresh',
                    small: true,
                    disabled: submitting,
                    className: 'wb-api-fetch-btn',
                });
                fetchControlEl.dataset.apiFetchModels = 'true';
            }
        }

        let modelPickerEl = null;
        if (Array.isArray(fetchedModels)) {
            if (fetchedModels.length === 0) {
                modelPickerEl = h('div', { class: 'wb-api-picker-empty', dataset: { modelPicker: 'empty' } },
                    h('span', { class: 'wb-note', text: i18n('Connected, but no models were returned. Please type the model name manually.') }));
            } else {
                const listBox = h('div', { class: 'wb-api-model-list', role: 'listbox', 'aria-label': i18n('Fetched models') });
                const paintModelList = () => {
                    clear(listBox);
                    const q = modelFilter.trim().toLowerCase();
                    const filtered = q ? fetchedModels.filter(m => m.toLowerCase().includes(q)) : fetchedModels;
                    if (!filtered.length) {
                        put(listBox, h('div', { class: 'wb-note wb-api-model-none', text: i18n('No matching models') }));
                        return;
                    }
                    put(listBox, filtered.map((m) => {
                        const picked = draft.model === m;
                        return h('button', {
                            type: 'button',
                            class: `wb-api-model-opt ${picked ? 'is-picked' : ''}`.trim(),
                            dataset: { modelOption: m },
                            onClick: () => {
                                draft.model = m;
                                modelInput.value = m;
                                paintModelList();
                            },
                        }, h('span', { text: m }));
                    }));
                };
                paintModelList();

                const filterInput = h('input', {
                    type: 'search',
                    class: 'wb-api-input wb-api-model-filter',
                    value: modelFilter,
                    placeholder: i18n('Filter models…'),
                    dataset: { apiModelFilter: 'true' },
                    onInput: (e) => {
                        modelFilter = e.target.value;
                        paintModelList();
                    },
                });

                modelPickerEl = h('div', { class: 'wb-api-model-picker', dataset: { modelPicker: 'ready' } },
                    h('div', { class: 'wb-api-picker-head' },
                        h('span', { class: 'wb-api-picker-count', text: i18nFormat('Fetched ${0} models, click to fill', fetchedModels.length) }),
                        filterInput),
                    listBox);
            }
        }

        const assignChoices = !isEdit && draft.mode === 'chat'
            ? [
                { value: 'main', label: i18n('Set as main chat') },
                { value: 'auxiliary', label: i18n('Set as global auxiliary') },
                { value: 'none', label: i18n('Save without assigning') },
            ]
            : null;

        const assignRadiosEl = assignChoices
            ? h('div', { class: 'wb-api-assign-after wb-api-field-full' },
                h('span', { class: 'wb-api-label', text: i18n('Assign after saving') }),
                h('div', { class: 'wb-api-radios', role: 'radiogroup', 'aria-label': i18n('Assign after saving') },
                    assignChoices.map((opt) => {
                        const active = draft.assignAs === opt.value;
                        return h('label', { class: `wb-api-radio ${active ? 'is-active' : ''}`.trim() },
                            h('input', {
                                type: 'radio',
                                name: 'wb_api_assign_after',
                                value: opt.value,
                                checked: active,
                                disabled: submitting,
                                onChange: () => {
                                    syncDetailsOpenState();
                                    draft.assignAs = opt.value;
                                    paint();
                                },
                            }),
                            h('span', { text: opt.label }));
                    })))
            : null;

        const advancedSectionEl = buildChatAdvancedSection();

        const cancelFormBtn = button(i18n('Cancel'), () => {
            close();
            onCancel?.();
        }, { ghost: true, small: true, disabled: submitting });
        cancelFormBtn.dataset.apiFormCancel = 'true';

        const submitLabel = submitting
            ? i18n('Saving…')
            : (isEdit ? i18n('Save changes') : i18n('Save connection'));
        const submitBtn = button(submitLabel, () => { void handleSubmit(); }, {
            primary: true,
            small: true,
            disabled: submitting,
        });
        submitBtn.dataset.apiFormSubmit = 'true';

        const fetchErrEl = fetchError
            ? h('div', { class: 'wb-api-fetch-err', role: 'alert', dataset: { apiFetchError: 'true' } },
                icon('alert', { size: 14 }),
                h('span', { text: fetchError }))
            : null;

        const formErrEl = formError
            ? h('div', { class: 'wb-api-error', role: 'alert', dataset: { apiFormError: 'true' } },
                icon('alert', { size: 14 }),
                h('span', { text: formError }))
            : null;

        const formCard = h('form', {
            class: `wb-apiform ${isEdit ? 'is-inline-edit' : ''}`.trim(),
            ...(isEdit ? { dataset: { apiEditForm: editingId } } : {}),
            onSubmit: (e) => {
                e.preventDefault();
                void handleSubmit();
            },
        },
        headerRowEl,
        h('div', { class: 'wb-api-form-grid' },
            providerFieldEl,
            h('label', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label' },
                    h('span', { text: i18n('Connection name') }),
                    h('span', { class: 'wb-api-req', text: i18n('Required') })),
                nameInput),
            authFieldEl,
            planPanelEl,
            !authFieldEl ? urlFieldEl : null,
            keyFieldEl,
            authFieldEl ? urlFieldEl : null,
            h('div', { class: 'wb-api-field wb-api-field-full' },
                h('span', { class: 'wb-api-label', text: i18n('Model') }),
                h('div', { class: 'wb-api-model-row' }, modelInput, fetchControlEl, cancelFetchBtn),
                fetchErrEl,
                modelPickerEl),
            advancedSectionEl,
            assignRadiosEl),
        formErrEl,
        h('div', { class: 'wb-api-form-foot' }, cancelFormBtn, submitBtn));

        put(el, formCard);
    }

    function open(mode = draft.mode) {
        openState = true;
        resetDraft(mode);
        syncChatGPTPlanActive();
        paint();
    }

    function openEdit(profile, mode = 'chat') {
        openState = true;
        loadEditDraft(profile, mode);
        syncChatGPTPlanActive();
        paint();
    }

    function close() {
        abortModelProbe();
        if (!openState) return;
        openState = false;
        editingId = '';
        formError = '';
        syncChatGPTPlanActive();
        paint();
    }

    function reset(mode = draft.mode) {
        resetDraft(mode);
        syncChatGPTPlanActive();
        paint();
    }

    return {
        el,
        open,
        openEdit,
        close,
        reset,
        isOpen: () => openState,
        getEditingId: () => (openState && intent === 'edit' ? editingId : ''),
        destroy: () => {
            destroyed = true;
            abortModelProbe();
            planClient.dispose();
            providerSelectControl?.destroy?.();
            providerSelectControl = null;
            secretSelectControl?.destroy?.();
            secretSelectControl = null;
            clear(el);
        },
    };
}
