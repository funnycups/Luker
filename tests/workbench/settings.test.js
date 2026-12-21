/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { BUILTIN_PRESET_REFS, CURRENT_PRESET_SENTINEL, clearBuiltinPresetCache } from '../../public/scripts/lib/builtin-presets.js';
import { attachWorkbench } from '../_wb-ctx.js';

let popupInstances = [];
let nextInputChoice = null;

class FakePopup {
    static show = {
        input: jest.fn(async () => nextInputChoice),
        confirm: jest.fn(async () => 1),
    };

    constructor(content, type, inputValue, options = {}) {
        this.content = content;
        this.type = type;
        this.inputValue = inputValue;
        this.options = options;
        popupInstances.push(this);
    }

    async show() {
        return new Promise((resolve) => {
            this._resolve = resolve;
        });
    }

    async complete(result) {
        this._resolve?.(result);
    }
}

let createSettingsPage;

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

beforeAll(async () => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
        Popup: FakePopup,
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
        POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
    }));
    ({ createSettingsPage } = await import('../../public/scripts/extensions/workbench/pages/settings.js'));
});

beforeEach(() => {
    document.body.innerHTML = '';
    clearBuiltinPresetCache();
    popupInstances = [];
    nextInputChoice = null;
    FakePopup.show.input.mockClear();
    FakePopup.show.confirm.mockClear();
});

afterEach(() => {
    delete globalThis.Luker;
    delete globalThis.fetch;
    jest.restoreAllMocks();
});

