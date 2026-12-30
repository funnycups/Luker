// SPDX-License-Identifier: AGPL-3.0-or-later
// Thin browser UI controller for Sign in with ChatGPT inside `#responses_form`.

import {
    RESPONSES_AUTH_MODES,
    normalizeResponsesAuthMode,
    resolveExternalAuthTransport,
} from './lib/chatgpt-plan.js';
import { createChatGPTPlanClient } from './lib/chatgpt-plan-client.js';

const WELCOME_NOTICE_KEY = 'luker.chatgpt.plan.welcome.shown';

function readWelcomeShown() {
    try {
        return localStorage.getItem(WELCOME_NOTICE_KEY) === '1';
    } catch {
        return false;
    }
}

function markWelcomeShown() {
    try {
        localStorage.setItem(WELCOME_NOTICE_KEY, '1');
    } catch {
        // Private browsing storage restrictions are non-fatal for the one-time notice.
    }
}

/**
 * Initialize the Sign in with ChatGPT controls inside `#responses_form` and the
 * one-click switcher inside `#openai_form`.
 *
 * @param {{
 *   getAuthMode: () => string,
 *   setAuthMode: (mode: 'api_key' | 'chatgpt') => void,
 *   isResponsesSource: () => boolean,
 *   getHeaders: () => Record<string, string>,
 *   translate: (key: string) => string,
 *   resetModels: () => void,
 *   reconnect: () => void,
 *   showWelcome: () => void,
 *   switchToChatGPTPlan?: () => void,
 *   onAuthModeChanged?: (mode: 'api_key' | 'chatgpt') => void,
 * }} deps
 */
