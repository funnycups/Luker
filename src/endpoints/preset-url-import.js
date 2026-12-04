// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 安全从远端 HTTP(S) 链接拉取 OpenAI 预设 JSON（供工作台「从链接导入」调用）：
//   - 仅允许 http/https 且禁止内嵌凭据；自动将常见 GitHub blob 网页链接转换为 raw 直链；
//   - 复用 sync/net-guard.js 的 createSyncAgents，彻底拦截私网/回环/链路本地 IP 与 DNS rebinding；
//   - 手动逐跳处理最多 3 次 3xx 重定向，每一跳重新执行 URL 与私网校验；
//   - 15s 硬超时 + 流式 2MB 体积截断 + JSON 对象与原型污染键检查，绝不写入服务端磁盘。

import fetch from 'node-fetch';
import sanitize from 'sanitize-filename';
import { createSyncAgents } from '../sync/net-guard.js';

export const MAX_REMOTE_PRESET_BYTES = 2 * 1024 * 1024;
export const REMOTE_PRESET_TIMEOUT_MS = 15000;
export const MAX_REMOTE_REDIRECTS = 3;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class PresetUrlImportError extends Error {
    /**
     * @param {number} status HTTP 状态码
     * @param {string} code 机器可读错误码
     * @param {string} message 错误信息
     */
    constructor(status, code, message) {
        super(message);
        this.name = 'PresetUrlImportError';
        this.status = status;
        this.code = code;
    }
}

function hasForbiddenKeys(value, depth = 0) {
    if (depth > 32) return true;
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) {
        return value.some(item => hasForbiddenKeys(item, depth + 1));
    }
    for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) return true;
        if (hasForbiddenKeys(value[key], depth + 1)) return true;
    }
    return false;
}

/**
 * 规范化用户输入的远端链接：校验协议、拒绝凭据，并将常见 GitHub blob 页面地址转为 raw 直链。
 * @param {string} rawUrl
 * @returns {URL}
 */
