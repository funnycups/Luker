/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest, describe, test, expect } from '@jest/globals';

jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {},
    eventSource: { on: () => {}, off: () => {}, emit: async () => {} },
    is_send_press: false,
    main_api: 'openai',
    substituteParams: (x) => String(x ?? ''),
}));
jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    is_group_generating: false,
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    Message: class {},
    MessageCollection: class {},
    TokenHandler: class {},
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    power_user: {},
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    debounce: (fn) => fn,
    waitUntilCondition: async () => {},
    escapeHtml: (x) => String(x ?? ''),
    includesIgnoreCaseAndAccents: () => false,
    resetScrollHeight: async () => {},
    toggleDrawer: () => {},
    uuidv4: () => 'uuid-1',
}));
jest.unstable_mockModule('../../public/scripts/templates.js', () => ({
    renderTemplateAsync: async () => '',
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: { show: { input: jest.fn(async () => ''), confirm: jest.fn(async () => 0) } },
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
}));
jest.unstable_mockModule('../../public/scripts/undo-toast.js', () => ({
    showUndoToast: () => {},
}));
jest.unstable_mockModule('../../public/scripts/prompt-injections.js', () => ({
    INJECTION_POSITION: { RELATIVE: 0, ABSOLUTE: 1, ATTACH_EXISTING: 2 },
    getPromptInjectionPosition: (p) => p?.injection_position ?? 0,
}));

const { PromptManager } = await import('../../public/scripts/PromptManager.js');

function createFixtureManager() {
    const pm = new PromptManager();
    pm.configuration = {
        prefix: 'completion_',
        toggleDisabled: ['lockedPrompt'],
        promptOrder: { strategy: 'global', dummyId: 100001 },
    };
    pm.activeCharacter = { id: 100001 };
    pm.serviceSettings = {
        prompts: [
            { identifier: 'main', name: 'Main', system_prompt: true, marker: false },
            { identifier: 'lockedPrompt', name: 'Locked', system_prompt: false, marker: false },
            { identifier: 'top', name: 'Top', system_prompt: false, marker: false },
            { identifier: 'collapsedChild', name: 'Collapsed Child', system_prompt: false, marker: false },
            { identifier: 'bottom', name: 'Bottom', system_prompt: false, marker: false },
        ],
        prompt_order: [
            {
                character_id: 100001,
                order: [
                    { identifier: 'main', enabled: true },
                    { identifier: 'lockedPrompt', enabled: true },
                    { identifier: 'top', enabled: true },
                    { identifier: 'collapsedChild', enabled: true },
                    { identifier: 'bottom', enabled: true },
                ],
            },
        ],
        extensions: {
            luker: {
                prompt_groups: [
                    { id: 'g-collapsed', name: 'Collapsed', identifiers: ['collapsedChild'], parentId: null },
                ],
            },
        },
    };
    pm.saveServiceSettings = jest.fn(async () => {});
    pm.updateTokenDisplayDebounced = jest.fn();
    pm.updateHeaderTotalEstimate = jest.fn();
    pm.updateGroupEditUI = jest.fn();
    pm.renderPromptManagerListItems = jest.fn();
    pm.render = jest.fn();
    pm.updateToggleInPlace = jest.fn(() => true);
    pm.removePromptItemInPlace = jest.fn(() => true);
    pm.enqueueToggleUndo = jest.fn();
    pm.enqueueDetachUndo = jest.fn();
    return pm;
}

describe('PromptManager batch edit and permission guards', () => {
    test('handleBatchRemove preserves system_prompt entries and handleBatchToggle skips toggleDisabled entries', () => {
        const pm = createFixtureManager();
        pm._groupEditSelection = new Set(['main', 'lockedPrompt', 'top']);

        pm.handleBatchToggle();
        const orderAfterToggle = pm.getPromptOrderForCharacter(pm.activeCharacter);
        expect(orderAfterToggle.find((e) => e.identifier === 'lockedPrompt').enabled).toBe(true);
        expect(orderAfterToggle.find((e) => e.identifier === 'top').enabled).toBe(false);

        pm.handleBatchRemove();
        const orderAfterRemove = pm.getPromptOrderForCharacter(pm.activeCharacter);
        expect(orderAfterRemove.some((e) => e.identifier === 'main')).toBe(true);
        expect(orderAfterRemove.some((e) => e.identifier === 'top')).toBe(false);
    });

    test('toggleGroupPrompts respects isPromptToggleAllowed', () => {
        const pm = createFixtureManager();
        pm.serviceSettings.extensions.luker.prompt_groups = [
            { id: 'g-mixed', name: 'Mixed', identifiers: ['lockedPrompt', 'top'], parentId: null },
        ];
        pm.toggleGroupPrompts('g-mixed');
        const order = pm.getPromptOrderForCharacter(pm.activeCharacter);
        expect(order.find((e) => e.identifier === 'lockedPrompt').enabled).toBe(true);
        expect(order.find((e) => e.identifier === 'top').enabled).toBe(false);
    });

    test('toggleGroupEditSelection skips prompts inside collapsed groups during contiguous fill', () => {
        const pm = createFixtureManager();
        pm._groupEditMode = true;
        pm._groupEditSelection = new Set(['top']);
        pm._groupEditCollapsed = new Set(['g-collapsed']);
        pm.promptListSearchQuery = '';

        pm.toggleGroupEditSelection('bottom');
        expect(pm._groupEditSelection.has('top')).toBe(true);
        expect(pm._groupEditSelection.has('bottom')).toBe(true);
        expect(pm._groupEditSelection.has('collapsedChild')).toBe(false);
    });
});
