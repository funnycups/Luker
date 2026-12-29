// SPDX-License-Identifier: AGPL-3.0-or-later

const codeEntryEl = document.getElementById('daCodeEntry');
const confirmViewEl = document.getElementById('daConfirmView');
const doneViewEl = document.getElementById('daDoneView');
const codeFormEl = document.getElementById('daCodeForm');
const codeInputEl = document.getElementById('daCodeInput');
const codeDisplayEl = document.getElementById('daCodeDisplay');
const clientNameEl = document.getElementById('daClientName');
const accountNameEl = document.getElementById('daAccountName');
const requestIpEl = document.getElementById('daRequestIp');
const scopeEl = document.getElementById('daScope');
const labelInputEl = document.getElementById('daLabelInput');
const expiresInputEl = document.getElementById('daExpiresInput');
const approveBtn = document.getElementById('daApproveBtn');
const denyBtn = document.getElementById('daDenyBtn');
const lookupBtn = document.getElementById('daLookupBtn');
const doneMessageEl = document.getElementById('daDoneMessage');
const statusEl = document.getElementById('daStatus');

/** @type {Record<string, string>} */
let localeDict = {};
let csrfToken = '';
let activeUserCode = '';

function t(strings, ...values) {
    let key = strings[0] || '';
    for (let i = 0; i < values.length; i += 1) {
        key += `\${${i}}${strings[i + 1] || ''}`;
    }
    let out = Object.hasOwn(localeDict, key) ? localeDict[key] : key;
    for (let i = 0; i < values.length; i += 1) {
        out = out.replaceAll(`\${${i}}`, String(values[i] ?? ''));
    }
    return out;
}

function resolveActiveLocale() {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('language') : '';
    const nav = typeof navigator !== 'undefined' ? (navigator.language || '') : '';
    const raw = String(stored || nav || 'en').toLowerCase().trim();
    if (raw === 'zh-cn' || raw.startsWith('zh-hans') || raw === 'zh') return 'zh-cn';
    if (raw === 'zh-tw' || raw === 'zh-hk' || raw.startsWith('zh-hant')) return 'zh-tw';
    return raw;
}

function applyStandaloneLocale() {
    if (!localeDict || Object.keys(localeDict).length === 0) return;
    for (const el of document.querySelectorAll('[data-i18n]')) {
        const raw = el.getAttribute('data-i18n') || '';
        const attrMatch = /^\[(\S+)\](.+)$/.exec(raw);
        if (attrMatch) {
            const val = localeDict[attrMatch[2]];
            if (typeof val === 'string') {
                el.setAttribute(attrMatch[1], val);
            }
        } else {
            const val = localeDict[raw];
            if (typeof val === 'string') {
                el.textContent = val;
            }
        }
    }
}

async function initStandaloneLocale() {
    const lang = resolveActiveLocale();
    document.documentElement.lang = lang || 'en';
    if (!lang || lang.startsWith('en')) {
        return;
    }
    try {
        const res = await fetch(`/locales/${encodeURIComponent(lang)}.json`, { credentials: 'same-origin' });
        if (res.ok) {
            const data = await res.json();
            if (data && typeof data === 'object') {
                localeDict = data;
                applyStandaloneLocale();
            }
        }
    } catch {
        // Keep English source strings when optional locale JSON is unavailable
    }
}

function setStatus(message, kind = '') {
    statusEl.textContent = message || '';
    statusEl.className = `da-status${kind ? ` ${kind}` : ''}`;
}

function showSection(section) {
    codeEntryEl.classList.toggle('da-hidden', section !== 'entry');
    confirmViewEl.classList.toggle('da-hidden', section !== 'confirm');
    doneViewEl.classList.toggle('da-hidden', section !== 'done');
}

async function fetchCsrfToken() {
    const res = await fetch('/csrf-token', { credentials: 'same-origin' });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    csrfToken = typeof data?.token === 'string' ? data.token : '';
}

