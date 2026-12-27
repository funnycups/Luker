import { describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FETCH_PATCH_URL = new URL('../src/fetch-patch.js', import.meta.url).href;
const JIMP_URL = pathToFileURL(resolve(REPO_ROOT, 'src/jimp.js')).href;
const RUNTIME_CAP_URL = pathToFileURL(resolve(REPO_ROOT, 'src/runtime-capabilities.js')).href;
const TIKTOKEN_URL = pathToFileURL(resolve(REPO_ROOT, 'src/tiktoken-adapter.js')).href;
const TRANSFORMERS_URL = pathToFileURL(resolve(REPO_ROOT, 'src/transformers.js')).href;
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('fetch-patch under --jitless', () => {
    function fetchUnder(args = [], env = {}) {
        const code = `
            const http = await import('node:http');
            const srv = http.createServer((req, res) => { res.writeHead(200, {'Content-Type':'text/plain'}); res.end('ok'); });
            await new Promise(r => srv.listen(0, '127.0.0.1', r));
            const port = srv.address().port;
            await import(${JSON.stringify(FETCH_PATCH_URL)});
            try {
                const res = await globalThis.fetch('http://127.0.0.1:' + port + '/');
                const text = await res.text();
                console.log(JSON.stringify({ ok: true, status: res.status, text, webStream: typeof res.body?.getReader === 'function' }));
            } catch (error) {
                console.log(JSON.stringify({ ok: false, error: String(error.message), cause: String(error.cause?.message || '') }));
            }
            srv.close();
            srv.closeAllConnections?.();
            srv.unref();
        `;
        const out = execFileSync(process.execPath, [...args, '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            env: { ...process.env, ...env },
            encoding: 'utf8',
        });
        return JSON.parse(out.trim().split('\n').pop());
    }

    test('under --jitless the patched global fetch reaches the network via node-fetch', () => {
        const r = fetchUnder(['--jitless']);
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(r.text).toBe('ok');
        expect(r.webStream).toBe(false);
    });

    test('under --jitless pre-aborted POST fetch rejects cleanly without uncaughtException', () => {
        const code = `
            let uncaught = null;
            process.on('uncaughtException', (err) => {
                uncaught = err?.name + ': ' + err?.message;
            });
            await import(${JSON.stringify(FETCH_PATCH_URL)});
            const ac = new AbortController();
            ac.abort();
            let rejected = null;
            try {
                await globalThis.fetch('http://127.0.0.1:1/', {
                    method: 'POST',
                    body: JSON.stringify({ hello: 'world' }),
                    signal: ac.signal,
                });
            } catch (err) {
                rejected = { name: err?.name, message: err?.message };
            }
            await new Promise(r => setTimeout(r, 50));
            console.log(JSON.stringify({ uncaught, rejected }));
        `;
        const out = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const parsed = JSON.parse(out.trim().split('\n').pop());
        expect(parsed.uncaught).toBeNull();
        expect(parsed.rejected?.name).toBe('AbortError');
    });
});

describe('jimp under --jitless', () => {
    test('jimp decodes and re-encodes PNG and JPEG under --jitless', () => {
        const code = `
            const { Jimp } = await import(${JSON.stringify(JIMP_URL)});
            const buf = Buffer.from(${JSON.stringify(TINY_PNG_B64)}, 'base64');
            const img = await Jimp.read(buf);
            const pngOut = await img.getBuffer('image/png');
            const jpeg = await img.getBuffer('image/jpeg');
            const back = await Jimp.read(jpeg);
            console.log(JSON.stringify({
                pngW: img.bitmap.width,
                pngH: img.bitmap.height,
                pngBytes: pngOut.length,
                jpgW: back.bitmap.width,
                jpgH: back.bitmap.height,
                jpgBytes: jpeg.length,
            }));
        `;
        const out = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const r = JSON.parse(out.trim().split('\n').pop());
        expect(r.pngW).toBe(1);
        expect(r.pngH).toBe(1);
        expect(r.pngBytes).toBeGreaterThan(0);
        expect(r.jpgW).toBe(1);
        expect(r.jpgH).toBe(1);
        expect(r.jpgBytes).toBeGreaterThan(0);
    });

    test('src/jimp.js loads only WASM codecs when HAS_WASM is true and only JS codecs when jitless', () => {
        const inspectCode = `
            import { registerHooks } from 'node:module';
            const resolved = [];
            registerHooks({
                resolve(specifier, context, nextResolve) {
                    resolved.push(specifier);
                    return nextResolve(specifier, context);
                },
            });
            const { JimpMime } = await import(${JSON.stringify(JIMP_URL)});
            console.log(JSON.stringify({ resolved, mime: JimpMime }));
        `;
        const wasmOut = execFileSync(process.execPath, ['--input-type=module', '-e', inspectCode], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const wasmRun = JSON.parse(wasmOut.trim().split('\n').pop());
        expect(wasmRun.resolved).toContain('@jimp/wasm-png');
        expect(wasmRun.resolved).toContain('@jimp/wasm-jpeg');
        expect(wasmRun.resolved).not.toContain('@jimp/js-png');
        expect(wasmRun.resolved).not.toContain('@jimp/js-jpeg');
        expect(wasmRun.mime.png).toBe('image/png');
        expect(wasmRun.mime.jpeg).toBe('image/jpeg');

        const jitlessOut = execFileSync(process.execPath, ['--input-type=module', '-e', inspectCode], {
            cwd: REPO_ROOT,
            env: { ...process.env, LUKER_FORCE_JITLESS: '1' },
            encoding: 'utf8',
        });
        const jitlessRun = JSON.parse(jitlessOut.trim().split('\n').pop());
        expect(jitlessRun.resolved).toContain('@jimp/js-png');
        expect(jitlessRun.resolved).toContain('@jimp/js-jpeg');
        expect(jitlessRun.resolved).not.toContain('@jimp/wasm-png');
        expect(jitlessRun.resolved).not.toContain('@jimp/wasm-jpeg');
        expect(jitlessRun.resolved).not.toContain('@jimp/wasm-webp');
        expect(jitlessRun.resolved).not.toContain('@jimp/wasm-avif');
        expect(jitlessRun.mime.png).toBe('image/png');
        expect(jitlessRun.mime.jpeg).toBe('image/jpeg');
    });
});

describe('runtime-capabilities', () => {
    function hasWasm(args = [], env = {}) {
        const code = `const m = await import(${JSON.stringify(RUNTIME_CAP_URL)}); console.log(String(m.HAS_WASM));`;
        const childEnv = { ...process.env };
        delete childEnv.LUKER_FORCE_JITLESS;
        Object.assign(childEnv, env);
        const out = execFileSync(process.execPath, [...args, '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            env: childEnv,
            encoding: 'utf8',
        });
        return out.trim().split('\n').pop();
    }

    function isMobileForPlatform(platform) {
        const code = `
            Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
            const m = await import(${JSON.stringify(RUNTIME_CAP_URL)});
            console.log(String(m.IS_MOBILE_RUNTIME));
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        return out.trim().split('\n').pop();
    }

    test('HAS_WASM detects normal node, --jitless, and LUKER_FORCE_JITLESS=1', () => {
        expect(hasWasm()).toBe('true');
        expect(hasWasm(['--jitless'])).toBe('false');
        expect(hasWasm([], { LUKER_FORCE_JITLESS: '1' })).toBe('false');
    });

    test.each([
        ['android', 'true'],
        ['ios', 'true'],
        ['openharmony', 'true'],
        ['darwin', 'false'],
        ['linux', 'false'],
        ['win32', 'false'],
    ])('IS_MOBILE_RUNTIME for platform %s is %s', (platform, expected) => {
        expect(isMobileForPlatform(platform)).toBe(expected);
    });
});

describe('tiktoken-adapter', () => {
    function encodeDecode(args = [], env = {}, text = 'hello world') {
        const code = `
            const m = await import(${JSON.stringify(TIKTOKEN_URL)});
            const tok = m.createTiktokenTokenizer('gpt-4o');
            const ids = tok.encode(${JSON.stringify(text)});
            const bytes = tok.decode(new Uint32Array(ids));
            console.log(JSON.stringify({
                count: Object.values(ids).length,
                text: new TextDecoder().decode(bytes),
                isBytes: bytes instanceof Uint8Array,
            }));
        `;
        const out = execFileSync(process.execPath, [...args, '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            env: { ...process.env, ...env },
            encoding: 'utf8',
        });
        return JSON.parse(out.trim().split('\n').pop());
    }

    test('native and jitless paths round-trip text and treat literal special tokens as ordinary text', () => {
        for (const [args, env] of [[[], {}], [['--jitless'], {}], [[], { LUKER_FORCE_JITLESS: '1' }]]) {
            const r = encodeDecode(args, env);
            expect(r.count).toBeGreaterThan(0);
            expect(r.text).toBe('hello world');
            expect(r.isBytes).toBe(true);
        }

        const specialText = 'prefix <|endoftext|> middle <|im_start|> suffix';
        const nativeResult = encodeDecode([], {}, specialText);
        const jitlessResult = encodeDecode([], { LUKER_FORCE_JITLESS: '1' }, specialText);
        expect(nativeResult.count).toBeGreaterThan(0);
        expect(nativeResult.count).toBe(jitlessResult.count);
        expect(nativeResult.text).toBe(specialText);
        expect(jitlessResult.text).toBe(specialText);
    });
});

describe('transformers under --jitless', () => {
    function pipelineError(args = [], env = {}) {
        const code = `
            const m = await import(${JSON.stringify(TRANSFORMERS_URL)});
            try {
                await m.getPipeline('feature-extraction');
                console.log(JSON.stringify({ rejected: false }));
            } catch (error) {
                console.log(JSON.stringify({ rejected: true, message: String(error.message) }));
            }
        `;
        const out = execFileSync(process.execPath, [...args, '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            env: { ...process.env, ...env },
            encoding: 'utf8',
        });
        return JSON.parse(out.trim().split('\n').pop());
    }

    test('getPipeline rejects with a clear message under --jitless and LUKER_FORCE_JITLESS=1', () => {
        for (const [args, env] of [[['--jitless'], {}], [[], { LUKER_FORCE_JITLESS: '1' }]]) {
            const r = pipelineError(args, env);
            expect(r.rejected).toBe(true);
            expect(r.message).toMatch(/WebAssembly|JITless|unavailable/i);
        }
    });

    test('src/transformers.js never resolves sillytavern-transformers on import or jitless calls', () => {
        const code = `
            import { registerHooks } from 'node:module';
            const resolved = [];
            registerHooks({
                resolve(specifier, context, nextResolve) {
                    resolved.push(specifier);
                    return nextResolve(specifier, context);
                },
            });
            const m = await import(${JSON.stringify(TRANSFORMERS_URL)});
            let pipelineCode = null;
            let rawImageCode = null;
            try { await m.getPipeline('feature-extraction'); } catch (e) { pipelineCode = e?.code || e?.message; }
            try { await m.getRawImage(${JSON.stringify(TINY_PNG_B64)}); } catch (e) { rawImageCode = e?.code || e?.message; }
            console.log(JSON.stringify({ resolved, pipelineCode, rawImageCode }));
        `;
        const out = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const r = JSON.parse(out.trim().split('\n').pop());
        expect(r.resolved).not.toContain('sillytavern-transformers');
        expect(r.pipelineCode).toBe('LOCAL_INFERENCE_UNAVAILABLE');
        expect(r.rawImageCode).toBe('LOCAL_INFERENCE_UNAVAILABLE');
    });
});
