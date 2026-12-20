#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Arbitrary-caps linter.
 *
 *   node scripts/check-arbitrary-caps.js --staged
 *   node scripts/check-arbitrary-caps.js --base <ref> [--warn-only]
 *
 * Flags newly-added diff lines that hard-code an arbitrary upper bound or
 * wall-clock timeout:
 *   - Math.min(..., <literal or constant arithmetic expr>)
 *   - MAX_* or *_{MAX,LIMIT,CAP,CEILING} constants set to a literal/arithmetic expr
 *   - AbortSignal.timeout(<literal or constant arithmetic expr>)
 *   - Ternary clamps against a literal
 *   - HTML <input max="N">
 *
 * When a concrete downstream constraint (protocol, storage, transport,
 * hardware, or UI layout) mandates the bound, document the specific downstream
 * failure point on the same line or the immediately preceding added comment
 * line using `downstream-limit(<category>): <concrete failure point>`.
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

const MAX_CONST_DECL_RE = /\b(?:const|let|var)\s+(?:MAX_[A-Z0-9_]+|[A-Z0-9_]+_(?:MAX|LIMIT|CAP|CEILING))\s*=\s*([^;]+)/;

const DOWNSTREAM_DIRECTIVE_RE = /\bdownstream-limit(?:\s*\(\s*(?:protocol|storage|transport|hardware|ui-layout)\s*\))?\s*:\s*(.+)/i;

const VAGUE_RATIONALE_PATTERNS = [
    /^(?:to\s+)?(?:prevent|avoid|stop|guard\s+against|for|keep|limit|cap)?\s*(?:being\s+)?(?:too\s+(?:large|big|many|long|slow|much|heavy|high)|over(?:flow|load)|performance(?:\s+issues?)?|safety(?:\s+(?:cap|limit|bound))?|oom|timeout|abuse|spam|reasonable|sanity(?:\s+check)?)(?:\s+(?:payloads?|items?|inputs?|values?|requests?|results?|data|rendering|loops?|files?|size|count))?[\s.!]*$/i,
    /^(?:为了?)?(?:防止|避免|以免|限制|控制)?\s*(?:数据|内容|结果|请求|输入|数量|体积|渲染|文件|列表)?(?:太[大长多慢高久]|过大|过多|过长|过慢|超限|卡顿|性能(?:问题)?|安全(?:上限|限制)?)[\s。！!]*$/,
];

