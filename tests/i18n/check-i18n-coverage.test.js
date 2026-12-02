import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectInventory, runChecks } from '../../scripts/check-i18n-coverage.js';

function makeFixture({ scriptSource, zhCn = {}, zhTw = {} }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-i18n-check-'));
    fs.mkdirSync(path.join(root, 'public/scripts/lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'public/locales'), { recursive: true });
    fs.writeFileSync(path.join(root, 'public/scripts/lib/sample.js'), scriptSource, 'utf8');
    fs.writeFileSync(path.join(root, 'public/locales/zh-cn.json'), JSON.stringify(zhCn, null, 2), 'utf8');
    fs.writeFileSync(path.join(root, 'public/locales/zh-tw.json'), JSON.stringify(zhTw, null, 2), 'utf8');
    return root;
}

describe('check-i18n-coverage 2-arg translate(defaultText, explicitKey)', () => {
    test('checks explicit 2nd-arg key when present instead of 1st-arg fallback text', () => {
        const root = makeFixture({
            scriptSource: 'import { translate } from \'../i18n.js\';\nexport const label = translate(\'Replace\', \'codeEditor_replace\');\n',
            zhCn: { codeEditor_replace: '替换' },
            zhTw: { codeEditor_replace: '取代' },
        });
        try {
            const inv = collectInventory(root);
            const violations = runChecks(inv);
            expect(violations).toEqual([]);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('fails when explicit 2nd-arg key is missing even if 1st-arg text exists', () => {
        const root = makeFixture({
            scriptSource: 'import { translate } from \'../i18n.js\';\nexport const label = translate(\'Replace\', \'codeEditor_replace\');\n',
            zhCn: { Replace: '覆盖恢复' },
            zhTw: { Replace: '覆蓋恢復' },
        });
        try {
            const inv = collectInventory(root);
            const violations = runChecks(inv);
            expect(violations.some(v => v.message.includes('codeEditor_replace'))).toBe(true);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('falls back to checking 1st-arg text when 2nd arg is null', () => {
        const root = makeFixture({
            scriptSource: 'import { translate } from \'../i18n.js\';\nexport const label = translate(\'Plain label\', null);\n',
            zhCn: { 'Plain label': '普通标签' },
            zhTw: { 'Plain label': '普通標籤' },
        });
        try {
            const inv = collectInventory(root);
            const violations = runChecks(inv);
            expect(violations).toEqual([]);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('does not flag interpolated template used as explicit 2nd-arg lookup key in non-shared files', () => {
        const root = makeFixture({
            scriptSource: 'export const x = 1;\n',
            zhCn: {},
            zhTw: {},
        });
        fs.writeFileSync(
            path.join(root, 'public/scripts/stats-sample.js'),
            'import { translate } from \'./i18n.js\';\nexport const label = (id) => translate(\'Fallback\', `stats_${id}`);\n',
            'utf8',
        );
        try {
            const inv = collectInventory(root);
            const violations = runChecks(inv);
            expect(violations).toEqual([]);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