export function initChatGPTPlanControls({
    getAuthMode,
    setAuthMode,
    isResponsesSource,
    getHeaders,
    translate,
    resetModels,
    reconnect,
    showWelcome,
    switchToChatGPTPlan,
    onAuthModeChanged,
}) {
    const byId = id => document.getElementById(id);
    const modeSelect = /** @type {HTMLSelectElement | null} */ (byId('responses_auth_mode'));
    if (!modeSelect) return null;

    const segmentedWrap = byId('responses_auth_segmented');
    const authTabs = segmentedWrap
        ? Array.from(segmentedWrap.querySelectorAll('button[data-responses-auth]'))
        : [];
    const switchFromOpenAIBtn = /** @type {HTMLButtonElement | null} */ (byId('openai_switch_to_chatgpt_plan'));

    const manualBlock = byId('responses_manual');
    const planBlock = byId('responses_chatgpt');
    const statusEl = byId('responses_chatgpt_status');
    const manualPasteRow = byId('responses_chatgpt_manual');
    const callbackInput = /** @type {HTMLInputElement | null} */ (byId('responses_chatgpt_callback_input'));
    const completeBtn = /** @type {HTMLButtonElement | null} */ (byId('responses_chatgpt_complete'));
    const loginBtn = /** @type {HTMLButtonElement | null} */ (byId('responses_chatgpt_login'));
    const otherBtn = /** @type {HTMLButtonElement | null} */ (byId('responses_chatgpt_other'));
    const logoutBtn = /** @type {HTMLButtonElement | null} */ (byId('responses_chatgpt_logout'));
    const accountSelect = /** @type {HTMLSelectElement | null} */ (byId('responses_chatgpt_account'));
    const usageLink = byId('responses_chatgpt_usage');
    const modelSelect = /** @type {HTMLSelectElement | null} */ (byId('model_responses_select'));

    let accountsSignature = '';

    function maybeShowWelcome() {
        if (!readWelcomeShown()) {
            markWelcomeShown();
            showWelcome();
        }
    }

    function syncSegmented(mode) {
        const normalized = normalizeResponsesAuthMode(mode);
        for (const tab of authTabs) {
            const active = tab.dataset.responsesAuth === normalized;
            tab.classList.toggle('active', active);
            tab.setAttribute('aria-pressed', String(active));
        }
    }

    function render(state) {
        if (!state.enabled) {
            if (modelSelect) modelSelect.disabled = false;
            return;
        }

        if (manualPasteRow) manualPasteRow.hidden = !state.pending;
        if (!state.pending && callbackInput) callbackInput.value = '';
        if (callbackInput) callbackInput.disabled = state.busy;
        if (completeBtn) completeBtn.disabled = state.busy;
        if (loginBtn) {
            loginBtn.hidden = state.ready || state.pending;
            loginBtn.disabled = state.busy;
        }
        if (accountSelect) {
            accountSelect.hidden = state.pending || state.accounts.length < 2;
            accountSelect.disabled = state.busy || state.pending;
            const nextSignature = accountSelect.hidden
                ? ''
                : `${state.selected}|${state.accounts.map(entry => `${entry.id}:${entry.label}`).join('\n')}`;
            if (nextSignature !== accountsSignature) {
                accountsSignature = nextSignature;
                accountSelect.replaceChildren();
                if (!accountSelect.hidden) {
                    for (const entry of state.accounts) {
                        accountSelect.add(new Option(entry.label, entry.id, false, entry.id === state.selected));
                    }
                }
            }
        }
        if (otherBtn) {
            otherBtn.hidden = state.pending || state.accounts.length === 0;
            otherBtn.disabled = state.busy;
        }
        if (logoutBtn) {
            logoutBtn.hidden = !state.connected && !state.pending;
            logoutBtn.disabled = state.signingOut;
            logoutBtn.textContent = state.pending ? translate('Cancel sign-in') : translate('Sign out');
        }
        if (modelSelect) modelSelect.disabled = !state.ready;
        if (statusEl) statusEl.textContent = state.message;
    }

    const client = createChatGPTPlanClient({
        getHeaders,
        translate,
        onStateChange: render,
        onConnected: () => {
            maybeShowWelcome();
            reconnect();
        },
        onSwitched: ({ state }) => {
            resetModels();
            if (state.ready) {
                reconnect();
            }
        },
        onSignedOut: () => {
            resetModels();
        },
    });

    /**
     * Synchronize DOM visibility with `oai_settings.responses_auth`.
     * @returns {boolean} True when the active plan state transitioned.
     */
    function sync() {
        const isResponses = isResponsesSource();
        const usePlan = isResponses && normalizeResponsesAuthMode(getAuthMode()) === RESPONSES_AUTH_MODES.CHATGPT;
        const activeMode = usePlan ? RESPONSES_AUTH_MODES.CHATGPT : RESPONSES_AUTH_MODES.API_KEY;

        modeSelect.value = activeMode;
        syncSegmented(activeMode);
        if (manualBlock) manualBlock.hidden = usePlan;
        if (planBlock) planBlock.hidden = !usePlan;

        const changed = client.setEnabled(usePlan);
        if (changed) {
            accountsSignature = '';
            if (callbackInput) callbackInput.value = '';
        }
        return changed;
    }

    function applyAuthModeSelection(rawMode) {
        const nextMode = normalizeResponsesAuthMode(rawMode);
        const currentMode = normalizeResponsesAuthMode(getAuthMode());
        if (nextMode === currentMode && modeSelect.value === nextMode) {
            syncSegmented(nextMode);
            return;
        }
        modeSelect.value = nextMode;
        setAuthMode(nextMode);
        sync();
        onAuthModeChanged?.(nextMode);
        resetModels();
        reconnect();
    }

    modeSelect.addEventListener('change', () => {
        applyAuthModeSelection(modeSelect.value);
    });
    for (const tab of authTabs) {
        tab.addEventListener('click', () => {
            applyAuthModeSelection(tab.dataset.responsesAuth);
        });
    }
    switchFromOpenAIBtn?.addEventListener('click', () => {
        switchToChatGPTPlan?.();
    });

    loginBtn?.addEventListener('click', () => {
        const accountId = accountSelect && !accountSelect.hidden ? accountSelect.value : undefined;
        void client.signIn({ newAccount: false, accountId });
    });
    otherBtn?.addEventListener('click', () => {
        void client.signIn({ newAccount: true });
    });
    logoutBtn?.addEventListener('click', () => {
        void client.signOut();
    });
    completeBtn?.addEventListener('click', () => {
        const rawUrl = String(callbackInput?.value || '').trim();
        if (!rawUrl) {
            client.setMessage(translate('Paste the full redirected URL from your browser first.'));
            callbackInput?.focus();
            return;
        }
        void client.completeManualSignIn(rawUrl);
    });
    callbackInput?.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            completeBtn?.click();
        }
    });
    accountSelect?.addEventListener('change', () => {
        void client.switchAccount(accountSelect.value);
    });
    usageLink?.addEventListener('click', event => {
        const transport = resolveExternalAuthTransport(window);
        if (transport === 'ios_bridge' || transport === 'harmony_bridge') {
            event.preventDefault();
            event.stopPropagation();
            client.openUsage();
        }
    });

    return {
        sync,
        check: (resuming = false) => client.check(resuming),
        message: text => client.setMessage(text),
    };
}
