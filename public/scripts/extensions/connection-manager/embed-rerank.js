// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

// Embedding & Rerank profile management for Connection Manager.
//
// Embedding/rerank profiles share storage with chat-completion (cc/tc) profiles
// in `extension_settings.connectionManager.profiles` — they are distinguished by
// their `mode` field ('embed' / 'rerank'). Unlike cc/tc profiles, they are NOT
// "applied" globally: consumer plugins (vectors, memory-graph) look them up by id
// and hand them to the EmbeddingService.

import { event_types, eventSource, getRequestHeaders, saveSettings, saveSettingsDebounced } from '../../../script.js';
import { extension_settings } from '../../extensions.js';
import { EmbeddingService } from '../../embedding-service.js';
import { Popup } from '../../popup.js';
import { uuidv4, getUniqueName } from '../../utils.js';
import { t } from '../../i18n.js';
import { secret_state } from '../../secrets.js';
import {
    destroyLukerSelectsIn,
    enhanceContainerSelects,
    enhanceLukerSelect,
    syncLukerSelect,
} from '../../lens-shared/select.js';
import {
    EMBED_MODE,
    RERANK_MODE,
    EMBEDDING_SOURCE_DEFS,
    RERANK_SOURCE_DEFS,
    getEmbeddingSourceDef,
    getRerankSourceDef,
    listEmbeddingSourceDefs,
    listRerankSourceDefs,
    compactProfile,
} from './embed-rerank-core.js';

export {
    getEmbeddingSourceDef,
    getRerankSourceDef,
    listEmbeddingSourceDefs,
    listRerankSourceDefs,
};

/**
 * @typedef {object} EmbedProfile
 * @property {string} id
 * @property {'embed'} mode
 * @property {string} name
 * @property {string} source
 * @property {string} [model]
 * @property {string} ['api-url']
 * @property {string} ['proxy-password']
 * @property {string} ['secret-id']
 * @property {string} ['jina-late-chunking']
 * @property {string} ['jina-dimensions']
 * @property {string} ['jina-task']
 * @property {string} ['ollama-keep']
 * @property {string} ['siliconflow-endpoint']
 * @property {string} ['workers-ai-account-id']
 * @property {string} ['vertexai-region']
 * @property {string} ['vertexai-auth-mode']
 * @property {string} ['vertexai-express-project-id']
 */

/**
 * @typedef {object} RerankProfile
 * @property {string} id
 * @property {'rerank'} mode
 * @property {string} name
 * @property {string} source
 * @property {string} [model]
 * @property {string} ['api-url']
 * @property {string} ['proxy-password']
 * @property {string} ['secret-id']
 */

function ensureProfilesArray() {
    if (!extension_settings.connectionManager) {
        extension_settings.connectionManager = { profiles: [], selectedProfile: null };
    }
    if (!Array.isArray(extension_settings.connectionManager.profiles)) {
        extension_settings.connectionManager.profiles = [];
    }
    return extension_settings.connectionManager.profiles;
}

/**
 * @returns {EmbedProfile[]}
 */
export function listEmbeddingProfiles() {
    return ensureProfilesArray()
        .filter(p => p && String(p.mode || '') === EMBED_MODE)
        .map(p => /** @type {EmbedProfile} */ (p));
}

/**
 * @returns {RerankProfile[]}
 */
export function listRerankProfiles() {
    return ensureProfilesArray()
        .filter(p => p && String(p.mode || '') === RERANK_MODE)
        .map(p => /** @type {RerankProfile} */ (p));
}

/**
 * @param {string} id
 * @returns {EmbedProfile|null}
 */
export function getEmbeddingProfileById(id) {
    if (!id) return null;
    return /** @type {EmbedProfile|null} */ (
        listEmbeddingProfiles().find(p => p.id === id) || null
    );
}

/**
 * @param {string} id
 * @returns {RerankProfile|null}
 */
export function getRerankProfileById(id) {
    if (!id) return null;
    return /** @type {RerankProfile|null} */ (
        listRerankProfiles().find(p => p.id === id) || null
    );
}

