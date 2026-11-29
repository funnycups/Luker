import { describe, test, expect } from '@jest/globals';
import {
    compareManifestsByName,
    compareManifestsByOrder,
    findLoadedExtensionScript,
    groupExtensionsByLoadingOrder,
    loadExtensionStylesheet,
    normalizeExtensionLoadingOrder,
} from '../public/scripts/lib/extension-loading.js';

function createFakeHeadDocument() {
    const links = [];
    const scripts = [];

    function makeElement(tag) {
        const listeners = new Map();
        const el = {
            tagName: tag.toUpperCase(),
            id: '',
            rel: '',
            type: '',
            href: '',
            src: '',
            dataset: {},
            sheet: null,
            onload: null,
            onerror: null,
            removed: false,
            addEventListener(type, fn, opts) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push({ fn, once: Boolean(opts?.once) });
            },
            dispatch(type, event = {}) {
                if (type === 'load' && typeof this.onload === 'function') {
                    this.onload(event);
                }
                if (type === 'error' && typeof this.onerror === 'function') {
                    this.onerror(event);
                }
                const list = [...(listeners.get(type) || [])];
                for (const entry of list) {
                    if (entry.once) {
                        const arr = listeners.get(type);
                        const idx = arr.indexOf(entry);
                        if (idx >= 0) arr.splice(idx, 1);
                    }
                    entry.fn(event);
                }
            },
            remove() {
                this.removed = true;
                const list = tag === 'link' ? links : scripts;
                const idx = list.indexOf(this);
                if (idx >= 0) list.splice(idx, 1);
            },
        };
        return el;
    }

    return {
        links,
        scripts,
        head: {
            appendChild(el) {
                links.push(el);
                return el;
            },
        },
        body: {
            appendChild(el) {
                scripts.push(el);
                return el;
            },
        },
        createElement(tag) {
            return makeElement(tag);
        },
        querySelectorAll(selector) {
            if (selector === 'link[data-extension-src]') {
                return links.filter(el => typeof el.dataset.extensionSrc === 'string');
            }
            if (selector === 'script[data-extension-src]') {
                return scripts.filter(el => typeof el.dataset.extensionSrc === 'string');
            }
            return [];
        },
    };
}

describe('extension-loading manifest ordering and grouping', () => {
    test('normalizeExtensionLoadingOrder treats missing or non-numeric values as +Infinity instead of NaN', () => {
        expect(normalizeExtensionLoadingOrder({ loading_order: 10 })).toBe(10);
        expect(normalizeExtensionLoadingOrder({ loading_order: '0' })).toBe(0);
        expect(normalizeExtensionLoadingOrder({ loading_order: '-5' })).toBe(-5);
        expect(normalizeExtensionLoadingOrder({})).toBe(Number.POSITIVE_INFINITY);
        expect(normalizeExtensionLoadingOrder({ loading_order: undefined })).toBe(Number.POSITIVE_INFINITY);
        expect(normalizeExtensionLoadingOrder({ loading_order: 'abc' })).toBe(Number.POSITIVE_INFINITY);
    });

    test('compareManifestsByOrder is strictly transitive when some manifests omit loading_order', () => {
        const manifests = [
            { display_name: 'Zeta', loading_order: 100 },
            { display_name: 'Alpha' },
            { display_name: 'Beta', loading_order: 10 },
            { display_name: 'Delta' },
            { display_name: 'Gamma', loading_order: 10 },
        ];

        const sorted = [...manifests].sort(compareManifestsByOrder);
        expect(sorted.map(m => m.display_name)).toEqual([
            'Beta',
            'Gamma',
            'Zeta',
            'Alpha',
            'Delta',
        ]);

        // Verify transitivity across all triples
        const transitivityViolations = [];
        for (const a of manifests) {
            for (const b of manifests) {
                for (const c of manifests) {
                    if (
                        compareManifestsByOrder(a, b) <= 0 &&
                        compareManifestsByOrder(b, c) <= 0 &&
                        compareManifestsByOrder(a, c) > 0
                    ) {
                        transitivityViolations.push([a.display_name, b.display_name, c.display_name]);
                    }
                }
            }
        }
        expect(transitivityViolations).toEqual([]);
    });

    test('compareManifestsByName breaks ties by normalized loading order without NaN', () => {
        const a = { display_name: 'Same', loading_order: 2 };
        const b = { display_name: 'Same' };
        const c = { display_name: 'Same', loading_order: 10 };
        expect(compareManifestsByName(a, c)).toBeLessThan(0);
        expect(compareManifestsByName(c, b)).toBeLessThan(0);
        expect(compareManifestsByName(b, b)).toBe(0);
    });

    test('groupExtensionsByLoadingOrder batches equal finite orders and batches unspecified orders together', () => {
        const entries = [
            ['ext-z', { display_name: 'Zeta', loading_order: 100 }],
            ['ext-u1', { display_name: 'Unordered A' }],
            ['ext-b', { display_name: 'Beta', loading_order: 10 }],
            ['ext-u2', { display_name: 'Unordered B' }],
            ['ext-g', { display_name: 'Gamma', loading_order: 10 }],
        ];

        const groups = groupExtensionsByLoadingOrder(entries);
        expect(groups.map(group => group.map(([name]) => name))).toEqual([
            ['ext-b', 'ext-g'],
            ['ext-z'],
            ['ext-u1', 'ext-u2'],
        ]);
    });
});

