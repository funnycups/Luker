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

describe('VFS Bash Worker startup', () => {
    test.each([
        ['jitless Node', ['--jitless']],
        ['HarmonyOS launch flags', ['--no-verify-heap', '--jitless', '--preserve-symlinks', '--preserve-symlinks-main']],
    ])('executeVfsBash runs a command under %s', (_label, flags) => {
        // Exercise the runner's execArgv handling, not just the standalone Worker entry.
        const code = `
            import { InMemoryFs } from 'just-bash';
            import { executeVfsBash } from './src/ai/bash-runner.js';
            const { exitCode, stdout } = await executeVfsBash({
                vfs: new InMemoryFs(), command: 'printf worker-ok', callId: 'jitless',
            });
            console.log(JSON.stringify({ exitCode, stdout }));
        `;
        const out = execFileSync(process.execPath, [...flags, '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            timeout: 15_000,
        });
        expect(JSON.parse(out.trim().split('\n').pop())).toEqual({ exitCode: 0, stdout: 'worker-ok' });
    });
});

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

    test('under --jitless the patched global fetch reaches the network with a standard Web Response stream', () => {
        const r = fetchUnder(['--jitless']);
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(r.text).toBe('ok');
        expect(r.webStream).toBe(true);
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
});

describe('runtime-capabilities', () => {
    function hasWasm(args = []) {
        const code = `const m = await import(${JSON.stringify(RUNTIME_CAP_URL)}); console.log(String(m.HAS_WASM));`;
        const childEnv = { ...process.env };
        delete childEnv.LUKER_FORCE_JITLESS;
        const out = execFileSync(process.execPath, [...args, '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            env: childEnv,
            encoding: 'utf8',
        });
        return out.trim().split('\n').pop();
    }

    test('HAS_WASM detects normal node and --jitless', () => {
        expect(hasWasm()).toBe('true');
        expect(hasWasm(['--jitless'])).toBe('false');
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
        for (const [args, env] of [[[], {}], [['--jitless'], {}]]) {
            const r = encodeDecode(args, env);
            expect(r.count).toBeGreaterThan(0);
            expect(r.text).toBe('hello world');
            expect(r.isBytes).toBe(true);
        }

        const specialText = 'prefix <|endoftext|> middle <|im_start|> suffix';
        const nativeResult = encodeDecode([], {}, specialText);
        const jitlessResult = encodeDecode(['--jitless'], {}, specialText);
        expect(nativeResult.count).toBeGreaterThan(0);
        expect(nativeResult.count).toBe(jitlessResult.count);
        expect(nativeResult.text).toBe(specialText);
        expect(jitlessResult.text).toBe(specialText);
    });
});

describe('transformers under --jitless', () => {
    test('getPipeline and getRawImage reject with LOCAL_INFERENCE_UNAVAILABLE and a clear message under --jitless', () => {
        const code = `
            const m = await import(${JSON.stringify(TRANSFORMERS_URL)});
            let pipelineError = null;
            let rawImageError = null;
            try {
                await m.getPipeline('feature-extraction');
            } catch (e) {
                pipelineError = { code: e?.code ?? null, message: String(e?.message || '') };
            }
            try {
                await m.getRawImage(${JSON.stringify(TINY_PNG_B64)});
            } catch (e) {
                rawImageError = { code: e?.code ?? null, message: String(e?.message || '') };
            }
            console.log(JSON.stringify({ pipelineError, rawImageError }));
        `;
        const out = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', code], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const r = JSON.parse(out.trim().split('\n').pop());
        expect(r.pipelineError?.code).toBe('LOCAL_INFERENCE_UNAVAILABLE');
        expect(r.pipelineError?.message).toMatch(/WebAssembly|JITless|unavailable/i);
        expect(r.rawImageError?.code).toBe('LOCAL_INFERENCE_UNAVAILABLE');
        expect(r.rawImageError?.message).toMatch(/WebAssembly|JITless|unavailable/i);
    });
});
