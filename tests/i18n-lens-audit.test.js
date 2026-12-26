import { describe, test, expect } from '@jest/globals';
import { registerLensSharedLocaleData } from '../public/scripts/lens-shared/locale-data.js';
import { registerRunPanelLocaleData } from '../public/scripts/run-panel/locale-data.js';
import { ZH_CN as WB_ZH_CN, ZH_TW as WB_ZH_TW } from '../public/scripts/extensions/workbench/i18n.js';
import { registerLocaleData as registerMgLocaleData } from '../public/scripts/extensions/memory-graph/i18n.js';
import { registerLocaleData as registerOrchLocaleData } from '../public/scripts/extensions/orchestrator/i18n.js';
import { MODE_IDS, modeInfo } from '../public/scripts/extensions/orchestrator/lens/i18n.js';

function collectLocaleTables(registerFn) {
    const tables = { 'zh-cn': {}, 'zh-tw': {} };
    registerFn((locale, map) => {
        if (locale === 'zh-cn' || locale === 'zh-tw') {
            Object.assign(tables[locale], map);
        }
    });
    return tables;
}

const registerWorkbenchLocaleData = (fn) => {
    fn('zh-cn', WB_ZH_CN);
    fn('zh-tw', WB_ZH_TW);
};

const CORE_LOCALE_MODULES = [
    { name: 'lens-shared', register: registerLensSharedLocaleData },
    { name: 'run-panel', register: registerRunPanelLocaleData },
    { name: 'workbench', register: registerWorkbenchLocaleData },
];

const EXTENSION_MODULES = [
    { name: 'memory-graph/i18n', register: registerMgLocaleData },
    { name: 'orchestrator/i18n', register: registerOrchLocaleData },
];

const coreModuleTables = CORE_LOCALE_MODULES.map((m) => ({
    ...m,
    tables: collectLocaleTables(m.register),
}));

const extensionModuleTables = EXTENSION_MODULES.map((m) => ({
    ...m,
    tables: collectLocaleTables(m.register),
}));

const allModuleTables = [...coreModuleTables, ...extensionModuleTables];

describe('i18n lens & workbench locale-table invariants', () => {
    test('100% EN / zh-CN / zh-TW key parity across all core and extension i18n modules', () => {
        const parityErrors = {};
        for (const mod of allModuleTables) {
            const cnKeys = Object.keys(mod.tables['zh-cn']);
            const twKeys = Object.keys(mod.tables['zh-tw']);
            const missingInTw = cnKeys.filter((k) => !Object.hasOwn(mod.tables['zh-tw'], k));
            const missingInCn = twKeys.filter((k) => !Object.hasOwn(mod.tables['zh-cn'], k));
            if (missingInTw.length || missingInCn.length) {
                parityErrors[mod.name] = { missingInTw, missingInCn };
            }
        }
        expect(parityErrors).toEqual({});
    });

    test('zero English keys contain semicolons across core locale-data modules', () => {
        const bad = {};
        for (const mod of coreModuleTables) {
            const cnBad = Object.keys(mod.tables['zh-cn']).filter((k) => k.includes(';'));
            const twBad = Object.keys(mod.tables['zh-tw']).filter((k) => k.includes(';'));
            if (cnBad.length || twBad.length) {
                bad[mod.name] = { cnBad, twBad };
            }
        }
        expect(bad).toEqual({});
    });

    test('zero cross-module collisions with differing translations across core and extension modules', () => {
        const conflicts = [];
        for (let i = 0; i < coreModuleTables.length; i++) {
            const a = coreModuleTables[i];
            for (const base of [...coreModuleTables.slice(i + 1), ...extensionModuleTables]) {
                for (const loc of ['zh-cn', 'zh-tw']) {
                    for (const [k, va] of Object.entries(a.tables[loc])) {
                        if (Object.hasOwn(base.tables[loc], k) && base.tables[loc][k] !== va) {
                            conflicts.push({ locale: loc, a: a.name, b: base.name, key: k, valA: va, valB: base.tables[loc][k] });
                        }
                    }
                }
            }
        }
        expect(conflicts).toEqual([]);
    });

    test('zero half-width CJK punctuation in zh-CN and zh-TW values across all modules', () => {
        const halfWidthCjk = /[\u3400-\u9fff][,.;:!?()]|[,.;:!?()][\u3400-\u9fff]/;
        const bad = [];
        for (const mod of allModuleTables) {
            for (const loc of ['zh-cn', 'zh-tw']) {
                for (const [k, v] of Object.entries(mod.tables[loc])) {
                    if (halfWidthCjk.test(v)) {
                        bad.push({ module: mod.name, locale: loc, key: k, value: v });
                    }
                }
            }
        }
        expect(bad).toEqual([]);
    });

    test('orchestrator/lens MODES hints are non-empty and resolve in zh-CN/zh-TW', () => {
        const orchTables = extensionModuleTables.find((m) => m.name === 'orchestrator/i18n').tables;
        for (const id of MODE_IDS) {
            const { hint } = modeInfo(id);
            expect(typeof hint).toBe('string');
            expect(hint.trim().length).toBeGreaterThan(0);
            expect(typeof orchTables['zh-cn'][hint]).toBe('string');
            expect(orchTables['zh-cn'][hint].trim().length).toBeGreaterThan(0);
            expect(typeof orchTables['zh-tw'][hint]).toBe('string');
            expect(orchTables['zh-tw'][hint].trim().length).toBeGreaterThan(0);
        }
    });
});
