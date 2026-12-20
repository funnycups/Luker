#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Arbitrary-caps linter.
 *
 *   node scripts/check-arbitrary-caps.js --staged
 *   node scripts/check-arbitrary-caps.js --base <ref> [--warn-only]
 *
 * Flags newly-added diff lines that hard-code a magic upper bound
 * (Math.min against a literal, MAX_* constants set to a literal,
 * ternary clamps against a literal, or HTML <input max="N">).
 *
 * No inline comment escape hatch is supported: either remove the cap when
 * no concrete downstream constraint requires it, or bypass the local
 * pre-commit hook intentionally with `git commit --no-verify` when a real
 * protocol, storage, transport, hardware, or UI layout limit applies.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const IGNORE_PATHS = [
    'scripts/check-arbitrary-caps.js',
    'tests/lint/check-arbitrary-caps.test.js',
    'src/tokenizers',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    // Vendored / minified third-party bundles
    'public/lib',
    'public/scripts/lib.core.bundle.js',
];

const SCAN_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.html', '.htm', '.vue'];

const RULES = [
    {
        id: 'math-min-literal',
        pattern: /\bMath\.min\s*\(/,
        applies: (filePath) => /\.(m|c)?[jt]s$/.test(filePath),
        reason: 'Math.min(..., <literal>) hard-codes an upper bound. Remove the cap unless a concrete downstream limit (protocol, storage, transport, hardware, or UI layout) requires it.',
        check: (line) => {
            for (const args of extractMathMinArgs(line)) {
                if (hasBareIntegerArg(args)) return true;
            }
            return false;
        },
    },
    {
        id: 'max-const-literal',
        pattern: /\b(?:const|let|var)\s+MAX_[A-Z0-9_]+\s*=\s*(\d[\d_]*)\b(?!\s*[.eE])/,
        applies: (filePath) => /\.(m|c)?[jt]s$/.test(filePath),
        reason: 'MAX_<NAME> = <literal> declares a hard ceiling. Remove the cap unless a concrete downstream limit requires it.',
        skipIf: (match) => {
            const lit = Number(String(match[1]).replace(/_/g, ''));
            return !Number.isFinite(lit) || lit <= 1;
        },
    },
    {
        id: 'html-input-max',
        pattern: /<input\b[^>]*\bmax\s*=\s*["'](\d+)["'][^>]*>/i,
        applies: (filePath) => /\.html?$/.test(filePath),
        reason: '<input max="N"> pins a UI ceiling. Remove the max attribute unless a concrete downstream limit requires it.',
        skipIf: (match) => {
            const lit = Number(match[1]);
            return !Number.isFinite(lit) || lit <= 1;
        },
    },
    {
        id: 'ternary-clamp-literal',
        pattern: /\b(\w+)\s*>\s*(\d{2,})\s*\?\s*\2\s*:\s*\1\b|\b(\w+)\s*<\s*(\d{2,})\s*\?\s*\3\s*:\s*\4\b/,
        applies: (filePath) => /\.(m|c)?[jt]s$/.test(filePath),
        reason: 'Ternary clamp hard-codes an upper bound. Remove the clamp unless a concrete downstream limit requires it.',
    },
];

function isIgnored(filePath) {
    return IGNORE_PATHS.some(p => filePath === p || filePath.startsWith(p + '/'));
}

function isScanned(filePath) {
    return SCAN_EXTENSIONS.some(ext => filePath.endsWith(ext));
}

function isCommentOnlyJsLine(line) {
    return /^\s*(?:\/\/|\/\*|\*)/.test(line);
}

/**
 * Extract every top-level `Math.min(...)` argument list on a line using
 * balanced parentheses so nested calls like `Math.min(Math.max(x, 1), 10)`
 * expose `10` as a top-level argument.
 *
 * @param {string} line
 * @returns {string[]}
 */
function extractMathMinArgs(line) {
    const results = [];
    let i = 0;
    while (i < line.length) {
        const idx = line.indexOf('Math.min', i);
        if (idx === -1) break;
        const before = idx === 0 ? '' : line[idx - 1];
        if (/[A-Za-z0-9_$]/.test(before)) { i = idx + 8; continue; }
        let j = idx + 8;
        while (j < line.length && /\s/.test(line[j])) j++;
        if (line[j] !== '(') { i = idx + 8; continue; }
        let depth = 0;
        const start = j + 1;
        for (; j < line.length; j++) {
            if (line[j] === '(') depth++;
            else if (line[j] === ')') {
                depth--;
                if (depth === 0) { results.push(line.slice(start, j)); j++; break; }
            }
        }
        if (depth !== 0) break;
        i = j;
    }
    return results;
}

/**
 * Return true when any top-level comma-separated argument is a bare integer
 * literal >= 2.
 *
 * @param {string} args
 * @returns {boolean}
 */
function hasBareIntegerArg(args) {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (const ch of args) {
        if (ch === '(') {
            depth++;
            cur += ch;
        } else if (ch === ')') {
            depth--;
            cur += ch;
        } else if (ch === ',' && depth === 0) {
            parts.push(cur);
            cur = '';
        } else {
            cur += ch;
        }
    }
    if (cur) parts.push(cur);
    for (const p of parts) {
        if (/^\s*\d+\s*$/.test(p) && Number(p.trim()) >= 2) return true;
    }
    return false;
}

/**
 * Check a single added line against all applicable rules.
 *
 * @param {string} filePath
 * @param {string} content
 * @returns {{ ruleId: string, reason: string } | null}
 */
export function checkAddedLine(filePath, content) {
    if (isIgnored(filePath) || !isScanned(filePath)) return null;
    const isJs = /\.(m|c)?[jt]s$/.test(filePath);
    if (isJs && isCommentOnlyJsLine(content)) return null;

    for (const rule of RULES) {
        if (!rule.applies(filePath)) continue;
        const match = rule.pattern.exec(content);
        if (!match) continue;
        if (rule.skipIf && rule.skipIf(match)) continue;
        if (rule.check && !rule.check(content)) continue;
        return { ruleId: rule.id, reason: rule.reason };
    }
    return null;
}

/**
 * Parse a unified `-U0` git diff into added lines grouped by file path.
 *
 * @param {string} diffText
 * @returns {Array<{ file: string, line: number, content: string }>}
 */
export function parseAddedDiffLines(diffText) {
    const added = [];
    let currentFile = null;
    let currentLineNo = 0;

    for (const line of diffText.split('\n')) {
        const fileHeader = line.match(/^\+\+\+ b\/(.+)$/);
        if (fileHeader) {
            currentFile = fileHeader[1] === '/dev/null' ? null : fileHeader[1];
            currentLineNo = 0;
            continue;
        }
        if (line.startsWith('--- ')) continue;
        const hunkHeader = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (hunkHeader) {
            currentLineNo = parseInt(hunkHeader[1], 10);
            continue;
        }
        if (!currentFile) continue;
        if (!line.startsWith('+') || line.startsWith('+++')) continue;

        added.push({ file: currentFile, line: currentLineNo, content: line.slice(1) });
        currentLineNo++;
    }
    return added;
}

/**
 * Scan unified `-U0` diff text and return all violations.
 *
 * @param {string} diffText
 * @returns {Array<{ file: string, line: number, ruleId: string, reason: string }>}
 */
export function scanDiff(diffText) {
    const violations = [];
    for (const { file, line, content } of parseAddedDiffLines(diffText)) {
        const hit = checkAddedLine(file, content);
        if (hit) {
            violations.push({ file, line, ruleId: hit.ruleId, reason: hit.reason });
        }
    }
    return violations;
}

function getRepoRoot() {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
}

function readGitDiff(gitArgs) {
    const repoRoot = getRepoRoot();
    try {
        return execFileSync('git', ['-c', 'core.quotePath=false', ...gitArgs], {
            encoding: 'utf8',
            cwd: repoRoot,
            maxBuffer: 256 * 1024 * 1024, // 256 MiB buffer for large repository diffs
        });
    } catch (e) {
        console.error(`git ${gitArgs.join(' ')} failed:`, e.message);
        process.exit(2);
    }
}

function escapeGithubAnnotation(text) {
    return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function reportViolations(violations, { warnOnly = false } = {}) {
    if (violations.length === 0) return;

    if (warnOnly) {
        for (const v of violations) {
            console.log(`::warning file=${v.file},line=${v.line}::[${v.ruleId}] ${escapeGithubAnnotation(v.reason)}`);
        }
        return;
    }

    console.error('\nx arbitrary-caps check failed:\n');
    for (const v of violations) {
        console.error(`  ${v.file}:${v.line}: [${v.ruleId}] ${v.reason}`);
    }
    console.error(`
How to resolve:
  1. Remove the cap when no real downstream constraint requires it.
  2. If a concrete downstream constraint requires the constant (protocol,
     storage, transport, hardware, or UI layout limit), skip the local hook
     intentionally with "git commit --no-verify" instead of adding inline
     bypass comments.
`);
    process.exit(1);
}

function parseCliArgs(argv) {
    let mode = null;
    let baseRef = null;
    let warnOnly = false;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--staged') {
            mode = 'staged';
        } else if (arg === '--base') {
            mode = 'base';
            baseRef = argv[++i];
            if (!baseRef) {
                console.error('error: --base requires a git ref');
                process.exit(2);
            }
        } else if (arg === '--warn-only') {
            warnOnly = true;
        } else {
            console.error(`unknown argument: ${arg}`);
            console.error('usage: check-arbitrary-caps.js --staged | --base <ref> [--warn-only]');
            process.exit(2);
        }
    }

    if (!mode) {
        console.error('usage: check-arbitrary-caps.js --staged | --base <ref> [--warn-only]');
        process.exit(2);
    }

    return { mode, baseRef, warnOnly };
}

function main() {
    const { mode, baseRef, warnOnly } = parseCliArgs(process.argv.slice(2));
    const diffText = mode === 'staged'
        ? readGitDiff(['diff', '--cached', '-U0', '--no-color'])
        : readGitDiff(['diff', `${baseRef}...HEAD`, '-U0', '--no-color']);
    const violations = scanDiff(diffText);
    reportViolations(violations, { warnOnly });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
