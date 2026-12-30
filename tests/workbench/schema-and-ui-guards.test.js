// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import { summaryModelToLines } from '../../public/scripts/lens-shared/behavior-summary.js';
import { writeField } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { captureModules } from '../../public/scripts/extensions/workbench/model/modules.js';

describe('settings-schema, behavior summary, and workbench pure guards', () => {
    test('writeField re-clamps after integer rounding and summaryModelToLines formats rows', async () => {
        let written = null;
        const store = { get: () => written, set: (_k, v) => { written = v; } };
        await writeField({ key: 'n', type: 'number', label: 'N', min: 0.4, max: 2.6, step: 1 }, store, 3);
        expect(written).toBe(2.6);
        await writeField({ key: 'n', type: 'number', label: 'N', min: 0.4, max: 2.6, step: 1 }, store, 0);
        expect(written).toBe(0.4);

        // summaryModelToLines handles plain-text row.text
        expect(summaryModelToLines({
            rows: [
                { role: 'Mode', text: '  Direct plain row  ' },
                { role: 'Slot', template: 'Uses ${p}', tokens: { p: { text: 'PresetA' } } },
            ],
        })).toEqual([
            'Mode: Direct plain row',
            'Slot: Uses PresetA',
        ]);
    });

    test('workbench registry reset keeps advanced fallback and captureModules preserves values > 64 KiB', () => {
        // registry.reset() keeps advanced fallback
        const reg = createWorkbenchRegistry();
        reg.setUiMode('simple', {});
        reg.reset();
        expect(reg.getUiMode({})).toBe('advanced');

        // captureModules preserves values > 64 KiB without skipped: true
        const hugeText = 'x'.repeat(80 * 1024);
        const capReg = createWorkbenchRegistry();
        capReg.registerSettings({
            apiVersion: 1,
            id: 'big_mod',
            title: 'Big Mod',
            store: { get: () => hugeText, set: () => {} },
            groups: [{ id: 'g', title: 'G', fields: [{ key: 'blob', type: 'textarea', label: 'Blob' }] }],
            quickTiers: {
                tiers: [
                    { id: 'off', label: 'Off', apply: () => {} },
                    { id: 'on', label: 'On', apply: () => {} },
                ],
                detect: () => 'on',
                capture: () => ({ blob: hugeText }),
                restore: () => {},
            },
        });
        const captured = captureModules({}, { registry: capReg, core: false });
        expect(captured['big_mod:blob']).toEqual({ exists: true, value: hugeText });
    });
});
