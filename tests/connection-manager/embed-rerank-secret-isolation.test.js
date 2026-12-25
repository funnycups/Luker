/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const extension_settings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
    },
};

const secret_state = {
    api_key_openai: [
        { id: 'sec-openai-1', label: 'OpenAI Key', active: true },
    ],
    api_key_cohere: [
        { id: 'sec-cohere-1', label: 'Cohere Key', active: true },
    ],
    api_key_jina: [
        { id: 'sec-jina-1', label: 'Jina Key', active: true },
    ],
};

jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
    },
    eventSource: { emit: jest.fn() },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings,
}));

jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: {},
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: { show: { confirm: jest.fn(async () => true) } },
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    uuidv4: () => 'uuid-stub',
    getUniqueName: (name) => name,
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    secret_state,
}));

function makeJQuery(input) {
    let elements;
    if (typeof input === 'string') {
        if (input.trim().startsWith('<')) {
            const tpl = document.createElement('template');
            tpl.innerHTML = input.trim();
            elements = Array.from(tpl.content.children);
        } else {
            elements = Array.from(document.querySelectorAll(input));
        }
    } else if (input instanceof Element) {
        elements = [input];
    } else if (Array.isArray(input)) {
        elements = input;
    } else {
        elements = [];
    }

    const api = {
        length: elements.length,
        find(selector) {
            const found = [];
            for (const el of elements) {
                found.push(...Array.from(el.querySelectorAll(selector)));
            }
            return makeJQuery(found);
        },
        first() {
            return makeJQuery(elements.slice(0, 1));
        },
        empty() {
            for (const el of elements) el.innerHTML = '';
            return api;
        },
        append(child) {
            for (const el of elements) {
                if (typeof child === 'string') {
                    el.insertAdjacentHTML('beforeend', child);
                } else if (child instanceof Node) {
                    el.appendChild(child);
                }
            }
            return api;
        },
        toggle(show) {
            for (const el of elements) {
                el.style.display = show ? '' : 'none';
            }
            return api;
        },
        attr(name, value) {
            if (arguments.length === 1) return elements[0]?.getAttribute(name);
            for (const el of elements) el.setAttribute(name, String(value));
            return api;
        },
        text(value) {
            if (arguments.length === 0) return elements[0]?.textContent ?? '';
            for (const el of elements) el.textContent = String(value);
            return api;
        },
        is(selector) {
            if (selector === ':checkbox') {
                return elements[0]?.tagName === 'INPUT' && elements[0]?.type === 'checkbox';
            }
            return Boolean(elements[0]?.matches?.(selector));
        },
        prop(name, value) {
            if (arguments.length === 1) return elements[0]?.[name];
            for (const el of elements) el[name] = value;
            return api;
        },
        val(value) {
            if (arguments.length === 0) return elements[0]?.value ?? '';
            for (const el of elements) el.value = String(value ?? '');
            return api;
        },
        each(fn) {
            elements.forEach((el, idx) => fn.call(el, idx, el));
            return api;
        },
        on(evt, handler) {
            for (const el of elements) {
                el.addEventListener(evt, handler);
            }
            return api;
        },
        addClass() { return api; },
        removeClass() { return api; },
    };

    elements.forEach((el, idx) => {
        api[idx] = el;
    });
    return api;
}

globalThis.$ = makeJQuery;
globalThis.jQuery = makeJQuery;
globalThis.toastr = {
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
};

const { mountInlineProfileEditor } = await import('../../public/scripts/extensions/connection-manager/embed-rerank.js');

