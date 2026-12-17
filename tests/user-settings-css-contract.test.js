/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@jest/globals';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(relPath) {
    return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function stripCssComments(css) {
    return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Extracts rule blocks `{ selector, body, atRule }` from comment-stripped CSS.
 * @param {string} css
 * @returns {Array<{ selector: string, body: string, atRule: string }>}
 */
function extractRuleBlocks(css) {
    const clean = stripCssComments(css);
    const blocks = [];
    let i = 0;

    function scan(limit, currentAtRule = '') {
        let headerStart = i;
        while (i < limit) {
            const ch = clean[i];
            if (ch === '{') {
                const selector = clean.slice(headerStart, i).trim();
                const bodyStart = i + 1;
                let depth = 1;
                i += 1;
                while (i < limit && depth > 0) {
                    if (clean[i] === '{') depth += 1;
                    else if (clean[i] === '}') depth -= 1;
                    i += 1;
                }
                const bodyEnd = i - 1;
                const body = clean.slice(bodyStart, bodyEnd);
                if (selector.startsWith('@')) {
                    const prev = i;
                    i = bodyStart;
                    scan(bodyEnd, selector);
                    i = prev;
                } else {
                    blocks.push({ selector, body, atRule: currentAtRule });
                }
                headerStart = i;
            } else if (ch === ';') {
                headerStart = i + 1;
                i += 1;
            } else {
                i += 1;
            }
        }
    }

    scan(clean.length);
    return blocks;
}

function compareSpecificity(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
}

function computeSpecificity(selector) {
    let a = 0;
    let b = 0;
    let c = 0;

    let normalized = selector.trim();
    const functionalRe = /:(is|not|has|where)\(([^()]*)\)/g;
    while (functionalRe.test(normalized)) {
        normalized = normalized.replace(functionalRe, (_, fn, inner) => {
            if (fn === 'where') return '';
            let best = [0, 0, 0];
            for (const part of inner.split(',')) {
                const sp = computeSpecificity(part);
                if (compareSpecificity(sp, best) > 0) best = sp;
            }
            a += best[0];
            b += best[1];
            c += best[2];
            return '';
        });
    }

    const withoutPseudoEls = normalized.replace(/::[a-zA-Z0-9_-]+/g, () => {
        c += 1;
        return '';
    });
    const withoutAttrs = withoutPseudoEls.replace(/\[[^\]]+\]/g, () => {
        b += 1;
        return '';
    });
    const withoutIds = withoutAttrs.replace(/#[a-zA-Z0-9_-]+/g, () => {
        a += 1;
        return '';
    });
    const withoutClasses = withoutIds.replace(/\.[a-zA-Z0-9_-]+/g, () => {
        b += 1;
        return '';
    });
    const withoutPseudos = withoutClasses.replace(/:[a-zA-Z0-9_-]+/g, () => {
        b += 1;
        return '';
    });
    const tags = withoutPseudos.replace(/[>+~,\s*]+/g, ' ').trim().split(' ').filter(Boolean);
    c += tags.length;
    return [a, b, c];
}

function extractDeclarationValue(body, prop) {
    const match = body.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i'));
    return match ? match[1].trim() : null;
}

function resolveDisplayForElement(el, blocks) {
    let bestSpec = [-1, -1, -1];
    let bestImportant = false;
    let bestOrder = -1;
    let resolved = null;
    let order = 0;

    for (const block of blocks) {
        const decl = extractDeclarationValue(block.body, 'display');
        if (!decl) continue;
        const isImportant = /!important\s*$/i.test(decl);
        const value = decl.replace(/!important\s*$/i, '').trim();

        for (const rawSelector of block.selector.split(',')) {
            const sel = rawSelector.trim();
            if (!sel || sel.includes(':has(')) continue;
            order += 1;
            if (!el.matches(sel)) continue;

            const spec = computeSpecificity(sel);
            const wins =
                (isImportant !== bestImportant && isImportant) ||
                (isImportant === bestImportant && (
                    compareSpecificity(spec, bestSpec) > 0 ||
                    (compareSpecificity(spec, bestSpec) === 0 && order >= bestOrder)
                ));
            if (wins) {
                bestSpec = spec;
                bestImportant = isImportant;
                bestOrder = order;
                resolved = value;
            }
        }
    }

    return resolved;
}

function mountUserSettingsDom() {
    const html = readRepoFile('public/index.html');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return doc;
}

