import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

import {
    ensureDirectorPureSyntheticPreset,
    applyDirectorPresetSwap,
    restoreDirectorPresetSwap,
    __resetDirectorPresetSwapForTests,
    __getPendingDirectorPresetSnapshotForTests,
} from '../../public/scripts/extensions/orchestrator/director-preset-swap.js';
import { DIRECTOR_PURE_PRESET_NAME, DIRECTOR_PURE_PRESET_BODY } from '../../public/scripts/extensions/orchestrator/pure-preset-body.js';
import {
    DIRECTOR_PURE_PRESET_ID,
    getBuiltinVirtualPreset,
    isBuiltinVirtualPreset,
} from '../../public/scripts/lib/builtin-virtual-presets.js';

function makeApplyByName(ctx) {
    return jest.fn((presetName) => {
        const idx = ctx.openai.settingNames[presetName];
        const body = Number.isInteger(idx) ? ctx.openai.settings[idx] : null;
        if (!body || typeof body !== 'object') return false;
        for (const key of Object.keys(body)) {
            ctx.chatCompletionSettings[key] = structuredClone(body[key]);
        }
        ctx.chatCompletionSettings.preset_settings_openai = presetName;
        return true;
    });
}

function makeCtx({
    activeName = 'OrigPreset',
    oaiSettings,
    settings,
    settingNames,
    hasUnsavedChanges = () => false,
    savePreset = jest.fn(async () => {}),
    callGenericPopup = jest.fn(async () => null),
} = {}) {
    const oai = oaiSettings ?? {
        preset_settings_openai: activeName,
        temperature: 0.42,
        temp_openai: 0.42,
        prompts: [{ identifier: 'main', content: 'orig main' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        bias_preset_selected: 'Default (none)',
        bias_presets: { 'Default (none)': [], 'Custom-A': [{ id: 'x', text: 'foo', value: -5 }] },
        openai_setting_connection_keep: 'untouched',
    };
    const _settings = settings ?? [
        {
            temperature: 0.42,
            prompts: structuredClone(oai.prompts),
            prompt_order: structuredClone(oai.prompt_order),
            bias_preset_selected: 'Default (none)',
        },
    ];
    const _names = settingNames ?? { [activeName]: 0 };

    const ctx = {
        chatCompletionSettings: oai,
        callGenericPopup,
        POPUP_TYPE: { CONFIRM: 1 },
        POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: -1 },
        openai: {
            settings: _settings,
            settingNames: _names,
            hasUnsavedChanges,
            savePreset,
            applyByName: null,
        },
    };
    ctx.openai.applyByName = makeApplyByName(ctx);
    return ctx;
}

beforeEach(() => {
    __resetDirectorPresetSwapForTests();
});

describe('ensureDirectorPureSyntheticPreset', () => {
    test('registers virtual preset into builtin-virtual-presets without polluting openai.settings / settingNames / DOM', () => {
        const ctx = makeCtx();
        const initialLen = ctx.openai.settings.length;
        const savedDoc = globalThis.document;
        const appendChild = jest.fn();
        globalThis.document = {
            getElementById: (id) => (id === 'settings_preset_openai' ? { options: [], appendChild } : null),
        };
        try {
            ensureDirectorPureSyntheticPreset(ctx);
        } finally {
            globalThis.document = savedDoc;
        }

        // 绝不污染 openai.settings、openai.settingNames 与主下拉框 DOM
        expect(ctx.openai.settings).toHaveLength(initialLen);
        expect(ctx.openai.settingNames[DIRECTOR_PURE_PRESET_NAME]).toBeUndefined();
        expect(appendChild).not.toHaveBeenCalled();

        // 已注册到只读虚拟预设表，且返回深拷贝隔离外部修改
        expect(isBuiltinVirtualPreset(DIRECTOR_PURE_PRESET_ID)).toBe(true);
        const virtualCopy = getBuiltinVirtualPreset(DIRECTOR_PURE_PRESET_ID);
        expect(virtualCopy.prompts).toHaveLength(DIRECTOR_PURE_PRESET_BODY.prompts.length);
        virtualCopy.temperature = 999;
        expect(getBuiltinVirtualPreset(DIRECTOR_PURE_PRESET_ID).temperature).toBe(DIRECTOR_PURE_PRESET_BODY.temperature);
    });

    test('idempotent re-registration succeeds even when openai surface is missing', () => {
        expect(() => ensureDirectorPureSyntheticPreset({ openai: {} })).not.toThrow();
        expect(() => ensureDirectorPureSyntheticPreset({})).not.toThrow();
        expect(() => ensureDirectorPureSyntheticPreset(null)).not.toThrow();
        expect(getBuiltinVirtualPreset(DIRECTOR_PURE_PRESET_ID)).toBeTruthy();
    });
});

describe('applyDirectorPresetSwap / restoreDirectorPresetSwap — round-trip', () => {
    test('apply overlays non-connection preset fields from virtual preset without touching applyByName or preset name', async () => {
        const ctx = makeCtx();
        ensureDirectorPureSyntheticPreset(ctx);

        await applyDirectorPresetSwap(ctx);

        expect(ctx.openai.applyByName).not.toHaveBeenCalled();
        expect(ctx.chatCompletionSettings.preset_settings_openai).toBe('OrigPreset');
        expect(ctx.chatCompletionSettings.prompts).toEqual(DIRECTOR_PURE_PRESET_BODY.prompts);
        expect(ctx.chatCompletionSettings.prompt_order).toEqual(DIRECTOR_PURE_PRESET_BODY.prompt_order);
        expect(ctx.chatCompletionSettings.temp_openai).toBe(DIRECTOR_PURE_PRESET_BODY.temperature);
        expect(ctx.chatCompletionSettings.openai_setting_connection_keep).toBe('untouched');
    });

    test('restore rolls back overlaid fields cleanly and preserves settings-only keys (bias_presets regression guard)', async () => {
        const ctx = makeCtx();
        const beforeSnapshot = structuredClone(ctx.chatCompletionSettings);
        ensureDirectorPureSyntheticPreset(ctx);

        await applyDirectorPresetSwap(ctx);
        restoreDirectorPresetSwap(ctx);

        expect(ctx.openai.applyByName).not.toHaveBeenCalled();
        expect(ctx.chatCompletionSettings).toEqual(beforeSnapshot);
        expect(__getPendingDirectorPresetSnapshotForTests()).toBeNull();
    });

    test('apply auto-heals a leaked snapshot by restoring before re-applying', async () => {
        const ctx = makeCtx();
        const origPrompts = structuredClone(ctx.chatCompletionSettings.prompts);
        const origTemp = ctx.chatCompletionSettings.temp_openai;
        ensureDirectorPureSyntheticPreset(ctx);

        await applyDirectorPresetSwap(ctx);
        await applyDirectorPresetSwap(ctx);

        restoreDirectorPresetSwap(ctx);
        expect(ctx.chatCompletionSettings.prompts).toEqual(origPrompts);
        expect(ctx.chatCompletionSettings.temp_openai).toBe(origTemp);
        expect(ctx.chatCompletionSettings.preset_settings_openai).toBe('OrigPreset');
    });

    test('restore is a no-op when no apply is pending', () => {
        const ctx = makeCtx();
        ensureDirectorPureSyntheticPreset(ctx);
        const before = structuredClone(ctx.chatCompletionSettings);
        restoreDirectorPresetSwap(ctx);
        expect(ctx.openai.applyByName).not.toHaveBeenCalled();
        expect(ctx.chatCompletionSettings).toEqual(before);
    });

    test('apply throws when synthetic preset is not registered', async () => {
        const ctx = makeCtx();
        await expect(applyDirectorPresetSwap(ctx)).rejects.toThrow(/synthetic preset not registered/);
    });
});

describe('applyDirectorPresetSwap — unsaved-changes guard', () => {
    test('Cancel choice throws and leaves oai_settings untouched', async () => {
        const callGenericPopup = jest.fn(async () => -1);
        const ctx = makeCtx({ hasUnsavedChanges: () => true, callGenericPopup });
        const before = structuredClone(ctx.chatCompletionSettings);
        ensureDirectorPureSyntheticPreset(ctx);

        await expect(applyDirectorPresetSwap(ctx)).rejects.toThrow(/director cancelled/);
        expect(ctx.chatCompletionSettings).toEqual(before);
        expect(__getPendingDirectorPresetSnapshotForTests()).toBeNull();
    });

    test('null popup result is treated as Cancel', async () => {
        const callGenericPopup = jest.fn(async () => null);
        const ctx = makeCtx({ hasUnsavedChanges: () => true, callGenericPopup });
        ensureDirectorPureSyntheticPreset(ctx);

        await expect(applyDirectorPresetSwap(ctx)).rejects.toThrow(/director cancelled/);
        expect(__getPendingDirectorPresetSnapshotForTests()).toBeNull();
    });

    test('Save choice persists the dirty preset then applies virtual overlay', async () => {
        const savePreset = jest.fn(async () => {});
        const callGenericPopup = jest.fn(async () => 1);
        const ctx = makeCtx({ hasUnsavedChanges: () => true, callGenericPopup, savePreset });
        ensureDirectorPureSyntheticPreset(ctx);

        await applyDirectorPresetSwap(ctx);
        expect(savePreset).toHaveBeenCalledWith('OrigPreset', ctx.chatCompletionSettings, false);
        expect(ctx.chatCompletionSettings.prompts).toEqual(DIRECTOR_PURE_PRESET_BODY.prompts);
        restoreDirectorPresetSwap(ctx);
        expect(ctx.openai.applyByName).not.toHaveBeenCalled();
    });

    test('Discard choice skips save, applies overlay, and reloads clean global preset on restore', async () => {
        const savePreset = jest.fn(async () => {});
        const callGenericPopup = jest.fn(async () => 0);
        const ctx = makeCtx({ hasUnsavedChanges: () => true, callGenericPopup, savePreset });
        ctx.chatCompletionSettings.prompts = [{ identifier: 'main', content: 'unsaved dirty prompt' }];
        ensureDirectorPureSyntheticPreset(ctx);

        await applyDirectorPresetSwap(ctx);
        expect(savePreset).not.toHaveBeenCalled();
        expect(ctx.chatCompletionSettings.prompts).toEqual(DIRECTOR_PURE_PRESET_BODY.prompts);

        restoreDirectorPresetSwap(ctx);
        expect(ctx.openai.applyByName).toHaveBeenCalledWith('OrigPreset', { forceChange: true });
        expect(ctx.chatCompletionSettings.prompts).toEqual([{ identifier: 'main', content: 'orig main' }]);
    });
});

describe('applyDirectorPresetSwap / restoreDirectorPresetSwap — card-bound origin', () => {
    let savedDocument;

    function installDomStubs({ selectValue }) {
        savedDocument = globalThis.document;
        const fakeSelect = { value: selectValue };
        globalThis.document = {
            getElementById: (id) => (id === 'settings_preset_openai' ? fakeSelect : null),
        };
    }

    afterEach(() => {
        globalThis.document = savedDocument;
    });

    test('character origin captures ghost select value, skips unsaved popup, and restores without touching applyByName or DOM', async () => {
        const callGenericPopup = jest.fn(async () => 0);
        const ctx = makeCtx({
            activeName: 'StaleGlobal',
            hasUnsavedChanges: () => true,
            callGenericPopup,
        });
        const cardPrompts = [{ identifier: 'main', content: 'card bound prompt' }];
        ctx.chatCompletionSettings.prompts = structuredClone(cardPrompts);
        ensureDirectorPureSyntheticPreset(ctx);

        const ghostValue = '__luker_card__::' + encodeURIComponent('Aria.png') + '::' + encodeURIComponent('CardBoundSlot');
        installDomStubs({ selectValue: ghostValue });

        await applyDirectorPresetSwap(ctx);

        expect(callGenericPopup).not.toHaveBeenCalled();
        const snapshot = __getPendingDirectorPresetSnapshotForTests();
        expect(snapshot).toMatchObject({
            activeName: 'StaleGlobal',
            ghostSelectValue: ghostValue,
            origin: 'character',
            discardUnsaved: false,
        });
        expect(ctx.chatCompletionSettings.prompts).toEqual(DIRECTOR_PURE_PRESET_BODY.prompts);

        restoreDirectorPresetSwap(ctx);
        expect(ctx.openai.applyByName).not.toHaveBeenCalled();
        expect(ctx.chatCompletionSettings.prompts).toEqual(cardPrompts);
        expect(globalThis.document.getElementById('settings_preset_openai').value).toBe(ghostValue);
    });
});
