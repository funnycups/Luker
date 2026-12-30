/** @jest-environment jsdom */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, jest, test } from '@jest/globals';
import { initChatGPTPlan, readProfilePlan, validateChatGPTAuthorizationUrl } from '../../public/scripts/chatgpt-plan.js';

test('an off-device plan cannot show API key fields, sign in or request account status', async () => {
    document.body.innerHTML = `
        <select id="responses_auth_mode"><option value="api_key"></option><option value="chatgpt"></option></select>
        <div id="responses_auth_choice"></div><div id="responses_manual"></div>
        <div id="responses_chatgpt"><div id="responses_chatgpt_status"></div>
        <button id="responses_chatgpt_login"></button><button id="responses_chatgpt_other"></button>
        <button id="responses_chatgpt_logout"></button><select id="responses_chatgpt_account"></select>
        <a id="responses_chatgpt_usage"></a></div><select id="model_responses_select"></select>`;
    const profile = { api: 'openai_responses', 'responses-auth': 'chatgpt', model: 'plan-model' };
    const getHeaders = jest.fn();
    const controls = initChatGPTPlan({
        currentKey: () => '',
        currentPlan: () => readProfilePlan('', profile),
        translate: text => text,
        getHeaders,
    });
    const element = id => document.getElementById(id);
    expect(controls.sync()).toBe(true);
    expect(element('responses_manual').hidden).toBe(true);
    expect(element('responses_chatgpt_status').textContent).toContain('locally');
    expect(element('responses_chatgpt_login').hidden).toBe(true);
    expect(element('model_responses_select').disabled).toBe(true);
    element('responses_chatgpt_login').click();
    await expect(controls.check()).resolves.toBe(false);
    expect(getHeaders).not.toHaveBeenCalled();
    profile['responses-auth'] = 'api_key';
    expect(controls.sync()).toBe(true);
    expect(element('responses_manual').hidden).toBe(false);
    expect(element('responses_chatgpt').hidden).toBe(true);
    expect(element('model_responses_select').disabled).toBe(false);
});

test('browser sign-in only accepts the expected provider and a single loopback callback', () => {
    const url = new URL('https://auth.openai.com/api/accounts/authorize');
    url.searchParams.set('redirect_uri', 'http://127.0.0.1:1234/auth/callback');
    expect(validateChatGPTAuthorizationUrl(url.href)).toBe(url.href);
    const other = 'https://example.invalid/auth/callback';
    expect(() => validateChatGPTAuthorizationUrl(url.href.replace('auth.openai.com', 'example.invalid'))).toThrow();
    url.searchParams.append('redirect_uri', other);
    expect(() => validateChatGPTAuthorizationUrl(url.href)).toThrow();
    url.searchParams.set('redirect_uri', other);
    expect(() => validateChatGPTAuthorizationUrl(url.href)).toThrow();
});