describe('User Settings CSS contract', () => {
    it('wires public/css/user-settings.css into public/style.css and removes obsolete rules', () => {
        const styleCss = stripCssComments(readRepoFile('public/style.css'));

        const palettesImportIdx = styleCss.indexOf('@import url(css/theme-palettes.css);');
        const userSettingsImportIdx = styleCss.indexOf('@import url(css/user-settings.css);');
        expect(palettesImportIdx).toBeGreaterThan(-1);
        expect(userSettingsImportIdx).toBeGreaterThan(palettesImportIdx);

        expect(styleCss).not.toContain('#user-settings-block [name="MiscellaneousToggles"]');
        expect(styleCss).not.toMatch(/#user-settings-block\s+h4\s*,/);
        expect(styleCss).not.toContain('#power-user-option-checkboxes');
        expect(styleCss).not.toContain('.auto_continue_settings_block');
    });

    it('removes retired column selectors from public/css/mobile-styles.css while preserving header wrapping rules', () => {
        const mobileCss = stripCssComments(readRepoFile('public/css/mobile-styles.css'));

        expect(mobileCss).not.toContain('#UI-Theme-Block');
        expect(mobileCss).not.toContain('#UI-Customization');
        expect(mobileCss).not.toContain('#power-user-options-block');

        expect(mobileCss).toContain('#user-settings-block [name="userSettingsRowOne"]');
        expect(mobileCss).toContain('#user-settings-block [name="UserSettingsRowTwo"]');
    });

    it('defines container-query responsive layout and flex-column drawer scrolling in user-settings.css', () => {
        const userSettingsCss = readRepoFile('public/css/user-settings.css');
        const cleanCss = stripCssComments(userSettingsCss);
        const blocks = extractRuleBlocks(userSettingsCss);

        expect(cleanCss).toContain('container-type: inline-size');
        expect(cleanCss).toContain('container-name: user-settings');
        expect(cleanCss).toMatch(/@container\s+user-settings\s*\(\s*min-width:\s*680px\s*\)/);
        expect(cleanCss).toMatch(/@container\s+user-settings\s*\(\s*max-width:\s*679px\s*\)/);
        expect(cleanCss).toMatch(/@media\s+screen\s+and\s*\(\s*max-width:\s*720px\s*\)/);
        expect(cleanCss).toContain('grid-template-columns: 196px minmax(0, 1fr)');

        const openDrawerBlock = blocks.find(b => /#user-settings-block\.openDrawer\b/.test(b.selector));
        expect(openDrawerBlock).toBeDefined();
        expect(openDrawerBlock.body).toMatch(/display:\s*flex\b/);
        expect(openDrawerBlock.body).toMatch(/flex-direction:\s*column\b/);
        expect(openDrawerBlock.body).toMatch(/overflow:\s*hidden\b/);

        const bareRootBlock = blocks.find(b => b.selector === '#user-settings-block');
        expect(bareRootBlock).toBeUndefined();

        const doc = mountUserSettingsDom();
        const drawerEl = doc.getElementById('user-settings-block');
        const contentEl = doc.getElementById('user-settings-block-content');
        expect(drawerEl).not.toBeNull();
        expect(contentEl).not.toBeNull();
        drawerEl.classList.remove('closedDrawer');
        drawerEl.classList.add('openDrawer');

        const containerBlocks = blocks.filter(b => /container-name\s*:\s*user-settings\b/.test(b.body));
        expect(containerBlocks.length).toBeGreaterThan(0);
        for (const containerBlock of containerBlocks) {
            expect(containerBlock.body).toMatch(/container-type\s*:\s*inline-size\b/);
            expect(contentEl.matches(containerBlock.selector)).toBe(false);
            const matched = [...doc.querySelectorAll(containerBlock.selector)];
            expect(matched.length).toBeGreaterThan(0);
            for (const el of matched) {
                expect(el).not.toBe(contentEl);
                expect(el.contains(contentEl)).toBe(true);
            }
        }

        const queriedBlocks = blocks.filter(b => b.atRule.startsWith('@container user-settings'));
        expect(queriedBlocks.length).toBeGreaterThan(0);
        for (const qb of queriedBlocks) {
            for (const rawSel of qb.selector.split(',')) {
                const sel = rawSel.trim();
                expect(drawerEl.matches(sel)).toBe(false);
                const matches = [...drawerEl.querySelectorAll(sel)];
                expect(matches.length).toBeGreaterThan(0);
            }
        }
    });

    it('maintains WebView paint safety, content-visibility opt-outs, tags_view reset, and state hooks', () => {
        const userSettingsCss = readRepoFile('public/css/user-settings.css');
        const cleanCss = stripCssComments(userSettingsCss);
        const blocks = extractRuleBlocks(userSettingsCss);

        const cardBlocks = blocks.filter(b => b.selector.includes('.luker-us-card'));
        expect(cardBlocks.length).toBeGreaterThan(0);
        for (const block of cardBlocks) {
            expect(block.body).not.toMatch(/background(?:-color)?\s*:[^;]*color-mix\([^;]*transparent/i);
        }

        const cvIdx = blocks.findIndex(b => b.selector.includes('.luker-us-card:not([data-us-no-cv="true"])'));
        expect(cvIdx).toBeGreaterThan(-1);
        expect(blocks[cvIdx].body).toMatch(/content-visibility:\s*auto\b/);
        expect(blocks[cvIdx].body).toMatch(/contain-intrinsic-size:\s*auto\s+56px\b/);

        const colorPickerCardIdx = blocks.findIndex(b => b.selector.includes('.luker-us-card:has(#color-picker-block)'));
        expect(colorPickerCardIdx).toBeGreaterThan(cvIdx);
        expect(blocks[colorPickerCardIdx].body).toMatch(/content-visibility:\s*visible\b/);
        expect(
            compareSpecificity(
                computeSpecificity(blocks[colorPickerCardIdx].selector),
                computeSpecificity(blocks[cvIdx].selector),
            ),
        ).toBeGreaterThanOrEqual(0);

        const doc = mountUserSettingsDom();
        const hintEl = doc.getElementById('us_theme_colors_palette_hint');
        expect(hintEl).not.toBeNull();
        expect(resolveDisplayForElement(hintEl, blocks)).toBe('none');

        const tagsViewBlock = blocks.find(b => b.selector.includes('.luker-us-row-action') && b.selector.includes('.tags_view'));
        expect(tagsViewBlock).toBeDefined();
        expect(tagsViewBlock.body).toMatch(/aspect-ratio:\s*auto\b/);

        expect(cleanCss).not.toMatch(/#smooth_streaming_(?:speed|no_think)_control[\s\S]*?!important/);

        for (const attrSelector of ['[data-us-env-hidden="true"]', '[data-us-search-hidden="true"]', '[data-us-card-empty="true"]']) {
            const stateBlock = blocks.find(
                b => b.selector.includes(attrSelector) && /display:\s*none\s*!important/.test(b.body),
            );
            expect(stateBlock).toBeDefined();
        }

        expect(cleanCss).toContain('#user-settings-block.is-searching');
        expect(cleanCss).toContain('.luker-us-panel-heading');
        expect(cleanCss).toContain('#us_search_empty');
        expect(cleanCss).toContain('.luker-us-switch:focus-visible');
        expect(cleanCss).toContain('.luker-us-switch:disabled');
        expect(cleanCss).toContain('prefers-reduced-motion: reduce');
        expect(cleanCss).toContain('body.reduced-motion');
    });

    it('integrates Lens theme and resolves palette override hint exclusively to flex on mist, ink, and paper', () => {
        const userSettingsCss = readRepoFile('public/css/user-settings.css');
        const lensCss = readRepoFile('public/css/themes/lens.css');
        const cleanLensCss = stripCssComments(lensCss);
        const userSettingsBlocks = extractRuleBlocks(userSettingsCss);
        const lensBlocks = extractRuleBlocks(lensCss);
        const combinedBlocks = [...userSettingsBlocks, ...lensBlocks];

        expect(cleanLensCss).not.toMatch(/#user-settings-block\s+h4\s*,/);

        const lensCardBlocks = lensBlocks.filter(b => b.selector.includes('.luker-us-card'));
        expect(lensCardBlocks.length).toBeGreaterThan(0);
        for (const block of lensCardBlocks) {
            expect(block.body).not.toMatch(/background(?:-color)?\s*:[^;]*color-mix\([^;]*transparent/i);
        }

        const hintBlocks = lensBlocks.filter(b => b.selector.includes('#us_theme_colors_palette_hint'));
        expect(hintBlocks.length).toBeGreaterThan(0);
        const hintSelectors = hintBlocks.map(b => b.selector).join(', ');
        expect(hintSelectors).not.toContain('data-theme-palette="night"');
        expect(hintSelectors).not.toContain('theme-palettes-active');

        const doc = mountUserSettingsDom();
        const hintEl = doc.getElementById('us_theme_colors_palette_hint');
        doc.documentElement.classList.add('theme-palettes-active');

        expect(resolveDisplayForElement(hintEl, combinedBlocks)).toBe('none');

        doc.documentElement.setAttribute('data-theme-palette', 'night');
        expect(resolveDisplayForElement(hintEl, combinedBlocks)).toBe('none');

        for (const palette of ['mist', 'ink', 'paper']) {
            doc.documentElement.setAttribute('data-theme-palette', palette);
            expect(resolveDisplayForElement(hintEl, combinedBlocks)).toBe('flex');
        }
    });
});