describe('extension-loading stylesheet and script deduplication', () => {
    test('loadExtensionStylesheet resolves immediately when the exact stylesheet is already loaded', async () => {
        const doc = createFakeHeadDocument();
        const url = '/scripts/extensions/third-party/demo/style.css';

        const firstLoad = loadExtensionStylesheet({ doc, url, id: 'third-party_demo-css' });
        expect(doc.links).toHaveLength(1);
        doc.links[0].dispatch('load');
        await firstLoad;

        // Second call must resolve instead of hanging forever
        await expect(
            loadExtensionStylesheet({ doc, url, id: 'third-party_demo-css' }),
        ).resolves.toBeUndefined();
        expect(doc.links).toHaveLength(1);
    });

    test('loadExtensionStylesheet shares settlement when called while the same stylesheet is still loading', async () => {
        const doc = createFakeHeadDocument();
        const url = '/scripts/extensions/third-party/demo/style.css';

        const first = loadExtensionStylesheet({ doc, url, id: 'third-party_demo-css' });
        const second = loadExtensionStylesheet({ doc, url, id: 'third-party_demo-css' });
        expect(doc.links).toHaveLength(1);

        doc.links[0].dispatch('load');
        await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    });

    test('loadExtensionStylesheet retries cleanly after a previous stylesheet load error', async () => {
        const doc = createFakeHeadDocument();
        const url = '/scripts/extensions/third-party/demo/style.css';

        const first = loadExtensionStylesheet({
            doc,
            url,
            id: 'third-party_demo-css',
            formatError: (_e, u) => `Failed to load ${u}`,
        });
        doc.links[0].dispatch('error');
        await expect(first).rejects.toThrow(`Failed to load ${url}`);

        const retry = loadExtensionStylesheet({ doc, url, id: 'third-party_demo-css' });
        expect(doc.links).toHaveLength(1);
        doc.links[0].dispatch('load');
        await expect(retry).resolves.toBeUndefined();
    });

    test('loadExtensionStylesheet does not collide when distinct extensions produce the same sanitized id', async () => {
        const doc = createFakeHeadDocument();
        const urlA = '/scripts/extensions/third-party/测试甲/style.css';
        const urlB = '/scripts/extensions/third-party/测试乙/style.css';

        const loadA = loadExtensionStylesheet({ doc, url: urlA, id: 'third-party____-css' });
        const loadB = loadExtensionStylesheet({ doc, url: urlB, id: 'third-party____-css' });

        expect(doc.links).toHaveLength(2);
        doc.links[0].dispatch('load');
        doc.links[1].dispatch('load');
        await expect(Promise.all([loadA, loadB])).resolves.toEqual([undefined, undefined]);
    });

    test('findLoadedExtensionScript matches exact URL rather than sanitized id', () => {
        const doc = createFakeHeadDocument();
        const scriptA = doc.createElement('script');
        scriptA.id = 'third-party____-js';
        scriptA.dataset.extensionSrc = '/scripts/extensions/third-party/测试甲/index.js';
        doc.body.appendChild(scriptA);

        expect(findLoadedExtensionScript({ doc, url: '/scripts/extensions/third-party/测试甲/index.js' })).toBe(scriptA);
        expect(findLoadedExtensionScript({ doc, url: '/scripts/extensions/third-party/测试乙/index.js' })).toBeNull();
    });
});
