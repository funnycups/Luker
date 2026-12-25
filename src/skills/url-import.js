/**
 * URL-based skill import.
 *
 * Single-file SKILL.md fetcher. For multi-file or binary skills, the caller
 * should use the regular zip-upload import path instead.
 *
 * Security: HTTP(S)-only, routed through the untrusted request agent with manual
 * redirect handling so every hop stays on HTTP(S) and respects global
 * `privateAddressWhitelist`. The fetched payload must begin with a YAML frontmatter delimiter
 * (`---\n` or `---\r\n`); plain HTML pages or arbitrary content are rejected
 * before reaching the repository.
 */
import nodeFetch from 'node-fetch';
import { getUntrustedRequestAgent } from '../private-request-filter.js';

// downstream-limit(storage): caps single imported SKILL.md payload buffered in memory (matches repository.js LIMITS.skillMd)
const MAX_SKILL_MD_BYTES = 512 * 1024;
// downstream-limit(protocol): matches standard client redirect loop bound
const MAX_REDIRECTS = 20;

async function readBoundedUtf8(res, maxBytes) {
    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        let total = 0;
        for await (const chunk of res.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > maxBytes) {
                if (typeof res.body.destroy === 'function') {
                    res.body.destroy();
                }
                throw new Error(`fetched SKILL.md exceeds ${maxBytes} bytes`);
            }
            chunks.push(buf);
        }
        return Buffer.concat(chunks, total).toString('utf8');
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new Error(`fetched SKILL.md exceeds ${maxBytes} bytes`);
    }
    return text;
}

/**
 * Import a single SKILL.md file from an HTTP(S) raw URL.
 * @param {object} opts
 * @param {string} opts.url - HTTP(S) URL of the raw SKILL.md.
 * @param {object} opts.targetScope - destination scope.
 * @param {object} opts.repository - SkillRepository instance.
 * @param {typeof nodeFetch} [opts.fetchImpl] - optional fetch implementation for tests.
 * @returns {Promise<{name:string, conflict:'new'|'same'|'different'}>}
 */
export async function importFromUrl({ url, targetScope, repository, fetchImpl = nodeFetch }) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        throw new Error('only http:// and https:// URLs are allowed');
    }

    let currentUrl = url;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        let parsed;
        try {
            parsed = new URL(currentUrl);
        } catch {
            throw new Error('only http:// and https:// URLs are allowed');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('only http:// and https:// URLs are allowed');
        }
        res = await fetchImpl(parsed.toString(), {
            agent: getUntrustedRequestAgent(),
            redirect: 'manual',
        });
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers?.get?.('location');
            res.body?.destroy?.();
            if (!location) {
                throw new Error(`fetch failed: HTTP ${res.status} redirect missing Location header`);
            }
            currentUrl = new URL(location, parsed).toString();
            if (hop === MAX_REDIRECTS) {
                throw new Error('too many redirects');
            }
            continue;
        }
        break;
    }

    if (!res.ok) {
        res.body?.destroy?.();
        throw new Error(`fetch failed: HTTP ${res.status}`);
    }
    const contentLengthHeader = res.headers?.get?.('content-length');
    if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > MAX_SKILL_MD_BYTES) {
            if (typeof res.body?.destroy === 'function') {
                res.body.destroy();
            }
            throw new Error(`fetched SKILL.md exceeds ${MAX_SKILL_MD_BYTES} bytes`);
        }
    }
    const text = await readBoundedUtf8(res, MAX_SKILL_MD_BYTES);
    if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
        throw new Error('URL did not return SKILL.md (no YAML frontmatter)');
    }
    const result = await repository.install({
        scope: targetScope,
        payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: text }] },
    });
    return {
        name: result.name,
        conflict: result.action === 'installed' ? 'new'
            : result.action === 'replaced' ? 'different'
                : 'same',
    };
}
