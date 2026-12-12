// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Section 2 inline Quick-Add connection form with capability-driven fields,
// cancellable draft model-list probing, and Connection Manager handoff.

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../../lens-shared/util.js';
import { button, link, segmented } from '../ui/components.js';
import { icon } from '../icons.js';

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
    secret_url_mismatch: 'Enter an API key to fetch models from a custom URL.',
    proxy_not_allowed: 'Per-request network proxy is disallowed by server policy.',
    invalid_proxy_url: 'Invalid network proxy URL.',
    auth_failed: 'Authentication failed. Check your API key and endpoint.',
    endpoint_not_found: 'Model list endpoint was not found at this URL.',
    upstream_redirect: 'Model endpoint attempted a redirect, which is blocked for security.',
    response_too_large: 'Model list response exceeds the 10 MiB size limit.',
    invalid_json: 'Model endpoint did not return valid JSON.',
    connection_failed: 'Failed to connect to the model endpoint.',
    unsupported_source: 'Model listing is not supported for this provider.',
    missing_api_key: 'API key is required to fetch models for this provider.',
    missing_url: 'Server URL is required for this provider.',
    invalid_request: 'Invalid model probe request parameters.',
    settings_read_failed: 'Could not verify saved settings on the server.',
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

function isOfficialDefaultUrl(provider, parsedUrl) {
    const def = String(provider?.defaultUrl || '').trim();
    if (!def) return false;
    try {
        return new URL(def).origin === parsedUrl.origin;
    } catch {
        return false;
    }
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
 * Blocks probing an unsaved custom URL on a non-local provider when API key is blank,
 * while permitting blank API keys for official cloud endpoints and local endpoints.
 *
 * @param {{ mode?: string, provider?: object | null, apiUrl?: string, apiKey?: string }} spec
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateDraftForProbe({ provider, apiUrl = '', apiKey = '' } = {}) {
    if (!provider) {
        return { ok: false, message: translateProbeErrorCode('unsupported_source') };
    }
    if (provider.supportsModelList === false) {
        return { ok: false, message: translateProbeErrorCode('unsupported_source') };
    }
    const cleanUrl = String(apiUrl || '').trim();
    const cleanKey = String(apiKey || '').trim();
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
        const isLocal = LOCAL_PROVIDER_IDS.has(String(provider.id || '').trim())
            || isLoopbackHostname(parsed.hostname)
            || !provider.secretKey;
        if (!isOfficialDefaultUrl(provider, parsed) && !isLocal && !cleanKey) {
            return { ok: false, message: i18n('Enter an API key to fetch models from a custom URL.') };
        }
    }
    return { ok: true };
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
        listModelsForDraft: (spec, opts) => callRead('listModelsForDraft', spec, opts)
            ?? Promise.resolve({ ok: false, code: 'unavailable', message: 'Connection Manager is not available yet' }),
        createQuickApiProfile: (spec) => callWrite('createQuickApiProfile', spec),
        openPlugDrawer: (mode) => {
            if (typeof app?.openPlugDrawer === 'function') return app.openPlugDrawer(mode);
            if (typeof app?.openConnectionManager === 'function') return app.openConnectionManager();
            return false;
        },
    };
}

/**
 * Inline Quick-Add form controller for Chat, Embedding, and Rerank connections.
 *
 * @param {object} app
 * @param {{
 *   hasChatProfiles?: () => boolean,
 *   onCreated?: (profile: object, spec: object) => void,
 *   onCancel?: () => void,
 *   initialMode?: 'chat' | 'embed' | 'rerank',
 * }} [options]
 */
