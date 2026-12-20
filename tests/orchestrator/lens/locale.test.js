import { describe, test, expect } from '@jest/globals';
import { registerLocaleData } from '../../../public/scripts/extensions/orchestrator/i18n.js';
import { MODE_IDS, modeInfo } from '../../../public/scripts/extensions/orchestrator/lens/i18n.js';

function collectLocaleTables(registerFn) {
    const tables = { 'zh-cn': {}, 'zh-tw': {} };
    registerFn((locale, map) => {
        if (locale === 'zh-cn' || locale === 'zh-tw') {
            Object.assign(tables[locale], map);
        }
    });
    return tables;
}

describe('orchestrator registerLocaleData and modeInfo contract', () => {
    const orchTables = collectLocaleTables(registerLocaleData);
    const cnKeys = Object.keys(orchTables['zh-cn']);
    const twKeys = Object.keys(orchTables['zh-tw']);

    test('registers matching zh-cn and zh-tw key sets without unescaped semicolons', () => {
        expect(cnKeys.length).toBeGreaterThan(0);
        expect(twKeys.filter(k => !Object.hasOwn(orchTables['zh-cn'], k))).toEqual([]);
        expect(cnKeys.filter(k => !Object.hasOwn(orchTables['zh-tw'], k))).toEqual([]);
        expect(cnKeys.filter(k => /(?<!\\);/.test(k))).toEqual([]);
    });

    test('modeInfo returns non-empty label and hint metadata for every registered mode id', () => {
        for (const id of MODE_IDS) {
            const info = modeInfo(id);
            expect(typeof info.label).toBe('string');
            expect(info.label.length).toBeGreaterThan(0);
            expect(typeof info.hint).toBe('string');
            expect(info.hint.length).toBeGreaterThan(0);
        }
    });
});
