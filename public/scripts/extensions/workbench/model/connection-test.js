// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版首页「测试」按钮：分别对主聊天与后台模型连接发一次最小请求（不带预设、极少 token），
// 给出通 / 不通与一句话原因。只走 Luker 自带的 ConnectionManagerRequestService，
// 不打印任何日志，返回的错误文字也会抹掉疑似密钥。

import { i18n, i18nFormat } from '../i18n.js';

export const CONNECTION_TEST_TIMEOUT_MS = 25000;
const PING_MAX_TOKENS = 32;

const SECRET_PATTERNS = [
    /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    /([?&](?:api[_-]?key|key|token|access[_-]?token|secret|auth)=)[^&\s"'<>]+/gi,
    /((?:x-api-key|api[_-]?key|authorization|access[_-]?token|secret)\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s"',;}{]+/gi,
    /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g,
    /\b(?:sk|tvly|pk|rk|ak|key|api[_-]?key)[-_][A-Za-z0-9._-]{6,}/gi,
    /\b[A-Za-z0-9_-]{32,}\b/g,
];

/** 抹掉错误文字里疑似密钥的片段。 */
export function redactSecrets(text) {
    let out = String(text ?? '');
    out = out.replace(SECRET_PATTERNS[0], '$1***@');
    out = out.replace(SECRET_PATTERNS[1], '$1***');
    out = out.replace(SECRET_PATTERNS[2], '$1***');
    for (const re of SECRET_PATTERNS.slice(3)) out = out.replace(re, '***');
    return out;
}

function collectErrorText(err) {
    const parts = [];
    const seen = new Set();
    let cur = err;
    for (let depth = 0; cur && depth < 5 && !seen.has(cur); depth++) {
        seen.add(cur);
        if (typeof cur === 'string') {
            parts.push(cur);
            break;
        }
        if (cur.name) parts.push(String(cur.name));
        if (cur.message) parts.push(String(cur.message));
        if (cur.status) parts.push(String(cur.status));
        if (cur.error && typeof cur.error === 'object' && cur.error.message) parts.push(String(cur.error.message));
        cur = cur.cause;
    }
    return parts.join(' | ');
}

/**
 * 把请求异常归类成一句话原因。
 * @returns {{ code: 'timeout'|'auth'|'forbidden'|'model'|'rate'|'network'|'server'|'other', reason: string }}
 */
export function classifyConnectionError(err, { timedOut = false, timeoutMs = CONNECTION_TEST_TIMEOUT_MS } = {}) {
    const text = collectErrorText(err);
    const secs = Math.max(1, Math.round((Number(timeoutMs) || CONNECTION_TEST_TIMEOUT_MS) / 1000));
    if (timedOut || /AbortError|timed? ?out|timeout/i.test(text)) {
        return { code: 'timeout', reason: i18nFormat('Timed out (no reply in ${0}s)', secs) };
    }
    if (/\b401\b|unauthori[sz]ed|invalid[ _-]?api[ _-]?key|incorrect api key|(?:missing|empty|no)[ _-]?api[ _-]?key|authentication/i.test(text)) {
        return { code: 'auth', reason: i18n('API key is invalid or expired (401)') };
    }
    if (/\b403\b|forbidden|permission denied/i.test(text)) {
        return { code: 'forbidden', reason: i18n('Access denied (403)') };
    }
    if (/\b404\b|model[^|]{0,60}(?:not[ _]?found|does not exist|not exist|unavailable)|no such model|unknown model|model_not_found/i.test(text)) {
        return { code: 'model', reason: i18n('Model not found or wrong address (404)') };
    }
    if (/\b429\b|rate[ _-]?limit|too many requests|quota|insufficient[_ ]balance/i.test(text)) {
        return { code: 'rate', reason: i18n('Rate limited or out of quota (429)') };
    }
    if (/failed to fetch|network|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|socket hang up|ECONNRESET/i.test(text)) {
        return { code: 'network', reason: i18n('Cannot reach the server') };
    }
    if (/\b5\d\d\b|internal server error|bad gateway|service unavailable/i.test(text)) {
        return { code: 'server', reason: i18n('The server returned an error (5xx)') };
    }
    const brief = redactSecrets(String(err?.cause?.message || err?.message || err || '')).replace(/\s+/g, ' ').trim().slice(0, 80);
    return { code: 'other', reason: brief || i18n('Unknown error') };
}

/** Connection Manager public state (profiles are redacted, never carry secrets). */
function connectionState(ctx) {
    try {
        return ctx?.getExtensionApi?.('connection-manager')?.getState?.() || {};
    } catch {
        return {};
    }
}

function findProfile(ctx, { id = '', name = '' } = {}) {
    const profiles = Array.isArray(connectionState(ctx).profiles) ? connectionState(ctx).profiles : [];
    if (id) return profiles.find(p => String(p?.id || '') === id) || null;
    if (name) return profiles.find(p => String(p?.name || '').trim() === name) || null;
    return null;
}

/** 对单个连接配置发一次最小请求。 */
export async function pingProfile(ctx, profile, { timeoutMs = CONNECTION_TEST_TIMEOUT_MS } = {}) {
    const service = ctx?.ConnectionManagerRequestService;
    if (typeof service?.sendRequest !== 'function') {
        return { ok: false, code: 'other', reason: i18n('Connection Manager is not available yet') };
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            controller?.abort();
            reject(new Error('timeout'));
        }, timeoutMs);
    });
    const started = Date.now();
    try {
        const reqPromise = Promise.resolve(service.sendRequest(
            String(profile.id),
            [{ role: 'user', content: 'Reply with OK.' }],
            PING_MAX_TOKENS,
            { stream: false, signal: controller?.signal || null, extractData: true, includePreset: false, includeInstruct: false },
        ));
        // 避免超时竞态后原请求再 reject 触发 unhandledRejection
        reqPromise.catch(() => {});
        await Promise.race([reqPromise, timeoutPromise]);
        if (timedOut) {
            return { ok: false, ...classifyConnectionError(null, { timedOut: true, timeoutMs }) };
        }
        return { ok: true, ms: Date.now() - started };
    } catch (err) {
        return { ok: false, ...classifyConnectionError(err, { timedOut, timeoutMs }) };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 分别测试主聊天与后台模型。后台模型「跟随主聊天」时不重复发请求。
 * @returns {Promise<{ main: object, aux: object }>}
 */
export async function testSimpleConnections(ctx, options = {}) {
    const cm = connectionState(ctx);
    const mainId = String(cm.selectedProfileId || '').trim();
    const auxName = String(cm.auxiliaryProfile || '').trim();
    const mainProfile = mainId ? findProfile(ctx, { id: mainId }) : null;
    const auxProfile = auxName ? findProfile(ctx, { name: auxName }) : null;

    const mainTask = mainProfile
        ? pingProfile(ctx, mainProfile, options)
        : Promise.resolve({ ok: false, code: 'unset', reason: i18n('No saved main chat connection to test') });

    let auxTask;
    if (!auxName) {
        auxTask = Promise.resolve({ ok: null, code: 'follow', reason: i18n('Follows main chat') });
    } else if (!auxProfile) {
        auxTask = Promise.resolve({ ok: false, code: 'unset', reason: i18n('The selected helper connection no longer exists') });
    } else if (mainProfile && auxProfile.id === mainProfile.id) {
        auxTask = Promise.resolve({ ok: null, code: 'follow', reason: i18n('Same as main chat') });
    } else {
        auxTask = pingProfile(ctx, auxProfile, options);
    }
    const [main, aux] = await Promise.all([mainTask, auxTask]);
    return { main, aux };
}
