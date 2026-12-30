// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared DOM-free client controller for Sign in with ChatGPT.
// Consumed by both the main OpenAI Responses panel and the Workbench API form.

import {
    CHATGPT_USAGE_URL,
    isLocalChatGPTPlanOrigin,
    resolveExternalAuthTransport,
    validateChatGPTAuthorizationUrl,
} from './chatgpt-plan.js';

export const CHATGPT_POLL_INTERVAL_MS = 1800;
export const CHATGPT_PENDING_DEADLINE_MS = 15 * 60 * 1000;

/**
 * Open an external URL using the transport appropriate for the current Luker shell.
 *
 * @param {string} url
 * @param {any} [win]
 * @returns {boolean}
 */
export function openChatGPTExternalUrl(url, win = globalThis.window) {
    const transport = resolveExternalAuthTransport(win);
    if (transport === 'ios_bridge') {
        const pending = win.LukerIOS.openExternalUrl(url);
        if (pending && typeof pending.catch === 'function') {
            pending.catch(err => console.error('[chatgpt-plan] LukerIOS.openExternalUrl failed:', err));
        }
        return true;
    }
    if (transport === 'harmony_bridge') {
        win.LukerHarmony.openExternalUrl(url);
        return true;
    }
    if (typeof win?.open === 'function') {
        return Boolean(win.open(url, '_blank', 'noopener,noreferrer'));
    }
    return false;
}

/**
 * Create a stateful Sign in with ChatGPT control-plane client.
 *
 * @param {{
 *   getHeaders: () => Record<string, string>,
 *   translate?: (key: string) => string,
 *   onStateChange?: (state: ReturnType<ReturnType<typeof createChatGPTPlanClient>['getState']>) => void,
 *   onConnected?: (info: { resuming: boolean, state: ReturnType<ReturnType<typeof createChatGPTPlanClient>['getState']> }) => void,
 *   onSwitched?: (info: { state: ReturnType<ReturnType<typeof createChatGPTPlanClient>['getState']> }) => void,
 *   onSignedOut?: (info: { state: ReturnType<ReturnType<typeof createChatGPTPlanClient>['getState']> }) => void,
 *   fetchImpl?: typeof fetch,
 *   windowObj?: any,
 *   documentObj?: any,
 *   setTimeoutImpl?: typeof setTimeout,
 *   clearTimeoutImpl?: typeof clearTimeout,
 *   nowImpl?: () => number,
 * }} deps
 */
