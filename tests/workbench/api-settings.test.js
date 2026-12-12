/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { createApiSettingsPage } from '../../public/scripts/extensions/workbench/pages/api-settings.js';
import { createSettingsPage } from '../../public/scripts/extensions/workbench/pages/settings.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import {
    deleteApiProfile,
    readApiState,
    getQuickProviderCatalog,
    selectMainApiProfile,
    setAuxiliaryApiConfig,
    createQuickApiProfile,
    updateQuickApiProfile,
    openPlugDrawer,
    listModelsForDraft,
    listOpenAIPresetNames,
    saveOpenAIPreset,
} from '../../public/scripts/extensions/workbench/source-luker.js';
import { ZH_CN as WB_ZH_CN, ZH_TW as WB_ZH_TW } from '../../public/scripts/extensions/workbench/i18n.js';
import { BUILTIN_PRESET_REFS } from '../../public/scripts/lib/builtin-presets.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function makeCatalog() {
    return {
        chat: [
            { id: 'openai', label: 'OpenAI', secretKey: 'api_key_openai', supportsUrlOverride: true, requiresUrl: false, defaultUrl: 'https://api.openai.com/v1', requiresKey: true, supportsModelList: true, defaultModel: '', needsModel: true },
            { id: 'custom', label: 'Custom (OpenAI-compatible)', secretKey: 'api_key_custom', supportsUrlOverride: true, requiresUrl: true, defaultUrl: '', requiresKey: false, supportsModelList: true, defaultModel: '', needsModel: true },
            { id: 'perplexity', label: 'Perplexity', secretKey: 'api_key_perplexity', supportsUrlOverride: false, requiresUrl: false, defaultUrl: 'https://api.perplexity.ai', requiresKey: true, supportsModelList: false, defaultModel: '', needsModel: true },
        ],
        embed: [
            { id: 'openai', label: 'OpenAI', secretKey: 'api_key_openai', supportsUrlOverride: true, requiresUrl: false, defaultUrl: 'https://api.openai.com/v1', requiresKey: true, supportsModelList: true, defaultModel: 'text-embedding-3-small', needsModel: true },
            { id: 'ollama', label: 'Ollama', secretKey: null, supportsUrlOverride: true, requiresUrl: true, defaultUrl: '', requiresKey: false, supportsModelList: true, defaultModel: 'mxbai-embed-large', needsModel: true },
            { id: 'transformers', label: 'Local (Transformers.js)', secretKey: null, supportsUrlOverride: false, requiresUrl: false, defaultUrl: '', requiresKey: false, supportsModelList: false, defaultModel: '', needsModel: false },
        ],
        rerank: [
            { id: 'cohere', label: 'Cohere', secretKey: 'api_key_cohere', supportsUrlOverride: true, requiresUrl: false, defaultUrl: 'https://api.cohere.com/v1', requiresKey: true, supportsModelList: true, defaultModel: 'rerank-v3.5', needsModel: true },
            { id: 'custom', label: 'Custom (OpenAI-compatible)', secretKey: null, supportsUrlOverride: true, requiresUrl: true, defaultUrl: '', requiresKey: false, supportsModelList: true, defaultModel: '', needsModel: true },
        ],
    };
}

