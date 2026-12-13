/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';

// Intentionally import workbench modules BEFORE Luker exists.
delete globalThis.Luker;
delete globalThis.lukerContext;

const { readLabel, getReadLabels, readsSummary } = await import('../../public/scripts/extensions/workbench/model/ask.js');
const { baseRules } = await import('../../public/scripts/extensions/workbench/model/suggest.js');
const { chips, wsName } = await import('../../public/scripts/extensions/workbench/pages/ask.js');
const { nameMap, formatChangeName } = await import('../../public/scripts/extensions/workbench/pages/history.js');
const { knownRoles, sourceDefs } = await import('../../public/scripts/extensions/workbench/pages/settings.js');
const { toneLabel, getTones } = await import('../../public/scripts/extensions/workbench/ui/components.js');
const { cardUnits } = await import('../../public/scripts/extensions/workbench/model/adapters.js');
const { registerWorkbenchLocaleData } = await import('../../public/scripts/extensions/workbench/locale-data.js');
const { translate: wbTranslate } = await import('../../public/scripts/extensions/workbench/i18n.js');

describe('lazy createPluginI18n evaluation after Luker context attachment', () => {
    test('modules imported before Luker initializes fall back to source text and lazily bind createScopedI18n once Luker is attached', () => {
        // Before Luker exists, lookups return untranslated English source text without throwing.
        expect(readLabel('wb_list_requests')).toBe('Request list');
        expect(wbTranslate('Applied', 'wb_applied')).toBe('Applied');
        expect(wbTranslate('Undo', 'wb_undo')).toBe('Undo');

        const tables = {};
        registerWorkbenchLocaleData((loc, data) => {
            tables[loc] = { ...(tables[loc] || {}), ...data };
        });

        const translatedCalls = [];
        globalThis.Luker = {
            getContext: () => ({
                getCurrentLocale: () => 'zh-cn',
                translate: (text) => `CORE:${text}`,
                createScopedI18n: (scopedTables) => {
                    const translate = (text, key = null) => {
                        const lookupKey = key || text;
                        translatedCalls.push(lookupKey);
                        const own = scopedTables?.['zh-cn']?.[lookupKey];
                        return `TR:${own || text}`;
                    };
                    const format = (template, ...values) => translate(template).replace(/\$\{(\d+)\}/g, (m, i) => (Number(i) < values.length ? String(values[Number(i)] ?? '') : m));
                    const t = (strings, ...values) => {
                        const key = strings.reduce((r, s, i) => r + s + (values[i] !== undefined ? `\${${i}}` : ''), '');
                        return translate(key).replace(/\$\{(\d+)\}/g, (_m, i) => String(values[Number(i)] ?? ''));
                    };
                    const has = (k) => Boolean(scopedTables?.['zh-cn'] && Object.hasOwn(scopedTables['zh-cn'], k));
                    return Object.freeze({ t, translate, format, has });
                },
            }),
        };

        expect(readLabel('wb_list_requests')).toBe('TR:请求列表');
        expect(getReadLabels().wb_read_frontend_logs).toMatch(/^TR:/);
        expect(readsSummary([{ name: 'wb_list_requests' }])).toBe(readLabel('wb_list_requests'));

        expect(baseRules().find(r => r.id === 'preset.dup')?.name).toMatch(/^TR:/);

        expect(chips().every(c => c.startsWith('TR:'))).toBe(true);
        expect(wsName('memory')).toMatch(/^TR:/);
        expect(wsName('memory_graph')).toMatch(/^TR:/);
        expect(wsName('memory')).not.toBe(wsName('memory_graph'));

        expect(nameMap().orch).toMatch(/^TR:/);
        expect(formatChangeName('memory')).toBe(wsName('memory'));
        expect(formatChangeName('memory_graph')).toBe(wsName('memory_graph'));

        expect(knownRoles().find(r => r.key === 'memory')?.label).toBe(wsName('memory'));
        expect(knownRoles().find(r => r.key === 'memory_graph')?.label).toBe(wsName('memory_graph'));
        expect(sourceDefs().find(s => s.key === 'frontLogs')?.name).toMatch(/^TR:/);

        expect(toneLabel('memory')).toMatch(/^TR:/);
        expect(getTones().orch).toMatch(/^TR:/);

        const units = cardUnits({
            character: { name: 'A', description: 'D', system_prompt: 'S', creator_notes: 'N' },
        });
        expect(units.get('card:name')?.label).toMatch(/^TR:/);
        expect(units.get('card:description')?.label).toMatch(/^TR:/);
        expect(units.get('card:system_prompt')?.label).toMatch(/^TR:/);
        expect(units.get('card:creator_notes')?.label).toMatch(/^TR:/);
        expect(Object.keys(tables['zh-cn'] || {}).length).toBeGreaterThan(0);
        expect(translatedCalls.length).toBeGreaterThan(10);
        expect(wbTranslate('Applied', 'wb_applied')).toBe('TR:已应用');
        expect(wbTranslate('Undo', 'wb_undo')).toBe('TR:撤销');
        expect(tables['zh-tw'].wb_applied).toBe('已套用');
        expect(tables['zh-tw'].wb_undo).toBe('復原');

        delete globalThis.Luker;
    });
});
