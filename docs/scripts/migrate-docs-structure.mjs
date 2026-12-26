#!/usr/bin/env node
// Deterministic migration script driven by docs/.vitepress/redirects.json.
// 1. Moves all 3 locales from legacy user directories to the new 5-domain hierarchy via git mv.
// 2. Retires superseded aggregate pages (other-features, improvements/other) via git rm.
// 3. Creates minimal H1 stubs for the 5 newly added baseline pages across all 3 locales.
// 4. Rewrites all internal markdown & frontmatter links across docs/ (longest old path first).
// 5. Verifies zero legacy directories and zero stale internal links remain.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(DOCS_DIR, '..');
const REDIRECTS_PATH = path.join(DOCS_DIR, '.vitepress', 'redirects.json');

const LOCALES = ['', 'zh-CN', 'zh-TW'];
const LEGACY_TOP_DIRS = ['guide', 'basics', 'improvements', 'features', 'recipes'];
const RETIRED_ROUTES = new Set(['features/other-features', 'improvements/other']);

const NEW_PAGE_STUBS = [
    {
        relPath: 'core/characters/personas.md',
        titles: {
            '': 'Persona Management',
            'zh-CN': '人设管理',
            'zh-TW': '人設管理',
        },
    },
    {
        relPath: 'core/chat/authors-note-and-formatting.md',
        titles: {
            '': "Author's Note & Reasoning Formatting",
            'zh-CN': '作者笔记与推理格式化',
            'zh-TW': '作者筆記與推理格式化',
        },
    },
    {
        relPath: 'extensions/tts/index.md',
        titles: {
            '': 'TTS Setup & Voice Mapping',
            'zh-CN': 'TTS 基础配置与语音映射',
            'zh-TW': 'TTS 基礎設定與語音對應',
        },
    },
    {
        relPath: 'extensions/regex/index.md',
        titles: {
            '': 'Regex Basics',
            'zh-CN': '正则基础教程',
            'zh-TW': '正則基礎教學',
        },
    },
    {
        relPath: 'extensions/quick-reply.md',
        titles: {
            '': 'Quick Reply',
            'zh-CN': '快捷回复',
            'zh-TW': '快捷回覆',
        },
    },
];

function routeToFilePath(locale, route) {
    const base = locale ? path.join(DOCS_DIR, locale) : DOCS_DIR;
    if (route.endsWith('/')) {
        return path.join(base, route, 'index.md');
    }
    return path.join(base, `${route}.md`);
}

function runGit(args) {
    execFileSync('git', args, { cwd: REPO_ROOT, stdio: 'pipe' });
}

function removeEmptyDirsRecursive(dirPath) {
    if (!fs.existsSync(dirPath)) return;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            removeEmptyDirsRecursive(full);
        }
    }
    const remaining = fs.readdirSync(dirPath);
    if (remaining.length > 0) {
        throw new Error(`Legacy directory not empty after migration: ${dirPath} (${remaining.join(', ')})`);
    }
    fs.rmdirSync(dirPath);
}

function walkMarkdownFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === 'superpowers') {
            continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...walkMarkdownFiles(full));
        } else if (entry.name.endsWith('.md')) {
            out.push(full);
        }
    }
    return out;
}

function getFileLocale(absFilePath) {
    const rel = path.relative(DOCS_DIR, absFilePath).split(path.sep).join('/');
    if (rel.startsWith('zh-CN/')) return 'zh-CN';
    if (rel.startsWith('zh-TW/')) return 'zh-TW';
    return '';
}

function lookupRedirect(routeWithoutSlash, sortedKeys, redirectMap) {
    const cleaned = routeWithoutSlash.replace(/\.html$/i, '').replace(/\.md$/i, '');
    if (Object.hasOwn(redirectMap, cleaned)) {
        return redirectMap[cleaned];
    }
    if (!cleaned.endsWith('/') && Object.hasOwn(redirectMap, `${cleaned}/`)) {
        return redirectMap[`${cleaned}/`];
    }
    const withoutIndex = cleaned.replace(/\/index$/i, '/');
    if (withoutIndex !== cleaned && Object.hasOwn(redirectMap, withoutIndex)) {
        return redirectMap[withoutIndex];
    }
    // Check sortedKeys (longest first) for exact normalized equality
    for (const key of sortedKeys) {
        if (key === cleaned || key === `${cleaned}/`) {
            return redirectMap[key];
        }
    }
    return null;
}

