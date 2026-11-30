import { test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const JIMP_URL = pathToFileURL(resolve(REPO_ROOT, 'src/jimp.js')).href;
const PNG = resolve(REPO_ROOT, 'default/content/default_Seraphina.png');

test('jimp decodes and re-encodes a PNG under --jitless', () => {
    const code = `
        const { Jimp } = await import(${JSON.stringify(JIMP_URL)});
        const fs = await import('node:fs');
        const img = await Jimp.read(fs.readFileSync(${JSON.stringify(PNG)}));
        const out = await img.getBuffer('image/png');
        console.log(JSON.stringify({ w: img.bitmap.width, h: img.bitmap.height, bytes: out.length }));
    `;
    const out = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', code], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
    const r = JSON.parse(out.trim().split('\n').pop());
    expect(r.w).toBeGreaterThan(0);
    expect(r.h).toBeGreaterThan(0);
    expect(r.bytes).toBeGreaterThan(0);
});

test('jimp encodes and decodes a JPEG under --jitless', () => {
    const code = `
        const { Jimp } = await import(${JSON.stringify(JIMP_URL)});
        const fs = await import('node:fs');
        const img = await Jimp.read(fs.readFileSync(${JSON.stringify(PNG)}));
        const jpeg = await img.getBuffer('image/jpeg');
        const back = await Jimp.read(jpeg);
        console.log(JSON.stringify({ w: back.bitmap.width, h: back.bitmap.height, bytes: jpeg.length }));
    `;
    const out = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', code], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
    const r = JSON.parse(out.trim().split('\n').pop());
    expect(r.w).toBeGreaterThan(0);
    expect(r.h).toBeGreaterThan(0);
    expect(r.bytes).toBeGreaterThan(0);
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
