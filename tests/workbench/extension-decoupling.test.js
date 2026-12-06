// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero coupling: Luker core and every other extension may reach the Workbench
// only through getContext().getExtensionApi('workbench').
import { describe, test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKBENCH_DIR = path.join(ROOT, 'public/scripts/extensions/workbench');
const SCAN_ROOTS = ['public', 'src'].map((d) => path.join(ROOT, d));
const SKIP_DIRS = new Set(['node_modules', 'lib', 'vendor', '.git']);
const SOURCE_EXT = /\.(?:js|mjs|cjs|html|css|json)$/;

function* walk(dir) {
    for (const name of readdirSync(dir)) {
        if (SKIP_DIRS.has(name)) continue;
        const full = path.join(dir, name);
        if (full === WORKBENCH_DIR) continue;
        const st = statSync(full);
        if (st.isDirectory()) yield* walk(full);
        else if (SOURCE_EXT.test(name)) yield full;
    }
}

function scan(re) {
    const hits = [];
    for (const rootDir of SCAN_ROOTS) {
        if (!existsSync(rootDir)) continue;
        for (const file of walk(rootDir)) {
            const lines = readFileSync(file, 'utf8').split('\n');
            lines.forEach((line, i) => {
                if (re.test(line)) hits.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim().slice(0, 120)}`);
            });
        }
    }
    return hits;
}

describe('Workbench zero coupling', () => {
    test('the Workbench lives in public/scripts/extensions/workbench with the expected manifest', () => {
        const manifest = JSON.parse(readFileSync(path.join(WORKBENCH_DIR, 'manifest.json'), 'utf8'));
        expect(manifest.loading_order).toBe(0);
        expect(existsSync(path.join(ROOT, 'public/scripts/workbench'))).toBe(false);
    });

    test('nothing outside the Workbench extension mentions its folder or the old scripts/workbench path', () => {
        expect(scan(/(?:extensions|scripts)\/workbench\/|\.\.?\/workbench\//)).toEqual([]);
    });

    test('nothing outside the Workbench extension imports a "workbench" folder or module', () => {
        // a path segment named "workbench" (the folder), not files such as workbench-api.js or workbench-hooks.js
        expect(scan(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](?:[^'"]*\/)?workbench(?:\/[^'"]*)?['"]/)).toEqual([]);
    });

    test('the shared lens-shared/workbench-api.js helper only goes through getExtensionApi (no imports)', () => {
        const src = readFileSync(path.join(ROOT, 'public/scripts/lens-shared/workbench-api.js'), 'utf8');
        expect(src).not.toMatch(/^\s*import\s/m);
        expect(src).toMatch(/getExtensionApi\?\.\('workbench'\)/);
    });

    test('nothing outside the Workbench extension uses context.workbench / getContext().workbench', () => {
        expect(scan(/(?:\bctx|\bcontext|\blukerContext|\bgetContext\(\)|\bLuker\.getContext\(\))\??\.workbench\b/)).toEqual([]);
    });

    test('plugin-to-plugin and core-to-plugin import boundaries hold (npm run lint:plugin-imports)', () => {
        expect(() => execFileSync(process.execPath, [path.join(ROOT, 'scripts/check-plugin-imports.js')], { cwd: ROOT, stdio: 'pipe' })).not.toThrow();
    });
});