function isNameTaken(name, exceptId = '') {
    return ensureProfilesArray().some(p => p && p.name === name && p.id !== exceptId);
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Builds the inner HTML for the embed/rerank profile form.
 * Source-specific fields are present in the DOM but hidden when irrelevant.
 * @param {'embed'|'rerank'} mode
 * @param {object} initial Initial values keyed by field name
 * @returns {string}
 */
function buildFormHtml(mode, initial = {}) {
    const sourceDefs = mode === EMBED_MODE ? EMBEDDING_SOURCE_DEFS : RERANK_SOURCE_DEFS;
    const sourceOptions = sourceDefs.map(s =>
        `<option value="${escapeHtml(s.id)}"${initial.source === s.id ? ' selected' : ''}>${escapeHtml(s.label)}</option>`,
    ).join('');

    const title = mode === EMBED_MODE ? t`Embedding Profile` : t`Rerank Profile`;
    const safeDomId = String(initial.id || 'new').replace(/[^A-Za-z0-9_-]/g, '_');
    const modelInputId = `embed-rerank-model-${mode}-${safeDomId}`;
    const lateChunking = String(initial['jina-late-chunking'] || '') === 'true';
    const ollamaKeep = String(initial['ollama-keep'] || '') === 'true';

    return `
    <div class="embed-rerank-profile-form" data-mode="${mode}">
        <h3 class="margin0">${escapeHtml(title)}</h3>
        <div class="flex-container flexFlowColumn flexNoGap marginTop10">
            <label class="marginTop5">
                <span>${escapeHtml(t`Profile Name`)}</span>
                <input type="text" class="text_pole" data-field="name" value="${escapeHtml(initial.name || '')}" />
            </label>
            <label class="marginTop5">
                <span>${escapeHtml(t`Source`)}</span>
                <select class="text_pole" data-field="source">${sourceOptions}</select>
            </label>
            <div class="embed-rerank-field marginTop5" data-row="model">
                <label for="${modelInputId}">${escapeHtml(t`Model`)}</label>
                <div class="flex-container gap5 alignItemsCenter">
                    <input id="${modelInputId}" type="text" class="text_pole flex1" data-field="model" value="${escapeHtml(initial.model || '')}" autocomplete="off" />
                    <button type="button" class="menu_button embed-rerank-fetch-models" data-action="fetch-models" title="${escapeHtml(t`Fetch model list`)}" aria-label="${escapeHtml(t`Fetch model list`)}">
                        <i class="fa-solid fa-rotate" aria-hidden="true"></i>
                    </button>
                </div>
                <div class="embed-rerank-model-picker marginTop5" data-role="model-picker-row" hidden>
                    <select class="text_pole" data-role="model-picker" aria-label="${escapeHtml(t`Available Models`)}"></select>
                </div>
            </div>
            <label class="marginTop5" data-row="api-url">
                <span data-i18n-url-required="${escapeHtml(t`Server URL (required)`)}" data-i18n-url-optional="${escapeHtml(t`URL Override (optional)`)}">${escapeHtml(t`URL Override (optional)`)}</span>
                <input type="text" class="text_pole" data-field="api-url" value="${escapeHtml(initial['api-url'] || '')}" placeholder="https://" />
                <small class="marginTop5">${escapeHtml(t`When set, requests are sent to this URL using the API Key below — the saved Secret is ignored.`)}</small>
            </label>
            <label class="marginTop5" data-row="proxy-password">
                <span>${escapeHtml(t`API Key (used with URL Override)`)}</span>
                <input type="password" class="text_pole" data-field="proxy-password" value="${escapeHtml(initial['proxy-password'] || '')}" autocomplete="off" />
            </label>
            <label class="marginTop5" data-row="secret-id">
                <span>${escapeHtml(t`Saved Secret`)}</span>
                <select class="text_pole" data-field="secret-id"></select>
            </label>

            <!-- Per-provider extras -->
            <div class="marginTop10" data-row="jina-options">
                <label class="checkbox_label">
                    <input type="checkbox" data-field="jina-late-chunking" ${lateChunking ? 'checked' : ''} />
                    <span>${escapeHtml(t`Late Chunking`)}</span>
                </label>
                <label class="marginTop5">
                    <span>${escapeHtml(t`Dimensions (0 = auto)`)}</span>
                    <input type="number" min="0" class="text_pole" data-field="jina-dimensions" value="${escapeHtml(initial['jina-dimensions'] || '')}" />
                </label>
                <label class="marginTop5">
                    <span>${escapeHtml(t`Task (optional)`)}</span>
                    <input type="text" class="text_pole" data-field="jina-task" value="${escapeHtml(initial['jina-task'] || '')}" placeholder="retrieval.passage" />
                </label>
            </div>
            <div class="marginTop10" data-row="ollama-options">
                <label class="checkbox_label">
                    <input type="checkbox" data-field="ollama-keep" ${ollamaKeep ? 'checked' : ''} />
                    <span>${escapeHtml(t`Keep model loaded between requests`)}</span>
                </label>
            </div>
            <div class="marginTop10" data-row="siliconflow-options">
                <label>
                    <span>${escapeHtml(t`Endpoint Region`)}</span>
                    <select class="text_pole" data-field="siliconflow-endpoint">
                        <option value="" ${!initial['siliconflow-endpoint'] ? 'selected' : ''}>${escapeHtml(t`International`)}</option>
                        <option value="cn" ${initial['siliconflow-endpoint'] === 'cn' ? 'selected' : ''}>${escapeHtml(t`China`)}</option>
                    </select>
                </label>
            </div>
            <div class="marginTop10" data-row="workers-ai-options">
                <label>
                    <span>${escapeHtml(t`Cloudflare Account ID`)}</span>
                    <input type="text" class="text_pole" data-field="workers-ai-account-id" value="${escapeHtml(initial['workers-ai-account-id'] || '')}" />
                </label>
            </div>
            <div class="marginTop10" data-row="vertexai-options">
                <label>
                    <span>${escapeHtml(t`Auth Mode`)}</span>
                    <select class="text_pole" data-field="vertexai-auth-mode">
                        <option value="" ${!initial['vertexai-auth-mode'] ? 'selected' : ''}>${escapeHtml(t`Default (API Key)`)}</option>
                        <option value="express" ${initial['vertexai-auth-mode'] === 'express' ? 'selected' : ''}>${escapeHtml(t`Express`)}</option>
                        <option value="full" ${initial['vertexai-auth-mode'] === 'full' || initial['vertexai-auth-mode'] === 'service-account' ? 'selected' : ''}>${escapeHtml(t`Service Account`)}</option>
                    </select>
                </label>
                <label class="marginTop5">
                    <span>${escapeHtml(t`Region`)}</span>
                    <input type="text" class="text_pole" data-field="vertexai-region" value="${escapeHtml(initial['vertexai-region'] || '')}" placeholder="us-central1" />
                </label>
                <label class="marginTop5">
                    <span>${escapeHtml(t`Express Project ID`)}</span>
                    <input type="text" class="text_pole" data-field="vertexai-express-project-id" value="${escapeHtml(initial['vertexai-express-project-id'] || '')}" />
                </label>
            </div>
            <div class="flex-container alignItemsCenter gap10 marginTop10">
                <div class="menu_button" data-action="test-connection">
                    <i class="fa-solid fa-plug"></i>
                    <span>${escapeHtml(t`Test Connection`)}</span>
                </div>
                <span class="embed-rerank-test-status" data-role="test-status"></span>
            </div>
        </div>
    </div>`;
}

function readSecretsForKey(secretKey) {
    const list = secret_state?.[secretKey];
    if (!Array.isArray(list)) return [];
    return list.map(item => ({
        id: String(item?.id || ''),
        label: String(item?.label || ''),
        active: Boolean(item?.active),
    })).filter(item => item.id);
}

function refreshSecretSelect($select, sourceDef, currentValue, { allowOrphan = false } = {}) {
    $select.empty();
    if (!sourceDef?.secretKey) {
        $select.append('<option value=""></option>');
        $select.val('');
        return;
    }

    $select.append(`<option value="">${escapeHtml(t`Use active (default)`)}</option>`);

    const items = readSecretsForKey(sourceDef.secretKey);
    for (const item of items) {
        const labelText = item.label || (item.active ? `(${item.id.slice(0, 6)}…) ★` : `(${item.id.slice(0, 6)}…)`);
        $select.append(`<option value="${escapeHtml(item.id)}"${currentValue === item.id ? ' selected' : ''}>${escapeHtml(labelText)}</option>`);
    }

    if (currentValue && items.some(i => i.id === currentValue)) {
        $select.val(currentValue);
    } else if (allowOrphan && currentValue) {
        // Same-source orphan reference on initial open: preserve so user can inspect or replace it.
        $select.append(`<option value="${escapeHtml(currentValue)}" selected>${escapeHtml(currentValue.slice(0, 12))}…</option>`);
        $select.val(currentValue);
    } else {
        $select.val('');
    }
}

function applySourceVisibility($form, mode, sourceId) {
    const def = mode === EMBED_MODE ? getEmbeddingSourceDef(sourceId) : getRerankSourceDef(sourceId);
    if (!def) return;

    const showRow = (rowName, show) => {
        $form.find(`[data-row="${rowName}"]`).toggle(!!show);
    };

    showRow('model', !!def.needsModel || !!def.modelOptional || sourceId === 'webllm');
    showRow('api-url', !!def.needsUrl || !!def.urlOptional);
    showRow('proxy-password', !!def.needsUrl || !!def.urlOptional);
    showRow('secret-id', !!def.secretKey);

    showRow('jina-options', sourceId === 'jina');
    showRow('ollama-options', sourceId === 'ollama');
    showRow('siliconflow-options', sourceId === 'siliconflow');
    showRow('workers-ai-options', sourceId === 'workers_ai');
    showRow('vertexai-options', sourceId === 'vertexai' || sourceId === 'palm');

    // Update URL field label between "required" and "optional"
    const urlLabelSpan = $form.find('[data-row="api-url"] > span').first();
    if (urlLabelSpan.length) {
        const required = !!def.needsUrl && !def.urlOptional;
        const text = required
            ? urlLabelSpan.attr('data-i18n-url-required')
            : urlLabelSpan.attr('data-i18n-url-optional');
        if (text) urlLabelSpan.text(text);
    }
}

function readFormValues($form) {
    const out = {};
    $form.find('[data-field]').each(function () {
        const $el = $(this);
        const field = $el.attr('data-field');
        if (!field) return;
        if ($el.is(':checkbox')) {
            out[field] = $el.prop('checked') ? 'true' : '';
        } else {
            out[field] = String($el.val() ?? '').trim();
        }
    });
    return out;
}

/**
 * Mount an inline profile editor inside a container element.
 *
 * Renders the form for the given profile inline (no popup) and wires every
 * field to save-on-change directly into the profile in storage. Source
 * changes update field visibility, refresh the secret picker, and auto-fill
 * the default model when blank. Name uniqueness is enforced; other validation
 * is intentionally lenient so that the user can leave the form in a partial
 * state without nagging — consumers will surface their own errors when they
 * try to use an incomplete profile.
 *
 * @param {HTMLElement} container Container element. Its contents will be replaced.
 * @param {'embed'|'rerank'} mode
 * @param {string} profileId Profile id to edit. If empty/unknown, the container
 *   is cleared and the function returns.
 * @param {object} [opts]
 * @param {(profile: object) => void} [opts.onChange] Called after each saved change.
 */
export function mountInlineProfileEditor(container, mode, profileId, opts = {}) {
    if (!container) return;
    destroyLukerSelectsIn(container);
    container.innerHTML = '';
    if (!profileId) return;

    const list = ensureProfilesArray();
    const profile = list.find(p => p && p.id === profileId && String(p.mode || '') === mode);
    if (!profile) return;

    const $form = $(buildFormHtml(mode, profile));
    container.appendChild($form[0]);

    const $sourceSelect = $form.find('[data-field="source"]');
    const $secretSelect = $form.find('[data-field="secret-id"]');
    const $modelInput = $form.find('[data-field="model"]');
    const $fetchModelsButton = $form.find('[data-action="fetch-models"]');
    const $fetchModelsIcon = $fetchModelsButton.find('i');
    const modelPickerRowEl = /** @type {HTMLElement | null} */ ($form.find('[data-role="model-picker-row"]')[0] || null);
    const modelPickerEl = /** @type {HTMLSelectElement | null} */ ($form.find('[data-role="model-picker"]')[0] || null);
    const modelPickerHandle = modelPickerEl
        ? enhanceLukerSelect(modelPickerEl, {
            searchable: true,
            placeholder: t`Select a model`,
        })
        : null;

    let fetchingModels = false;
    let fetchSeq = 0;

    const resetFetchUi = () => {
        fetchingModels = false;
        $fetchModelsButton.prop('disabled', false);
        $fetchModelsButton.attr('aria-busy', 'false');
        $fetchModelsIcon.removeClass('fa-spin');
    };

    const syncModelPickerSelection = () => {
        if (!modelPickerEl) return;
        const currentModel = String($modelInput.val() || '').trim();
        const hasMatch = Boolean(currentModel)
            && Array.from(modelPickerEl.options).some(opt => opt.value === currentModel);
        if (hasMatch) {
            modelPickerEl.value = currentModel;
        } else {
            modelPickerEl.selectedIndex = -1;
        }
        syncLukerSelect(modelPickerEl);
    };

    const clearModelPicker = () => {
        modelPickerHandle?.close();
        if (modelPickerEl) {
            modelPickerEl.textContent = '';
            modelPickerEl.selectedIndex = -1;
            syncLukerSelect(modelPickerEl);
        }
        if (modelPickerRowEl) {
            modelPickerRowEl.hidden = true;
        }
    };

    let activeSourceId = String(profile.source || '');
    const syncSourceView = (isSourceSwitch) => {
        const sourceId = String($sourceSelect.val() || '');
        const sourceChanged = isSourceSwitch && sourceId !== activeSourceId;
        activeSourceId = sourceId;
        const def = mode === EMBED_MODE ? getEmbeddingSourceDef(sourceId) : getRerankSourceDef(sourceId);
        applySourceVisibility($form, mode, sourceId);
        if (sourceChanged) {
            fetchSeq += 1;
            resetFetchUi();
            clearModelPicker();
            // Clear stale cross-source secret reference before saveChanges reads the form.
            refreshSecretSelect($secretSelect, def, profile['secret-id'] || '', { allowOrphan: false });
            if (!String($secretSelect.val() || '').trim()) {
                delete profile['secret-id'];
            }
        } else {
            refreshSecretSelect($secretSelect, def, profile['secret-id'] || '', { allowOrphan: true });
        }
        syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ ($secretSelect[0]));
        if (def && !String($modelInput.val() || '').trim() && def.defaultModel) {
            $modelInput.val(def.defaultModel);
        }
        syncModelPickerSelection();
    };
    $sourceSelect.on('change', () => syncSourceView(true));
    syncSourceView(false);
    enhanceContainerSelects(container);

    const saveChanges = () => {
        const values = readFormValues($form);
        const newName = String(values.name || '').trim();
        if (!newName) {
            $form.find('[data-field="name"]').val(profile.name);
            return;
        }
        const conflict = ensureProfilesArray().some(p => p && p.id !== profile.id && p.name === newName);
        if (conflict) {
            toastr.error(t`A profile with this name already exists.`);
            $form.find('[data-field="name"]').val(profile.name);
            return;
        }

        const next = { mode, name: newName, source: String(values.source || '').trim() };
        const fields = ['model', 'api-url', 'proxy-password', 'secret-id'];
        if (mode === EMBED_MODE) {
            fields.push('jina-late-chunking', 'jina-dimensions', 'jina-task',
                'ollama-keep', 'siliconflow-endpoint', 'workers-ai-account-id',
                'vertexai-region', 'vertexai-auth-mode', 'vertexai-express-project-id');
        }
        for (const f of fields) {
            if (Object.hasOwn(values, f)) next[f] = values[f];
        }
        compactProfile(next, mode);

        const oldProfile = structuredClone(profile);
        if (!oldProfile.mode) oldProfile.mode = mode;
        for (const k of Object.keys(profile)) {
            if (k !== 'id' && k !== 'mode' && !Object.hasOwn(next, k)) {
                delete profile[k];
            }
        }
        Object.assign(profile, next);

        saveSettingsDebounced();
        eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
        if (typeof opts.onChange === 'function') opts.onChange(profile);
    };

    $form.find('[data-field]').on('change', saveChanges);
    $modelInput.on('input', syncModelPickerSelection);
    if (modelPickerEl) {
        modelPickerEl.addEventListener('change', () => {
            const picked = String(modelPickerEl.value || '').trim();
            if (!picked) return;
            $modelInput.val(picked);
            saveChanges();
        });
    }

    const $testButton = $form.find('[data-action="test-connection"]');
    const $testStatus = $form.find('[data-role="test-status"]');

    const currentProfileSnapshot = () => ({ ...profile, ...readFormValues($form), mode });

    const setTestStatus = (kind, text) => {
        $testStatus.removeClass('success failure');
        if (kind) $testStatus.addClass(kind);
        $testStatus.text(text);
    };

    const renderModelOptions = (models) => {
        if (!modelPickerEl || !modelPickerRowEl) return 0;
        modelPickerHandle?.close();
        modelPickerEl.textContent = '';
        const seen = new Set();
        let count = 0;
        for (const model of models) {
            const id = String(model?.id || '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const option = document.createElement('option');
            option.value = id;
            const displayName = String(model?.name || '').trim();
            option.textContent = displayName && displayName !== id
                ? `${displayName} (${id})`
                : id;
            modelPickerEl.appendChild(option);
            count += 1;
        }
        if (count === 0) {
            clearModelPicker();
            return 0;
        }
        const currentModel = String($modelInput.val() || '').trim();
        if (currentModel && seen.has(currentModel)) {
            modelPickerEl.value = currentModel;
        } else {
            modelPickerEl.selectedIndex = -1;
        }
        modelPickerRowEl.hidden = false;
        enhanceLukerSelect(modelPickerEl, {
            searchable: true,
            placeholder: t`Select a fetched model (${count})`,
        });
        return count;
    };

    const fetchModels = async () => {
        if (fetchingModels) return;
        const seq = ++fetchSeq;
        fetchingModels = true;
        $fetchModelsButton.prop('disabled', true);
        $fetchModelsButton.attr('aria-busy', 'true');
        $fetchModelsIcon.addClass('fa-spin');
        try {
            const snapshot = currentProfileSnapshot();
            const models = snapshot.source === 'webllm'
                ? getWebLlmModels()
                : await EmbeddingService.listModels({ profile: snapshot, mode });
            if (seq !== fetchSeq || !$form[0]?.isConnected) return;
            const count = renderModelOptions(models);
            if (count === 0) {
                toastr.info(t`The source returned no models.`);
            } else if (modelPickerRowEl && !modelPickerRowEl.closest('[hidden]')) {
                modelPickerHandle?.open();
            }
        } catch (error) {
            if (seq !== fetchSeq || !$form[0]?.isConnected) return;
            toastr.error(String(error?.message || error), t`Failed to fetch models`);
        } finally {
            if (seq === fetchSeq) {
                resetFetchUi();
            }
        }
    };

    let testingConnection = false;
    const testConnection = async () => {
        if (testingConnection) return;
        testingConnection = true;
        setTestStatus('', t`Testing...`);
        const started = performance.now();
        try {
            const snapshot = currentProfileSnapshot();
            if (mode === RERANK_MODE) {
                const results = await EmbeddingService.rerank({
                    profile: snapshot,
                    query: 'test query',
                    documents: [{ text: 'A short test document.' }, { text: 'Another test document.' }],
                    topK: 2,
                });
                const elapsed = Math.round(performance.now() - started);
                setTestStatus('success', t`Connection OK — ${results.length} results in ${elapsed} ms`);
            } else if (snapshot.source === 'webllm') {
                const vector = await testWebLlmEmbedding(snapshot.model);
                const elapsed = Math.round(performance.now() - started);
                setTestStatus('success', t`Connection OK — ${vector.length} dimensions in ${elapsed} ms`);
            } else if (snapshot.source === 'koboldcpp') {
                const dimensions = await testKoboldCppEmbedding(snapshot['api-url'], snapshot['secret-id']);
                const elapsed = Math.round(performance.now() - started);
                setTestStatus('success', t`Connection OK — ${dimensions} dimensions in ${elapsed} ms`);
            } else {
                const result = await EmbeddingService.testEmbedding({ profile: snapshot });
                const elapsed = Math.round(performance.now() - started);
                setTestStatus('success', t`Connection OK — ${result.dimensions} dimensions in ${elapsed} ms`);
            }
        } catch (error) {
            setTestStatus('failure', String(error?.message || error));
        } finally {
            testingConnection = false;
        }
    };

    $fetchModelsButton.on('click', fetchModels);
    $testButton.on('click', testConnection);
}

function getWebLlmModels() {
    if (typeof globalThis.Luker?.llm?.getEmbeddingModels !== 'function') {
        throw new Error('WebLLM is not available.');
    }
    return globalThis.Luker.llm.getEmbeddingModels().map(model => ({
        id: String(model?.id || ''),
        name: String(model?.toString?.() || model?.id || ''),
    }));
}

async function testWebLlmEmbedding(modelId) {
    if (typeof globalThis.Luker?.llm?.getEngine !== 'function') {
        throw new Error('WebLLM is not available.');
    }
    const engine = globalThis.Luker.llm.getEngine();
    await engine.loadModel(modelId);
    const vectors = await engine.generateEmbedding(['test']);
    const vector = Array.isArray(vectors) ? vectors[0] : null;
    if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error('WebLLM returned no embedding.');
    }
    return vector;
}

