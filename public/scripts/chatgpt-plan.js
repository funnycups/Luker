// SPDX-License-Identifier: AGPL-3.0-or-later
// Profiles carry only an access mode and model. Credentials and the PKCE
// exchange stay in the embedded server. Local preferences hold live edits.

const USAGE_URL = 'https://chatgpt.com/settings/usage';
const memory = new Map();

function read(key) {
    if (memory.has(key)) return memory.get(key);
    try {
        return localStorage.getItem(key);
    } catch {
        return memory.get(key);
    }
}

function write(key, value) {
    try {
        localStorage.setItem(key, value);
        memory.delete(key);
    } catch {
        // A private browser may only allow this choice for the current page.
        memory.set(key, value);
    }
}

export function chatGPTPreferenceKey(handle, profileId) {
    const { protocol, hostname } = globalThis.window?.location ?? {};
    if (!['http:', 'https:'].includes(protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) {
        return '';
    }
    return 'luker.chatgpt.plan.' + JSON.stringify([handle, profileId || '']);
}

export function getChatGPTPlan(key) {
    if (!key || read(key) !== 'enabled') return null;
    return { model: read(key + '.model') || '' };
}

export function saveChatGPTModel(key, model) {
    if (key && model) write(key + '.model', model);
}

/**
 * A saved connection must not inherit unsaved changes from the main form.
 * Profiles created before the access field existed retain their device choice.
 */
export function readProfilePlan(key, profile) {
    if (profile?.api !== 'openai_responses') return null;
    if (!Object.hasOwn(profile, 'responses-auth')) return getChatGPTPlan(key);
    if (profile['responses-auth'] !== 'chatgpt') return null;
    // Off loopback the server rejects plan requests. Never downgrade a saved
    // subscription to a separately billed API-key connection.
    return { model: String(profile.model || (key && read(key + '.model')) || '').trim() };
}

/** Restore before /api can request models, including when the source is unchanged. */
export function restoreProfilePlan(key, profile) {
    const plan = readProfilePlan(key, profile);
    if (key && profile?.api === 'openai_responses' && Object.hasOwn(profile, 'responses-auth')) {
        write(key, plan ? 'enabled' : 'disabled');
        if (plan) saveChatGPTModel(key, plan.model);
    }
    return plan;
}

export const manualResponsesFields = new Set([
    'strict-secret-id', 'custom-connection', 'api-url', 'base-url', 'proxy', 'proxy-url', 'proxy-password', 'network-proxy', 'secret-id',
    'custom-models', 'additional-parameters', 'custom-include-body', 'custom-exclude-body', 'custom-include-headers',
]);

export function setProfileResponsesAuth(profile, auth) {
    if (profile.mode !== 'cc' || profile.api !== 'openai_responses') {
        delete profile['responses-auth'];
        return;
    }
    profile['responses-auth'] = auth === 'chatgpt' ? 'chatgpt' : 'api_key';
    if (auth === 'chatgpt') {
        for (const field of manualResponsesFields) delete profile[field];
    }
}

/** Do not send the manual API configuration to the server in subscription mode. */
export function applyChatGPTPlan(body) {
    body.responses_auth = 'chatgpt';
    for (const field of [
        'strict_secret_id', 'custom_connection', 'custom_provider_state', 'custom_auth',
        'responses_url', 'base_url', 'custom_url', 'reverse_proxy', 'proxy_password', 'network_proxy',
        'additional_parameters', 'custom_include_body', 'custom_include_headers', 'custom_exclude_body', 'secret_id', 'api_key',
        'vertexai_region', 'zai_endpoint', 'siliconflow_endpoint', 'minimax_endpoint', 'pollinations_endpoint',
    ]) {
        delete body[field];
    }
    return body;
}

export function validateChatGPTAuthorizationUrl(value) {
    const url = new URL(value);
    const callback = new URL(url.searchParams.get('redirect_uri'));
    if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/api/accounts/authorize'
        || url.username || url.password || url.hash || url.searchParams.getAll('redirect_uri').length !== 1
        || callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || !callback.port
        || callback.pathname !== '/auth/callback' || callback.username || callback.password || callback.search || callback.hash) {
        throw new Error('Invalid ChatGPT authorization destination');
    }
    return url.href;
}

/**
 * A local connection profile can opt in even if its API key form is populated.
 * Importing a preset never enables use of the account. Login is always explicit.
 */
