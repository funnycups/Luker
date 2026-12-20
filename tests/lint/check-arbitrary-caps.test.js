import { describe, test, expect, afterEach } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    scanDiff,
    checkAddedLine,
    evaluateNumericLiteralExpr,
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

    test('flags *_MAX, *_LIMIT, *_CAP, and *_CEILING constant naming forms', () => {
        expect(checkAddedLine('src/foo.js', 'const RETRY_MAX = 5;')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'let UPLOAD_BYTE_LIMIT = 4096;')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'var CONCURRENCY_CAP = 8;')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'export const TOKEN_CEILING = 16_384;')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const FLAG_LIMIT = 1;')).toBeNull();
    });

    test('evaluates arithmetic and bitwise-shift constant expressions instead of treating leading 1 as <= 1', () => {
        expect(evaluateNumericLiteralExpr('1 * 1024 * 1024')).toBe(1048576);
        expect(evaluateNumericLiteralExpr('1 << 20')).toBe(1048576);
        expect(evaluateNumericLiteralExpr('64 * 1024')).toBe(65536);
        expect(evaluateNumericLiteralExpr('otherVar * 1024')).toBeNull();

        expect(checkAddedLine('src/foo.js', 'const MAX_FOO = 1 * 1024 * 1024;')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const PAYLOAD_LIMIT = 1 << 20;')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const n = Math.min(x, 64 * 1024);')?.ruleId).toBe('math-min-literal');
        expect(checkAddedLine('src/foo.js', 'const n = Math.min(1 << 16, x);')?.ruleId).toBe('math-min-literal');
    });

    test('flags multi-line Math.min and multi-line constant declarations across contiguous diff lines', () => {
        const diff = [
            '+++ b/src/multiline.js',
            '@@ -10,0 +11,7 @@',
            '+const capped = Math.min(',
            '+    items.length,',
            '+    100,',
            '+);',
            '+const CHUNK_LIMIT =',
            '+    1 * 1024 * 1024;',
        ].join('\n');

        expect(scanDiff(diff)).toEqual([
            expect.objectContaining({ file: 'src/multiline.js', line: 11, ruleId: 'math-min-literal' }),
            expect.objectContaining({ file: 'src/multiline.js', line: 15, ruleId: 'max-const-literal' }),
        ]);
    });

    test('flags AbortSignal.timeout with literal or arithmetic timeout expressions', () => {
        expect(checkAddedLine('src/request.js', 'const sig = AbortSignal.timeout(5000);')?.ruleId).toBe('abort-signal-timeout');
        expect(checkAddedLine('src/request.js', 'fetch(url, { signal: AbortSignal.timeout(30 * 1000) });')?.ruleId).toBe('abort-signal-timeout');
        expect(checkAddedLine('src/request.js', 'const sig = AbortSignal.timeout(callerDeadlineMs);')).toBeNull();

        const multilineTimeoutDiff = [
            '+++ b/src/request.js',
            '@@ -1,0 +2,3 @@',
            '+const signal = AbortSignal.timeout(',
            '+    60_000,',
            '+);',
        ].join('\n');
        expect(scanDiff(multilineTimeoutDiff)).toEqual([
            expect.objectContaining({ file: 'src/request.js', line: 2, ruleId: 'abort-signal-timeout' }),
        ]);
    });

    test('does not exempt caps for casual comments or vague "too large/many/slow" rationales', () => {
        expect(checkAddedLine('src/foo.js', 'const MAX_RETRIES = 5; // arbitrary retry limit')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const n = Math.min(20, x); // bounded results')?.ruleId).toBe('math-min-literal');
        expect(checkAddedLine('public/view.html', '<input type="number" max="5"> <!-- ui bound -->')?.ruleId).toBe('html-input-max');

        expect(checkAddedLine('src/foo.js', 'const MAX_ITEMS = 100; // downstream-limit(ui-layout): 防止太多')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const MAX_BYTES = 1024; // downstream-limit(storage): prevent too large payload')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const ROW_CAP = 50; // downstream-limit: avoid too slow rendering')?.ruleId).toBe('max-const-literal');
        expect(checkAddedLine('src/foo.js', 'const RETRY_LIMIT = 3; // downstream-limit(protocol): api')?.ruleId).toBe('max-const-literal');
    });

    test('exempts bounds accompanied by an inline or immediately preceding concrete downstream-limit justification', () => {
        expect(checkAddedLine(
            'src/ws.js',
            'const MAX_FRAME_BYTES = 1 * 1024 * 1024; // downstream-limit(transport): ws maxPayload rejects frames above 1 MiB',
        )).toBeNull();
        expect(checkAddedLine(
            'public/port.html',
            '<input type="number" min="1" max="65535"> <!-- downstream-limit(protocol): TCP port 16-bit unsigned integer ceiling -->',
        )).toBeNull();

        const justifiedDiff = [
            '+++ b/src/paint.js',
            '@@ -0,0 +1,7 @@',
            '+// downstream-limit(hardware): mobile WebView single GPU compositing layer caps at 8192px',
            '+const GPU_LAYER_HEIGHT_CAP = 8192;',
            '+',
            '+// Unrelated comment followed by blank line must not leak to later statements',
            '+// downstream-limit(storage): SQLite SQLITE_MAX_VARIABLE_NUMBER parameter ceiling',
            '+',
            '+const UNJUSTIFIED_LIMIT = 500;',
        ].join('\n');

        expect(scanDiff(justifiedDiff)).toEqual([
            expect.objectContaining({ file: 'src/paint.js', line: 7, ruleId: 'max-const-literal' }),
        ]);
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

    test('CLI --staged fails with exit code 1 without suggesting --no-verify', () => {
        const repo = initTempRepo();
        mkdirSync(path.join(repo, 'src'), { recursive: true });
        writeFileSync(path.join(repo, 'src', 'a.js'), 'export const MAX_ATTEMPTS = 10;\n');
        execFileSync('git', ['add', 'src/a.js'], { cwd: repo, stdio: 'pipe' });

        const res = spawnSync(process.execPath, [SCRIPT, '--staged'], { cwd: repo, encoding: 'utf8' });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain('src/a.js:1');
        expect(res.stderr).toContain('max-const-literal');
        expect(res.stderr).toContain('downstream-limit');
        expect(res.stderr).not.toContain('--no-verify');
    });

    test('CLI --base catches violations introduced in earlier commits of a multi-commit branch', () => {
        const repo = initTempRepo();
        execFileSync('git', ['checkout', '-b', 'feat'], { cwd: repo, stdio: 'pipe' });
        mkdirSync(path.join(repo, 'src'), { recursive: true });
        writeFileSync(path.join(repo, 'src', 'early.js'), 'export const PAYLOAD_LIMIT = 1 << 20;\n');
        execFileSync('git', ['add', 'src/early.js'], { cwd: repo, stdio: 'pipe' });
        execFileSync('git', ['commit', '-m', 'first commit with cap'], { cwd: repo, stdio: 'pipe' });

        writeFileSync(path.join(repo, 'src', 'later.js'), 'export const ok = (a, b) => Math.min(a, b);\n');
        execFileSync('git', ['add', 'src/later.js'], { cwd: repo, stdio: 'pipe' });
        execFileSync('git', ['commit', '-m', 'second clean commit'], { cwd: repo, stdio: 'pipe' });

        const res = spawnSync(process.execPath, [SCRIPT, '--base', 'main'], { cwd: repo, encoding: 'utf8' });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain('src/early.js:1');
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