function makeHarness({
    selectedProfileId = 'chat-1',
    auxiliaryProfile = 'Fast Aux',
    auxiliaryPreset = '',
    profiles = [
        { id: 'chat-1', name: 'Main Claude', mode: 'cc', api: 'claude', source: 'claude', apiUrl: '', model: 'claude-sonnet-4', hasSecret: true, isMain: true, isAuxiliary: false },
        { id: 'chat-2', name: 'Fast Aux', mode: 'cc', api: 'openai', source: 'openai', apiUrl: 'https://relay.example.com/v1', model: 'gpt-4o-mini', hasSecret: true, isMain: false, isAuxiliary: true },
    ],
    embedProfiles = [
        { id: 'emb-1', name: 'Local Ollama Embed', mode: 'embed', api: 'ollama', source: 'ollama', apiUrl: 'http://127.0.0.1:11434', model: 'mxbai-embed-large', hasSecret: false, isMain: false, isAuxiliary: false },
    ],
    rerankProfiles = [
        { id: 'rr-1', name: 'Cohere Rerank', mode: 'rerank', api: 'cohere', source: 'cohere', apiUrl: '', model: 'rerank-v3.5', hasSecret: true, isMain: false, isAuxiliary: false },
    ],
    presets = ['CleanHelper'],
    aiSlots = [
        {
            id: 'memoryExtract',
            moduleId: 'memory',
            moduleTitle: 'Memory Graph',
            label: 'Memory Graph · Auto organize (extract)',
            note: 'Extracts memories',
            presetDefault: 'plugin-only',
            tone: 'memory',
            connection: { kind: 'chat', value: 'Fast Aux' },
            preset: { value: '' },
        },
        {
            id: 'memoryEmbedding',
            moduleId: 'memory',
            moduleTitle: 'Memory Graph',
            label: 'Memory Graph · Vector Embedding',
            note: 'Embeds memories',
            presetDefault: 'plugin-only',
            tone: 'memory',
            connection: { kind: 'embedding', value: 'emb-1' },
            preset: null,
        },
        {
            id: 'memoryRerank',
            moduleId: 'memory',
            moduleTitle: 'Memory Graph',
            label: 'Memory Graph · Rerank model',
            note: 'Reranks results',
            presetDefault: 'plugin-only',
            tone: 'memory',
            connection: { kind: 'rerank', value: 'rr-1' },
            preset: null,
        },
    ],
    workbenchAiDefault = { connection: 'Fast Aux', preset: '' },
} = {}) {
    const state = {
        available: true,
        selectedProfileId,
        auxiliaryProfile,
        auxiliaryPreset,
        profiles: profiles.map(p => ({ ...p })),
        embedProfiles: embedProfiles.map(p => ({ ...p })),
        rerankProfiles: rerankProfiles.map(p => ({ ...p })),
    };
    const slots = aiSlots.map(s => ({
        ...s,
        connection: s.connection ? { ...s.connection } : null,
        preset: s.preset ? { ...s.preset } : null,
    }));
    const catalog = makeCatalog();
    let settings = {
        ai: {
            default: { ...workbenchAiDefault },
            ask: { connection: 'ask-only', preset: '' },
        },
        ask: { sources: {} },
        rules: {},
        dismissed: {},
    };

    const toasts = [];
    const app = {
        toast: jest.fn((text, opts = {}) => toasts.push({ text, ...opts })),
        settings: () => settings,
        saveSettings: jest.fn((next) => { settings = next; return true; }),
        openPlugDrawer: jest.fn(() => true),
        readApiState: jest.fn(() => ({
            ...state,
            profiles: state.profiles.map(p => ({ ...p })),
            embedProfiles: state.embedProfiles.map(p => ({ ...p })),
            rerankProfiles: state.rerankProfiles.map(p => ({ ...p })),
        })),
        getQuickProviderCatalog: jest.fn((mode) => catalog[mode] || []),
        listOpenAIPresetNames: jest.fn(() => [...presets]),
        saveOpenAIPreset: jest.fn(async (name) => {
            if (!presets.includes(name)) presets.push(name);
            return { saved: true, name };
        }),
        selectMainApiProfile: jest.fn(async (id) => {
            state.selectedProfileId = id;
            for (const p of state.profiles) p.isMain = p.id === id;
            return { ok: true };
        }),
        setAuxiliaryApiConfig: jest.fn(async (cfg) => {
            if (Object.hasOwn(cfg, 'profileName')) {
                state.auxiliaryProfile = cfg.profileName;
                for (const p of state.profiles) p.isAuxiliary = Boolean(cfg.profileName) && p.name === cfg.profileName;
            }
            if (Object.hasOwn(cfg, 'presetName')) {
                state.auxiliaryPreset = cfg.presetName;
            }
            return { ok: true };
        }),
        createQuickApiProfile: jest.fn(async (spec) => {
            const created = {
                id: `${spec.mode}-${Date.now()}`,
                name: spec.name,
                mode: spec.mode === 'chat' ? 'cc' : spec.mode,
                api: spec.source,
                source: spec.source,
                apiUrl: spec.apiUrl || '',
                model: spec.model || '',
                hasSecret: Boolean(spec.apiKey),
                isMain: spec.assignAs === 'main',
                isAuxiliary: spec.assignAs === 'auxiliary',
                plainTextFunctionCalling: Boolean(spec.advanced?.plainTextFunctionCalling),
                plainTextErrorRetry: Boolean(spec.advanced?.plainTextErrorRetry),
                plainTextRetryMaxAttempts: Number(spec.advanced?.plainTextRetryMaxAttempts || 3),
                rpmLimit: Number(spec.advanced?.rpmLimit || 0),
                maxRequestRetries: Number(spec.advanced?.maxRequestRetries || 0),
                requestTimeout: Number(spec.advanced?.requestTimeout || 0),
                networkProxy: String(spec.advanced?.networkProxy || ''),
            };
            if (spec.mode === 'chat') state.profiles.push(created);
            else if (spec.mode === 'embed') state.embedProfiles.push(created);
            else state.rerankProfiles.push(created);
            return { ok: true, profile: created };
        }),
        updateQuickApiProfile: jest.fn(async (spec) => {
            const listKey = spec.mode === 'embed' ? 'embedProfiles' : (spec.mode === 'rerank' ? 'rerankProfiles' : 'profiles');
            const target = state[listKey].find(p => p.id === spec.id);
            if (!target) return { ok: false, error: 'Profile not found' };
            const previousName = target.name;
            const renamed = previousName !== spec.name;
            target.name = spec.name;
            if (spec.source) {
                target.api = spec.source;
                target.source = spec.source;
            }
            if (Object.hasOwn(spec, 'apiUrl')) target.apiUrl = spec.apiUrl || '';
            if (Object.hasOwn(spec, 'model')) target.model = spec.model || '';
            if (spec.apiKey) target.hasSecret = true;
            if (spec.advanced && spec.mode === 'chat') {
                if (Object.hasOwn(spec.advanced, 'plainTextFunctionCalling')) target.plainTextFunctionCalling = Boolean(spec.advanced.plainTextFunctionCalling);
                if (Object.hasOwn(spec.advanced, 'plainTextErrorRetry')) target.plainTextErrorRetry = Boolean(spec.advanced.plainTextErrorRetry);
                if (Object.hasOwn(spec.advanced, 'plainTextRetryMaxAttempts')) target.plainTextRetryMaxAttempts = Number(spec.advanced.plainTextRetryMaxAttempts || 3);
                if (Object.hasOwn(spec.advanced, 'rpmLimit')) target.rpmLimit = Number(spec.advanced.rpmLimit || 0);
                if (Object.hasOwn(spec.advanced, 'maxRequestRetries')) target.maxRequestRetries = Number(spec.advanced.maxRequestRetries || 0);
                if (Object.hasOwn(spec.advanced, 'requestTimeout')) target.requestTimeout = Number(spec.advanced.requestTimeout || 0);
                if (Object.hasOwn(spec.advanced, 'networkProxy')) target.networkProxy = String(spec.advanced.networkProxy || '');
            }
            if (renamed && state.auxiliaryProfile === previousName) {
                state.auxiliaryProfile = target.name;
            }
            return { ok: true, profile: { ...target }, previousName, renamed };
        }),
        deleteApiProfile: jest.fn(async ({ mode, id }) => {
            const listKey = mode === 'embed' ? 'embedProfiles' : (mode === 'rerank' ? 'rerankProfiles' : 'profiles');
            const target = state[listKey].find(p => p.id === id);
            state[listKey] = state[listKey].filter(p => p.id !== id);
            for (const slot of slots) {
                if (slot.connection && (slot.connection.value === id || slot.connection.value === target?.name)) {
                    slot.connection.value = '';
                }
            }
            if (settings.ai.default.connection === id || settings.ai.default.connection === target?.name) {
                settings.ai.default.connection = '';
            }
            return { ok: true, deletedId: id, deletedName: target?.name || '' };
        }),
        listModelsForDraft: jest.fn(async () => ({ ok: true, models: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] })),
        listAiSlots: jest.fn(() => slots.map(s => ({
            ...s,
            connection: s.connection ? { ...s.connection } : null,
            preset: s.preset ? { ...s.preset } : null,
        }))),
        writeAiSlot: jest.fn(async (slotId, part, val) => {
            const slot = slots.find(s => s.id === slotId);
            if (!slot?.[part]) return false;
            slot[part].value = val;
            return true;
        }),
    };

    return { app, state, slots, toasts, getSettings: () => settings };
}

