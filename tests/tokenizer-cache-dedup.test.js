import { describe, test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { getTiktokenTokenizer } from '../src/endpoints/tokenizers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TIKTOKEN_ADAPTER_URL = pathToFileURL(resolve(REPO_ROOT, 'src/tiktoken-adapter.js')).href;

function runTrackedSubprocess(bodyCode, { env = {} } = {}) {
    const script = `
        import { registerHooks } from 'node:module';
        const resolved = [];
        registerHooks({
            resolve(specifier, context, nextResolve) {
                resolved.push(specifier);
                return nextResolve(specifier, context);
            },
        });
        ${bodyCode}
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        encoding: 'utf8',
    });
    return JSON.parse(out.trim().split('\n').pop());
}

describe('tiktoken encoding deduplication and lazy loading', () => {
    test('getTiktokenTokenizer shares a single instance across models using the same BPE encoding', () => {
        const o1 = getTiktokenTokenizer('o1');
        const gpt4o = getTiktokenTokenizer('gpt-4o');
        expect(o1).toBe(gpt4o);

        const gpt4 = getTiktokenTokenizer('gpt-4');
        const gpt432k = getTiktokenTokenizer('gpt-4-32k');
        const gpt35 = getTiktokenTokenizer('gpt-3.5-turbo');
        const gpt35Old = getTiktokenTokenizer('gpt-3.5-turbo-0301');
        const instruct = getTiktokenTokenizer('gpt-3.5-turbo-instruct');
        expect(gpt4).toBe(gpt432k);
        expect(gpt4).toBe(gpt35);
        expect(gpt4).toBe(gpt35Old);
        expect(gpt4).toBe(instruct);
        expect(gpt4).not.toBe(gpt4o);

        const davinci3 = getTiktokenTokenizer('text-davinci-003');
        const cushman = getTiktokenTokenizer('code-cushman-001');
        expect(davinci3).toBe(cushman);
        expect(davinci3).not.toBe(gpt4);

        const davinci1 = getTiktokenTokenizer('text-davinci-001');
        const similarity = getTiktokenTokenizer('text-similarity-davinci-001');
        expect(davinci1).toBe(similarity);
        expect(davinci1).not.toBe(davinci3);

        expect(Array.from(o1.encode('hello world'))).toEqual(Array.from(gpt4o.encode('hello world')));
        expect(Array.from(gpt4.encode('hello world'))).toEqual(Array.from(gpt35.encode('hello world')));
    });

    test('importing src/tiktoken-adapter.js defers loading tiktoken/lite and js-tiktoken/lite until first use', () => {
        const defaultRun = runTrackedSubprocess(`
            const mod = await import(${JSON.stringify(TIKTOKEN_ADAPTER_URL)});
            const beforeUse = [...resolved];
            const tok = mod.createTiktokenTokenizer('gpt-4o');
            const tokenCount = tok.encode('hello').length;
            console.log(JSON.stringify({ beforeUse, afterUse: resolved, tokenCount }));
        `, { env: { LUKER_NATIVE_DISABLE: '1' } });
        expect(defaultRun.beforeUse).not.toContain('tiktoken');
        expect(defaultRun.beforeUse).not.toContain('tiktoken/lite');
        expect(defaultRun.beforeUse).not.toContain('js-tiktoken');
        expect(defaultRun.beforeUse).not.toContain('js-tiktoken/lite');
        expect(defaultRun.afterUse).toContain('tiktoken/lite');
        expect(defaultRun.afterUse).not.toContain('tiktoken');
        expect(defaultRun.afterUse).not.toContain('js-tiktoken');
        expect(defaultRun.afterUse).not.toContain('js-tiktoken/lite');
        expect(defaultRun.tokenCount).toBeGreaterThan(0);

        const jitlessRun = runTrackedSubprocess(`
            const mod = await import(${JSON.stringify(TIKTOKEN_ADAPTER_URL)});
            const beforeUse = [...resolved];
            const tok = mod.createTiktokenTokenizer('gpt-4o');
            const tokenCount = tok.encode('hello').length;
            console.log(JSON.stringify({ beforeUse, afterUse: resolved, tokenCount }));
        `, { env: { LUKER_FORCE_JITLESS: '1', LUKER_NATIVE_DISABLE: '1' } });
        expect(jitlessRun.beforeUse).not.toContain('tiktoken');
        expect(jitlessRun.beforeUse).not.toContain('tiktoken/lite');
        expect(jitlessRun.beforeUse).not.toContain('js-tiktoken');
        expect(jitlessRun.beforeUse).not.toContain('js-tiktoken/lite');
        expect(jitlessRun.afterUse).toContain('js-tiktoken/lite');
        expect(jitlessRun.afterUse).not.toContain('js-tiktoken');
        expect(jitlessRun.afterUse).not.toContain('tiktoken');
        expect(jitlessRun.afterUse).not.toContain('tiktoken/lite');
        expect(jitlessRun.tokenCount).toBeGreaterThan(0);
    });
});
