import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { importFromUrl } from '../../src/skills/url-import.js';
import { createSkillRepository } from '../../src/skills/repository.js';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('url-import (validation paths)', () => {
    let tmpRoot, repo;

    beforeEach(async () => {
        tmpRoot = await fs.mkdtemp(join(tmpdir(), 'skill-url-'));
        repo = createSkillRepository(tmpRoot);
    });

    afterEach(async () => { await fs.rm(tmpRoot, { recursive: true, force: true }); });

    test('rejects non-http(s) URL', async () => {
        await expect(importFromUrl({
            url: 'file:///etc/passwd',
            targetScope: { kind: 'global' },
            repository: repo,
        })).rejects.toThrow(/http:\/\/ and https:\/\//i);
        await expect(importFromUrl({
            url: 'ftp://example.com/SKILL.md',
            targetScope: { kind: 'global' },
            repository: repo,
        })).rejects.toThrow(/http:\/\/ and https:\/\//i);
    });

    test('rejects non-string URL', async () => {
        await expect(importFromUrl({
            url: null,
            targetScope: { kind: 'global' },
            repository: repo,
        })).rejects.toThrow(/http:\/\/ and https:\/\//i);
    });
});

// Real-fetch (HTTPS network) testing is intentionally out of scope here. The
// HTTPS-only check makes a unit test fixture awkward (would require a local
// HTTPS server with a self-signed cert), so happy-path coverage is provided
// by the integration smoke and manual testing.

describe('url-import (body validation via fetch stub)', () => {
    let tmpRoot, repo, originalFetch;

    beforeEach(async () => {
        tmpRoot = await fs.mkdtemp(join(tmpdir(), 'skill-url-stub-'));
        repo = createSkillRepository(tmpRoot);
        originalFetch = global.fetch;
    });

    afterEach(async () => {
        global.fetch = originalFetch;
        await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    test('rejects non-frontmatter body', async () => {
        const fetchImpl = async () => new Response('<html>not a skill</html>', { status: 200 });
        await expect(importFromUrl({
            url: 'https://example.com/x.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
        })).rejects.toThrow(/frontmatter/i);
    });

    test('rejects oversized body', async () => {
        const huge = '---\nname: x\ndescription: y\n---\n' + 'x'.repeat(600 * 1024);
        const fetchImpl = async () => new Response(huge, { status: 200 });
        await expect(importFromUrl({
            url: 'https://example.com/x.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
        })).rejects.toThrow(/exceeds/);
    });

    test('rejects redirect to non-http(s) URL', async () => {
        const fetchImpl = async () => ({
            ok: false, status: 302,
            headers: new Map([['location', 'file:///etc/passwd']]),
        });
        await expect(importFromUrl({
            url: 'https://example.com/skill.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
        })).rejects.toThrow(/http:\/\/ and https:\/\//i);
    });

    test('allows http:// URLs and passes untrusted request agent', async () => {
        let seenOptions = null;
        const fetchImpl = async (_url, opts) => {
            seenOptions = opts;
            return new Response('---\nname: from-http-url\ndescription: imported over http\n---\nbody\n', { status: 200 });
        };
        const result = await importFromUrl({
            url: 'http://skills.internal:8080/SKILL.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
        });
        expect(result.name).toBe('from-http-url');
        expect(result.conflict).toBe('new');
        expect(seenOptions).toMatchObject({ redirect: 'manual' });
        expect('agent' in seenOptions).toBe(true);
    });

    test('propagates non-2xx HTTP status and destroys response body', async () => {
        const destroyBody = jest.fn();
        const fetchImpl = async () => ({
            ok: false, status: 404,
            body: { destroy: destroyBody },
            text: async () => 'not found',
        });
        await expect(importFromUrl({
            url: 'https://example.com/missing.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
        })).rejects.toThrow(/HTTP 404/);
        expect(destroyBody).toHaveBeenCalledTimes(1);
    });

    test('destroys redirect response bodies across 302 hops and on missing Location errors', async () => {
        const firstHopDestroy = jest.fn();
        const seenUrls = [];
        const fetchImpl = async (reqUrl) => {
            seenUrls.push(reqUrl);
            if (seenUrls.length === 1) {
                return {
                    ok: false,
                    status: 302,
                    headers: new Map([['location', 'https://cdn.example.com/SKILL.md']]),
                    body: { destroy: firstHopDestroy },
                };
            }
            return new Response('---\nname: redirected-skill\ndescription: followed 302\n---\nbody\n', { status: 200 });
        };

        const result = await importFromUrl({
            url: 'https://example.com/latest/SKILL.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
        });
        expect(result).toEqual({ name: 'redirected-skill', conflict: 'new' });
        expect(seenUrls).toEqual([
            'https://example.com/latest/SKILL.md',
            'https://cdn.example.com/SKILL.md',
        ]);
        expect(firstHopDestroy).toHaveBeenCalledTimes(1);

        const missingLocDestroy = jest.fn();
        await expect(importFromUrl({
            url: 'https://example.com/broken-redirect',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl: async () => ({
                ok: false,
                status: 302,
                headers: new Map(),
                body: { destroy: missingLocDestroy },
            }),
        })).rejects.toThrow(/missing Location/);
        expect(missingLocDestroy).toHaveBeenCalledTimes(1);
    });

    test('installs valid SKILL.md', async () => {
        const fetchImpl = async () => new Response('---\nname: from-url\ndescription: imported\n---\nbody\n', { status: 200 });
        const result = await importFromUrl({
            url: 'https://example.com/skill.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
        });
        expect(result.name).toBe('from-url');
        expect(result.conflict).toBe('new');
        const got = await repo.get('from-url', { kind: 'global' });
        expect(got).toBeTruthy();
    });

    test('forwards AbortSignal to fetchImpl and aborts immediately when signal is aborted', async () => {
        const ac = new AbortController();
        let capturedSignal = null;
        const fetchImpl = async (_url, opts) => {
            capturedSignal = opts.signal;
            return new Response('---\nname: with-signal\ndescription: imported with signal\n---\nbody\n', { status: 200 });
        };

        const result = await importFromUrl({
            url: 'https://example.com/signal.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl,
            signal: ac.signal,
        });
        expect(result.name).toBe('with-signal');
        expect(capturedSignal).toBe(ac.signal);

        ac.abort();
        const neverCalled = jest.fn();
        await expect(importFromUrl({
            url: 'https://example.com/aborted.md',
            targetScope: { kind: 'global' },
            repository: repo,
            fetchImpl: neverCalled,
            signal: ac.signal,
        })).rejects.toMatchObject({ name: 'AbortError' });
        expect(neverCalled).not.toHaveBeenCalled();
    });
});