function splitUrlAndSuffix(rawUrl) {
    const idxHash = rawUrl.indexOf('#');
    const idxQuery = rawUrl.indexOf('?');
    let cut = -1;
    if (idxHash !== -1 && idxQuery !== -1) cut = Math.min(idxHash, idxQuery);
    else if (idxHash !== -1) cut = idxHash;
    else if (idxQuery !== -1) cut = idxQuery;

    if (cut === -1) return { base: rawUrl, suffix: '' };
    return { base: rawUrl.slice(0, cut), suffix: rawUrl.slice(cut) };
}

function rewriteTargetUrl(rawUrl, absFilePath, newFileToOldRoute, sortedKeys, redirectMap) {
    const trimmed = rawUrl.trim();
    if (!trimmed || /^(https?:|mailto:|tel:|data:|#)/i.test(trimmed)) {
        return rawUrl;
    }

    const { base, suffix } = splitUrlAndSuffix(trimmed);
    if (!base) return rawUrl;

    if (base.startsWith('/')) {
        if (base.startsWith('/images/') || base.startsWith('/diagrams/')) {
            return rawUrl;
        }
        const mLocale = base.match(/^\/(zh-CN|zh-TW)\/(.*)$/);
        const localePrefix = mLocale ? `/${mLocale[1]}` : '';
        const routePart = mLocale ? mLocale[2] : base.slice(1);
        const mapped = lookupRedirect(routePart, sortedKeys, redirectMap);
        if (!mapped) return rawUrl;
        return `${localePrefix}/${mapped}${suffix}`;
    }

    // Relative link inside a moved file: resolve against old route directory
    const oldRoute = newFileToOldRoute.get(absFilePath);
    if (!oldRoute) return rawUrl;

    const oldFilePseudoPath = oldRoute.endsWith('/') ? `${oldRoute}index.md` : `${oldRoute}.md`;
    const oldDir = path.posix.dirname(oldFilePseudoPath);
    const resolved = path.posix.normalize(path.posix.join(oldDir, base));
    if (resolved.startsWith('..')) return rawUrl;

    const mapped = lookupRedirect(resolved, sortedKeys, redirectMap);
    if (!mapped) return rawUrl;

    const fileLocale = getFileLocale(absFilePath);
    const localePrefix = fileLocale ? `/${fileLocale}` : '';
    return `${localePrefix}/${mapped}${suffix}`;
}

function rewriteFileLinks(absFilePath, newFileToOldRoute, sortedKeys, redirectMap) {
    const original = fs.readFileSync(absFilePath, 'utf-8');
    let changes = 0;

    // Rewrite markdown inline links [label](url) and optional titles [label](url "title"),
    // skipping fenced code blocks.
    const lines = original.split('\n');
    let inFence = false;
    let fenceMarker = '';
    let inFrontmatter = lines[0]?.trim() === '---';

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (i > 0 && inFrontmatter) {
            if (line.trim() === '---') {
                inFrontmatter = false;
                continue;
            }
            const fmMatch = line.match(/^(\s*link:\s*)(.+?)(\s*)$/);
            if (fmMatch) {
                const rewritten = rewriteTargetUrl(fmMatch[2], absFilePath, newFileToOldRoute, sortedKeys, redirectMap);
                if (rewritten !== fmMatch[2]) {
                    lines[i] = `${fmMatch[1]}${rewritten}${fmMatch[3]}`;
                    changes++;
                }
            }
            continue;
        }

        const trimmed = line.trim();
        const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
        if (fenceMatch) {
            if (!inFence) {
                inFence = true;
                fenceMarker = fenceMatch[1][0];
            } else if (trimmed[0] === fenceMarker) {
                inFence = false;
                fenceMarker = '';
            }
            continue;
        }
        if (inFence) continue;

        const nextLine = line.replace(/(!?\[[^\]]*\]\()([^)\s]+)([^)]*\))/g, (full, prefix, url, tail) => {
            if (prefix.startsWith('![')) return full;
            const rewritten = rewriteTargetUrl(url, absFilePath, newFileToOldRoute, sortedKeys, redirectMap);
            if (rewritten !== url) {
                changes++;
                return `${prefix}${rewritten}${tail}`;
            }
            return full;
        });
        lines[i] = nextLine;
    }

    if (changes > 0) {
        fs.writeFileSync(absFilePath, lines.join('\n'), 'utf-8');
    }
    return changes;
}

