// SPDX-License-Identifier: AGPL-3.0-or-later
// A settings declaration with the same structure as the in-tree extensions
// (see public/scripts/extensions/orchestrator/settings-def.js), over a plain
// settings object the "extension" owns.

import { createObjectStore } from '../../public/scripts/lens-shared/settings-schema/core.js';

export function createSampleDef({ id = 'sample_ext', settings = { enabled: false, updateEvery: 2, tagFilter: { mode: 'think-only' } } } = {}) {
    const saved = [];
    const store = createObjectStore({ root: () => settings, save: () => saved.push(JSON.stringify(settings)) });
    const def = {
        apiVersion: 1,
        id,
        extension: 'sample-ext',
        title: 'Sample Extension',
        description: 'A sample extension.',
        icon: 'memory',
        order: 20,
        store,
        master: { key: 'enabled', label: 'Enable Sample' },
        status: (state) => (state.enabled ? `Every ${state.updateEvery} turns` : 'Off'),
        groups: [
            {
                id: 'basic',
                title: 'Basics',
                fields: [
                    {
                        key: 'updateEvery',
                        type: 'number',
                        label: 'Extract every N turns',
                        min: 1,
                        max: 20,
                        simple: true,
                        help: 'How often the extension runs.',
                        describe: (state) => `Currently every ${state.updateEvery} turn(s)`,
                    },
                    {
                        key: 'tagFilter.mode',
                        type: 'segment',
                        label: 'Filter',
                        options: [
                            { value: 'think-only', label: 'Thinking only' },
                            { value: 'off', label: 'Off' },
                        ],
                    },
                ],
            },
        ],
        quickTiers: {
            label: 'Sample',
            tiers: [
                { id: 'off', label: 'Off', apply: (s) => s.set('enabled', false) },
                { id: 'light', label: 'Light', apply: (s) => { s.set('enabled', true); s.set('updateEvery', 3); } },
                { id: 'balanced', label: 'Balanced', apply: (s) => { s.set('enabled', true); s.set('updateEvery', 2); } },
                { id: 'fine', label: 'Fine', apply: (s) => { s.set('enabled', true); s.set('updateEvery', 1); } },
            ],
            detect: (s) => {
                if (!s.get('enabled')) return 'off';
                const n = s.get('updateEvery');
                return n === 3 ? 'light' : n === 2 ? 'balanced' : n === 1 ? 'fine' : '';
            },
        },
    };
    return { def, store, settings, saved };
}
