// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    MAX_PARSE_DEPTH,
    PROTOTYPE_POLLUTION_KEYS,
    SCOPED_OVERRIDE_KEYS,
    SECRET_KEY_RE,
    LOCAL_BINDING_KEY_RE,
    isPlainObject,
    hasPrototypePollution,
    exceedsMaxDepth,
    isSecretKey,
    isLocalBindingKey,
    deepStripSecrets,
    restoreObjectInPlace,
} from '../../public/scripts/lens-shared/model/settings-backup.js';
import {
    slugifyId,
    byteLengthUtf8,
    stableFingerprint,
    stripExecutableCustomTools,
} from '../../public/scripts/lens-shared/model/pack-utils.js';
import {
    sanitizeFeaturePresetRef,
    isPortableCustomPresetRef,
    createPresetRefCollector,
    remapPresetRef,
} from '../../public/scripts/lens-shared/model/preset-refs.js';

describe('lens-shared/model settings-backup, pack-utils, and preset-refs', () => {
    test('1. strips secrets, backend URLs, and scoped overrides while preserving domain keys and image_url', () => {
        expect(MAX_PARSE_DEPTH).toBe(32);
        expect(PROTOTYPE_POLLUTION_KEYS.has('__proto__')).toBe(true);
        expect(SCOPED_OVERRIDE_KEYS.has('chatOverrides')).toBe(true);
        expect(SECRET_KEY_RE).toBeInstanceOf(RegExp);

        const raw = {
            apiKey: 'sk-1',
            api_key: 'sk-2',
            private_key: 'pk',
            secretKey: 'sec',
            access_key: 'ak',
            client_key: 'ck',
            password: 'pw',
            cookie: 'sid=1',
            bearer: 'tok',
            authorization: 'Bearer x',
            webhook: 'https://hook.local',
            credential: 'cred',
            sd_auth: 'user:pass',
            auto_auth: 'a:b',
            authToken: 'at',
            vertexai_auth_mode: 'service',
            token: 'bare-token',
            access_token: 'acc',
            refresh_token: 'ref',
            token_secret: 'ts',
            url: 'http://127.0.0.1:8000',
            baseUrl: 'http://localhost:8888',
            apiUrl: 'https://api.example.com',
            proxyUrl: 'http://proxy.local',
            endpoint: 'https://private.endpoint',
            endpoint_url: 'https://ep.local',
            auto_url: 'http://127.0.0.1:7860',
            comfy_url: 'http://127.0.0.1:8188',
            comfy_runpod_url: 'https://pod-123.proxy.runpod.net',
            chat_image_url: 'https://private-image-proxy.internal/v1',
            proxy: 'http://127.0.0.1:1080',
            reverse_proxy: 'https://rp.local',
            headers: { 'X-Secret': '1' },
            customHeaders: { Authorization: 'Bearer z' },
            chatOverrides: { chat1: { enabled: true } },
            chat_metadata: { foo: 1 },
            // Must be preserved:
            image_url: 'https://cdn.example.com/art.png',
            imageUrl: 'https://cdn.example.com/art2.png',
            avatar_url: 'alice.png',
            keywords: ['clue', 'mystery'],
            primaryKeyColumns: ['name'],
            author: 'Alice',
            max_tokens: 1024,
            bos_token: '<s>',
            showHeader: true,
            extractPresetName: 'My Extract Preset',
            promptPresetName: 'Director Custom',
            llmPresetName: 'Illustration Prompt',
            agentPresetName: 'Search Prompt',
            requestLlmPresetName: 'Orch Studio Prompt',
        };

        const stripped = [];
        const clean = deepStripSecrets(raw, 'root', stripped, { stripLocalBindings: false });

        expect(clean).toEqual({
            image_url: 'https://cdn.example.com/art.png',
            imageUrl: 'https://cdn.example.com/art2.png',
            avatar_url: 'alice.png',
            keywords: ['clue', 'mystery'],
            primaryKeyColumns: ['name'],
            author: 'Alice',
            max_tokens: 1024,
            bos_token: '<s>',
            showHeader: true,
            extractPresetName: 'My Extract Preset',
            promptPresetName: 'Director Custom',
            llmPresetName: 'Illustration Prompt',
            agentPresetName: 'Search Prompt',
            requestLlmPresetName: 'Orch Studio Prompt',
        });
        expect(isSecretKey('image_url')).toBe(false);
        expect(isSecretKey('imageUrl')).toBe(false);
        expect(isSecretKey('keywords')).toBe(false);
        expect(isSecretKey('author')).toBe(false);
        expect(isSecretKey('max_tokens')).toBe(false);
        expect(isSecretKey('endpoint')).toBe(true);
        expect(isSecretKey('auto_url')).toBe(true);
        expect(isSecretKey('comfy_runpod_url')).toBe(true);
        expect(isSecretKey('chat_image_url')).toBe(true);
        expect(isSecretKey('sd_auth')).toBe(true);
        expect(stripped).toContain('root.apiKey');
        expect(stripped).toContain('root.baseUrl');
        expect(stripped).toContain('root.endpoint');
        expect(stripped).toContain('root.chatOverrides');
    });

    test('2. LOCAL_BINDING_KEY_RE strips host-local connection/profile bindings selectively', () => {
        expect(LOCAL_BINDING_KEY_RE).toBeInstanceOf(RegExp);
        const input = {
            extractApiPresetName: 'Claude Prod',
            embeddingProfileId: 'embed-1',
            rerankProfileId: 'rerank-1',
            connection: 'My Conn',
            connectionId: 'conn-1',
            connection_profile: 'prof-a',
            selected_profile: 'prof-b',
            auxiliaryProfile: 'Aux',
            profile_id: 'p-1',
            // Portable prompt presets must stay:
            extractPresetName: 'Extract Style',
            promptPresetName: 'Director Style',
            llmPresetName: 'Studio Style',
            agentPresetName: 'Search Style',
        };

        const stripped = [];
        const withoutBindings = deepStripSecrets(input, 'cfg', stripped, { stripLocalBindings: true });
        expect(withoutBindings).toEqual({
            extractPresetName: 'Extract Style',
            promptPresetName: 'Director Style',
            llmPresetName: 'Studio Style',
            agentPresetName: 'Search Style',
        });
        expect(isLocalBindingKey('extractApiPresetName')).toBe(true);
        expect(isLocalBindingKey('embeddingProfileId')).toBe(true);
        expect(isLocalBindingKey('extractPresetName')).toBe(false);
        expect(stripped).toContain('cfg.extractApiPresetName');
        expect(stripped).toContain('cfg.embeddingProfileId');

        const withBindings = deepStripSecrets(input, 'cfg', [], { stripLocalBindings: false });
        expect(withBindings.extractApiPresetName).toBe('Claude Prod');
        expect(withBindings.embeddingProfileId).toBe('embed-1');
    });

    test('3. detects prototype pollution and excessive nesting depth without stack overflow', () => {
        expect(isPlainObject({})).toBe(true);
        expect(isPlainObject(Object.create(null))).toBe(true);
        expect(isPlainObject([])).toBe(false);
        expect(isPlainObject(null)).toBe(false);

        const protoJson = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}');
        expect(hasPrototypePollution(protoJson)).toBe(true);
        expect(hasPrototypePollution({ a: { constructor: {} } })).toBe(true);
        expect(hasPrototypePollution({ arr: [{ prototype: 1 }] })).toBe(true);
        expect(hasPrototypePollution({ clean: { nested: [1, 2, { ok: true }] } })).toBe(false);

        // Build depth 35 without exceeding JS stack
        let deep = { leaf: true };
        for (let i = 0; i < 35; i++) deep = { child: deep };
        expect(exceedsMaxDepth(deep)).toBe(true);

        let shallow = { leaf: true };
        for (let i = 0; i < 10; i++) shallow = { child: shallow };
        expect(exceedsMaxDepth(shallow)).toBe(false);
    });

    test('4. stripExecutableCustomTools removes customTools recursively and reports non-empty paths', () => {
        const input = {
            name: 'Director',
            customTools: [{ name: 'eval_me', body: 'return 1;' }],
            spec: {
                customTools: [{ name: 'spec_tool', body: 'return 2;' }],
                presets: [{ id: 'p1', customTools: [] }],
            },
            subAgents: [
                { id: 'scout', customTools: [{ name: 'scout_tool', body: 'x' }] },
                { id: 'clean', prompt: 'hello' },
            ],
            agenda: {
                agents: {
                    alpha: {
                        prompt: 'p',
                        customTools: [{ name: 'alpha_tool', body: 'y' }],
                    },
                },
            },
        };

        const stripped = [];
        const cleaned = stripExecutableCustomTools(input, 'orch.presetEntry', stripped);

        expect(cleaned.customTools).toBeUndefined();
        expect(cleaned.spec.customTools).toBeUndefined();
        expect(cleaned.spec.presets[0].customTools).toBeUndefined();
        expect(cleaned.subAgents[0].customTools).toBeUndefined();
        expect(cleaned.agenda.agents.alpha.customTools).toBeUndefined();
        expect(cleaned.subAgents[1]).toEqual({ id: 'clean', prompt: 'hello' });
        expect(stripped).toEqual([
            'orch.presetEntry.customTools',
            'orch.presetEntry.spec.customTools',
            'orch.presetEntry.subAgents[0].customTools',
            'orch.presetEntry.agenda.agents.alpha.customTools',
        ]);
        // Original object untouched
        expect(input.customTools).toHaveLength(1);
    });

    test('5. restoreObjectInPlace preserves object identity, local secrets, local bindings, and replaces arrays cleanly', () => {
        const nestedLive = {
            baseUrl: 'http://local-searx:8080',
            apiKey: 'secret-nested',
            enabled: true,
            staleNested: 'old',
        };
        const target = {
            enabled: false,
            apiKey: 'top-secret',
            extractApiPresetName: 'My Local API',
            embeddingProfileId: 'emb-42',
            staleKey: 'remove-me',
            tags: ['old1', 'old2'],
            provider: nestedLive,
            keepMe: 'kept',
        };
        const incoming = {
            enabled: true,
            extractPresetName: 'Restored Prompt',
            tags: ['new1'],
            provider: {
                enabled: false,
                mode: 'strict',
            },
        };

        const returned = restoreObjectInPlace(target, incoming, {
            preserveSecrets: true,
            preserveLocalBindings: true,
            preserveKeys: ['keepMe'],
        });

        expect(returned).toBe(target);
        expect(target.provider).toBe(nestedLive);
        expect(target.enabled).toBe(true);
        expect(target.extractPresetName).toBe('Restored Prompt');
        expect(target.apiKey).toBe('top-secret');
        expect(target.extractApiPresetName).toBe('My Local API');
        expect(target.embeddingProfileId).toBe('emb-42');
        expect(target.keepMe).toBe('kept');
        expect(target.staleKey).toBeUndefined();
        expect(target.tags).toEqual(['new1']);
        expect(target.tags).not.toBe(incoming.tags);
        expect(target.provider).toEqual({
            baseUrl: 'http://local-searx:8080',
            apiKey: 'secret-nested',
            enabled: false,
            mode: 'strict',
        });
    });

    test('6. stableFingerprint, slugifyId, byteLengthUtf8, and preset-refs utilities', () => {
        const fpA = stableFingerprint({ b: 2, a: { y: true, x: [1, { d: 4, c: 3 }] } });
        const fpB = stableFingerprint({ a: { x: [1, { c: 3, d: 4 }], y: true }, b: 2 });
        const fpC = stableFingerprint({ a: { x: [1, { c: 3, d: 5 }], y: true }, b: 2 });
        expect(fpA).toBe(fpB);
        expect(fpA).not.toBe(fpC);

        expect(slugifyId('  Mystery Story!! 2026  ', 'pack')).toBe('mystery-story-2026');
        expect(slugifyId('中文名称', 'memory')).toBe('memory');
        expect(byteLengthUtf8('你好')).toBe(6);

        expect(sanitizeFeaturePresetRef('  My Preset  ')).toBe('My Preset');
        expect(sanitizeFeaturePresetRef('bad\u0000name')).toBe('');
        expect(sanitizeFeaturePresetRef('__proto__')).toBe('');
        expect(sanitizeFeaturePresetRef('luker:builtin:plugin-only')).toBe('luker:builtin:plugin-only');
        expect(sanitizeFeaturePresetRef('luker:current-preset')).toBe('luker:current-preset');

        expect(isPortableCustomPresetRef('')).toBe(false);
        expect(isPortableCustomPresetRef('luker:current-preset')).toBe(false);
        expect(isPortableCustomPresetRef('luker:builtin:agent-director')).toBe(false);
        expect(isPortableCustomPresetRef('Community Director')).toBe(true);

        const collector = createPresetRefCollector();
        collector.add('Community Director');
        collector.add('luker:builtin:plugin-only');
        collector.add('luker:current-preset');
        collector.add('Community Director');
        collector.add('  Memory Custom  ');
        expect(collector.list()).toEqual(['Community Director', 'Memory Custom']);

        expect(remapPresetRef('Community Director', { 'Community Director': 'Community Director (imported)' }))
            .toBe('Community Director (imported)');
        expect(remapPresetRef('luker:builtin:plugin-only', { 'luker:builtin:plugin-only': 'nope' }))
            .toBe('luker:builtin:plugin-only');
    });
});