describe('workbench API settings page & quick-add', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        }
        if (!globalThis.cancelAnimationFrame) {
            globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
        }
        if (!globalThis.matchMedia) {
            globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
        }
    });

    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.fetch;
        jest.restoreAllMocks();
    });

    test('renders Sections 1, 2, 3 without buying-guide cards and covers hooks.aiSlots plus single Workbench AI row', () => {
        const { app } = makeHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // Section 1: Main, Global auxiliary model, Global auxiliary preset, collapsible Per-feature overrides
        const assignSec = page.el.querySelector('[data-api-section="assign"]');
        expect(assignSec).not.toBeNull();
        const mainSelect = assignSec.querySelector('[data-assign-field="main"] select');
        const auxSelect = assignSec.querySelector('[data-assign-field="auxiliary"] select');
        const presetSelect = assignSec.querySelector('[data-assign-field="aux-preset"] select');
        expect(mainSelect.value).toBe('chat-1');
        expect(auxSelect.value).toBe('Fast Aux');
        expect(presetSelect.value).toBe('');

        const overridesDetails = assignSec.querySelector('details[data-per-feature-overrides="true"]');
        expect(overridesDetails).not.toBeNull();
        expect(overridesDetails.querySelectorAll('[data-override-slot="memoryExtract"]')).toHaveLength(1);
        expect(overridesDetails.querySelectorAll('[data-override-slot="memoryEmbedding"]')).toHaveLength(1);
        expect(overridesDetails.querySelectorAll('[data-override-slot="memoryRerank"]')).toHaveLength(1);
        // Single Workbench AI row for workbench.ai.default (no per-target workbench.ai.* duplication)
        expect(overridesDetails.querySelectorAll('[data-override-slot="workbench.ai.default"]')).toHaveLength(1);
        expect(overridesDetails.querySelector('[data-override-slot="ask"]')).toBeNull();

        // Section 2: Saved connections + mode filter + Quick-Add toggle + Open Connection Manager link
        const profilesSec = page.el.querySelector('[data-api-section="profiles"]');
        expect(profilesSec).not.toBeNull();
        expect(profilesSec.querySelectorAll('.wb-api-card')).toHaveLength(4);
        const filterBtns = profilesSec.querySelectorAll('[data-mode-filter] button');
        expect(filterBtns.length).toBeGreaterThanOrEqual(3);
        const cmBtn = profilesSec.querySelector('[data-open-connection-manager="true"]');
        expect(cmBtn).not.toBeNull();
        cmBtn.click();
        expect(app.openPlugDrawer).toHaveBeenCalledTimes(1);

        // Mode filter narrows cards
        profilesSec.querySelector('[data-mode-filter] button[data-mode="embed"]').click();
        expect(profilesSec.querySelectorAll('.wb-api-card')).toHaveLength(1);
        expect(profilesSec.querySelector('.wb-api-card').textContent).toContain('Local Ollama Embed');

        // Section 3: Feature presets (only 2 built-ins, zero buying-guide cards)
        const fpSec = page.el.querySelector('[data-api-section="feature-presets"]');
        expect(fpSec).not.toBeNull();
        expect(fpSec.querySelectorAll('.wb-fp-row')).toHaveLength(2);
        expect(page.el.querySelector('.wb-api-guides')).toBeNull();
        expect(page.el.querySelector('.wb-api-guide-card')).toBeNull();

        page.destroy();
    });

    test('Review Focus #4: failed writes never emit a success toast and restore dropdowns to live state', async () => {
        const { app, toasts } = makeHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // 1. selectMainApiProfile returns { ok: false, error: 'Save failed' }
        app.selectMainApiProfile.mockResolvedValueOnce({ ok: false, error: 'Save failed' });
        const mainSelect = () => page.el.querySelector('[data-assign-field="main"] select');
        mainSelect().value = 'chat-2';
        mainSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toEqual(expect.objectContaining({ error: true, text: 'Save failed' }));
        expect(mainSelect().value).toBe('chat-1');

        // 2. selectMainApiProfile returns false
        toasts.length = 0;
        app.selectMainApiProfile.mockResolvedValueOnce(false);
        mainSelect().value = 'chat-2';
        mainSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(mainSelect().value).toBe('chat-1');

        // 3. setAuxiliaryApiConfig (profileName & presetName) fail -> error toast + revert
        toasts.length = 0;
        app.setAuxiliaryApiConfig.mockResolvedValueOnce({ ok: false, error: 'Save failed' });
        const auxSelect = () => page.el.querySelector('[data-assign-field="auxiliary"] select');
        auxSelect().value = 'Main Claude';
        auxSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toEqual(expect.objectContaining({ error: true, text: 'Save failed' }));
        expect(auxSelect().value).toBe('Fast Aux');

        toasts.length = 0;
        app.setAuxiliaryApiConfig.mockResolvedValueOnce(false);
        const presetSelect = () => page.el.querySelector('[data-assign-field="aux-preset"] select');
        presetSelect().value = 'CleanHelper';
        presetSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(presetSelect().value).toBe('');

        // 4. writeAiSlot fails (false / { ok: false }) -> error toast + revert
        toasts.length = 0;
        app.writeAiSlot.mockResolvedValueOnce({ ok: false, error: 'Save failed' });
        const memConnSelect = () => page.el.querySelector('[data-override-slot="memoryExtract"] select[data-slot-part="connection"]');
        memConnSelect().value = 'Main Claude';
        memConnSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toEqual(expect.objectContaining({ error: true, text: 'Save failed' }));
        expect(memConnSelect().value).toBe('Fast Aux');

        toasts.length = 0;
        app.writeAiSlot.mockResolvedValueOnce(false);
        const memPresetSelect = () => page.el.querySelector('[data-override-slot="memoryExtract"] select[data-slot-part="preset"]');
        memPresetSelect().value = BUILTIN_PRESET_REFS.agentDirector;
        memPresetSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(memPresetSelect().value).toBe('');

        // 5. workbench.ai.default update fails -> error toast + revert
        toasts.length = 0;
        app.saveSettings.mockReturnValueOnce(false);
        const wbConnSelect = () => page.el.querySelector('[data-override-slot="workbench.ai.default"] select[data-slot-part="connection"]');
        wbConnSelect().value = 'Main Claude';
        wbConnSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(wbConnSelect().value).toBe('Fast Aux');

        page.destroy();
    });

    test('Review Focus #5: Quick-Add model probe passes AbortSignal, cancels immediately on Cancel/close, and hides fetch when supportsModelList is false', async () => {
        const { app, toasts } = makeHarness();
        let capturedSignal = null;
        app.listModelsForDraft.mockImplementation((_spec, opts) => new Promise((resolve) => {
            capturedSignal = opts?.signal;
            opts?.signal?.addEventListener('abort', () => {
                resolve({ ok: false, code: 'aborted', message: 'Aborted' });
            }, { once: true });
        }));

        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // Open Quick-Add
        page.el.querySelector('[data-api-add-toggle="true"]').click();
        expect(page.el.querySelector('.wb-apiform')).not.toBeNull();

        // Click Fetch models on OpenAI (supportsModelList: true, official default URL -> blank key allowed)
        const fetchBtn = page.el.querySelector('[data-api-fetch-models="true"]');
        expect(fetchBtn).not.toBeNull();
        fetchBtn.click();
        await flush();

        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        expect(capturedSignal.aborted).toBe(false);

        const cancelFetchBtn = page.el.querySelector('[data-api-cancel-fetch="true"]');
        expect(cancelFetchBtn).not.toBeNull();
        cancelFetchBtn.click();
        await flush();

        expect(capturedSignal.aborted).toBe(true);
        expect(page.el.querySelector('[data-api-cancel-fetch="true"]')).toBeNull();
        expect(toasts.filter(t => t.error)).toHaveLength(0);

        // Start a second probe and close the Quick-Add form -> aborts immediately
        let secondSignal = null;
        app.listModelsForDraft.mockImplementationOnce((_spec, opts) => {
            secondSignal = opts?.signal;
            return new Promise(() => {});
        });
        page.el.querySelector('[data-api-fetch-models="true"]').click();
        await flush();
        expect(secondSignal.aborted).toBe(false);

        page.el.querySelector('[data-api-form-cancel="true"]').click();
        expect(secondSignal.aborted).toBe(true);
        expect(page.el.querySelector('.wb-apiform')).toBeNull();

        // Re-open and switch to Perplexity (supportsModelList: false) -> fetch button is hidden
        page.el.querySelector('[data-api-add-toggle="true"]').click();
        const providerSelect = page.el.querySelector('[data-api-field="provider"]');
        providerSelect.value = 'perplexity';
        providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(page.el.querySelector('[data-api-fetch-models="true"]')).toBeNull();

        page.destroy();
    });

    test('Quick-Add blocks probing an unsaved custom URL on a non-local provider when API key is blank, but allows official cloud and local endpoints', async () => {
        const { app } = makeHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        page.el.querySelector('[data-api-add-toggle="true"]').click();

        // Switch to 'custom' chat provider with remote relay URL and blank API key
        const providerSelect = () => page.el.querySelector('[data-api-field="provider"]');
        providerSelect().value = 'custom';
        providerSelect().dispatchEvent(new Event('change', { bubbles: true }));

        const urlInput = () => page.el.querySelector('[data-api-field="apiUrl"]');
        urlInput().value = 'https://relay.example.com/v1';
        urlInput().dispatchEvent(new Event('input', { bubbles: true }));

        page.el.querySelector('[data-api-fetch-models="true"]').click();
        await flush();

        expect(app.listModelsForDraft).not.toHaveBeenCalled();
        const errEl = page.el.querySelector('[data-api-fetch-error="true"]');
        expect(errEl).not.toBeNull();
        expect(errEl.textContent.trim().length).toBeGreaterThan(0);

        // Local loopback endpoint with blank API key IS allowed
        urlInput().value = 'http://127.0.0.1:8080/v1';
        urlInput().dispatchEvent(new Event('input', { bubbles: true }));
        page.el.querySelector('[data-api-fetch-models="true"]').click();
        await flush();
        expect(app.listModelsForDraft).toHaveBeenCalledTimes(1);

        // Official cloud endpoint (openai, empty custom URL) with blank API key IS allowed
        app.listModelsForDraft.mockClear();
        providerSelect().value = 'openai';
        providerSelect().dispatchEvent(new Event('change', { bubbles: true }));
        page.el.querySelector('[data-api-fetch-models="true"]').click();
        await flush();
        expect(app.listModelsForDraft).toHaveBeenCalledTimes(1);

        page.destroy();
    });

    test('deleting a saved connection confirms first, clears matching aiSlots and workbench.ai by ID and name, and refreshes UI', async () => {
        const { app, state, slots, getSettings } = makeHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // Click Delete on 'Fast Aux' (id: 'chat-2', name: 'Fast Aux')
        const fastCard = [...page.el.querySelectorAll('.wb-api-card')].find(c => c.textContent.includes('Fast Aux'));
        fastCard.querySelector('[data-api-delete="chat-2"]').click();
        await flush();

        const dialog = document.querySelector('.lw-dialog');
        expect(dialog).not.toBeNull();
        // Cancel first
        dialog.querySelector('.lw-dialog-foot button').click();
        await flush();
        expect(app.deleteApiProfile).not.toHaveBeenCalled();

        // Confirm delete
        fastCard.querySelector('[data-api-delete="chat-2"]').click();
        await flush();
        const confirmBtns = document.querySelectorAll('.lw-dialog-foot button');
        confirmBtns[confirmBtns.length - 1].click();
        await flush();

        expect(app.deleteApiProfile).toHaveBeenCalledWith({ mode: 'chat', id: 'chat-2' });
        expect(state.profiles.some(p => p.id === 'chat-2')).toBe(false);
        expect(slots[0].connection.value).toBe('');
        expect(getSettings().ai.default.connection).toBe('');
        expect([...page.el.querySelectorAll('.wb-api-card')].some(c => c.textContent.includes('Fast Aux'))).toBe(false);

        page.destroy();
    });

    test('source-luker helpers normalize CM API calls and deleteApiProfile clears aiSlots and workbench.ai by ID and name', async () => {
        const reg = createWorkbenchRegistry();
        const memoryStore = { extractApiPresetName: 'Fast Aux', embeddingProfileId: 'emb-1' };
        reg.registerSettings({
            apiVersion: 1,
            id: 'memory',
            title: 'Memory Graph',
            store: {
                get: (k) => memoryStore[k],
                set: async (k, v) => { memoryStore[k] = v; },
            },
            groups: [{ id: 'g', title: 'G', fields: [] }],
            hooks: {
                aiSlots: [
                    { id: 'memoryExtract', label: 'Extract', connection: { key: 'extractApiPresetName', kind: 'chat' } },
                    { id: 'memoryEmbedding', label: 'Embed', connection: { key: 'embeddingProfileId', kind: 'embedding' } },
                ],
            },
        });

        const savedPresets = ['Existing'];
        const cmApi = {
            getState: () => ({
                selectedProfileId: 'chat-1',
                auxiliaryProfile: 'Fast Aux',
                auxiliaryPreset: '',
                profiles: [{ id: 'chat-2', name: 'Fast Aux', mode: 'cc' }],
                embedProfiles: [{ id: 'emb-1', name: 'Embed One', mode: 'embed' }],
                rerankProfiles: [],
            }),
            getQuickProviderCatalog: (m) => makeCatalog()[m] || [],
            selectMainProfile: jest.fn(async () => ({ ok: true })),
            setAuxiliaryConfig: jest.fn(async () => ({ ok: true })),
            createQuickProfile: jest.fn(async (spec) => ({ ok: true, profile: { id: 'new-1', ...spec } })),
            deleteProfile: jest.fn(async ({ id }) => ({ ok: true, deletedId: id, deletedName: id === 'chat-2' ? 'Fast Aux' : 'Embed One' })),
            listModelsForDraft: jest.fn(async () => ({ ok: true, models: [{ id: 'm1' }] })),
        };
        const savePresetMock = jest.fn(async (name) => { savedPresets.push(name); });
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'Fast Aux', preset: '' },
                        ask: { connection: 'chat-2', preset: '' },
                    },
                },
            },
            saveSettingsDebounced: jest.fn(),
            getExtensionApi: (name) => (name === 'connection-manager' ? cmApi : null),
            presets: { list: () => savedPresets.map(name => ({ name })) },
            getPresetManager: () => ({ getAllPresets: () => [...savedPresets], savePreset: savePresetMock }),
        };
        globalThis.Luker = { getContext: () => ctx };

        expect(readApiState(ctx).available).toBe(true);
        expect(getQuickProviderCatalog('chat', ctx)).toHaveLength(3);
        expect(await selectMainApiProfile('chat-1', ctx, reg)).toEqual({ ok: true });
        expect(await setAuxiliaryApiConfig({ profileName: 'Fast Aux' }, ctx, reg)).toEqual({ ok: true });
        expect(await createQuickApiProfile({ mode: 'chat', name: 'Q', source: 'openai' }, ctx, reg)).toEqual(
            expect.objectContaining({ ok: true }),
        );
        expect(await listModelsForDraft({ mode: 'chat', source: 'openai' }, {}, ctx)).toEqual({
            ok: true,
            models: [{ id: 'm1' }],
        });
        expect(listOpenAIPresetNames(ctx)).toEqual(['Existing']);
        await saveOpenAIPreset('NewClean', { temperature: 0.7 }, { select: true }, ctx);
        expect(savePresetMock).toHaveBeenCalledWith('NewClean', { temperature: 0.7 }, { select: false });

        // Delete by ID clears by name in memoryStore & workbench.ai.default, and by ID in workbench.ai.ask
        const delChat = await deleteApiProfile({ mode: 'chat', id: 'chat-2' }, ctx, reg);
        expect(delChat).toEqual({ ok: true, deletedId: 'chat-2', deletedName: 'Fast Aux' });
        expect(memoryStore.extractApiPresetName).toBe('');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('');
        expect(ctx.extensionSettings.workbench.ai.ask.connection).toBe('');

        const delEmb = await deleteApiProfile({ mode: 'embed', id: 'emb-1' }, ctx, reg);
        expect(delEmb).toEqual({ ok: true, deletedId: 'emb-1', deletedName: 'Embed One' });
        expect(memoryStore.embeddingProfileId).toBe('');
    });

    test('settings.js auxiliaryCard navigates to app.go("api") when api page exists and falls back to openConnectionManager otherwise', async () => {
        const go = jest.fn();
        const openCm = jest.fn();
        const page = createSettingsPage({
            settings: () => ({ ai: { default: {} }, ask: { sources: {} }, rules: {}, dismissed: {} }),
            saveSettings: jest.fn(),
            toast: jest.fn(),
            go,
            hasPage: (id) => id === 'api',
            openConnectionManager: openCm,
            iterateTargets: () => [],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: async () => ({ connections: [], presets: [], native: {}, errors: {} }),
                promptInfo: async () => ({ from: 'Built-in', custom: false, text: 'prompt' }),
            },
        });
        document.body.appendChild(page.el);
        page.show();
        await flush();

        const btn = page.el.querySelector('.wb-aux-card button');
        expect(btn).not.toBeNull();
        btn.click();
        expect(go).toHaveBeenCalledWith('api');
        expect(openCm).not.toHaveBeenCalled();
        page.destroy();

        const fallbackPage = createSettingsPage({
            settings: () => ({ ai: { default: {} }, ask: { sources: {} }, rules: {}, dismissed: {} }),
            saveSettings: jest.fn(),
            toast: jest.fn(),
            openConnectionManager: openCm,
            iterateTargets: () => [],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: async () => ({ connections: [], presets: [], native: {}, errors: {} }),
                promptInfo: async () => ({ from: 'Built-in', custom: false, text: 'prompt' }),
            },
        });
        document.body.appendChild(fallbackPage.el);
        fallbackPage.show();
        await flush();

        fallbackPage.el.querySelector('.wb-aux-card button').click();
        expect(openCm).toHaveBeenCalledTimes(1);
        fallbackPage.destroy();
    });

    test('mountWorkbench exposes the api page and enforces runExclusiveWrite busy guard', async () => {
        const { app } = makeHarness();
        let releaseFirstWrite;
        const slowSelect = jest.fn(() => new Promise((resolve) => {
            releaseFirstWrite = resolve;
        }));
        const wb = mountWorkbench({
            registry: createWorkbenchRegistry(),
            source: {
                readSettings: () => app.settings(),
                writeSettings: (next) => app.saveSettings(next),
                loadSnapshot: async () => null,
                subscribe: () => () => {},
                runRules: () => [],
                createSessions: () => null,
                readApiState: app.readApiState,
                getQuickProviderCatalog: app.getQuickProviderCatalog,
                selectMainApiProfile: slowSelect,
                setAuxiliaryApiConfig: app.setAuxiliaryApiConfig,
                listOpenAIPresetNames: app.listOpenAIPresetNames,
                listAiSlots: app.listAiSlots,
                writeAiSlot: app.writeAiSlot,
            },
            startCollapsed: false,
        });

        await wb.open({ page: 'api' });
        const apiPage = document.querySelector('.wb-api-page');
        expect(apiPage).not.toBeNull();

        const mainSelect = apiPage.querySelector('[data-assign-field="main"] select');
        mainSelect.value = 'chat-2';
        mainSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();

        // Second concurrent write while first is in-flight hits busy lock -> error toast, no false success
        const auxSelect = apiPage.querySelector('[data-assign-field="auxiliary"] select');
        auxSelect.value = 'Main Claude';
        auxSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();

        const toastEl = document.querySelector('.wbench .wb-toast');
        expect(toastEl.classList.contains('is-error')).toBe(true);
        expect(auxSelect.value).toBe('Fast Aux');

        releaseFirstWrite({ ok: true });
        await flush();
        wb.close();
    });

    test('renders Main chat badge in zh-TW without colliding with Prompt Manager Main translation', () => {
        const zhTwCore = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), '..', 'public/locales/zh-tw.json'), 'utf8'));
        let activeLocale = 'zh-tw';
        globalThis.Luker = {
            getContext: () => ({
                getCurrentLocale: () => activeLocale,
                translate: (k) => (activeLocale === 'zh-tw' ? (zhTwCore[k] ?? k) : k),
                createScopedI18n: (scopedTables) => {
                    const tr = (text, key = null) => {
                        const lookupKey = key || text;
                        if (activeLocale === 'en') return lookupKey;
                        const own = scopedTables?.[activeLocale]?.[lookupKey];
                        if (own) return own;
                        return activeLocale === 'zh-tw' ? (zhTwCore[lookupKey] ?? lookupKey) : lookupKey;
                    };
                    const format = (tpl, ...vals) => tr(tpl).replace(/\$\{(\d+)\}/g, (m, i) => (
                        Number(i) < vals.length ? String(vals[Number(i)] ?? '') : m
                    ));
                    const t = (strings, ...vals) => {
                        const key = strings.reduce((r, s, i) => r + s + (vals[i] !== undefined ? `\${${i}}` : ''), '');
                        return format(key, ...vals);
                    };
                    const has = (k) => Boolean(activeLocale !== 'en' && scopedTables?.[activeLocale]?.[k]);
                    return Object.freeze({ t, translate: tr, format, has });
                },
            }),
        };

        const { app } = makeHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        const mainCardBadges = page.el.querySelector('[data-profile-id="chat-1"] .wb-api-card-badges');
        expect(mainCardBadges).not.toBeNull();
        expect(mainCardBadges.textContent).not.toContain('主要提示詞');
        expect(mainCardBadges.textContent).toContain('主聊天');

        activeLocale = 'en';
        page.show();
        expect(page.el.querySelector('[data-profile-id="chat-1"] .wb-api-card-badges').textContent).toContain('Main chat');
        page.destroy();
    });

    test('Final Fix #1 & #7: Quick-Add disables mode switcher while submitting, allows blank-key custom rerank & loopback IPv6/localhost, and handles missing saveSettings', async () => {
        const { app, toasts } = makeHarness();
        let resolveCreate;
        app.createQuickApiProfile.mockImplementationOnce(() => new Promise((resolve) => {
            resolveCreate = resolve;
        }));

        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // Open Quick-Add -> switch to rerank custom with non-loopback LAN URL and blank key -> allowed
        page.el.querySelector('[data-api-add-toggle="true"]').click();
        page.el.querySelector('.wb-api-mode-seg button:nth-child(3)').click();
        const providerSelect = () => page.el.querySelector('[data-api-field="provider"]');
        providerSelect().value = 'custom';
        providerSelect().dispatchEvent(new Event('change', { bubbles: true }));
        const urlInput = () => page.el.querySelector('[data-api-field="apiUrl"]');
        urlInput().value = 'http://192.168.1.50:8080/rerank';
        urlInput().dispatchEvent(new Event('input', { bubbles: true }));

        page.el.querySelector('[data-api-fetch-models="true"]').click();
        await flush();
        expect(app.listModelsForDraft).toHaveBeenCalledWith(
            expect.objectContaining({ mode: 'rerank', source: 'custom', apiUrl: 'http://192.168.1.50:8080/rerank' }),
            expect.any(Object),
        );

        // Also test loopback IPv6 and localhost on chat custom
        page.el.querySelector('.wb-api-mode-seg button:nth-child(1)').click();
        providerSelect().value = 'custom';
        providerSelect().dispatchEvent(new Event('change', { bubbles: true }));
        for (const loopbackUrl of ['http://[::1]:8080/v1', 'http://localhost:8080/v1']) {
            app.listModelsForDraft.mockClear();
            urlInput().value = loopbackUrl;
            urlInput().dispatchEvent(new Event('input', { bubbles: true }));
            page.el.querySelector('[data-api-fetch-models="true"]').click();
            await flush();
            expect(app.listModelsForDraft).toHaveBeenCalledTimes(1);
        }

        // Fill name and submit; while submitting, mode segmented buttons must be disabled and ignore clicks
        const nameInput = page.el.querySelector('[data-api-field="name"]');
        nameInput.value = 'Local Custom';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        page.el.querySelector('[data-api-form-submit="true"]').click();
        await flush();

        const modeButtons = [...page.el.querySelectorAll('.wb-api-mode-seg .lw-seg-btn')];
        expect(modeButtons).toHaveLength(3);
        expect(modeButtons.every(btn => btn.disabled)).toBe(true);
        modeButtons[1].click();
        expect(page.el.querySelector('.wb-api-mode-seg .lw-seg-btn[aria-pressed="true"]').textContent).toBe('Chat');

        resolveCreate({ ok: true, profile: { id: 'chat-new', mode: 'cc', name: 'Local Custom', api: 'custom' } });
        await flush();

        // Item 7b: missing app.saveSettings reports failure instead of false success
        toasts.length = 0;
        app.saveSettings = undefined;
        const wbConnSelect = () => page.el.querySelector('[data-override-slot="workbench.ai.default"] select[data-slot-part="connection"]');
        wbConnSelect().value = 'Main Claude';
        wbConnSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();

        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(wbConnSelect().value).toBe('Fast Aux');

        page.destroy();
    });

    test('Quick-Add exposes collapsed chat advanced options, gates retry fields dynamically, and submits advanced payload', async () => {
        const { app } = makeHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        page.el.querySelector('[data-api-add-toggle="true"]').click();

        const advDetails = () => page.el.querySelector('details[data-api-advanced="true"]');
        expect(advDetails()).not.toBeNull();
        expect(advDetails().open).toBe(false);

        // Retry toggle and attempts input stay hidden until plain-text FC is checked
        expect(page.el.querySelector('[data-api-field="plainTextErrorRetry"]')).toBeNull();
        expect(page.el.querySelector('[data-api-field="plainTextRetryMaxAttempts"]')).toBeNull();

        advDetails().open = true;
        const ptCheckbox = () => page.el.querySelector('[data-api-field="plainTextFunctionCalling"]');
        ptCheckbox().checked = true;
        ptCheckbox().dispatchEvent(new Event('change', { bubbles: true }));

        const retryCheckbox = () => page.el.querySelector('[data-api-field="plainTextErrorRetry"]');
        expect(retryCheckbox()).not.toBeNull();
        expect(page.el.querySelector('[data-api-field="plainTextRetryMaxAttempts"]')).toBeNull();

        retryCheckbox().checked = true;
        retryCheckbox().dispatchEvent(new Event('change', { bubbles: true }));
        const attemptsInput = page.el.querySelector('[data-api-field="plainTextRetryMaxAttempts"]');
        expect(attemptsInput).not.toBeNull();
        attemptsInput.value = '5';
        attemptsInput.dispatchEvent(new Event('input', { bubbles: true }));

        const rpmInput = page.el.querySelector('[data-api-field="rpmLimit"]');
        rpmInput.value = '24';
        rpmInput.dispatchEvent(new Event('input', { bubbles: true }));

        const timeoutInput = page.el.querySelector('[data-api-field="requestTimeout"]');
        timeoutInput.value = '90';
        timeoutInput.dispatchEvent(new Event('input', { bubbles: true }));

        const maxRetriesInput = page.el.querySelector('[data-api-field="maxRequestRetries"]');
        maxRetriesInput.value = '2';
        maxRetriesInput.dispatchEvent(new Event('input', { bubbles: true }));

        const proxyInput = page.el.querySelector('[data-api-field="networkProxy"]');
        proxyInput.value = 'http://127.0.0.1:7890';
        proxyInput.dispatchEvent(new Event('input', { bubbles: true }));

        const nameInput = page.el.querySelector('[data-api-field="name"]');
        nameInput.value = 'PT Relay';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));

        page.el.querySelector('[data-api-form-submit="true"]').click();
        await flush();

        expect(app.createQuickApiProfile).toHaveBeenCalledWith(expect.objectContaining({
            mode: 'chat',
            name: 'PT Relay',
            advanced: {
                plainTextFunctionCalling: true,
                plainTextErrorRetry: true,
                plainTextRetryMaxAttempts: 5,
                rpmLimit: 24,
                maxRequestRetries: 2,
                requestTimeout: 90,
                networkProxy: 'http://127.0.0.1:7890',
            },
        }));

        // Switching to Embed hides chat advanced options
        page.el.querySelector('[data-api-add-toggle="true"]').click();
        page.el.querySelector('.wb-api-mode-seg button:nth-child(2)').click();
        expect(advDetails()).toBeNull();

        page.destroy();
    });

    test('saved connection cards support inline editing with blank-key preservation, non-catalog safety, and targeted CM drawer handoff', async () => {
        const { app } = makeHarness({
            profiles: [
                {
                    id: 'chat-1',
                    name: 'Main Claude',
                    mode: 'cc',
                    api: 'vertexai',
                    source: 'vertexai',
                    apiUrl: 'us-central1',
                    model: 'gemini-2.5-pro',
                    hasSecret: true,
                    isMain: true,
                    isAuxiliary: false,
                    plainTextFunctionCalling: false,
                    plainTextErrorRetry: false,
                    plainTextRetryMaxAttempts: 3,
                    rpmLimit: 0,
                    maxRequestRetries: 0,
                    requestTimeout: 0,
                    networkProxy: '',
                },
                {
                    id: 'chat-2',
                    name: 'Fast Aux',
                    mode: 'cc',
                    api: 'openai',
                    source: 'openai',
                    apiUrl: 'https://relay.example.com/v1',
                    model: 'gpt-4o-mini',
                    hasSecret: true,
                    isMain: false,
                    isAuxiliary: true,
                    plainTextFunctionCalling: false,
                    plainTextErrorRetry: false,
                    plainTextRetryMaxAttempts: 3,
                    rpmLimit: 10,
                    maxRequestRetries: 1,
                    requestTimeout: 45,
                    networkProxy: '',
                },
            ],
        });
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // Click inline Edit on Fast Aux (catalog cc profile)
        page.el.querySelector('[data-api-edit="chat-2"]').click();
        const editForm = () => page.el.querySelector('[data-api-edit-form="chat-2"]');
        expect(editForm()).not.toBeNull();
        expect(editForm().querySelector('[data-api-field="name"]').value).toBe('Fast Aux');
        expect(editForm().querySelector('[data-api-field="apiKey"]').value).toBe('');
        expect(editForm().querySelector('[data-api-field="model"]').value).toBe('gpt-4o-mini');

        // Rename, update model, enable plain-text FC, leave apiKey blank
        const nameInput = editForm().querySelector('[data-api-field="name"]');
        nameInput.value = 'Fast Aux v2';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        const modelInput = editForm().querySelector('[data-api-field="model"]');
        modelInput.value = 'gpt-5-mini';
        modelInput.dispatchEvent(new Event('input', { bubbles: true }));
        const ptToggle = editForm().querySelector('[data-api-field="plainTextFunctionCalling"]');
        ptToggle.checked = true;
        ptToggle.dispatchEvent(new Event('change', { bubbles: true }));

        editForm().querySelector('[data-api-form-submit="true"]').click();
        await flush();

        expect(app.updateQuickApiProfile).toHaveBeenCalledWith(expect.objectContaining({
            id: 'chat-2',
            mode: 'chat',
            name: 'Fast Aux v2',
            source: 'openai',
            apiUrl: 'https://relay.example.com/v1',
            model: 'gpt-5-mini',
            advanced: expect.objectContaining({
                plainTextFunctionCalling: true,
                rpmLimit: 10,
                maxRequestRetries: 1,
                requestTimeout: 45,
            }),
        }));
        expect(app.updateQuickApiProfile.mock.calls[0][0].apiKey).toBeUndefined();
        expect(page.el.querySelector('[data-api-edit-form="chat-2"]')).toBeNull();
        expect(page.el.querySelector('[data-profile-id="chat-2"]').textContent).toContain('Fast Aux v2');
        expect(page.el.querySelector('[data-profile-id="chat-2"] .wb-api-card-badges').textContent).toContain('Plain-text FC');

        // Non-catalog chat profile (vertexai): provider select is absent, name and advanced edits still submit safely
        page.el.querySelector('[data-api-edit="chat-1"]').click();
        const vertexForm = page.el.querySelector('[data-api-edit-form="chat-1"]');
        expect(vertexForm).not.toBeNull();
        expect(vertexForm.querySelector('select[data-api-field="provider"]')).toBeNull();
        const vName = vertexForm.querySelector('[data-api-field="name"]');
        vName.value = 'Vertex Primary';
        vName.dispatchEvent(new Event('input', { bubbles: true }));
        vertexForm.querySelector('[data-api-form-submit="true"]').click();
        await flush();
        expect(app.updateQuickApiProfile).toHaveBeenLastCalledWith(expect.objectContaining({
            id: 'chat-1',
            mode: 'chat',
            name: 'Vertex Primary',
        }));

        // Secondary "Open in Connection Manager" action targets embed profile id
        const openCmEmbed = page.el.querySelector('[data-api-open-cm="emb-1"]');
        expect(openCmEmbed).not.toBeNull();
        openCmEmbed.click();
        expect(app.openPlugDrawer).toHaveBeenCalledWith('embed', 'emb-1');

        page.destroy();
    });

    test('source-luker updateQuickApiProfile propagates chat renames to aiSlots and workbench.ai and passes profileId to openPlugDrawer', async () => {
        const reg = createWorkbenchRegistry();
        const memoryStore = { extractApiPresetName: 'Fast Aux', embeddingProfileId: 'emb-1' };
        reg.registerSettings({
            apiVersion: 1,
            id: 'memory',
            title: 'Memory Graph',
            store: {
                get: (k) => memoryStore[k],
                set: async (k, v) => { memoryStore[k] = v; },
            },
            groups: [{ id: 'g', title: 'G', fields: [] }],
            hooks: {
                aiSlots: [
                    { id: 'memoryExtract', label: 'Extract', connection: { key: 'extractApiPresetName', kind: 'chat' } },
                    { id: 'memoryEmbedding', label: 'Embed', connection: { key: 'embeddingProfileId', kind: 'embedding' } },
                ],
            },
        });

        const cmApi = {
            updateQuickProfile: jest.fn(async () => ({
                ok: true,
                profile: { id: 'chat-2', name: 'Renamed Aux', mode: 'cc' },
                previousName: 'Fast Aux',
                renamed: true,
            })),
            openPlugDrawer: jest.fn(() => true),
        };
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'Fast Aux', preset: '' },
                        targets: { ask: { connection: 'Fast Aux', preset: '' } },
                    },
                },
            },
            saveSettingsDebounced: jest.fn(),
            getExtensionApi: (name) => (name === 'connection-manager' ? cmApi : null),
        };

        const res = await updateQuickApiProfile({ id: 'chat-2', mode: 'chat', name: 'Renamed Aux' }, ctx, reg);
        expect(res.ok).toBe(true);
        expect(memoryStore.extractApiPresetName).toBe('Renamed Aux');
        expect(memoryStore.embeddingProfileId).toBe('emb-1');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('Renamed Aux');
        expect(ctx.extensionSettings.workbench.ai.targets.ask.connection).toBe('Renamed Aux');

        expect(openPlugDrawer('embed', 'emb-1', ctx)).toBe(true);
        expect(cmApi.openPlugDrawer).toHaveBeenCalledWith('embed', 'emb-1');
    });

    test('workbench and core i18n cover all new inline-edit and advanced-option strings in both zh-CN and zh-TW', () => {
        const zhCnCore = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), '..', 'public/locales/zh-cn.json'), 'utf8'));
        const zhTwCore = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), '..', 'public/locales/zh-tw.json'), 'utf8'));
        const requiredKeys = [
            'Advanced options',
            'Close',
            'Configured',
            'Connection Manager',
            'Plain-text Function Calling',
            'Plain-text FC',
            'Retry malformed plain-text tool calls',
            'Plain-text retry attempts',
            'Requests per minute (0 = unlimited)',
            'Max request retries',
            'Request timeout (seconds, 0 = disabled)',
            'Network Proxy',
            'Edit',
            'Save changes',
            'Saved — leave blank to keep current key',
            'Editing "${0}"',
            'Updated connection "${0}"',
            'Failed to update API connection',
            'Provider and endpoint for this connection are managed in Connection Manager.',
        ];
        for (const key of requiredKeys) {
            expect(WB_ZH_CN[key] || zhCnCore[key]).toBeTruthy();
            expect(WB_ZH_TW[key] || zhTwCore[key]).toBeTruthy();
        }
    });
});
