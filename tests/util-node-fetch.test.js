import { execFileSync } from 'node:child_process';
import { describe, expect, jest, test } from '@jest/globals';
import { guardAbortedFetch } from '../src/util/node-fetch.js';

describe('src/util/node-fetch', () => {
    test('guardAbortedFetch rejects pre-aborted options.signal without calling underlying fetch', async () => {
        const inner = jest.fn(async () => ({ ok: true }));
        const guarded = guardAbortedFetch(inner);
        const ac = new AbortController();
        ac.abort();

        await expect(guarded('http://127.0.0.1:1/', {
            method: 'POST',
            body: '{"a":1}',
            signal: ac.signal,
        })).rejects.toMatchObject({
            name: 'AbortError',
            code: 'ABORT_ERR',
            type: 'aborted',
            message: 'The operation was aborted.',
        });
        expect(inner).not.toHaveBeenCalled();
    });

    test('guardAbortedFetch rejects pre-aborted Request-like url.signal and preserves custom abort reason', async () => {
        const inner = jest.fn(async () => ({ ok: true }));
        const guarded = guardAbortedFetch(inner);
        const ac = new AbortController();
        ac.abort('Temporary session closed.');

        await expect(guarded({ url: 'http://127.0.0.1:1/', signal: ac.signal })).rejects.toMatchObject({
            name: 'AbortError',
            code: 'ABORT_ERR',
            cause: 'Temporary session closed.',
        });
        expect(inner).not.toHaveBeenCalled();
    });

    test('guardAbortedFetch lets explicit options.signal: null override an aborted Request.signal', async () => {
        const inner = jest.fn(async () => ({ ok: true }));
        const guarded = guardAbortedFetch(inner);
        const ac = new AbortController();
        ac.abort();

        const result = await guarded({ url: 'http://127.0.0.1:1/', signal: ac.signal }, { signal: null });
        expect(result).toEqual({ ok: true });
        expect(inner).toHaveBeenCalledTimes(1);
    });

    test('guardAbortedFetch forwards exact argument count for non-aborted requests', async () => {
        const inner = jest.fn(async (...args) => args.length);
        const guarded = guardAbortedFetch(inner);

        expect(await guarded('http://127.0.0.1:1/')).toBe(1);
        expect(await guarded('http://127.0.0.1:1/', { method: 'GET' })).toBe(2);
    });

    test('guardAbortedFetch(nodeFetch) avoids uncaughtException for pre-aborted string, Buffer, and URLSearchParams bodies', () => {
        const moduleUrl = new URL('../src/util/node-fetch.js', import.meta.url).href;
        const code = `
            const uncaught = [];
            process.on('uncaughtException', (err) => {
                uncaught.push(err?.name + ': ' + err?.message);
            });
            const { default: rawFetch } = await import('node-fetch');
            const { guardAbortedFetch } = await import(${JSON.stringify(moduleUrl)});
            const fetch = guardAbortedFetch(rawFetch);
            const ac = new AbortController();
            ac.abort();
            const bodies = [
                JSON.stringify({ prompt: 'hello' }),
                Buffer.from('binary payload'),
                new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer' }),
            ];
            const results = [];
            for (const body of bodies) {
                try {
                    await fetch('http://127.0.0.1:1/', { method: 'POST', body, signal: ac.signal });
                    results.push('resolved');
                } catch (err) {
                    results.push(err?.name || 'unknown');
                }
            }
            await new Promise(r => setTimeout(r, 50));
            console.log(JSON.stringify({ uncaught, results }));
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
        const parsed = JSON.parse(out.trim().split('\n').pop());
        expect(parsed.uncaught).toEqual([]);
        expect(parsed.results).toEqual(['AbortError', 'AbortError', 'AbortError']);
    });
});