async function testKoboldCppEmbedding(server, secretId = '') {
    if (!server) {
        throw new Error('KoboldCpp server URL is required.');
    }
    const trimmedSecretId = String(secretId || '').trim();
    const response = await fetch('/api/backends/kobold/embed', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            items: ['test'],
            server,
            ...(trimmedSecretId ? { secret_id: trimmedSecretId } : {}),
        }),
    });
    if (!response.ok) {
        throw new Error(`KoboldCpp embedding request failed (${response.status}).`);
    }
    const data = await response.json();
    const vector = Array.isArray(data?.embeddings) ? data.embeddings[0] : null;
    if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error('KoboldCpp returned no embedding.');
    }
    return vector.length;
}

function generateUniqueProfileName(baseName) {
    const list = ensureProfilesArray();
    return getUniqueName(baseName, (n) => list.some(p => p && p.name === n));
}

/**
 * Create a stub embed profile with a unique auto-generated name and the
 * default Transformers source. Persists, emits CONNECTION_PROFILE_CREATED,
 * and returns the new profile. The user fills in the rest via the inline
 * editor.
 * @returns {object} The created profile.
 */
export function createEmbeddingProfileStub() {
    const profile = compactProfile({
        id: uuidv4(),
        mode: EMBED_MODE,
        name: generateUniqueProfileName(t`New embedding profile`),
        source: 'transformers',
    }, EMBED_MODE);
    ensureProfilesArray().push(profile);
    saveSettingsDebounced();
    eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
    return profile;
}

