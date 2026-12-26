import { describe, expect, jest, test } from '@jest/globals';
import { ENGINE_DUMP_ENTRY, ENGINE_META_ENTRY, SCRATCH_HANDLE_PREFIX } from '../../src/storage/engine-backup-entries.js';
import { logEngineError } from '../../src/storage/engine-logger.js';
import { ConflictError, NotFoundError } from '../../src/storage/errors.js';
import { maybeFailFast } from '../../src/storage/fail-fast.js';
import { decodePresetRecordRelativePath, encodePresetRecordRelativePath } from '../../src/storage/preset-paths.js';
import { buildSidecarFilename, parseSidecarFilename } from '../../src/storage/engines/sidecar-naming.js';

describe('storage errors', () => {
    test('ConflictError carries a code and message', () => {
        const err = new ConflictError('integrity_mismatch', { expected: 'a', actual: 'b' });
        expect(err).toBeInstanceOf(Error);
        expect(err.name).toBe('ConflictError');
        expect(err.code).toBe('integrity_mismatch');
        expect(err.details).toEqual({ expected: 'a', actual: 'b' });
    });

    test('NotFoundError carries a resource description', () => {
        const err = new NotFoundError('chat', { handle: 'u', name: 'x' });
        expect(err).toBeInstanceOf(Error);
        expect(err.name).toBe('NotFoundError');
        expect(err.resource).toBe('chat');
        expect(err.details).toEqual({ handle: 'u', name: 'x' });
    });
});

describe('engine-backup-entries', () => {
    test('exports stable sentinel filenames', () => {
        expect(ENGINE_META_ENTRY).toBe('_engine_meta.json');
        expect(ENGINE_DUMP_ENTRY).toBe('_engine_dump.bin');
    });

    test('SCRATCH_HANDLE_PREFIX is the underscore-leading namespace', () => {
        expect(SCRATCH_HANDLE_PREFIX).toBe('_xrestore_');
        expect(SCRATCH_HANDLE_PREFIX.startsWith('_')).toBe(true);
    });
});