async function loadPendingCode(rawCode) {
    const clean = String(rawCode || '').trim();
    if (!clean) {
        showSection('entry');
        setStatus('');
        return;
    }

    lookupBtn.disabled = true;
    setStatus(t`Looking up authorization request...`);

    try {
        const res = await fetch(`/api/users/device-auth/pending?user_code=${encodeURIComponent(clean)}`, {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
        });
        if (res.status === 401 || res.status === 403) {
            const target = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
            window.location.href = `/login?redirect=${target}`;
            return;
        }
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || !payload?.request) {
            showSection('entry');
            codeInputEl.value = clean;
            setStatus(payload?.error || t`Authorization code not found or expired.`, 'error');
            return;
        }

        const req = payload.request;
        const account = payload.account || {};
        activeUserCode = req.user_code;

        if (req.status !== 'pending') {
            showSection('done');
            doneMessageEl.textContent = req.status === 'approved'
                ? t`This authorization request was already approved.`
                : t`This authorization request was denied.`;
            doneMessageEl.className = req.status === 'approved' ? 'da-status ok' : 'da-status error';
            setStatus('');
            return;
        }

        codeDisplayEl.textContent = req.user_code;
        clientNameEl.textContent = req.client_name && req.client_name !== req.client_id
            ? `${req.client_name} (${req.client_id})`
            : req.client_id;
        const roleSuffix = account.isAdmin ? t`Administrator` : t`Standard user`;
        accountNameEl.textContent = `${account.name || account.handle} (@${account.handle} · ${roleSuffix})`;
        requestIpEl.textContent = req.request_ip || '-';
        scopeEl.textContent = req.scope || 'full';
        labelInputEl.value = req.label || req.client_name || req.client_id || '';
        expiresInputEl.value = req.expires_in_days ? String(req.expires_in_days) : '';

        showSection('confirm');
        setStatus('');
    } catch (error) {
        showSection('entry');
        setStatus(error?.message || t`Failed to load authorization request.`, 'error');
    } finally {
        lookupBtn.disabled = false;
    }
}

async function submitDecision(action) {
    if (!activeUserCode) return;
    approveBtn.disabled = true;
    denyBtn.disabled = true;
    setStatus('');

    try {
        if (!csrfToken) {
            await fetchCsrfToken();
        }
        const body = { user_code: activeUserCode };
        if (action === 'approve') {
            const label = labelInputEl.value.trim();
            if (!label) {
                setStatus(t`Enter a token label`, 'error');
                approveBtn.disabled = false;
                denyBtn.disabled = false;
                return;
            }
            if (label.length > 128) {
                setStatus(t`Token label must be at most 128 characters`, 'error');
                approveBtn.disabled = false;
                denyBtn.disabled = false;
                return;
            }
            body.label = label;
            const rawDays = expiresInputEl.value.trim();
            if (rawDays !== '') {
                const days = Number(rawDays);
                const maxEcmaDateMs = 8_640_000_000_000_000;
                const computed = Date.now() + Math.round(days * 24 * 60 * 60 * 1000);
                if (!Number.isFinite(days) || days < 1 || !Number.isSafeInteger(computed) || computed > maxEcmaDateMs) {
                    setStatus(t`Expiration days must be at least 1 day within the valid date range`, 'error');
                    approveBtn.disabled = false;
                    denyBtn.disabled = false;
                    return;
                }
                body.expires_in_days = days;
            } else {
                body.expires_in_days = null;
            }
        }

        const res = await fetch(`/api/users/device-auth/${action}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-Token': csrfToken,
            },
            body: JSON.stringify(body),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
            setStatus(payload?.error || t`Authorization request failed.`, 'error');
            approveBtn.disabled = false;
            denyBtn.disabled = false;
            return;
        }

        showSection('done');
        if (action === 'approve') {
            doneMessageEl.textContent = t`Device authorized successfully.`;
            doneMessageEl.className = 'da-status ok';
        } else {
            doneMessageEl.textContent = t`Authorization request denied.`;
            doneMessageEl.className = 'da-status error';
        }
        setStatus('');
    } catch (error) {
        setStatus(error?.message || t`Authorization request failed.`, 'error');
        approveBtn.disabled = false;
        denyBtn.disabled = false;
    }
}

codeFormEl.addEventListener('submit', (event) => {
    event.preventDefault();
    void loadPendingCode(codeInputEl.value);
});

approveBtn.addEventListener('click', () => {
    void submitDecision('approve');
});

denyBtn.addEventListener('click', () => {
    void submitDecision('deny');
});

async function main() {
    await initStandaloneLocale();
    try {
        await fetchCsrfToken();
    } catch {
        // Retry on decision submit if initial token fetch failed
    }
    const params = new URLSearchParams(window.location.search);
    const initialCode = params.get('user_code') || params.get('code') || '';
    if (initialCode) {
        await loadPendingCode(initialCode);
    } else {
        showSection('entry');
        codeInputEl.focus();
    }
}

void main();