/**
 * Create a stub rerank profile with a unique auto-generated name and the
 * default Cohere source. Persists, emits CONNECTION_PROFILE_CREATED, and
 * returns the new profile.
 * @returns {object} The created profile.
 */
export function createRerankProfileStub() {
    const profile = compactProfile({
        id: uuidv4(),
        mode: RERANK_MODE,
        name: generateUniqueProfileName(t`New rerank profile`),
        source: 'cohere',
    }, RERANK_MODE);
    ensureProfilesArray().push(profile);
    saveSettingsDebounced();
    eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
    return profile;
}

/**
 * Delete a profile after optional confirmation, rolling back on save failure.
 * @param {'embed'|'rerank'} mode
 * @param {string} profileId
 * @param {{ skipConfirm?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
async function deleteProfile(mode, profileId, { skipConfirm = false } = {}) {
    const profile = ensureProfilesArray().find(p => p && p.id === profileId && String(p.mode || '') === mode);
    if (!profile) return false;
    const confirmed = skipConfirm === true
        ? true
        : await Popup.show.confirm(t`Delete profile "${profile.name}"?`, '');
    const list = ensureProfilesArray();
    const idx = list.indexOf(profile);
    if (!confirmed || idx < 0) return false;

    list.splice(idx, 1);
    let saved;
    try {
        saved = await saveSettings();
    } catch {
        saved = { ok: false };
    }
    if (!saved?.ok) {
        list.splice(idx, 0, profile);
        return false;
    }
    await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, profile);
    return true;
}

export const deleteEmbeddingProfile = (profileId, options) => deleteProfile(EMBED_MODE, profileId, options);
export const deleteRerankProfile = (profileId, options) => deleteProfile(RERANK_MODE, profileId, options);

/**
 * Persist a pre-built embed profile (used by migrations).
 * Returns the inserted profile, or null if a name conflict prevents insertion.
 */