const RULES = [
    {
        id: 'math-min-literal',
        pattern: /\bMath\.min\s*\(/,
        applies: (filePath) => /\.(m|c)?[jt]s$/.test(filePath),
        reason: 'Math.min(..., <literal>) hard-codes an upper bound. Remove the cap unless a concrete downstream limit (protocol, storage, transport, hardware, or UI layout) requires it.',
        check: (code) => {
            for (const args of extractCallArgs(code, 'Math.min')) {
                if (hasConstantCapArg(args)) return true;
            }
            return false;
        },
    },
    {
        id: 'max-const-literal',
        pattern: MAX_CONST_DECL_RE,
        applies: (filePath) => /\.(m|c)?[jt]s$/.test(filePath),
        reason: 'Constant upper-bound declaration sets a hard ceiling. Remove the cap unless a concrete downstream limit requires it.',
        check: (code) => {
            const stripped = stripJsComments(code);
            const match = MAX_CONST_DECL_RE.exec(stripped);
            if (!match) return false;
            const rhs = extractAssignmentRhs(match[1]);
            const val = evaluateNumericLiteralExpr(rhs);
            return val !== null && Number.isInteger(val) && val >= 2;
        },
    },
    {
        id: 'abort-signal-timeout',
        pattern: /\bAbortSignal\.timeout\s*\(/,
        applies: (filePath) => /\.(m|c)?[jt]s$/.test(filePath),
        reason: 'AbortSignal.timeout(<literal>) enforces a hard wall-clock timeout. Propagate an explicit caller/user AbortSignal instead unless a concrete external protocol deadline requires it.',
        check: (code) => {
            for (const args of extractCallArgs(code, 'AbortSignal.timeout')) {
                const topArgs = splitTopLevelArgs(args);
                if (topArgs.length === 0) continue;
                const val = evaluateNumericLiteralExpr(topArgs[0]);
                if (val !== null && val > 0) return true;
            }
            return false;
        },
    },
    {
        id: 'html-input-max',
        pattern: /<input\b[^>]*\bmax\s*=\s*["'](\d+)["'][^>]*>/i,
        applies: (filePath) => /\.(?:html?|vue)$/.test(filePath),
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

function isJsLikeFile(filePath) {
    return /\.(m|c)?[jt]s$/.test(filePath);
}

function isCommentOnlyLine(filePath, line) {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (isJsLikeFile(filePath)) {
        return /^(?:\/\/|\/\*|\*)/.test(trimmed);
    }
    return /^<!--[\s\S]*-->$/.test(trimmed);
}

/**
 * Strip JS line and block comments while preserving string literals.
 *
 * @param {string} source
 * @returns {string}
 */
function stripJsComments(source) {
    let out = '';
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        const next = source[i + 1];
        if (ch === '\'' || ch === '"' || ch === '`') {
            const quote = ch;
            out += ch;
            i++;
            while (i < source.length) {
                const c = source[i];
                out += c;
                i++;
                if (c === '\\' && i < source.length) {
                    out += source[i];
                    i++;
                } else if (c === quote) {
                    break;
                }
            }
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < source.length && source[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
                if (source[i] === '\n') out += '\n';
                i++;
            }
            i += 2;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

/**
 * Extract all comments from a JS or HTML snippet.
 *
 * @param {string} filePath
 * @param {string} text
 * @returns {string[]}
 */
function extractComments(filePath, text) {
    const comments = [];
    if (isJsLikeFile(filePath)) {
        let i = 0;
        while (i < text.length) {
            const ch = text[i];
            const next = text[i + 1];
            if (ch === '\'' || ch === '"' || ch === '`') {
                const quote = ch;
                i++;
                while (i < text.length) {
                    if (text[i] === '\\') {
                        i += 2;
                    } else if (text[i] === quote) {
                        i++;
                        break;
                    } else {
                        i++;
                    }
                }
                continue;
            }
            if (ch === '/' && next === '/') {
                const start = i + 2;
                while (i < text.length && text[i] !== '\n') i++;
                comments.push(text.slice(start, i).trim());
                continue;
            }
            if (ch === '/' && next === '*') {
                const start = i + 2;
                i += 2;
                while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
                comments.push(text.slice(start, i).trim());
                i += 2;
                continue;
            }
            i++;
        }
    } else {
        const htmlCommentRe = /<!--([\s\S]*?)-->/g;
        let m;
        while ((m = htmlCommentRe.exec(text)) !== null) {
            comments.push(m[1].trim());
        }
    }
    return comments;
}

/**
 * Return true when any comment in `comments` documents a concrete downstream
 * constraint via `downstream-limit(...): <specific failure point>`.
 *
 * @param {string[]} comments
 * @returns {boolean}
 */
export function hasValidDownstreamJustification(comments) {
    for (const raw of comments) {
        for (const line of raw.split('\n')) {
            const cleaned = line.replace(/^\s*\*\s?/, '').trim();
            const match = DOWNSTREAM_DIRECTIVE_RE.exec(cleaned);
            if (!match) continue;
            const detail = match[1].replace(/\s*(?:\*\/|-->)\s*$/, '').trim();
            if (detail.replace(/\s+/g, '').length < 10) continue;
            if (VAGUE_RATIONALE_PATTERNS.some(re => re.test(detail))) continue;
            return true;
        }
    }
    return false;
}

function extractAssignmentRhs(rawRhs) {
    let depth = 0;
    let out = '';
    for (let i = 0; i < rawRhs.length; i++) {
        const ch = rawRhs[i];
        if (ch === '(') {
            depth++;
            out += ch;
        } else if (ch === ')') {
            if (depth === 0) break;
            depth--;
            out += ch;
        } else if (ch === ',' && depth === 0) {
            break;
        } else {
            out += ch;
        }
    }
    return out.trim();
}

/**
 * Safely evaluate a pure numeric literal or constant arithmetic/bitwise-shift
 * expression (`1 * 1024 * 1024`, `1 << 20`, `64 * 1024`, `50_000`, `0x1000`).
 * Returns `null` whenever identifiers, property accesses, calls, or invalid
 * tokens appear.
 *
 * @param {string} rawExpr
 * @returns {number | null}
 */
export function evaluateNumericLiteralExpr(rawExpr) {
    const cleaned = stripJsComments(String(rawExpr ?? '')).trim();
    if (!cleaned) return null;

    const tokens = [];
    let hasNumber = false;
    let i = 0;
    const numRe = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)/;

    while (i < cleaned.length) {
        if (/\s/.test(cleaned[i])) {
            i++;
            continue;
        }
        const rest = cleaned.slice(i);
        const numMatch = numRe.exec(rest);
        if (numMatch) {
            const rawNum = numMatch[0];
            const after = rest[rawNum.length] || '';
            if (/[A-Za-z_$]/.test(after)) return null;
            const numVal = Number(rawNum.replace(/_/g, ''));
            if (!Number.isFinite(numVal)) return null;
            tokens.push({ type: 'num', value: numVal });
            hasNumber = true;
            i += rawNum.length;
            continue;
        }
        if (rest.startsWith('>>>')) {
            tokens.push({ type: 'op', value: '>>>' });
            i += 3;
            continue;
        }
        if (rest.startsWith('<<') || rest.startsWith('>>') || rest.startsWith('**')) {
            tokens.push({ type: 'op', value: rest.slice(0, 2) });
            i += 2;
            continue;
        }
        const ch = cleaned[i];
        if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%') {
            tokens.push({ type: 'op', value: ch });
            i++;
            continue;
        }
        if (ch === '(' || ch === ')') {
            tokens.push({ type: ch, value: ch });
            i++;
            continue;
        }
        return null;
    }

    if (!hasNumber || tokens.length === 0) return null;

    let pos = 0;

    function parseShift() {
        let left = parseAddSub();
        if (left === null) return null;
        while (pos < tokens.length && tokens[pos].type === 'op' && (
            tokens[pos].value === '<<' || tokens[pos].value === '>>' || tokens[pos].value === '>>>'
        )) {
            const op = tokens[pos++].value;
            const right = parseAddSub();
            if (right === null) return null;
            if (op === '<<') left = left * (2 ** right);
            else if (op === '>>') left = left >> right;
            else left = left >>> right;
        }
        return left;
    }

    function parseAddSub() {
        let left = parseMulDiv();
        if (left === null) return null;
        while (pos < tokens.length && tokens[pos].type === 'op' && (tokens[pos].value === '+' || tokens[pos].value === '-')) {
            const op = tokens[pos++].value;
            const right = parseMulDiv();
            if (right === null) return null;
            left = op === '+' ? left + right : left - right;
        }
        return left;
    }

    function parseMulDiv() {
        let left = parseExp();
        if (left === null) return null;
        while (pos < tokens.length && tokens[pos].type === 'op' && (
            tokens[pos].value === '*' || tokens[pos].value === '/' || tokens[pos].value === '%'
        )) {
            const op = tokens[pos++].value;
            const right = parseExp();
            if (right === null || ((op === '/' || op === '%') && right === 0)) return null;
            if (op === '*') left = left * right;
            else if (op === '/') left = left / right;
            else left = left % right;
        }
        return left;
    }

    function parseExp() {
        const base = parseUnary();
        if (base === null) return null;
        if (pos < tokens.length && tokens[pos].type === 'op' && tokens[pos].value === '**') {
            pos++;
            const exp = parseExp();
            if (exp === null) return null;
            return base ** exp;
        }
        return base;
    }

    function parseUnary() {
        if (pos < tokens.length && tokens[pos].type === 'op' && (tokens[pos].value === '+' || tokens[pos].value === '-')) {
            const op = tokens[pos++].value;
            const operand = parseUnary();
            if (operand === null) return null;
            return op === '-' ? -operand : operand;
        }
        return parsePrimary();
    }

    function parsePrimary() {
        if (pos >= tokens.length) return null;
        const tok = tokens[pos];
        if (tok.type === 'num') {
            pos++;
            return tok.value;
        }
        if (tok.type === '(') {
            pos++;
            const inner = parseShift();
            if (inner === null || pos >= tokens.length || tokens[pos].type !== ')') return null;
            pos++;
            return inner;
        }
        return null;
    }

    const result = parseShift();
    if (result === null || pos !== tokens.length || !Number.isFinite(result)) {
        return null;
    }
    return result;
}

/**
 * Extract every top-level `<callee>(...)` argument list using balanced
 * parentheses so nested and multi-line calls are handled accurately.
 *
 * @param {string} source
 * @param {string} callee
 * @returns {string[]}
 */
function extractCallArgs(source, callee) {
    const code = stripJsComments(source);
    const results = [];
    let i = 0;
    while (i < code.length) {
        const idx = code.indexOf(callee, i);
        if (idx === -1) break;
        const before = idx === 0 ? '' : code[idx - 1];
        if (/[A-Za-z0-9_$.]/.test(before)) { i = idx + callee.length; continue; }
        let j = idx + callee.length;
        while (j < code.length && /\s/.test(code[j])) j++;
        if (code[j] !== '(') { i = idx + callee.length; continue; }
        let depth = 0;
        const start = j + 1;
        for (; j < code.length; j++) {
            const ch = code[j];
            if (ch === '\'' || ch === '"' || ch === '`') {
                const quote = ch;
                j++;
                while (j < code.length) {
                    if (code[j] === '\\') j += 2;
                    else if (code[j] === quote) break;
                    else j++;
                }
                continue;
            }
            if (ch === '(') depth++;
            else if (ch === ')') {
                depth--;
                if (depth === 0) { results.push(code.slice(start, j)); j++; break; }
            }
        }
        if (depth !== 0) break;
        i = j;
    }
    return results;
}

function splitTopLevelArgs(args) {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < args.length; i++) {
        const ch = args[i];
        if (ch === '\'' || ch === '"' || ch === '`') {
            const quote = ch;
            cur += ch;
            i++;
            while (i < args.length) {
                cur += args[i];
                if (args[i] === '\\' && i + 1 < args.length) {
                    i++;
                    cur += args[i];
                } else if (args[i] === quote) {
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth++;
            cur += ch;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth--;
            cur += ch;
        } else if (ch === ',' && depth === 0) {
            if (cur.trim()) parts.push(cur.trim());
            cur = '';
        } else {
            cur += ch;
        }
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
}

function hasConstantCapArg(args) {
    for (const p of splitTopLevelArgs(args)) {
        const val = evaluateNumericLiteralExpr(p);
        if (val !== null && Number.isInteger(val) && val >= 2) return true;
    }
    return false;
}

/**
 * Check a single added statement/line against all applicable rules.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {string[]} [precedingComments]
 * @returns {{ ruleId: string, reason: string } | null}
 */
export function checkAddedLine(filePath, content, precedingComments = []) {
    if (isIgnored(filePath) || !isScanned(filePath)) return null;
    if (isCommentOnlyLine(filePath, content)) return null;

    const inlineComments = extractComments(filePath, content);
    if (hasValidDownstreamJustification([...precedingComments, ...inlineComments])) {
        return null;
    }

    const codeToMatch = isJsLikeFile(filePath) ? stripJsComments(content) : content;

    for (const rule of RULES) {
        if (!rule.applies(filePath)) continue;
        const match = rule.pattern.exec(codeToMatch);
        if (!match) continue;
        if (rule.skipIf && rule.skipIf(match)) continue;
        if (rule.check && !rule.check(codeToMatch)) continue;
        return { ruleId: rule.id, reason: rule.reason };
    }
    return null;
}

function needsContinuation(filePath, combinedContent) {
    if (isJsLikeFile(filePath)) {
        const stripped = stripJsComments(combinedContent);
        let parenDepth = 0;
        for (let i = 0; i < stripped.length; i++) {
            const ch = stripped[i];
            if (ch === '\'' || ch === '"' || ch === '`') {
                const quote = ch;
                i++;
                while (i < stripped.length) {
                    if (stripped[i] === '\\') i += 2;
                    else if (stripped[i] === quote) break;
                    else i++;
                }
                continue;
            }
            if (ch === '(') parenDepth++;
            else if (ch === ')') parenDepth--;
        }
        if (parenDepth > 0) return true;
        if (/\b(?:const|let|var)\s+(?:MAX_[A-Z0-9_]+|[A-Z0-9_]+_(?:MAX|LIMIT|CAP|CEILING))\s*=\s*$/.test(stripped)) {
            return true;
        }
        return false;
    }
    const lastInputIdx = combinedContent.toLowerCase().lastIndexOf('<input');
    if (lastInputIdx !== -1 && combinedContent.indexOf('>', lastInputIdx) === -1) {
        return true;
    }
    return false;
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
 * Scan unified `-U0` diff text, merging contiguous unclosed multi-line
 * expressions and pairing immediately-preceding added comments with their
 * target statement.
 *
 * @param {string} diffText
 * @returns {Array<{ file: string, line: number, ruleId: string, reason: string }>}
 */
export function scanDiff(diffText) {
    const violations = [];
    const added = parseAddedDiffLines(diffText);
    let idx = 0;
    let currentFile = null;
    let lastCommentLine = -1;
    let precedingComments = [];

    while (idx < added.length) {
        const entry = added[idx];
        if (entry.file !== currentFile) {
            currentFile = entry.file;
            lastCommentLine = -1;
            precedingComments = [];
        }

        if (!entry.content.trim()) {
            precedingComments = [];
            lastCommentLine = -1;
            idx++;
            continue;
        }

        if (isCommentOnlyLine(entry.file, entry.content)) {
            if (lastCommentLine !== entry.line - 1) {
                precedingComments = [];
            }
            precedingComments.push(...extractComments(entry.file, entry.content));
            lastCommentLine = entry.line;
            idx++;
            continue;
        }

        const activePreceding = lastCommentLine === entry.line - 1 ? precedingComments : [];
        precedingComments = [];
        lastCommentLine = -1;

        let combined = entry.content;
        let endLine = entry.line;
        while (
            needsContinuation(entry.file, combined)
            && idx + 1 < added.length
            && added[idx + 1].file === entry.file
            && added[idx + 1].line === endLine + 1
        ) {
            idx++;
            endLine = added[idx].line;
            combined += '\n' + added[idx].content;
        }

        const hit = checkAddedLine(entry.file, combined, activePreceding);
        if (hit) {
            violations.push({ file: entry.file, line: entry.line, ruleId: hit.ruleId, reason: hit.reason });
        }
        idx++;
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
  2. When a concrete protocol, storage, transport, hardware, or UI layout
     limit requires the bound, document the specific downstream failure point
     on the same line or the immediately preceding added comment line:
       // downstream-limit(protocol|storage|transport|hardware|ui-layout): <concrete failure point>
     (or <!-- downstream-limit(...): <concrete failure point> --> in HTML).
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
