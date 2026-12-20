import { describe, test, expect, afterEach } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    scanDiff,
    checkAddedLine,
} from '../../scripts/check-arbitrary-caps.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-arbitrary-caps.js');

const tempDirs = [];
afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function initTempRepo() {
    const dir = mkdtempSync(path.join(tmpdir(), 'luker-arbitrary-caps-'));
    tempDirs.push(dir);
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
    writeFileSync(path.join(dir, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
    return dir;
}

describe('scripts/check-arbitrary-caps.js', () => {
    test('flags Math.min literal, MAX_* constant literal, ternary clamp, and HTML input max', () => {
        expect(checkAddedLine('src/foo.js', 'const n = Math.min(Math.max(x, 1), 10);')?.ruleId).toBe('math-min-literal');
        expect(checkAddedLine('src/foo.js', 'const MAX_RETRIES = 5;')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const v = count > 20 ? 20 : count;')?.ruleId).toBe('ternary-clamp-literal');
        expect(checkAddedLine('public/view.html', '<input type="number" min="1" max="5">')?.ruleId).toBe('html-input-max');
    });

    test('does not exempt caps when a trailing comment is present on the line', () => {
        expect(checkAddedLine('src/foo.js', 'const MAX_RETRIES = 5; // arbitrary retry limit')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const n = Math.min(20, x); // bounded results')?.ruleId).toBe('math-min-literal');
        expect(checkAddedLine('public/view.html', '<input type="number" max="5"> <!-- ui bound -->')?.ruleId).toBe('html-input-max');
    });

    test('ignores bounds <= 1, non-literal Math.min, comment-only lines, and ignored paths', () => {
        expect(checkAddedLine('src/foo.js', 'const n = Math.min(a, b);')).toBeNull();
        expect(checkAddedLine('src/foo.js', 'const n = Math.min(1, x);')).toBeNull();
        expect(checkAddedLine('src/foo.js', 'const MAX_FLAG = 1;')).toBeNull();
        expect(checkAddedLine('src/foo.js', '// const MAX_RETRIES = 5;')).toBeNull();
        expect(checkAddedLine('public/view.html', '<input type="range" min="0" max="1">')).toBeNull();

        const ignoredDiff = [
            '+++ b/public/lib/vendor.js',
            '@@ -0,0 +1,1 @@',
            '+const MAX_ITEMS = 50;',
            '+++ b/src/tokenizers/gpt.js',
            '@@ -0,0 +1,1 @@',
            '+const MAX_TOKENS = 100;',
        ].join('\n');
        expect(scanDiff(ignoredDiff)).toEqual([]);
    });

    test('CLI --staged fails with exit code 1 when staged diff adds an arbitrary cap', () => {
        const repo = initTempRepo();
        mkdirSync(path.join(repo, 'src'), { recursive: true });
        writeFileSync(path.join(repo, 'src', 'a.js'), 'export const MAX_ATTEMPTS = 10;\n');
        execFileSync('git', ['add', 'src/a.js'], { cwd: repo, stdio: 'pipe' });

        const res = spawnSync(process.execPath, [SCRIPT, '--staged'], { cwd: repo, encoding: 'utf8' });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain('src/a.js:1');
        expect(res.stderr).toContain('max-const-literal');
    });

    test('CLI --base --warn-only emits GitHub Actions warning annotations and exits 0', () => {
        const repo = initTempRepo();
        execFileSync('git', ['checkout', '-b', 'feat'], { cwd: repo, stdio: 'pipe' });
        mkdirSync(path.join(repo, 'public'), { recursive: true });
        writeFileSync(path.join(repo, 'public', 'form.html'), '<input type="number" max="20">\n');
        execFileSync('git', ['add', 'public/form.html'], { cwd: repo, stdio: 'pipe' });
        execFileSync('git', ['commit', '-m', 'add form'], { cwd: repo, stdio: 'pipe' });

        const res = spawnSync(process.execPath, [SCRIPT, '--base', 'main', '--warn-only'], { cwd: repo, encoding: 'utf8' });
        expect(res.status).toBe(0);
        expect(res.stdout).toContain('::warning file=public/form.html,line=1::[html-input-max]');
    });

    test('CLI --staged exits 0 on clean staged diff', () => {
        const repo = initTempRepo();
        mkdirSync(path.join(repo, 'src'), { recursive: true });
        writeFileSync(path.join(repo, 'src', 'ok.js'), 'export const clamp = (a, b) => Math.min(a, b);\n');
        execFileSync('git', ['add', 'src/ok.js'], { cwd: repo, stdio: 'pipe' });

        const res = spawnSync(process.execPath, [SCRIPT, '--staged'], { cwd: repo, encoding: 'utf8' });
        expect(res.status).toBe(0);
    });
});