export function upsertEmbeddingProfile(profile) {
    if (!profile || typeof profile !== 'object') return null;
    profile.mode = EMBED_MODE;
    if (!profile.id) profile.id = uuidv4();
    if (!profile.name) return null;
    const list = ensureProfilesArray();
    const idx = list.findIndex(p => p && p.id === profile.id);
    const cleaned = compactProfile({ ...profile }, EMBED_MODE);
    if (idx >= 0) {
        list[idx] = cleaned;
    } else {
        if (isNameTaken(cleaned.name)) return null;
        list.push(cleaned);
    }
    saveSettingsDebounced();
    return cleaned;
}

/**
 * Persist a pre-built rerank profile (used by migrations).
 */
export function upsertRerankProfile(profile) {
    if (!profile || typeof profile !== 'object') return null;
    profile.mode = RERANK_MODE;
    if (!profile.id) profile.id = uuidv4();
    if (!profile.name) return null;
    const list = ensureProfilesArray();
    const idx = list.findIndex(p => p && p.id === profile.id);
    const cleaned = compactProfile({ ...profile }, RERANK_MODE);
    if (idx >= 0) {
        list[idx] = cleaned;
    } else {
        if (isNameTaken(cleaned.name)) return null;
        list.push(cleaned);
    }
    saveSettingsDebounced();
    return cleaned;
}

/**
 * Render a `<select>` element with all embed/rerank profiles for the given mode.
 * Includes a `<None>` option with empty value.
 * @param {HTMLSelectElement} selectEl
 * @param {'embed'|'rerank'} mode
 * @param {string} [selectedId]
 */
export function renderProfileSelect(selectEl, mode, selectedId = '') {
    selectEl.innerHTML = '';
    const noneOption = document.createElement('option');
    noneOption.value = '';
    noneOption.textContent = t`<None>`;
    selectEl.appendChild(noneOption);

    const list = mode === EMBED_MODE ? listEmbeddingProfiles() : listRerankProfiles();
    list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const profile of list) {
        const opt = document.createElement('option');
        opt.value = profile.id;
        opt.textContent = profile.name;
        selectEl.appendChild(opt);
    }
    selectEl.value = selectedId || '';
    syncLukerSelect(selectEl);
}

export const EMBEDDING_MODE_NAME = EMBED_MODE;
export const RERANK_MODE_NAME = RERANK_MODE;
