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
import {
    ResponseBodyTooLargeError,
    destroyResponseBody,
    readResponseText,
} from '../net/read-response-body.js';
import { createFetchAbortError } from '../util/node-fetch.js';

// downstream-limit(storage): caps single imported SKILL.md payload buffered in memory (matches repository.js LIMITS.skillMd)
const MAX_SKILL_MD_BYTES = 512 * 1024;
// downstream-limit(protocol): matches standard client redirect loop bound
const MAX_REDIRECTS = 20;

/**
 * Import a single SKILL.md file from an HTTP(S) raw URL.
 * @param {object} opts
 * @param {string} opts.url - HTTP(S) URL of the raw SKILL.md.
 * @param {object} opts.targetScope - destination scope.
 * @param {object} opts.repository - SkillRepository instance.
 * @param {typeof nodeFetch} [opts.fetchImpl] - optional fetch implementation for tests.
 * @param {AbortSignal | null} [opts.signal] - optional abort signal propagated to fetch and body reads.
 * @returns {Promise<{name:string, conflict:'new'|'same'|'different'}>}
 */
export async function importFromUrl({ url, targetScope, repository, fetchImpl = nodeFetch, signal = null }) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        throw new Error('only http:// and https:// URLs are allowed');
    }

    let currentUrl = url;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (signal?.aborted) {
            throw createFetchAbortError(signal.reason);
        }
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
            ...(signal ? { signal } : {}),
        });
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers?.get?.('location');
            destroyResponseBody(res);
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
        destroyResponseBody(res);
        throw new Error(`fetch failed: HTTP ${res.status}`);
    }
    let text;
    try {
        text = await readResponseText(res, { maxBytes: MAX_SKILL_MD_BYTES, signal });
    } catch (error) {
        if (error instanceof ResponseBodyTooLargeError) {
            throw new Error(`fetched SKILL.md exceeds ${MAX_SKILL_MD_BYTES} bytes`, { cause: error });
        }
        throw error;
    }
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
