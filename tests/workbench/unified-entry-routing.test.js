/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';

describe('workbench unified entry routing and native AI buttons', () => {
    const prevLuker = globalThis.Luker;

    afterEach(() => {
        document.body.innerHTML = '';
        globalThis.Luker = prevLuker;
        jest.resetModules();
    });

    test('registry and API expose workspace, provider, and AgentTool APIs', async () => {
        const { createWorkbenchRegistry } = await import('../../public/scripts/extensions/workbench/registry.js');
        const { createWorkbenchApi } = await import('../../public/scripts/extensions/workbench/api.js');

        const registry = createWorkbenchRegistry();
        const api = createWorkbenchApi(registry);

        expect(typeof api.registerWorkspace).toBe('function');
        expect(typeof api.registerAskProvider).toBe('function');
        expect(typeof api.getAskProviders).toBe('function');
        expect(typeof api.registerSuggestRuleProvider).toBe('function');
        expect(typeof api.registerAgentTool).toBe('function');
        expect(typeof api.unregisterAgentTool).toBe('function');
        expect(typeof api.listAgentTools).toBe('function');
    });

    test('workbench.open({ page: "ai", ... }) normalizes onto unified ask page and returns { opened: true }', async () => {
        const { createWorkbenchRegistry } = await import('../../public/scripts/extensions/workbench/registry.js');
        const { mountWorkbench } = await import('../../public/scripts/extensions/workbench/app.js');

        const registry = createWorkbenchRegistry();
        const askShow = jest.fn(() => ({ opened: true }));
        const wb = mountWorkbench({
            registry,
            container: document.body,
            source: {
                readSettings: () => ({ uiMode: 'advanced', entryMode: 'topbar' }),
                loadSnapshot: async () => ({ chat: null, budget: null, providers: {} }),
                subscribe: () => () => {},
            },
            pages: {
                home: () => ({ el: document.createElement('div') }),
                simple: () => ({ el: document.createElement('div') }),
                ask: () => ({ el: document.createElement('div'), show: askShow }),
                hist: () => ({ el: document.createElement('div') }),
                api: () => ({ el: document.createElement('div') }),
                settings: () => ({ el: document.createElement('div') }),
                plugins: () => ({ el: document.createElement('div') }),
            },
        });

        const result = await wb.open({ page: 'ai', ws: 'preset', draft: 'Help tune this preset' });
        expect(result).toEqual({ opened: true });
        expect(askShow).toHaveBeenCalledTimes(1);
        expect(askShow.mock.calls[0][0].draft).toBe('Help tune this preset');
        wb.close();
    });

    test('mounts native AI toolbar buttons for Character Card, World Book, and OpenAI Preset Manager', async () => {
        document.body.innerHTML = `
            <div id="extensionsMenu"></div>
            <div id="top-settings-holder"></div>
            <div id="form_create"><div class="form_create_bottom_buttons_block"></div></div>
            <div class="world_popup_primary_actions"></div>
            <div id="openai_api-presets"><div class="preset_manager_select_actions"></div></div>
        `;

        let registeredPostReplace = null;
        let registeredApi = null;
        const ctx = {
            extensionSettings: { workbench: { uiMode: 'advanced', entryMode: 'topbar' } },
            eventSource: { on: jest.fn(), off: jest.fn() },
            eventTypes: { APP_READY: 'app_ready', SETTINGS_UPDATED: 'settings_updated' },
            registerExtensionApi: (name, api) => {
                if (name === 'workbench') registeredApi = api;
            },
            registerPostReplaceAction: (action) => {
                registeredPostReplace = action;
            },
            wasFirstRunAtBoot: () => false,
        };
        globalThis.Luker = { getContext: () => ctx };

        const wbIndex = await import('../../public/scripts/extensions/workbench/index.js');
        const deactivate = wbIndex.activate();

        expect(document.getElementById('workbench_card_ai_btn')).not.toBeNull();
        expect(document.getElementById('workbench_world_ai_btn')).not.toBeNull();
        expect(document.getElementById('workbench_preset_ai_btn')).not.toBeNull();
        expect(registeredPostReplace).not.toBeNull();
        expect(registeredApi).not.toBeNull();

        deactivate();
        expect(document.getElementById('workbench_preset_ai_btn')).toBeNull();
    });
});
