// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';
import {
    normalizeRemotePresetUrl,
    derivePresetNameFromUrl,
    fetchPresetFromRemoteUrl,
} from '../src/endpoints/preset-url-import.js';

function makeMockAgentsFactory({ blockedHosts = new Set() } = {}) {
    return jest.fn(() => {
        const makeAgent = () => ({ blockedHosts });
        return {
            httpAgent: makeAgent(),
            httpsAgent: makeAgent(),
            destroy: jest.fn(),
        };
    });
}

describe('preset-url-import backend security & normalization', () => {
    test('normalizes GitHub blob URLs to raw.githubusercontent.com and rejects unsafe URLs', () => {
        const raw = normalizeRemotePresetUrl('https://github.com/alice/my-presets/blob/main/dir/Tool%20Clean.json');
        expect(raw.toString()).toBe('https://raw.githubusercontent.com/alice/my-presets/main/dir/Tool%20Clean.json');

        expect(() => normalizeRemotePresetUrl('')).toThrow('Preset URL cannot be empty.');
        expect(() => normalizeRemotePresetUrl('ftp://example.com/a.json')).toThrow('Invalid preset URL');
        expect(() => normalizeRemotePresetUrl('file:///etc/passwd')).toThrow('Invalid preset URL');
        expect(() => normalizeRemotePresetUrl('https://user:pass@example.com/a.json')).toThrow('embedded credentials');
    });

    test('derives sanitized preset name from Content-Disposition or URL pathname', () => {
        expect(derivePresetNameFromUrl(
            new URL('https://example.com/presets/Director%20Pro.json'),
            '',
            {},
        )).toBe('Director Pro');

        expect(derivePresetNameFromUrl(
            new URL('https://example.com/download?id=9'),
            'attachment; filename="Custom_Tool.json"',
            {},
        )).toBe('Custom_Tool');
    });

    test('fetches valid JSON preset, follows safe redirect, and blocks SSRF/private redirects, oversized bodies, and prototype pollution', async () => {
        const agentsFactory = makeMockAgentsFactory();

        // 1. 合法 302 跳转到公网 JSON
        const fetchRedirectOk = jest.fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 302,
                headers: new Map([['location', 'https://cdn.example.com/files/Clean%20Aux.json']]),
                body: { destroy: jest.fn() },
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Map([['content-type', 'application/json']]),
                text: async () => JSON.stringify({ temperature: 0.5, prompts: [] }),
            });

        const res = await fetchPresetFromRemoteUrl('https://example.com/latest', {
            fetchImpl: fetchRedirectOk,
            agentsFactory,
        });
        expect(res.suggestedName).toBe('Clean Aux');
        expect(res.resolvedUrl).toBe('https://cdn.example.com/files/Clean%20Aux.json');
        expect(res.preset).toEqual({ temperature: 0.5, prompts: [] });
        expect(agentsFactory).toHaveBeenCalledWith(expect.objectContaining({
            enableAccounts: true,
            allowPrivateAddressesForUsers: false,
        }));

        // 2. 私网/SSRF 拦截映射为 400
        const privateErr = Object.assign(new Error('Outbound sync connection is not permitted'), { code: 'SYNC_PRIVATE_ADDRESS' });
        const fetchBlocked = jest.fn(async () => { throw privateErr; });
        await expect(fetchPresetFromRemoteUrl('http://127.0.0.1:9000/secret.json', {
            fetchImpl: fetchBlocked,
            agentsFactory,
        })).rejects.toMatchObject({ status: 400, code: 'private_address_blocked' });

        // 3. 公网 302 跳转内网同样在第二跳被拦截
        const fetchRedirectToPrivate = jest.fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 302,
                headers: new Map([['location', 'http://169.254.169.254/latest/meta-data/']]),
                body: { destroy: jest.fn() },
            })
            .mockRejectedValueOnce(privateErr);
        await expect(fetchPresetFromRemoteUrl('https://evil.example.com/bounce', {
            fetchImpl: fetchRedirectToPrivate,
            agentsFactory,
        })).rejects.toMatchObject({ status: 400, code: 'private_address_blocked' });

        // 4. 流式体积超限立即截断并报错 413
        const destroySpy = jest.fn();
        async function* bigStream() {
            yield Buffer.alloc(64);
            yield Buffer.alloc(64);
        }
        const streamBody = bigStream();
        streamBody.destroy = destroySpy;
        const fetchTooBig = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Map(),
            body: streamBody,
        }));
        await expect(fetchPresetFromRemoteUrl('https://example.com/huge.json', {
            fetchImpl: fetchTooBig,
            agentsFactory,
            maxBytes: 100,
        })).rejects.toMatchObject({ status: 413, code: 'too_large' });
        expect(destroySpy).toHaveBeenCalled();

        // 5. 拒绝原型污染与非 JSON 响应
        const fetchProto = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Map(),
            text: async () => '{"__proto__":{"polluted":true}}',
        }));
        await expect(fetchPresetFromRemoteUrl('https://example.com/proto.json', {
            fetchImpl: fetchProto,
            agentsFactory,
        })).rejects.toMatchObject({ status: 422, code: 'invalid_object' });
    });
});