describe('embed-rerank source switch secret isolation (1.1)', () => {
    beforeEach(() => {
        document.body.innerHTML = '<div id="editor"></div>';
        extension_settings.connectionManager.profiles = [];
    });

    test('switching embed source from openai to cohere clears old openai secret-id instead of injecting orphan option and persisting it', () => {
        const profile = {
            id: 'embed-1',
            mode: 'embed',
            name: 'My Embed',
            source: 'openai',
            model: 'text-embedding-3-small',
            'secret-id': 'sec-openai-1',
        };
        extension_settings.connectionManager.profiles = [profile];

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-1');

        const sourceSelect = container.querySelector('[data-field="source"]');
        const secretSelect = container.querySelector('[data-field="secret-id"]');
        expect(secretSelect.value).toBe('sec-openai-1');

        sourceSelect.value = 'cohere';
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));

        const optionValues = Array.from(secretSelect.querySelectorAll('option')).map(o => o.value);
        expect(optionValues).not.toContain('sec-openai-1');
        expect(secretSelect.value).toBe('');
        expect(profile.source).toBe('cohere');
        expect(profile['secret-id']).toBeUndefined();
    });

    test('switching rerank source from cohere to jina or keyless custom clears old cohere secret-id', () => {
        const profile = {
            id: 'rerank-1',
            mode: 'rerank',
            name: 'My Rerank',
            source: 'cohere',
            model: 'rerank-v3.5',
            'secret-id': 'sec-cohere-1',
        };
        extension_settings.connectionManager.profiles = [profile];

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'rerank', 'rerank-1');

        const sourceSelect = container.querySelector('[data-field="source"]');
        const secretSelect = container.querySelector('[data-field="secret-id"]');
        expect(secretSelect.value).toBe('sec-cohere-1');

        sourceSelect.value = 'jina';
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(Array.from(secretSelect.querySelectorAll('option')).map(o => o.value)).not.toContain('sec-cohere-1');
        expect(secretSelect.value).toBe('');
        expect(profile['secret-id']).toBeUndefined();

        // Assign a Jina secret, then switch to keyless custom source
        secretSelect.value = 'sec-jina-1';
        secretSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(profile['secret-id']).toBe('sec-jina-1');

        sourceSelect.value = 'custom';
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(secretSelect.value).toBe('');
        expect(profile['secret-id']).toBeUndefined();
    });

    test('renders proxy-password input as password field and omits semicolons in t`` keys', async () => {
        const fs = await import('node:fs');
        const path = await import('node:path');
        extension_settings.connectionManager.profiles = [{
            id: 'embed-pw-1',
            mode: 'embed',
            name: 'PW Test',
            source: 'openai',
            model: 'text-embedding-3-small',
        }];
        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-pw-1');

        const passwordInput = container.querySelector('[data-field="proxy-password"]');
        expect(passwordInput.type).toBe('password');

        const embedSource = fs.readFileSync(
            path.resolve(process.cwd(), '../public/scripts/extensions/connection-manager/embed-rerank.js'),
            'utf8',
        );
        const keyMatches = [...embedSource.matchAll(/t`([^`]*)`/g)].map(m => m[1]);
        expect(keyMatches.filter(k => k.includes(';'))).toEqual([]);
        expect(keyMatches).toContain('<None>');

        const hookOrderSource = fs.readFileSync(
            path.resolve(process.cwd(), '../public/scripts/extensions/hook-order/index.js'),
            'utf8',
        );
        expect(hookOrderSource).not.toContain('addLocaleData');
        expect(hookOrderSource).not.toMatch(/from\s+['"]\.\.\/\.\.\/\.\.\/script\.js['"]/);
        expect(hookOrderSource).not.toMatch(/from\s+['"]\.\.\/\.\.\/extensions\.js['"]/);
    });

    test('drawer inline editor preserves and derives strict-secret-id for keyless custom-URL cloud profiles and clears it when credentials are added', () => {
        const profile = {
            id: 'embed-keyless-custom-url',
            mode: 'embed',
            name: 'Local OpenAI Compat',
            source: 'openai',
            model: 'bge-m3',
            'api-url': 'http://127.0.0.1:8080/v1',
            'strict-secret-id': true,
        };
        extension_settings.connectionManager.profiles = [profile];

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-keyless-custom-url');

        // Editing model in drawer editor must NOT strip strict-secret-id
        const modelInput = container.querySelector('[data-field="model"]');
        modelInput.value = 'bge-large';
        modelInput.dispatchEvent(new Event('change', { bubbles: true }));
        expect(profile.model).toBe('bge-large');
        expect(profile['strict-secret-id']).toBe(true);

        // Adding proxy-password clears strict-secret-id; clearing it again re-derives strict-secret-id
        const pwInput = container.querySelector('[data-field="proxy-password"]');
        pwInput.value = 'sk-local';
        pwInput.dispatchEvent(new Event('change', { bubbles: true }));
        expect(profile['proxy-password']).toBe('sk-local');
        expect(profile['strict-secret-id']).toBeUndefined();

        pwInput.value = '';
        pwInput.dispatchEvent(new Event('change', { bubbles: true }));
        expect(profile['proxy-password']).toBeUndefined();
        expect(profile['strict-secret-id']).toBe(true);
    });
});
