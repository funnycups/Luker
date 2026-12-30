// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';

import {
    applyChatGPTPlanRequestIsolation,
    isLocalChatGPTPlanOrigin,
    reconcileResponsesAuthSettings,
    resolveExternalAuthTransport,
    setProfileResponsesAuth,
    validateChatGPTAuthorizationUrl,
} from '../../public/scripts/lib/chatgpt-plan.js';
import { createChatGPTPlanClient } from '../../public/scripts/lib/chatgpt-plan-client.js';
import { createCompletionServices } from '../../public/scripts/custom-request-core.js';

describe('ChatGPT plan pure domain helpers', () => {
    test('isLocalChatGPTPlanOrigin only accepts HTTP(S) loopback origins', () => {
        expect(isLocalChatGPTPlanOrigin({ protocol: 'http:', hostname: '127.0.0.1' })).toBe(true);
        expect(isLocalChatGPTPlanOrigin({ protocol: 'http:', hostname: 'localhost' })).toBe(true);
        expect(isLocalChatGPTPlanOrigin({ protocol: 'https:', hostname: '[::1]' })).toBe(true);
        expect(isLocalChatGPTPlanOrigin({ protocol: 'http:', hostname: '192.168.1.5' })).toBe(false);
        expect(isLocalChatGPTPlanOrigin({ protocol: 'file:', hostname: 'localhost' })).toBe(false);
        expect(isLocalChatGPTPlanOrigin(null)).toBe(false);
    });

    test('validateChatGPTAuthorizationUrl enforces OpenAI authorize origin and single loopback callback', () => {
        const url = new URL('https://auth.openai.com/api/accounts/authorize');
        url.searchParams.set('redirect_uri', 'http://127.0.0.1:43210/auth/callback');
        expect(validateChatGPTAuthorizationUrl(url.href)).toBe(url.href);

        expect(() => validateChatGPTAuthorizationUrl(url.href.replace('auth.openai.com', 'evil.invalid'))).toThrow();
        expect(() => validateChatGPTAuthorizationUrl(url.href.replace('/api/accounts/authorize', '/other'))).toThrow();

        const dup = new URL(url.href);
        dup.searchParams.append('redirect_uri', 'https://evil.invalid/auth/callback');
        expect(() => validateChatGPTAuthorizationUrl(dup.href)).toThrow();

        const badCb = new URL(url.href);
        badCb.searchParams.set('redirect_uri', 'http://localhost:43210/auth/callback');
        expect(() => validateChatGPTAuthorizationUrl(badCb.href)).toThrow();
    });

    test('resolveExternalAuthTransport routes iOS, HarmonyOS, Desktop Electron, and Web/Android appropriately', () => {
        expect(resolveExternalAuthTransport({ LukerIOS: { openExternalUrl: () => {} } })).toBe('ios_bridge');
        expect(resolveExternalAuthTransport({ LukerHarmony: { openExternalUrl: () => {} } })).toBe('harmony_bridge');
        expect(resolveExternalAuthTransport({ LukerDesktop: { platform: 'darwin' } })).toBe('desktop_window_open');
        expect(resolveExternalAuthTransport({ LukerAndroid: {} })).toBe('preopen_popup');
        expect(resolveExternalAuthTransport({})).toBe('preopen_popup');
    });

    test('setProfileResponsesAuth isolates plan profiles from manual connection fields and clears non-Responses profiles', () => {
        const profile = {
            mode: 'cc',
            api: 'openai_responses',
            model: 'gpt-plan',
            'secret-id': 'sec-1',
            'api-url': 'https://relay.invalid/v1',
            'network-proxy': 'http://127.0.0.1:1080',
            'custom-include-headers': 'Authorization: manual',
        };
        setProfileResponsesAuth(profile, 'chatgpt');
        expect(profile['responses-auth']).toBe('chatgpt');
        expect(profile).not.toHaveProperty('secret-id');
        expect(profile).not.toHaveProperty('api-url');
        expect(profile).not.toHaveProperty('network-proxy');
        expect(profile).not.toHaveProperty('custom-include-headers');

        profile.api = 'claude';
        setProfileResponsesAuth(profile, 'chatgpt');
        expect(profile).not.toHaveProperty('responses-auth');
    });

    test('reconcileResponsesAuthSettings prevents silent fallback to API key on partial overrides and blocks foreground plan leakage', () => {
        // Plan apiPresetName + unrelated partial apiSettingsOverride preserves chatgpt plan (no silent API-key billing).
        const s1 = { chat_completion_source: 'openai_responses', responses_auth: 'chatgpt' };
        expect(reconcileResponsesAuthSettings(s1, {
            hasApiPresetName: true,
            resolvedProfileAuth: 'chatgpt',
            apiSettingsOverride: { openai_responses_model: 'gpt-override' },
        })).toBe('chatgpt');
        expect(s1.responses_auth).toBe('chatgpt');

        // Explicit connection override (e.g. responses_url / secret_id) without chatgpt auth never inherits foreground plan.
        const s2 = { chat_completion_source: 'openai_responses', responses_auth: 'chatgpt' };
        expect(reconcileResponsesAuthSettings(s2, {
            hasApiPresetName: false,
            apiSettingsOverride: { responses_url: 'https://relay.invalid/v1' },
        })).toBe('api_key');
        expect(s2.responses_auth).toBe('api_key');

        // Explicit responses_auth in apiSettingsOverride wins over apiPresetName.
        const s3 = { chat_completion_source: 'openai_responses', responses_auth: 'chatgpt' };
        expect(reconcileResponsesAuthSettings(s3, {
            hasApiPresetName: true,
            resolvedProfileAuth: 'chatgpt',
            apiSettingsOverride: { responses_auth: 'api_key' },
        })).toBe('api_key');

        // Switching to another source always resets responses_auth to api_key.
        const s4 = { chat_completion_source: 'openai', responses_auth: 'chatgpt' };
        expect(reconcileResponsesAuthSettings(s4, {})).toBe('api_key');
        expect(s4.responses_auth).toBe('api_key');
    });

    test('ChatCompletionService isolates ChatGPT plan payloads even after preset override merges', async () => {
        const { ChatCompletionService } = createCompletionServices({
            getOpenAISettings: () => ({ chat_completion_source: 'openai_responses', responses_auth: 'chatgpt' }),
            getOpenAISettingsToUpdate: () => ({}),
            createGenerationParameters: async () => ({
                generate_data: {
                    custom_include_headers: 'Authorization: manual',
                    responses_url: 'https://relay.invalid/v1',
                },
            }),
        });

        const payload = ChatCompletionService.createRequestData({
            chat_completion_source: 'openai_responses',
            responses_auth: 'chatgpt',
            model: 'gpt-plan',
            secret_id: 'manual-secret',
            responses_url: 'https://relay.invalid/v1',
            network_proxy: 'http://127.0.0.1:8080',
            custom_include_headers: 'Authorization: manual',
        });
        expect(payload).toMatchObject({ chat_completion_source: 'openai_responses', responses_auth: 'chatgpt', model: 'gpt-plan' });
        for (const forbidden of ['secret_id', 'responses_url', 'network_proxy', 'custom_include_headers']) {
            expect(payload).not.toHaveProperty(forbidden);
        }

        const merged = await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'openai_responses',
            responses_auth: 'chatgpt',
            model: 'gpt-plan',
            strict_secret_id: true,
            custom_include_headers: 'Authorization: manual',
            additional_parameters: { include_headers: 'X-Api-Key: manual' },
        });
        expect(merged).toMatchObject({ responses_auth: 'chatgpt', model: 'gpt-plan' });
        for (const forbidden of ['additional_parameters', 'custom_include_headers', 'strict_secret_id', 'responses_url']) {
            expect(merged).not.toHaveProperty(forbidden);
        }

        const isolated = applyChatGPTPlanRequestIsolation({
            model: 'gpt-plan',
            api_key: 'sk-manual',
            reverse_proxy: 'https://proxy.invalid',
        });
        expect(isolated).toEqual({ model: 'gpt-plan', responses_auth: 'chatgpt' });
    });

    test('createChatGPTPlanClient manages sign-in, manual paste completion, account switch, sign-out, and cleanup', async () => {
        const scheduled = new Map();
        let nextTimerId = 1;
        let now = 1000;
        const listeners = new Map();
        const doc = {
            hidden: false,
            addEventListener: (type, fn) => listeners.set(type, fn),
            removeEventListener: (type, fn) => {
                if (listeners.get(type) === fn) listeners.delete(type);
            },
        };
        const popup = { opener: 'self', replacedUrl: '', closed: false, location: { replace(u) { popup.replacedUrl = u; } }, close() { popup.closed = true; } };
        const win = {
            location: { protocol: 'https:', hostname: 'luker.example.com' },
            open: () => popup,
        };

        const calls = [];
        let nextResponses = [];
        const fetchImpl = async (url, init) => {
            calls.push({ url, body: JSON.parse(init.body) });
            const next = nextResponses.shift();
            return {
                ok: next.ok !== false,
                json: async () => next.body,
            };
        };

        const events = { connected: 0, switched: 0, signedOut: 0 };
        const client = createChatGPTPlanClient({
            getHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
            onConnected: () => { events.connected += 1; },
            onSwitched: () => { events.switched += 1; },
            onSignedOut: () => { events.signedOut += 1; },
            fetchImpl,
            windowObj: win,
            documentObj: doc,
            setTimeoutImpl: (fn) => {
                const id = nextTimerId++;
                scheduled.set(id, fn);
                return id;
            },
            clearTimeoutImpl: (id) => {
                scheduled.delete(id);
            },
            nowImpl: () => now,
        });

        expect(client.setEnabled(true)).toBe(true);
        expect(client.setEnabled(true)).toBe(false);

        const authUrl = 'https://auth.openai.com/api/accounts/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2Fauth%2Fcallback&state=abc';
        nextResponses.push({ body: { url: authUrl } });
        expect(await client.signIn({ newAccount: false })).toBe(true);
        expect(popup.opener).toBeNull();
        expect(popup.replacedUrl).toBe(authUrl);
        expect(client.getState().pending).toBe(true);
        expect(scheduled.size).toBe(1);

        // Invalid pasted link surfaces server error while keeping pending active.
        nextResponses.push({ ok: false, body: { error: 'That link is invalid or expired. Try signing in again.' } });
        expect(await client.completeManualSignIn('http://127.0.0.1:45678/auth/callback?code=bad&state=wrong')).toBe(false);
        expect(client.getState().pending).toBe(true);
        expect(client.getState().message).toBe('That link is invalid or expired. Try signing in again.');
        expect(scheduled.size).toBe(1);

        // Valid pasted link completes sign-in and triggers onConnected.
        nextResponses.push({
            body: {
                connected: true,
                sharing: true,
                pending: false,
                maskedEmail: 'a***@example.invalid',
                selected: 'acct-1',
                accounts: [
                    { id: 'acct-1', label: 'a***@example.invalid' },
                    { id: 'acct-2', label: 'b***@example.invalid' },
                ],
            },
        });
        expect(await client.completeManualSignIn('http://127.0.0.1:45678/auth/callback?code=ok&state=abc')).toBe(true);
        expect(client.getState()).toMatchObject({
            connected: true,
            sharing: true,
            ready: true,
            pending: false,
            selected: 'acct-1',
        });
        expect(events.connected).toBe(1);

        // Account switch updates selected account and notifies consumer.
        nextResponses.push({
            body: {
                connected: true,
                sharing: true,
                pending: false,
                maskedEmail: 'b***@example.invalid',
                selected: 'acct-2',
                accounts: [
                    { id: 'acct-1', label: 'a***@example.invalid' },
                    { id: 'acct-2', label: 'b***@example.invalid' },
                ],
            },
        });
        expect(await client.switchAccount('acct-2')).toBe(true);
        expect(client.getState().selected).toBe('acct-2');
        expect(events.switched).toBe(1);

        // Sign out clears state and notifies consumer.
        nextResponses.push({ body: { connected: false, sharing: false, pending: false, accounts: [], selected: '' } });
        expect(await client.signOut()).toBe(true);
        expect(client.getState().connected).toBe(false);
        expect(events.signedOut).toBe(1);

        client.dispose();
        expect(listeners.size).toBe(0);
        expect(scheduled.size).toBe(0);
        expect(calls.map(c => c.url)).toEqual([
            '/api/luker-chatgpt/login',
            '/api/luker-chatgpt/complete',
            '/api/luker-chatgpt/complete',
            '/api/luker-chatgpt/switch',
            '/api/luker-chatgpt/logout',
        ]);
    });
});