export function initChatGPTPlan({ currentKey, currentPlan, getHeaders, translate, reset, reconnect, welcome }) {
    const element = id => document.getElementById(id);
    const mode = element('responses_auth_mode');
    if (!mode) return null;
    const status = element('responses_chatgpt_status');
    const login = element('responses_chatgpt_login');
    const accounts = element('responses_chatgpt_account');
    const logout = element('responses_chatgpt_logout');
    const other = element('responses_chatgpt_other');
    const models = element('model_responses_select');
    let activeKey = '';
    let enabled = false;
    let remote = false;
    let pending = false;
    let timer;
    let revision = 0;
    let busy = false;
    let deadline = 0;

    const valid = version => version === revision && enabled && activeKey === currentKey();
    function message(text) {
        status.textContent = text;
    }

    function render({ connected = false, sharing = false, pending: waiting = false, maskedEmail, error, accounts: saved = [], selected } = {}) {
        pending = waiting;
        const ready = connected && sharing && !waiting;
        login.hidden = ready || waiting;
        accounts.hidden = connected || waiting || saved.length < 2;
        accounts.replaceChildren();
        if (!accounts.hidden) {
            for (const entry of saved) accounts.add(new Option(entry.label, entry.id, false, entry.id === selected));
        }
        other.hidden = connected || waiting || saved.length === 0;
        logout.hidden = !connected && !waiting;
        logout.textContent = waiting ? translate('Cancel sign-in') : translate('Sign out');
        models.disabled = !ready;
        const account = maskedEmail ? ' · ' + maskedEmail : '';
        if (error) message(error);
        else if (waiting) message(translate('Return to Luker after authorization, even if the local callback page keeps loading.'));
        else if (ready) message(translate('Using your ChatGPT plan') + account);
        else if (connected) message(translate('Sign in again and allow use of your ChatGPT plan.') + account);
        else message(translate('Sign in to use your ChatGPT plan on this device.'));
    }

    async function request(action, payload = {}) {
        const response = await fetch('/api/luker-chatgpt/' + action, {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify(payload),
            cache: 'no-store',
            mode: 'same-origin',
            redirect: 'error',
            // downstream-limit(transport): expire a stuck loopback control request after the server's 20s upstream timeout plus 10s resume margin; otherwise the single-flight poll stays busy.
            signal: AbortSignal.timeout(30000),
        });
        const data = await response.json();
        if (!response.ok) return { error: data?.error || translate('Could not connect to ChatGPT. Try again.') };
        return data;
    }

    // HarmonyOS may suspend JavaScript timers while the system browser is open.
    // Keep only one poll active and check immediately when the WebView resumes.
    function schedulePoll() {
        clearTimeout(timer);
        if (Date.now() >= deadline) {
            render({ error: translate('Sign-in expired. Try again.') });
            return;
        }
        timer = setTimeout(() => check(true), 1800);
    }

    async function check(resuming = false) {
        const version = revision;
        if (!valid(version) || busy) return false;
        clearTimeout(timer);
        busy = true;
        let ready = false;
        try {
            const result = await request('status');
            if (!valid(version)) return false;
            render(result);
            if (pending) {
                if (!deadline) deadline = Date.now() + 15 * 60 * 1000;
                schedulePoll();
            } else if (result.connected && result.sharing) {
                ready = true;
                const notice = activeKey + '.notice';
                if (resuming && !read(notice)) {
                    write(notice, 'shown');
                    welcome();
                }
            }
        } catch {
            if (!valid(version)) return false;
            message(translate('Could not connect to ChatGPT. Try again.'));
            if (pending) schedulePoll();
        } finally {
            if (valid(version)) busy = false;
        }
        if (ready && resuming) reconnect();
        return ready;
    }

    async function signIn(newAccount) {
        if (!enabled || busy || pending) return;
        const version = ++revision;
        busy = true;
        login.disabled = other.disabled = true;
        let popup;
        try {
            const native = typeof window.LukerHarmony?.openExternalUrl === 'function';
            if (!native) {
                popup = window.open('about:blank', '_blank');
                if (!popup) {
                    message(translate('Allow pop-ups and try signing in again.'));
                    return;
                }
                popup.opener = null;
            }
            const accountId = !newAccount && !accounts.hidden ? accounts.value : undefined;
            const result = await request('login', { newAccount, accountId });
            if (!valid(version) || result.error) {
                popup?.close();
                if (valid(version)) message(result.error);
                return;
            }
            const url = validateChatGPTAuthorizationUrl(result.url);
            if (native) window.LukerHarmony.openExternalUrl(url);
            else popup.location.replace(url);
            deadline = Date.now() + 15 * 60 * 1000;
            render({ pending: true });
            schedulePoll();
        } catch {
            popup?.close();
            if (valid(version)) message(translate('Could not open ChatGPT sign-in. Try again.'));
        } finally {
            if (valid(version)) {
                busy = false;
                login.disabled = other.disabled = false;
            }
        }
    }

    async function signOut() {
        if (!enabled || logout.disabled) return;
        const version = ++revision;
        clearTimeout(timer);
        busy = logout.disabled = true;
        try {
            const result = await request('logout');
            if (!valid(version)) return;
            if (result.connected !== false) return message(result.error || translate('Could not sign out. Try again.'));
            reset();
            render(result);
        } catch {
            if (valid(version)) message(translate('Could not sign out. Try again.'));
        } finally {
            if (valid(version)) busy = logout.disabled = false;
        }
    }

    function sync() {
        const key = currentKey();
        const usePlan = Boolean(currentPlan());
        if (key === activeKey && (enabled || remote) === usePlan) return false;
        ++revision;
        clearTimeout(timer);
        activeKey = key;
        remote = usePlan && !key;
        enabled = usePlan && !remote;
        pending = busy = login.disabled = logout.disabled = other.disabled = false;
        deadline = 0;
        mode.value = usePlan ? 'chatgpt' : 'api_key';
        element('responses_auth_choice').hidden = !key;
        element('responses_manual').hidden = usePlan;
        element('responses_chatgpt').hidden = !usePlan;
        if (remote) {
            login.hidden = accounts.hidden = logout.hidden = other.hidden = true;
            models.disabled = true;
            message(translate('Open Luker locally to manage this ChatGPT plan connection.'));
        } else if (enabled) {
            render();
        } else {
            models.disabled = false;
        }
        return true;
    }

    mode.addEventListener('change', () => {
        if (!activeKey || activeKey !== currentKey()) return;
        write(activeKey, mode.value === 'chatgpt' ? 'enabled' : 'disabled');
        sync();
        reset();
        reconnect();
    });
    login.addEventListener('click', () => signIn(false));
    other.addEventListener('click', () => signIn(true));
    logout.addEventListener('click', signOut);
    element('responses_chatgpt_usage').addEventListener('click', event => {
        if (typeof window.LukerHarmony?.openExternalUrl === 'function') {
            event.preventDefault();
            event.stopPropagation();
            window.LukerHarmony.openExternalUrl(USAGE_URL);
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && pending) void check(true);
    });
    return { sync, check, message };
}