export function normalizeRemotePresetUrl(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        throw new PresetUrlImportError(400, 'empty_url', 'Preset URL cannot be empty.');
    }
    if (trimmed.length > 2048) {
        throw new PresetUrlImportError(400, 'url_too_long', 'Preset URL is too long.');
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new PresetUrlImportError(400, 'invalid_url', 'Invalid preset URL. Please include http:// or https://.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
        throw new PresetUrlImportError(400, 'invalid_protocol', 'Invalid preset URL. Please include http:// or https://.');
    }
    if (parsed.username || parsed.password) {
        throw new PresetUrlImportError(400, 'credentials_not_allowed', 'Preset URL must not include embedded credentials.');
    }

    // 贴心兼容 GitHub 网页文件链接：github.com/owner/repo/blob/ref/path -> raw.githubusercontent.com/owner/repo/ref/path
    if (parsed.hostname.toLowerCase() === 'github.com') {
        const parts = parsed.pathname.split('/').filter(Boolean);
        if (parts.length >= 5 && parts[2] === 'blob') {
            const [owner, repo, , ...rest] = parts;
            parsed = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${rest.join('/')}`);
        }
    }
    return parsed;
}

/**
 * 从响应头或最终 URL 路径提取建议预设名（自动去掉 .json 后缀）。
 * @param {URL} finalUrl
 * @param {string} contentDisposition
 * @param {object} parsedBody
 * @returns {string}
 */
export function derivePresetNameFromUrl(finalUrl, contentDisposition = '', parsedBody = null) {
    let candidate = '';
    const cd = String(contentDisposition || '');
    const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
    const plainMatch = cd.match(/filename="?([^";]+)"?/i);
    if (utf8Match?.[1]) {
        try { candidate = decodeURIComponent(utf8Match[1].trim()); } catch { candidate = utf8Match[1].trim(); }
    } else if (plainMatch?.[1]) {
        candidate = plainMatch[1].trim();
    }

    if (!candidate && finalUrl?.pathname) {
        const lastSeg = finalUrl.pathname.split('/').filter(Boolean).pop() || '';
        try { candidate = decodeURIComponent(lastSeg); } catch { candidate = lastSeg; }
    }

    candidate = sanitize(String(candidate || '').trim().replace(/\.json$/i, '').trim()).trim();
    if (!candidate && parsedBody && typeof parsedBody.name === 'string') {
        candidate = sanitize(parsedBody.name.trim().replace(/\.json$/i, '').trim()).trim();
    }
    return candidate.slice(0, 120) || 'Imported Preset';
}

async function readResponseTextBounded(res, maxBytes) {
    const clHeader = res.headers?.get?.('content-length');
    if (clHeader) {
        const declared = Number(clHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            res.body?.destroy?.();
            throw new PresetUrlImportError(413, 'too_large', 'Preset file exceeds the 2MB size limit.');
        }
    }

    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        let total = 0;
        for await (const chunk of res.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
                res.body?.destroy?.();
                throw new PresetUrlImportError(413, 'too_large', 'Preset file exceeds the 2MB size limit.');
            }
            chunks.push(buf);
        }
        return Buffer.concat(chunks, total).toString('utf8');
    }

    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new PresetUrlImportError(413, 'too_large', 'Preset file exceeds the 2MB size limit.');
    }
    return text;
}

function mapNetworkError(err) {
    if (err instanceof PresetUrlImportError) return err;
    const code = String(err?.code || '');
    const msg = String(err?.message || err || '');
    if (code === 'SYNC_PRIVATE_ADDRESS' || code === 'SYNC_PRIVATE_ADDRESS_BLOCKED' || /private/i.test(code)) {
        return new PresetUrlImportError(400, 'private_address_blocked', 'Private or local network URLs are not allowed.');
    }
    if (err?.name === 'AbortError' || code === 'ABORT_ERR' || /aborted|timed out/i.test(msg)) {
        return new PresetUrlImportError(504, 'timeout', 'Fetching preset from URL timed out.');
    }
    return new PresetUrlImportError(502, 'network_error', 'Failed to fetch preset from URL.');
}

/**
 * 安全从远端 URL 拉取并校验 OpenAI 预设 JSON（严防 SSRF、限体 2MB、逐跳重定向校验）。
 * @param {string} rawUrl
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   agentsFactory?: typeof createSyncAgents,
 *   network?: object,
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 * }} [options]
 * @returns {Promise<{ suggestedName: string, resolvedUrl: string, preset: object }>}
 */
export async function fetchPresetFromRemoteUrl(rawUrl, {
    fetchImpl = fetch,
    agentsFactory = createSyncAgents,
    network = undefined,
    maxBytes = MAX_REMOTE_PRESET_BYTES,
    timeoutMs = REMOTE_PRESET_TIMEOUT_MS,
    maxRedirects = MAX_REMOTE_REDIRECTS,
} = {}) {
    let currentUrl = normalizeRemotePresetUrl(rawUrl);

    // 强制启用账号策略且禁止私网地址（activeProfile=true 放行公网，admin=false 严禁一切 127.0.0.1 / 内网 / 云元数据等 SSRF 目标）
    const agents = agentsFactory({
        owner: { getCurrentProfile: async () => ({ enabled: true, admin: false }) },
        enableAccounts: true,
        allowPrivateAddressesForUsers: false,
        network,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        let response = null;
        for (let hop = 0; hop <= maxRedirects; hop++) {
            const agent = currentUrl.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent;
            try {
                response = await fetchImpl(currentUrl.toString(), {
                    method: 'GET',
                    redirect: 'manual',
                    agent,
                    signal: controller.signal,
                    headers: {
                        Accept: 'application/json, text/plain;q=0.9, */*;q=0.1',
                        'User-Agent': 'Luker-Preset-Importer/1.0',
                    },
                });
            } catch (err) {
                throw mapNetworkError(err);
            }

            if (REDIRECT_STATUSES.has(response.status)) {
                response.body?.destroy?.();
                const location = response.headers?.get?.('location');
                if (!location) {
                    throw new PresetUrlImportError(502, 'invalid_redirect', 'Remote server returned an invalid redirect.');
                }
                if (hop >= maxRedirects) {
                    throw new PresetUrlImportError(400, 'too_many_redirects', 'Too many redirects while fetching preset URL.');
                }
                let nextUrl;
                try {
                    nextUrl = new URL(location, currentUrl).toString();
                } catch {
                    throw new PresetUrlImportError(400, 'invalid_redirect', 'Remote server redirected to an invalid URL.');
                }
                currentUrl = normalizeRemotePresetUrl(nextUrl);
                continue;
            }
            break;
        }

        if (!response || !response.ok) {
            response?.body?.destroy?.();
            const status = Number(response?.status || 0);
            if (status === 404) {
                throw new PresetUrlImportError(404, 'not_found', 'Preset URL returned 404 (not found).');
            }
            throw new PresetUrlImportError(502, 'http_error', `Failed to fetch preset URL (HTTP ${status || 'error'}).`);
        }

        const rawText = (await readResponseTextBounded(response, maxBytes)).trim();
        if (!rawText) {
            throw new PresetUrlImportError(422, 'empty_body', 'Preset file is empty');
        }

        let parsed;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            throw new PresetUrlImportError(422, 'invalid_json', 'Remote URL did not return valid JSON.');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hasForbiddenKeys(parsed)) {
            throw new PresetUrlImportError(422, 'invalid_object', 'Preset file must be a JSON object');
        }

        const suggestedName = derivePresetNameFromUrl(
            currentUrl,
            response.headers?.get?.('content-disposition') || '',
            parsed,
        );

        return {
            suggestedName,
            resolvedUrl: currentUrl.toString(),
            preset: parsed,
        };
    } catch (err) {
        throw mapNetworkError(err);
    } finally {
        clearTimeout(timer);
        try { agents?.destroy?.(); } catch { /* ignore */ }
    }
}