export function createApiQuickAddForm(app, {
    hasChatProfiles = () => false,
    onCreated = null,
    onCancel = null,
    initialMode = 'chat',
} = {}) {
    const bridge = defaultApiBridge(app);
    const el = h('div', { class: 'wb-api-form-slot' });

    let openState = false;
    let submitting = false;
    let fetchingModels = false;
    let probeController = null;
    let fetchedModels = null;
    let fetchError = '';
    let modelFilter = '';
    let formError = '';
    let destroyed = false;

    const draft = {
        mode: initialMode === 'embed' || initialMode === 'rerank' ? initialMode : 'chat',
        provider: '',
        name: '',
        apiUrl: '',
        apiKey: '',
        model: '',
        assignAs: 'none',
    };

    function catalogFor(mode) {
        const list = bridge.getQuickProviderCatalog(mode);
        return Array.isArray(list) ? list : [];
    }

    function currentProvider(catalog = catalogFor(draft.mode)) {
        return catalog.find(p => p.id === draft.provider) || catalog[0] || null;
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
        draft.mode = safeMode;
        draft.provider = first?.id || '';
        draft.name = '';
        draft.apiUrl = '';
        draft.apiKey = '';
        draft.model = first?.defaultModel || '';
        draft.assignAs = safeMode === 'chat' ? (hasChatProfiles() ? 'auxiliary' : 'main') : 'none';
        formError = '';
    }

    function selectProvider(providerId) {
        const prevProvider = currentProvider();
        resetModelProbeState();
        draft.provider = String(providerId || '');
        const nextProvider = currentProvider();
        if (!draft.model || (prevProvider && draft.model === (prevProvider.defaultModel || ''))) {
            draft.model = nextProvider?.defaultModel || '';
        }
        if (nextProvider && !nextProvider.supportsUrlOverride) {
            draft.apiUrl = '';
        }
        formError = '';
        paint();
    }

    async function handleFetchModels() {
        if (submitting || fetchingModels) return;
        const provider = currentProvider();
        const check = validateDraftForProbe({
            mode: draft.mode,
            provider,
            apiUrl: draft.apiUrl,
            apiKey: draft.apiKey,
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
            const res = await bridge.listModelsForDraft({
                mode: draft.mode,
                source: provider.id,
                ...(draft.apiUrl.trim() ? { apiUrl: draft.apiUrl.trim() } : {}),
                ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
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
                fetchError = translateProbeErrorCode(res?.code, { status: res?.status });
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

    async function handleSubmit() {
        if (submitting) return;
        const provider = currentProvider();
        if (!provider) {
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
        const apiUrl = draft.apiUrl.trim();
        if (provider.requiresUrl && !apiUrl) {
            formError = translateProbeErrorCode('missing_url');
            paint();
            return;
        }

        submitting = true;
        formError = '';
        paint();

        const spec = {
            mode: draft.mode,
            name,
            source: provider.id,
            ...(apiUrl ? { apiUrl } : {}),
            ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
            ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
            assignAs: draft.mode === 'chat' ? draft.assignAs : 'none',
        };

        try {
            const res = await bridge.createQuickApiProfile(spec);
            if (destroyed) return;
            if (res?.ok) {
                openState = false;
                resetDraft(draft.mode);
                app?.toast?.(i18nFormat('Added connection "${0}"', name));
                onCreated?.(res.profile, spec);
                paint();
                return;
            }
            const errMsg = String(res?.error || i18n('Failed to save API connection'));
            if (res?.profile) {
                openState = false;
                resetDraft(draft.mode);
                app?.toast?.(errMsg, { error: true });
                onCreated?.(res.profile, spec);
                paint();
                return;
            }
            formError = errMsg;
            app?.toast?.(errMsg, { error: true });
        } catch (err) {
            if (destroyed) return;
            const errMsg = String(err?.message || err || i18n('Failed to save API connection'));
            formError = errMsg;
            app?.toast?.(errMsg, { error: true });
        } finally {
            submitting = false;
            if (!destroyed) paint();
        }
    }

    function paint() {
        clear(el);
        if (!openState) return;

        const catalog = catalogFor(draft.mode);
        const provider = currentProvider(catalog);
        if (provider && draft.provider !== provider.id) {
            draft.provider = provider.id;
        }

        const modeSeg = segmented(
            MODE_OPTIONS.map(opt => ({ value: opt.value, label: opt.label(), disabled: submitting })),
            draft.mode,
            (nextMode) => {
                if (submitting) return;
                resetDraft(nextMode);
                paint();
            },
            { ariaLabel: i18n('Connection type'), className: 'wb-api-mode-seg' },
        );

        const providerSelect = h('select', {
            class: 'lw-select',
            'aria-label': i18n('Provider'),
            dataset: { apiField: 'provider' },
            disabled: submitting,
            onChange: (e) => selectProvider(e.target.value),
        }, catalog.map(p => h('option', { value: p.id, text: p.label })));
        if (provider) providerSelect.value = provider.id;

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

        const urlInput = provider?.supportsUrlOverride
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

        const showKeyField = Boolean(provider && (provider.requiresKey || provider.secretKey || provider.supportsUrlOverride));
        const keyInput = showKeyField
            ? h('input', {
                type: 'password',
                class: 'wb-api-input',
                value: draft.apiKey,
                placeholder: provider?.requiresKey ? i18n('Paste your API key') : i18n('Optional — leave blank if not needed'),
                autocomplete: 'new-password',
                dataset: { apiField: 'apiKey' },
                disabled: submitting,
                onInput: (e) => { draft.apiKey = e.target.value; },
            })
            : null;

        const keyFieldEl = keyInput
            ? h('label', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label', text: i18n('API Key') }),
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
        if (provider && provider.supportsModelList !== false) {
            if (fetchingModels) {
                fetchControlEl = h('span', { class: 'wb-note', text: i18n('Fetching…') });
                cancelFetchBtn = button(i18n('Cancel'), () => {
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

        const assignChoices = draft.mode === 'chat'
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
                                    draft.assignAs = opt.value;
                                    paint();
                                },
                            }),
                            h('span', { text: opt.label }));
                    })))
            : null;

        const cancelFormBtn = button(i18n('Cancel'), () => {
            close();
            onCancel?.();
        }, { ghost: true, small: true, disabled: submitting });
        cancelFormBtn.dataset.apiFormCancel = 'true';

        const submitBtn = button(submitting ? i18n('Saving…') : i18n('Save connection'), () => { void handleSubmit(); }, {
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
            class: 'wb-apiform',
            onSubmit: (e) => {
                e.preventDefault();
                void handleSubmit();
            },
        },
        h('div', { class: 'wb-api-mode-row' },
            modeSeg,
            link(i18n('More providers in Connection Manager'), () => bridge.openPlugDrawer(draft.mode), { iconName: 'plug' })),
        h('div', { class: 'wb-api-form-grid' },
            h('label', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label', text: i18n('Provider') }),
                providerSelect),
            h('label', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label' },
                    h('span', { text: i18n('Connection name') }),
                    h('span', { class: 'wb-api-req', text: i18n('Required') })),
                nameInput),
            urlFieldEl,
            keyFieldEl,
            h('div', { class: 'wb-api-field wb-api-field-full' },
                h('span', { class: 'wb-api-label', text: i18n('Model') }),
                h('div', { class: 'wb-api-model-row' }, modelInput, fetchControlEl, cancelFetchBtn),
                fetchErrEl,
                modelPickerEl),
            assignRadiosEl),
        formErrEl,
        h('div', { class: 'wb-api-form-foot' }, cancelFormBtn, submitBtn));

        put(el, formCard);
    }

    function open(mode = draft.mode) {
        openState = true;
        resetDraft(mode);
        paint();
    }

    function close() {
        abortModelProbe();
        if (!openState) return;
        openState = false;
        formError = '';
        paint();
    }

    function reset(mode = draft.mode) {
        resetDraft(mode);
        paint();
    }

    return {
        el,
        open,
        close,
        reset,
        isOpen: () => openState,
        destroy: () => {
            destroyed = true;
            abortModelProbe();
            clear(el);
        },
    };
}
