import { describe, test, expect } from '@jest/globals';
import { registerLocaleData } from '../../../public/scripts/extensions/memory-graph/i18n.js';

function collectLocaleTables(registerFn) {
    const tables = { 'zh-cn': {}, 'zh-tw': {} };
    registerFn((locale, map) => {
        if (locale === 'zh-cn' || locale === 'zh-tw') {
            Object.assign(tables[locale], map);
        }
    });
    return tables;
}

describe('memory-graph registerLocaleData contract', () => {
    const mgTables = collectLocaleTables(registerLocaleData);
    const cnKeys = Object.keys(mgTables['zh-cn']);
    const twKeys = Object.keys(mgTables['zh-tw']);

    test('registers matching zh-cn and zh-tw key sets', () => {
        expect(cnKeys.length).toBeGreaterThan(0);
        expect(twKeys.filter(k => !Object.hasOwn(mgTables['zh-cn'], k))).toEqual([]);
        expect(cnKeys.filter(k => !Object.hasOwn(mgTables['zh-tw'], k))).toEqual([]);
    });
});