export function createChatGPTPlanClient({
    getHeaders,
    translate = key => key,
    onStateChange,
    onConnected,
    onSwitched,
    onSignedOut,
    fetchImpl = (...args) => globalThis.fetch(...args),
    windowObj = globalThis.window,
    documentObj = globalThis.document,
    setTimeoutImpl = (...args) => setTimeout(...args),
    clearTimeoutImpl = (...args) => clearTimeout(...args),
    nowImpl = () => Date.now(),
} = {}) {
    let revision = 0;
    let deadline = 0;
    let pollTimer = null;
    let signingOut = false;
    let disposed = false;

    const state = {
        enabled: false,
        connected: false,
        sharing: false,
        ready: false,
        pending: false,
        busy: false,
        signingOut: false,
        maskedEmail: '',
        error: '',
        message: '',
        accounts: [],
        selected: '',
    };

    const isStillCurrent = version => !disposed && version === revision && state.enabled;

    function getState() {
        return {
            ...state,
            accounts: state.accounts.map(entry => ({ ...entry })),
        };
    }

    function emit() {
        if (!disposed) {
            onStateChange?.(getState());
        }
    }

    function clearPoll() {
        if (pollTimer !== null) {
            clearTimeoutImpl(pollTimer);
            pollTimer = null;
        }
    }

    function pendingGuidance() {
        return isLocalChatGPTPlanOrigin(windowObj?.location)
            ? translate('Finish signing in in your browser. If the page does not return automatically, paste the redirected address below.')
            : translate('Finish signing in in your browser. It will land on a page that cannot open—just copy that address from the address bar and paste it below.');
    }

    function computeStatusMessage({ connected, sharing, pending, maskedEmail, error }) {
        const accountSuffix = maskedEmail ? ` · ${maskedEmail}` : '';
        if (error) return error;
        if (pending) return pendingGuidance();
        if (connected && sharing) return translate('Using your ChatGPT plan') + accountSuffix;
        if (connected) return translate('Sign in again and allow use of your ChatGPT plan.') + accountSuffix;
        return translate('Sign in to use your ChatGPT subscription.');
    }

    function applyStatus({
        connected = false,
        sharing = false,
        pending = false,
        maskedEmail = '',
        error = '',
        accounts = [],
        selected = '',
    } = {}) {
        state.connected = Boolean(connected);
        state.sharing = Boolean(sharing);
        state.pending = Boolean(pending);
        state.ready = Boolean(state.connected && state.sharing && !state.pending);
        state.maskedEmail = String(maskedEmail || '');
        state.error = String(error || '');
        state.accounts = Array.isArray(accounts)
            ? accounts.map(entry => ({ id: String(entry?.id || ''), label: String(entry?.label || '') })).filter(entry => entry.id)
            : [];
        state.selected = String(selected || '');
        state.message = computeStatusMessage(state);
        emit();
    }

    function setMessage(text) {
        state.message = String(text || '');
        emit();
    }

    async function postControl(action, payload = {}) {
        const init = {
            method: 'POST',
            headers: typeof getHeaders === 'function' ? getHeaders() : { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            cache: 'no-store',
            mode: 'same-origin',
            redirect: 'error',
        };
        if (typeof AbortSignal?.timeout === 'function') {
            // downstream-limit(transport): expire a stalled control call after the server's 20s upstream timeout plus 10s mobile resume margin so single-flight polling does not stay wedged.
            init.signal = AbortSignal.timeout(30_000);
        }
        const response = await fetchImpl(`/api/luker-chatgpt/${action}`, init);
        const data = await response.json();
        if (!response.ok) {
            return { error: data?.error || translate('Could not connect to ChatGPT. Try again.') };
        }
        return data;
    }

    function schedulePoll() {
        clearPoll();
        if (disposed || !state.enabled) return;
        if (nowImpl() >= deadline) {
            applyStatus({ error: translate('Sign-in expired. Try again.') });
            return;
        }
        pollTimer = setTimeoutImpl(() => {
            pollTimer = null;
            void check(true);
        }, CHATGPT_POLL_INTERVAL_MS);
    }

    async function check(resuming = false) {
        const version = revision;
        if (!isStillCurrent(version) || state.busy) return false;
        clearPoll();
        state.busy = true;
        emit();
        let ready = false;
        try {
            const result = await postControl('status');
            if (!isStillCurrent(version)) return false;
            applyStatus(result);
            if (state.pending) {
                if (!deadline) deadline = nowImpl() + CHATGPT_PENDING_DEADLINE_MS;
                schedulePoll();
            } else if (state.ready) {
                ready = true;
            }
        } catch {
            if (!isStillCurrent(version)) return false;
            setMessage(translate('Could not connect to ChatGPT. Try again.'));
            if (state.pending) schedulePoll();
        } finally {
            if (isStillCurrent(version)) {
                state.busy = false;
                emit();
            }
        }
        if (ready && resuming && isStillCurrent(version)) {
            onConnected?.({ resuming: true, state: getState() });
        }
        return ready;
    }

    async function signIn({ newAccount = false, accountId } = {}) {
        if (!state.enabled || state.busy || state.pending || disposed) return false;
        const version = ++revision;
        state.busy = true;
        emit();

        const transport = resolveExternalAuthTransport(windowObj);
        let popup = null;
        try {
            if (transport === 'preopen_popup') {
                popup = windowObj?.open?.('about:blank', '_blank') ?? null;
                if (!popup) {
                    setMessage(translate('Allow pop-ups and try signing in again.'));
                    return false;
                }
                popup.opener = null;
            }

            const result = await postControl('login', {
                newAccount: Boolean(newAccount),
                accountId: !newAccount && accountId ? accountId : undefined,
            });
            if (!isStillCurrent(version) || result.error) {
                popup?.close?.();
                if (isStillCurrent(version)) {
                    setMessage(result.error || translate('Could not open ChatGPT sign-in. Try again.'));
                }
                return false;
            }

            const safeUrl = validateChatGPTAuthorizationUrl(result.url);
            if (transport === 'preopen_popup') {
                popup.location.replace(safeUrl);
            } else {
                const opened = openChatGPTExternalUrl(safeUrl, windowObj);
                if (!opened) {
                    setMessage(translate('Allow pop-ups and try signing in again.'));
                    return false;
                }
            }

            deadline = nowImpl() + CHATGPT_PENDING_DEADLINE_MS;
            applyStatus({ pending: true });
            schedulePoll();
            return true;
        } catch {
            popup?.close?.();
            if (isStillCurrent(version)) {
                setMessage(translate('Could not open ChatGPT sign-in. Try again.'));
            }
            return false;
        } finally {
            if (isStillCurrent(version)) {
                state.busy = false;
                emit();
            }
        }
    }

    async function completeManualSignIn(rawCallbackUrl) {
        if (!state.enabled || !state.pending || state.busy || disposed) return false;
        const callbackUrl = String(rawCallbackUrl || '').trim();
        if (!callbackUrl) {
            setMessage(translate('Paste the full redirected URL from your browser first.'));
            return false;
        }

        const version = ++revision;
        clearPoll();
        state.busy = true;
        emit();
        let ready = false;
        try {
            const result = await postControl('complete', { callbackUrl });
            if (!isStillCurrent(version)) return false;
            if (result.error) {
                setMessage(result.error);
                schedulePoll();
                return false;
            }
            applyStatus(result);
            ready = state.ready;
        } catch {
            if (!isStillCurrent(version)) return false;
            setMessage(translate('Could not connect to ChatGPT. Try again.'));
            schedulePoll();
            return false;
        } finally {
            if (isStillCurrent(version)) {
                state.busy = false;
                emit();
            }
        }
        if (ready && isStillCurrent(version)) {
            onConnected?.({ resuming: false, state: getState() });
        }
        return ready;
    }

    async function switchAccount(accountId) {
        const nextId = String(accountId || '').trim();
        if (!state.enabled || state.busy || state.pending || !nextId || nextId === state.selected || disposed) {
            return false;
        }
        const version = ++revision;
        clearPoll();
        state.busy = true;
        emit();
        let switched = false;
        let ready = false;
        try {
            const result = await postControl('switch', { accountId: nextId });
            if (!isStillCurrent(version)) return false;
            applyStatus(result);
            switched = true;
            ready = state.ready;
        } catch {
            if (isStillCurrent(version)) {
                setMessage(translate('Could not connect to ChatGPT. Try again.'));
            }
            return false;
        } finally {
            if (isStillCurrent(version)) {
                state.busy = false;
                emit();
            }
        }
        if (switched && isStillCurrent(version)) {
            onSwitched?.({ state: getState() });
        }
        return ready;
    }

    async function signOut() {
        if (!state.enabled || signingOut || disposed) return false;
        const version = ++revision;
        clearPoll();
        signingOut = true;
        state.signingOut = true;
        state.busy = true;
        emit();
        let signedOut = false;
        try {
            const result = await postControl('logout');
            if (!isStillCurrent(version)) return false;
            if (result.connected !== false) {
                setMessage(result.error || translate('Could not sign out. Try again.'));
                return false;
            }
            applyStatus(result);
            signedOut = true;
        } catch {
            if (isStillCurrent(version)) {
                setMessage(translate('Could not sign out. Try again.'));
            }
            return false;
        } finally {
            signingOut = false;
            state.signingOut = false;
            if (isStillCurrent(version)) {
                state.busy = false;
                emit();
            }
        }
        if (signedOut && isStillCurrent(version)) {
            onSignedOut?.({ state: getState() });
        }
        return signedOut;
    }

    function setEnabled(nextEnabled) {
        const flag = Boolean(nextEnabled);
        if (disposed || flag === state.enabled) return false;
        ++revision;
        clearPoll();
        signingOut = false;
        state.enabled = flag;
        state.pending = false;
        state.busy = false;
        state.signingOut = false;
        deadline = 0;
        if (flag) {
            applyStatus();
        } else {
            state.connected = false;
            state.sharing = false;
            state.ready = false;
            state.maskedEmail = '';
            state.error = '';
            state.message = '';
            state.accounts = [];
            state.selected = '';
            emit();
        }
        return true;
    }

    function openUsage() {
        return openChatGPTExternalUrl(CHATGPT_USAGE_URL, windowObj);
    }

    function handleVisibilityChange() {
        if (!disposed && !documentObj?.hidden && state.enabled && state.pending) {
            void check(true);
        }
    }

    documentObj?.addEventListener?.('visibilitychange', handleVisibilityChange);

    function dispose() {
        if (disposed) return;
        disposed = true;
        ++revision;
        clearPoll();
        state.enabled = false;
        state.pending = false;
        state.busy = false;
        state.signingOut = false;
        documentObj?.removeEventListener?.('visibilitychange', handleVisibilityChange);
    }

    return {
        getState,
        setEnabled,
        setMessage,
        check,
        signIn,
        completeManualSignIn,
        switchAccount,
        signOut,
        openUsage,
        dispose,
    };
}
