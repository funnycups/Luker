import { afterEach, describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ESLINTRC_SOURCE = fs.readFileSync(path.join(REPO_ROOT, '.eslintrc.cjs'), 'utf8');

describe('.eslintrc.cjs eslint-plugin-luker resolver', () => {
    /** @type {string[]} */
    const tempDirs = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
    });

    function createCheckoutFixture(label) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), `luker-eslint-res-${label}-`));
        tempDirs.push(root);
        const rulesDir = path.join(root, 'eslint-rules');
        fs.mkdirSync(rulesDir, { recursive: true });
        fs.writeFileSync(path.join(root, '.eslintrc.cjs'), ESLINTRC_SOURCE);
        fs.writeFileSync(
            path.join(rulesDir, 'package.json'),
            JSON.stringify({ name: 'eslint-plugin-luker', version: `0.0.0-${label}`, main: 'index.cjs' }),
        );
        fs.writeFileSync(
            path.join(rulesDir, 'index.cjs'),
            `module.exports = { checkout: '${label}', rules: {} };\n`,
        );
        return fs.realpathSync(root);
    }

    test('resolves eslint-plugin-luker and subpaths per checkout when multiple checkouts load in one process', () => {
        const checkoutA = createCheckoutFixture('a');
        const checkoutB = createCheckoutFixture('b');

        const probeScript = `
            const Module = require('node:module');
            const path = require('node:path');
            const [checkoutA, checkoutB] = process.argv.slice(1);

            require(path.join(checkoutA, '.eslintrc.cjs'));
            require(path.join(checkoutB, '.eslintrc.cjs'));

            const reqA = Module.createRequire(path.join(checkoutA, '__placeholder__.js'));
            const reqB = Module.createRequire(path.join(checkoutB, '__placeholder__.js'));

            const result = {
                mainA: reqA.resolve('eslint-plugin-luker'),
                mainB: reqB.resolve('eslint-plugin-luker'),
                pkgA: reqA.resolve('eslint-plugin-luker/package.json'),
                pkgB: reqB.resolve('eslint-plugin-luker/package.json'),
            };
            process.stdout.write(JSON.stringify(result));
        `;

        const proc = spawnSync(process.execPath, ['-e', probeScript, checkoutA, checkoutB], {
            encoding: 'utf8',
        });

        expect(proc.status).toBe(0);
        const resolved = JSON.parse(proc.stdout);
        expect(resolved).toEqual({
            mainA: path.join(checkoutA, 'eslint-rules', 'index.cjs'),
            mainB: path.join(checkoutB, 'eslint-rules', 'index.cjs'),
            pkgA: path.join(checkoutA, 'eslint-rules', 'package.json'),
            pkgB: path.join(checkoutB, 'eslint-rules', 'package.json'),
        });
    });

    test('resolves eslint-plugin-luker for symlinked checkout origins after another checkout loads', () => {
        const checkoutA = createCheckoutFixture('symlink-target-a');
        const checkoutB = createCheckoutFixture('symlink-target-b');
        const aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-eslint-alias-'));
        tempDirs.push(aliasParent);
        const symlinkToA = path.join(aliasParent, 'worktree-link-a');
        fs.symlinkSync(checkoutA, symlinkToA, 'dir');

        const probeScript = `
            const Module = require('node:module');
            const path = require('node:path');
            const [symlinkToA, checkoutB] = process.argv.slice(1);

            require(path.join(symlinkToA, '.eslintrc.cjs'));
            require(path.join(checkoutB, '.eslintrc.cjs'));

            const reqRoot = Module.createRequire(path.join(symlinkToA, '__placeholder__.js'));
            const reqNested = Module.createRequire(path.join(symlinkToA, 'src', 'endpoints', 'demo.js'));

            process.stdout.write(JSON.stringify({
                mainFromSymlinkRoot: reqRoot.resolve('eslint-plugin-luker'),
                pkgFromSymlinkNested: reqNested.resolve('eslint-plugin-luker/package.json'),
            }));
        `;

        const proc = spawnSync(process.execPath, ['-e', probeScript, symlinkToA, checkoutB], {
            encoding: 'utf8',
        });

        expect(proc.status).toBe(0);
        expect(JSON.parse(proc.stdout)).toEqual({
            mainFromSymlinkRoot: path.join(checkoutA, 'eslint-rules', 'index.cjs'),
            pkgFromSymlinkNested: path.join(checkoutA, 'eslint-rules', 'package.json'),
        });
    });
});