describe('logEngineError', () => {
    let errSpy;
    beforeEach(() => { errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => { errSpy.mockRestore(); });

    test('writes a single line with engine, op, handle, code, message', () => {
        const err = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
        logEngineError('mysql', 'ping', 'alice', err);
        expect(errSpy).toHaveBeenCalledTimes(1);
        const line = errSpy.mock.calls[0][0];
        expect(line).toMatch(/^\[storage:mysql\] op=ping handle=alice err=ECONNREFUSED: connection refused$/);
    });

    test('substitutes "-" when handle is null/undefined', () => {
        logEngineError('postgres', 'acquire', null, new Error('pool exhausted'));
        expect(errSpy.mock.calls[0][0]).toMatch(/handle=- /);
    });

    test('falls back to err.name when code is missing', () => {
        const err = new Error('boom');
        err.name = 'CustomError';
        logEngineError('sqlite', 'tx', 'bob', err);
        expect(errSpy.mock.calls[0][0]).toContain('err=CustomError');
    });

    test('appends meta object as second console.error arg when non-empty and omits when empty', () => {
        logEngineError('mysql', 'tx', 'alice', new Error('x'), { retries: 3 });
        expect(errSpy.mock.calls[0][1]).toEqual({ retries: 3 });
        logEngineError('mysql', 'tx', 'alice', new Error('x'));
        expect(errSpy.mock.calls[1].length).toBe(1);
    });
});

describe('preset declared path formats', () => {
    const dirKey = 'openAI_Settings';
    const typed = text => `.luker-preset-records/v1/${Buffer.from(text).toString('hex').match(/.{1,120}/g).join('/')}/value.json`;

    test.each([
        ['A.json', { kind: 'preset', dirKey, name: 'A' }],
        ['A.luker-state.n.json', { kind: 'preset-state', dirKey, name: 'A', namespace: 'n' }],
        ['A.luker-state.n.luker-state.m.json', { kind: 'preset-state', dirKey, name: 'A', namespace: 'n.luker-state.m' }],
        ['.luker-state.n.json', { kind: 'preset', dirKey, name: '.luker-state.n' }],
        ['A.luker-state..json', { kind: 'preset', dirKey, name: 'A.luker-state.' }],
    ])('legacy %s retains its published descriptor', (relative, expected) => {
        expect(decodePresetRecordRelativePath(dirKey, relative)).toEqual(expected);
    });

    test.each([
        { kind: 'preset', dirKey, name: 'A.luker-state.n' },
        { kind: 'preset-state', dirKey, name: 'A.luker-state.n', namespace: 'm' },
        { kind: 'preset-state', dirKey, name: '', namespace: '' },
        { kind: 'preset-state', dirKey, name: 'A.json', namespace: 'n' },
        { kind: 'preset-state', dirKey, name: '../name', namespace: 'n/\0\\x' },
        { kind: 'preset-state', dirKey, name: '\ud800', namespace: 'é'.repeat(128) },
    ])('the canonical writer preserves the complete tuple %j', record => {
        const relative = encodePresetRecordRelativePath(record);
        expect(decodePresetRecordRelativePath(dirKey, relative)).toEqual(record);
        expect(relative.split('/').every(segment => Buffer.byteLength(segment) <= 255)).toBe(true);
    });

    test.each([
        '.luker-preset-records/v2/00/value.json',
        '.luker-preset-records/v1/FF/value.json',
        typed('[ "preset", "openAI_Settings", "A" ]'),
        typed('["preset","novelAI_Settings","A"]'),
        typed('["preset-state","openAI_Settings","A"]'),
        '.luker-preset-records/v1/c0af/value.json',
    ])('present invalid typed path %s never becomes a legacy resource', relative => {
        expect(() => decodePresetRecordRelativePath(dirKey, relative)).toThrow();
    });
});

describe('storage.failFast startup probe', () => {
    test('calls process.exit(1) when ping fails and failFast=true', async () => {
        const fakeEngine = {
            kind: 'mysql',
            ping: async () => {
                throw Object.assign(new Error('boom'), { code: 'ECONNREFUSED' });
            },
        };
        const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
            throw new Error('exit-called');
        });
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await expect(maybeFailFast(fakeEngine, true)).rejects.toThrow('exit-called');
            expect(exitSpy).toHaveBeenCalledWith(1);
        } finally {
            exitSpy.mockRestore();
            errSpy.mockRestore();
        }
    });

    test('no-op when failFast=false even if ping would fail', async () => {
        let pingCalled = false;
        const fakeEngine = {
            kind: 'mysql',
            ping: async () => { pingCalled = true; throw new Error('boom'); },
        };
        await expect(maybeFailFast(fakeEngine, false)).resolves.toBeUndefined();
        expect(pingCalled).toBe(false);
    });

    test('no-op when failFast=true and ping succeeds', async () => {
        const fakeEngine = { kind: 'fs', ping: async () => {} };
        await expect(maybeFailFast(fakeEngine, true)).resolves.toBeUndefined();
    });
});

describe('sidecar-naming', () => {
    test('build composes base + namespace + extension', () => {
        expect(buildSidecarFilename('chat42', 'memory-graph')).toBe('chat42.luker-state.memory-graph.json');
    });

    test('parse extracts namespace given a known base', () => {
        expect(parseSidecarFilename('preset_foo.luker-state.search-tools.json', 'preset_foo'))
            .toBe('search-tools');
        expect(parseSidecarFilename('other.luker-state.x.json', 'preset_foo')).toBeNull();
        expect(parseSidecarFilename('preset_foo.json', 'preset_foo')).toBeNull();
    });

    test('parse handles namespace containing dots', () => {
        expect(parseSidecarFilename('chat.luker-state.a.b.c.json', 'chat')).toBe('a.b.c');
    });
});
