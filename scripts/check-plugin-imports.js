#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Boundary linter for Luker plugins, platform modules, and core.
 *
 * Recursively scans `public/script.js`, all `.js` files under `public/scripts/`
 * and `src/`, delegating every import/export/dynamic-import specifier to
 * `eslint-rules/plugin-boundary-policy.cjs` (`classifyImportBoundary`) so the
 * CLI check and the `luker/no-plugin-boundary-import` ESLint rule enforce the
 * exact same contract without blind spots.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const policy = require('../eslint-rules/plugin-boundary-policy.cjs');

const REPO_ROOT = process.env.LUKER_LINT_ROOT
    ? resolve(process.env.LUKER_LINT_ROOT)
    : resolve(fileURLToPath(new URL('..', import.meta.url)));

export const LUKER_PLUGIN_DIRS = policy.LUKER_PLUGIN_DIRS;
export const BANNED_EXTENSION_PEERS = policy.BANNED_EXTENSION_PEERS;
export const LUKER_PLATFORM_DIRS = policy.LUKER_PLATFORM_DIRS;
export const PLATFORM_REVERSE_SCAN_DIRS = policy.PLATFORM_REVERSE_SCAN_DIRS;

const IMPORT_RE = /(?:^|[\s;])import(?:\s+(?:[^'"]+from\s+)?)?['"]([^'"]+)['"]/g;
const EXPORT_FROM_RE = /(?:^|[\s;])export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const LINE_COMMENT_RE = /\/\/[^\n]*/g;

function maskComments(source) {
    // Replace comments with same-length whitespace so offsets stay valid.
    return source
        .replace(BLOCK_COMMENT_RE, m => m.replace(/[^\n]/g, ' '))
        .replace(LINE_COMMENT_RE, m => m.replace(/[^\n]/g, ' '));
}

function listJsFilesRecursive(dir) {
    const out = [];
    let names;
    try {
        names = readdirSync(dir).sort();
    } catch (err) {
        if (err?.code === 'ENOENT') return out;
        throw err;
    }
    for (const name of names) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) {
            out.push(...listJsFilesRecursive(full));
        } else if (name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

function collectCandidateFiles(repoRoot) {
    const files = [];
    const rootScript = resolve(repoRoot, 'public/script.js');
    try {
        if (statSync(rootScript).isFile()) {
            files.push(rootScript);
        }
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    files.push(...listJsFilesRecursive(resolve(repoRoot, 'public/scripts')));
    files.push(...listJsFilesRecursive(resolve(repoRoot, 'src')));
    return files;
}

function extractSpecifiers(source) {
    const out = [];
    const masked = maskComments(source);
    for (const re of [IMPORT_RE, EXPORT_FROM_RE, DYNAMIC_IMPORT_RE]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(masked)) !== null) {
            // The leading `(?:^|[\s;])` group may consume the preceding
            // newline; anchor the reported offset on the keyword itself.
            out.push({ spec: m[1], offset: m.index + Math.max(0, m[0].search(/\b(?:import|export)\b/)) });
        }
    }
    out.sort((a, b) => a.offset - b.offset);
    return out;
}

function offsetToLine(source, offset) {
    let line = 1;
    for (let i = 0; i < offset && i < source.length; i++) {
        if (source[i] === '\n') line++;
    }
    return line;
}

export function classifyForPlugin(specifier, fromFile, pluginDir, repoRoot = REPO_ROOT) {
    return policy.classifyForPlugin(specifier, fromFile, pluginDir, repoRoot);
}

export function classifyImportBoundary(specifier, fromFile, repoRoot = REPO_ROOT) {
    return policy.classifyImportBoundary(specifier, fromFile, repoRoot);
}

export function scanBoundaryViolations(repoRoot = REPO_ROOT) {
    const coreViolations = new Map();
    const pluginViolations = new Map();
    const platformViolations = [];
    const coreToPluginViolations = [];
    const reverseViolations = [];

    for (const file of collectCandidateFiles(repoRoot)) {
        let source;
        try {
            source = readFileSync(file, 'utf8');
        } catch (err) {
            if (err?.code === 'ENOENT') continue;
            throw err;
        }
        const relFile = policy.toPosixPath(relative(repoRoot, file));
        for (const { spec, offset } of extractSpecifiers(source)) {
            const verdict = policy.classifyImportBoundary(spec, file, repoRoot);
            if (!verdict) continue;
            const hit = {
                file: relFile,
                line: offsetToLine(source, offset),
                spec,
                target: verdict.target,
            };
            if (verdict.kind === 'pluginToCore') {
                const list = coreViolations.get(verdict.pluginDir) || [];
                list.push(hit);
                coreViolations.set(verdict.pluginDir, list);
            } else if (verdict.kind === 'pluginToPlugin') {
                const list = pluginViolations.get(verdict.pluginDir) || [];
                list.push({ ...hit, peer: verdict.peer });
                pluginViolations.set(verdict.pluginDir, list);
            } else if (verdict.kind === 'platformToPlugin') {
                platformViolations.push(hit);
                reverseViolations.push(hit);
            } else if (verdict.kind === 'coreToPlugin') {
                coreToPluginViolations.push(hit);
                reverseViolations.push(hit);
            }
        }
    }

    return {
        coreViolations,
        pluginViolations,
        platformViolations,
        coreToPluginViolations,
        reverseViolations,
    };
}

export function findPluginViolations(repoRoot = REPO_ROOT) {
    const { coreViolations, pluginViolations } = scanBoundaryViolations(repoRoot);
    return { coreViolations, pluginViolations };
}

export function findPlatformViolations(repoRoot = REPO_ROOT) {
    return scanBoundaryViolations(repoRoot).platformViolations;
}

export function findReverseViolations(repoRoot = REPO_ROOT) {
    return scanBoundaryViolations(repoRoot).reverseViolations;
}

function main() {
    const {
        coreViolations,
        pluginViolations,
        platformViolations,
        coreToPluginViolations,
    } = scanBoundaryViolations();

    let total = 0;
    if (coreViolations.size > 0) {
        console.log('Plugin → core violations:');
        for (const [plugin, hits] of coreViolations) {
            console.log(`  ${plugin}/`);
            for (const h of hits) {
                console.log(`    ${h.file}:${h.line}  import '${h.spec}'  →  ${h.target}`);
                total++;
            }
        }
    }

    if (pluginViolations.size > 0) {
        console.log('Plugin → plugin violations:');
        for (const [plugin, hits] of pluginViolations) {
            console.log(`  ${plugin}/`);
            for (const h of hits) {
                console.log(`    ${h.file}:${h.line}  import '${h.spec}'  →  ${h.target}   (peer: ${h.peer})`);
                total++;
            }
        }
    }

    if (platformViolations.length > 0) {
        console.log('Platform → plugin violations:');
        for (const h of platformViolations) {
            console.log(`  ${h.file}:${h.line}  import '${h.spec}'  →  ${h.target}`);
            total++;
        }
    }

    if (coreToPluginViolations.length > 0) {
        console.log('Core → plugin violations:');
        for (const h of coreToPluginViolations) {
            console.log(`  ${h.file}:${h.line}  import '${h.spec}'  →  ${h.target}`);
            total++;
        }
    }

    if (total === 0) {
        console.log('No plugin boundary violations.');
        process.exit(0);
    }

    console.error(`\n${total} violation(s) found.`);
    console.error('Fix:');
    console.error('  - plugin → core:      consume via Luker.getContext(), or move an import-free leaf module into public/scripts/lib/.');
    console.error('  - plugin → plugin:    consume via Luker.getContext().getExtensionApi(name); provider publishes via registerExtensionApi(name, api).');
    console.error('  - platform → plugin:  move the symbol into the platform layer; platform modules never import a plugin.');
    console.error('  - core → plugin:      move the symbol the other way; core never imports from extensions/<luker-plugin>/.');
    process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