function main() {
    const redirectMap = JSON.parse(fs.readFileSync(REDIRECTS_PATH, 'utf-8'));
    const sortedKeys = Object.keys(redirectMap).sort((a, b) => b.length - a.length);
    const newFileToOldRoute = new Map();

    let movedCount = 0;
    let retiredCount = 0;

    for (const locale of LOCALES) {
        for (const [oldRoute, newRoute] of Object.entries(redirectMap)) {
            const srcAbs = routeToFilePath(locale, oldRoute);
            if (!fs.existsSync(srcAbs)) {
                throw new Error(`Expected source doc file missing: ${srcAbs}`);
            }

            const srcRel = path.relative(REPO_ROOT, srcAbs);
            if (RETIRED_ROUTES.has(oldRoute)) {
                runGit(['rm', srcRel]);
                retiredCount++;
                continue;
            }

            const dstAbs = routeToFilePath(locale, newRoute);
            const dstRel = path.relative(REPO_ROOT, dstAbs);
            fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
            runGit(['mv', srcRel, dstRel]);
            newFileToOldRoute.set(dstAbs, oldRoute);
            movedCount++;
        }

        const localeRoot = locale ? path.join(DOCS_DIR, locale) : DOCS_DIR;
        for (const legacyDir of LEGACY_TOP_DIRS) {
            removeEmptyDirsRecursive(path.join(localeRoot, legacyDir));
        }
    }

    let stubsCreated = 0;
    for (const stub of NEW_PAGE_STUBS) {
        for (const locale of LOCALES) {
            const base = locale ? path.join(DOCS_DIR, locale) : DOCS_DIR;
            const target = path.join(base, stub.relPath);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            if (!fs.existsSync(target)) {
                fs.writeFileSync(target, `# ${stub.titles[locale]}\n`, 'utf-8');
                stubsCreated++;
            }
        }
    }

    let totalRewrittenLinks = 0;
    let filesTouched = 0;
    const allMdFiles = walkMarkdownFiles(DOCS_DIR);
    for (const file of allMdFiles) {
        const count = rewriteFileLinks(file, newFileToOldRoute, sortedKeys, redirectMap);
        if (count > 0) {
            filesTouched++;
            totalRewrittenLinks += count;
        }
    }

    // Verify zero stale internal links remain
    const staleRe = /(?:\]\(|^\s*link:\s*)\/(?:zh-CN\/|zh-TW\/)?(?:guide|basics|improvements|features|recipes)\//gm;
    const staleHits = [];
    for (const file of allMdFiles) {
        const content = fs.readFileSync(file, 'utf-8');
        let match;
        while ((match = staleRe.exec(content)) !== null) {
            staleHits.push({ file: path.relative(REPO_ROOT, file), snippet: match[0] });
        }
    }

    if (staleHits.length > 0) {
        console.error('Stale legacy internal links remain:', staleHits.slice(0, 20));
        process.exit(1);
    }

    console.log(
        `Migration complete: moved=${movedCount}, retired=${retiredCount}, stubs=${stubsCreated}, `
        + `rewrittenLinks=${totalRewrittenLinks} across ${filesTouched} files, staleLinks=0`,
    );
}

main();