describe('workbench settings page', () => {
    test('onRegistryUpdate invalidates choices alongside prompts and drops stale async promptInfo results', async () => {
        let resolveFirstAskPrompt;
        let promptCallCount = 0;
        let choicesCallCount = 0;
        let currentChoices = {
            connections: ['OldConn'],
            presets: [],
            auxiliary: { connection: 'OldAuxConn', preset: '' },
            errors: {},
        };

        const app = {
            settings: () => ({ ai: {}, ask: { sources: {} }, rules: {}, dismissed: {} }),
            saveSettings: jest.fn(),
            toast: jest.fn(),
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => {
                    choicesCallCount++;
                    return JSON.parse(JSON.stringify(currentChoices));
                }),
                promptInfo: jest.fn(async (key) => {
                    promptCallCount++;
                    if (key === 'ask' && promptCallCount === 1) {
                        return new Promise((resolve) => { resolveFirstAskPrompt = resolve; });
                    }
                    return { from: `fresh:${key}:${promptCallCount}`, custom: false, text: `text:${key}:${promptCallCount}` };
                }),
            },
        };

        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        expect(choicesCallCount).toBe(1);
        expect(page.el.textContent).toContain('OldAuxConn');

        currentChoices = {
            connections: ['NewConn'],
            presets: [],
            auxiliary: { connection: 'NewAuxConn', preset: '' },
            errors: {},
        };
        page.onRegistryUpdate();
        await flushMicrotasks();

        expect(choicesCallCount).toBe(2);
        expect(page.el.textContent).toContain('NewAuxConn');
        expect(page.el.textContent).not.toContain('OldAuxConn');

        const freshText = page.el.textContent;
        expect(freshText).toContain('fresh:ask:');

        resolveFirstAskPrompt({ from: 'STALE_SOURCE', custom: true, text: 'STALE_PROMPT_TEXT' });
        await flushMicrotasks();

        expect(page.el.textContent).not.toContain('STALE_SOURCE');
        expect(page.el.textContent).not.toContain('STALE_PROMPT_TEXT');
    });

    test('renders shared Default (Built-in plugin-only) + Follow active main preset, uniform Follow shared settings across all targets, and View/Derive actions', async () => {
        const workbenchOpen = jest.fn(async () => ({}));
        globalThis.Luker = {
            getContext: () => (attachWorkbench({
                translate: (k) => String(k ?? ''),
                workbench: { open: workbenchOpen },
            })),
        };

        const app = {
            settings: () => ({ ai: { default: {}, memory: {}, memory_graph: {} }, ask: { sources: {} }, rules: {}, dismissed: {} }),
            saveSettings: jest.fn(),
            toast: jest.fn(),
            iterateTargets: () => [
                { id: 'memory', label: 'Memory graph config', tone: 'memory' },
                { id: 'memory_graph', label: 'Memory graph content', tone: 'memory' },
            ],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => ({
                    connections: ['ConnA'],
                    presets: ['SharedPreset'],
                    auxiliary: { connection: '', preset: '' },
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'test', custom: false, text: 'prompt' })),
            },
        };
        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        expect(page.el.querySelector('.wb-ai-shared')).not.toBeNull();
        expect(page.el.querySelector('.wb-ai-actions')).not.toBeNull();
        expect(page.el.querySelector('.wb-ai-targets')).not.toBeNull();

        const sharedPresetSelect = page.el.querySelector('[data-field-key="sharedPreset"] select');
        const sharedOptions = [...sharedPresetSelect.querySelectorAll('option')].map((o) => ({
            value: o.value,
            label: o.textContent,
        }));
        expect(sharedOptions).toEqual([
            { value: '', label: 'Default (Built-in plugin-only)' },
            { value: CURRENT_PRESET_SENTINEL, label: 'Follow active main preset' },
            { value: 'SharedPreset', label: 'SharedPreset' },
        ]);
        expect(sharedPresetSelect.selectedOptions[0]?.textContent).toBe('Default (Built-in plugin-only)');

        const actionLinks = [...page.el.querySelectorAll('.wb-ai-actions button')];
        expect(actionLinks.map((b) => b.textContent)).toEqual([
            'View built-in plugin-only',
            'Derive from an existing preset',
        ]);
        expect(page.el.querySelector('.wb-ai-actions').textContent).not.toContain('Import example');

        actionLinks[1].click();
        await flushMicrotasks();
        expect(workbenchOpen).toHaveBeenCalledWith({
            page: 'ask',
            ws: 'preset',
            draft: expect.stringContaining(BUILTIN_PRESET_REFS.pluginOnly),
        });

        const targetRows = [...page.el.querySelectorAll('.wb-api-targets tbody tr')];
        expect(targetRows).toHaveLength(1);
        const rowLabels = targetRows.map(tr => tr.querySelector('td:first-child')?.textContent?.trim() || '');
        expect(rowLabels.every(Boolean)).toBe(true);
        expect(page.el.querySelector('.wb-ai-targets-summary')?.textContent).toContain('1');

        for (const tr of targetRows) {
            const [connSelect, presetSelect] = tr.querySelectorAll('select');
            expect(connSelect.querySelector('option[value=""]')?.textContent).toBe('Follow shared settings');
            expect([...presetSelect.querySelectorAll('option')].map((o) => ({ value: o.value, label: o.textContent }))).toEqual([
                { value: '', label: 'Follow shared settings' },
                { value: BUILTIN_PRESET_REFS.pluginOnly, label: 'Built-in · plugin-only' },
                { value: CURRENT_PRESET_SENTINEL, label: 'Follow active main preset' },
                { value: 'SharedPreset', label: 'SharedPreset' },
            ]);
            expect(tr.querySelector('.wb-api-source')?.textContent).toContain('Default (Built-in plugin-only)');
        }
    });

    test('renders target, shared, and auxiliary source details cleanly in the 3-tier table', async () => {
        const app = {
            settings: () => ({
                ai: {
                    default: { connection: 'SharedConn', preset: '' },
                    ask: { connection: 'OwnConn', preset: '' },
                },
                ask: { sources: {} },
                rules: {},
                dismissed: {},
            }),
            saveSettings: jest.fn(),
            toast: jest.fn(),
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => ({
                    connections: ['SharedConn', 'OwnConn', 'AuxConn'],
                    presets: ['AuxPreset'],
                    auxiliary: { connection: 'AuxConn', preset: 'AuxPreset' },
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'test', custom: false, text: 'prompt' })),
            },
        };
        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        const [askRow] = [...page.el.querySelectorAll('.wb-api-targets tbody tr')];
        expect(askRow.querySelector('.wb-api-source')?.textContent).toContain('Set for this target · OwnConn');
        expect(askRow.querySelector('.wb-api-source')?.textContent).toContain('Global auxiliary model · AuxPreset');
    });

    test('clicking View built-in plugin-only opens the viewer and copy updates shared preset after refreshing choices', async () => {
        const userPresets = [];
        const savePreset = jest.fn(async (name) => {
            userPresets.push(name);
        });
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({
                temperature: 1,
                prompts: [{ identifier: 'main', name: 'Main Prompt', role: 'system', content: 'Minimal assistant' }],
                prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
            }),
        }));
        globalThis.Luker = {
            getContext: () => attachWorkbench({
                workbench: { open: jest.fn() },
                translate: (k) => String(k ?? ''),
                Popup: FakePopup,
                POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
                POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
                getPresetManager: () => ({
                    getAllPresets: () => [...userPresets],
                    savePreset,
                }),
            }),
        };

        let settings = { ai: { default: {} }, ask: { sources: {} }, rules: {}, dismissed: {} };
        const app = {
            settings: () => settings,
            saveSettings: jest.fn((next) => { settings = next; }),
            toast: jest.fn(),
            iterateTargets: () => [],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => ({
                    connections: [],
                    presets: [...userPresets],
                    auxiliary: { connection: '', preset: '' },
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'test', custom: false, text: 'prompt' })),
            },
        };

        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        const viewBtn = page.el.querySelector('.wb-ai-actions button');
        viewBtn.click();
        await flushMicrotasks();
        expect(popupInstances).toHaveLength(1);
        expect(globalThis.fetch).toHaveBeenCalledWith('/presets/plugin-only.json', expect.any(Object));

        nextInputChoice = 'my-plugin-only';
        const copyButton = popupInstances[0].options.customButtons[1];
        await copyButton.action();
        await flushMicrotasks();

        expect(savePreset).toHaveBeenCalledWith(
            'my-plugin-only',
            expect.objectContaining({ name: 'my-plugin-only' }),
            { select: false },
        );
        expect(settings.ai.default.preset).toBe('my-plugin-only');
        const sharedPresetSelect = page.el.querySelector('[data-field-key="sharedPreset"] select');
        expect(sharedPresetSelect.value).toBe('my-plugin-only');
    });

    test('onRegistryUpdate preserves an open luker-select and destroy() cleans up open popovers', async () => {
        let settings = { ai: { default: {} }, ask: { sources: {} }, rules: {}, dismissed: {}, defaultSize: 'small' };
        const app = {
            settings: () => settings,
            saveSettings: jest.fn((next) => { settings = next; }),
            toast: jest.fn(),
            iterateTargets: () => [],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => ({
                    connections: [],
                    presets: ['SharedPreset'],
                    auxiliary: { connection: '', preset: '' },
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'test', custom: false, text: 'prompt' })),
            },
        };

        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        const sizeWrap = page.el.querySelector('.wb-setrow .luker-select');
        expect(sizeWrap).not.toBeNull();
        sizeWrap.trigger.click();
        expect(document.querySelector('.luker-select-panel')).not.toBeNull();

        page.onRegistryUpdate();
        expect(page.el.querySelector('.wb-setrow .luker-select')).toBe(sizeWrap);
        expect(document.querySelector('.luker-select-panel')).not.toBeNull();

        page.destroy();
        expect(document.querySelector('.luker-select-panel')).toBeNull();
        expect(page.el.querySelector('.luker-select')).toBeNull();
    });

    test('renders Skills section with mountSkillChips persistence and Manage skills... opening Skill Manager filtered to workbench scope', async () => {
        let liveInventory = [
            { name: 'luker-vfs-and-schemas', scope: { kind: 'workbench' }, description: 'VFS schemas', fileCount: 6 },
            { name: 'my-global-skill', scope: { kind: 'global' }, description: 'Custom global', fileCount: 1 },
        ];
        let settings = {
            ai: { default: {} },
            ask: { systemPrompt: '' },
            rules: {},
            dismissed: {},
            skills: { visible: ['*'], deny: [] },
        };
        let resolveManagerPopup = null;
        const callGenericPopup = jest.fn((html) => {
            const host = document.createElement('div');
            host.innerHTML = html;
            document.body.appendChild(host);
            return new Promise((resolve) => {
                resolveManagerPopup = () => {
                    host.remove();
                    resolve(1);
                };
            });
        });
        const saveSettingsFn = jest.fn(async () => ({ ok: true }));
        const ctx = {
            extensionSettings: { workbench: settings },
            saveSettings: saveSettingsFn,
            callGenericPopup,
            POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
            POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
            skills: {
                list: jest.fn(async () => liveInventory.slice()),
            },
        };

        const app = {
            settings: () => settings,
            saveSettings: jest.fn((next) => {
                settings = next;
                ctx.extensionSettings.workbench = next;
            }),
            toast: jest.fn(),
            suggestRuleProviders: () => [],
            source: {
                getContext: () => ctx,
                listAiChoices: jest.fn(async () => ({
                    connections: [],
                    presets: [],
                    auxiliary: { connection: '', preset: '' },
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'Workbench built-in', custom: false, text: 'prompt' })),
            },
        };

        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        const skillsSection = page.el.querySelector('[data-wb-skills-section="true"]');
        expect(skillsSection).not.toBeNull();
        expect(skillsSection.querySelector('.luker_skill_chips')).not.toBeNull();

        // Add a global skill via the mounted skill chips dropdown and verify persistence
        const addSelect = skillsSection.querySelector('[data-skill-chip-add-select]');
        expect(addSelect).not.toBeNull();
        addSelect.value = 'my-global-skill';
        addSelect.dispatchEvent(new Event('change'));
        await flushMicrotasks();

        expect(settings.skills).toEqual({ visible: ['*', 'my-global-skill'], deny: [] });
        expect(saveSettingsFn).toHaveBeenCalled();

        // Open Skill Manager filtered to workbench scope, add a new skill while open, then close and verify chips refresh
        const manageBtn = skillsSection.querySelector('[data-wb-manage-skills="true"]');
        expect(manageBtn).not.toBeNull();
        manageBtn.click();
        await flushMicrotasks();

        expect(callGenericPopup).toHaveBeenCalledTimes(1);
        const managerFilter = document.querySelector('[data-skill-filter]');
        expect(managerFilter).not.toBeNull();
        expect(managerFilter.value).toBe('workbench');

        liveInventory = [
            ...liveInventory,
            { name: 'newly-added-wb', scope: { kind: 'workbench' }, description: 'New wb skill', fileCount: 1 },
        ];
        resolveManagerPopup();
        await flushMicrotasks();

        const refreshedOptions = Array.from(
            page.el.querySelectorAll('[data-wb-skills-section="true"] [data-skill-chip-add-select] option'),
        ).map(o => o.value);
        expect(refreshedOptions).toContain('newly-added-wb');
    });
});
