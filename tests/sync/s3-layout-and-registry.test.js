import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { normalizeS3Settings, objectKey, newPackName, validateHead, encodeHead, decodeHead } from '../../src/sync/backends/s3/layout.js';
import {
    createS3BackendEntry, patchS3BackendEntry, readRegistry, recordLastSync, removeBackendCompletely,
    sanitizeRegistryForClient, setBackendSettings, setDeviceLabel, setSchedule,
} from '../../src/sync/state.js';
import { normalizeDeviceLabel } from '../../src/sync/device-label.js';

describe('S3 namespace settings & head v1 layout', () => {
    const settings = () => ({
        endpoint: 'https://example.com/base', region: 'test-region', bucket: 'test-bucket',
        prefix: '/team/sync/', accessKeyId: 'access', secretAccessKey: 'secret',
        forcePathStyle: true, label: 'Device', passphrase: 'phrase', categories: ['chats'],
    });
    const head = () => ({ v: 1, commit: 'a'.repeat(40), packs: [{ name: 'b'.repeat(32), size: 41 }], compactedFrom: [] });
    const rejects = (fn, code) => expect(fn).toThrow(expect.objectContaining({ code }));

    test('normalizes only outer prefix slashes, joins names once, and generates 128-bit hex pack names', () => {
        expect(normalizeS3Settings(settings())).toEqual({ ...settings(), prefix: 'team/sync', stripIfMatchQuotes: false });
        for (const prefix of ['', '/', '///']) expect(normalizeS3Settings({ ...settings(), prefix }).prefix).toBe('');
        expect(objectKey({ prefix: '/team/sync/' }, 'head')).toBe('team/sync/head');
        expect(objectKey({ prefix: '' }, 'head')).toBe('head');
        expect(objectKey({ prefix: 'team' }, `packs/${'b'.repeat(32)}`)).toBe(`team/packs/${'b'.repeat(32)}`);
        expect(objectKey({ prefix: 'team' }, `.probe/${'c'.repeat(32)}`)).toBe(`team/.probe/${'c'.repeat(32)}`);
        expect(normalizeS3Settings({ ...settings(), endpoint: 'http://example.com/base/' }).endpoint).toBe('http://example.com/base/');

        const a = newPackName();
        const b = newPackName();
        expect(a).toMatch(/^[a-f0-9]{32}$/);
        expect(b).toMatch(/^[a-f0-9]{32}$/);
        expect(a).not.toBe(b);
    });

    test('rejects coercion and unsafe paths before normalization', () => {
        for (const field of ['endpoint', 'region', 'bucket', 'prefix', 'accessKeyId', 'secretAccessKey', 'label', 'passphrase']) {
            for (const value of [null, 123, [], {}, true]) rejects(() => normalizeS3Settings({ ...settings(), [field]: value }), 'S3_SETTINGS_INVALID');
        }
        for (const value of [0, 1, 'true', null, {}]) rejects(() => normalizeS3Settings({ ...settings(), forcePathStyle: value }), 'S3_SETTINGS_INVALID');
        for (const value of [0, 1, 'true', null, {}]) rejects(() => normalizeS3Settings({ ...settings(), stripIfMatchQuotes: value }), 'S3_SETTINGS_INVALID');
        expect(normalizeS3Settings({ ...settings(), stripIfMatchQuotes: true }).stripIfMatchQuotes).toBe(true);
        for (const value of [[], ['unknown'], [1], Array(1), 'chats', null]) rejects(() => normalizeS3Settings({ ...settings(), categories: value }), 'S3_SETTINGS_INVALID');
        for (const prefix of ['a//b', 'a/./b', '..', 'a/../b', 'a\\b', 'a\u0000b', 'a\nb']) rejects(() => normalizeS3Settings({ ...settings(), prefix }), 'S3_SETTINGS_INVALID');
        for (const endpoint of ['ftp://example.com', 'https://user:pass@example.com', 'https://example.com/?a', 'https://example.com/#x', 'not a URL']) rejects(() => normalizeS3Settings({ ...settings(), endpoint }), 'S3_SETTINGS_INVALID');
        for (const relative of ['/head', '../head', 'a//b', 'packs/../head', 'a\\b']) expect(() => objectKey({ prefix: 'team' }, relative)).toThrow();
    });

    test('S3 head v1 encodes canonically, accepts long histories, and rejects malformed inputs', () => {
        const input = head();
        const bytes = encodeHead({ compactedFrom: [], packs: input.packs, commit: input.commit, v: 1 });
        expect(Buffer.isBuffer(bytes)).toBe(true);
        expect(bytes.toString()).toBe('{"v":1,"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","packs":[{"name":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","size":41}],"compactedFrom":[]}');
        expect(decodeHead(bytes)).toEqual(input);
        expect(validateHead(input)).toEqual(input);

        const longHead = { ...head(), packs: Array.from({ length: 10001 }, (_, index) => ({ name: index.toString(16).padStart(32, '0'), size: Number.MAX_SAFE_INTEGER })) };
        expect(decodeHead(encodeHead(longHead))).toEqual(longHead);

        for (const patch of [
            { v: undefined }, { v: '1' }, { v: 1.5 }, { commit: 'A'.repeat(40) }, { commit: 123 },
            { packs: null }, { compactedFrom: ['a'.repeat(40)] }, { extra: true },
            { packs: [{ name: '../head', size: 41 }] }, { packs: [{ name: 'B'.repeat(32), size: 41 }] },
            { packs: [{ name: 'b'.repeat(32), size: 40 }] }, { packs: [{ name: 'b'.repeat(32), size: 41.5 }] },
            { packs: [{ name: 'b'.repeat(32), size: Number.MAX_SAFE_INTEGER + 1 }] },
            { packs: [{ name: 'b'.repeat(32), size: '41' }] }, { packs: [{ name: 'b'.repeat(32), size: 41, extra: true }] },
            { packs: [head().packs[0], head().packs[0]] },
        ]) {
            rejects(() => validateHead({ ...head(), ...patch }), 'S3_HEAD_INVALID');
            rejects(() => encodeHead({ ...head(), ...patch }), 'S3_HEAD_INVALID');
        }
        rejects(() => validateHead({ v: 2, packs: 'bad', extra: true }), 'S3_FORMAT_UNSUPPORTED');
        rejects(() => decodeHead(Buffer.from('{')), 'S3_HEAD_INVALID');
        rejects(() => decodeHead(Buffer.from([0xff])), 'S3_HEAD_INVALID');
        rejects(() => decodeHead('{"v":1}'), 'S3_HEAD_INVALID');
        rejects(() => decodeHead(Buffer.from('{"v":2,"packs":null}')), 'S3_FORMAT_UNSUPPORTED');
    });
});

describe('S3 registry persistence & sanitization', () => {
    let userRoot;
    const backendId = `s3-${'a'.repeat(32)}`;
    const settings = () => ({
        endpoint: 'http://localhost:9000', region: 'us-east-1', bucket: 'registry', prefix: 'namespace',
        forcePathStyle: true, stripIfMatchQuotes: false, accessKeyId: 'private-access',
        secretAccessKey: 'private-secret', keyId: 'a'.repeat(16), derivedKey: randomBytes(32).toString('base64'),
    });
    const create = s3 => createS3BackendEntry({ userRoot, backendId, label: 'Original', categories: ['worlds'], s3 });

    beforeEach(() => { userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's3-registry-')); });
    afterEach(() => fs.rmSync(userRoot, { recursive: true, force: true }));

    test('private atomic entry is mode 0600, client output is allowlisted, and stripIfMatchQuotes defaults/persists', async () => {
        const s3 = settings();
        delete s3.stripIfMatchQuotes;
        const entry = await create(s3);
        expect(entry.s3).toEqual({ ...s3, stripIfMatchQuotes: false });
        expect(fs.statSync(path.join(userRoot, '.sync/state.json')).mode & 0o777).toBe(0o600);

        const shown = sanitizeRegistryForClient(await readRegistry({ userRoot }));
        expect(shown.backends[backendId].s3.hasCredentials).toBe(true);
        expect(shown.backends[backendId].s3.stripIfMatchQuotes).toBe(false);
        for (const secret of [s3.accessKeyId, s3.secretAccessKey, s3.derivedKey, 'passphrase']) {
            expect(JSON.stringify(shown)).not.toContain(secret);
        }
        const expectedS3 = { ...entry.s3 };
        entry.s3.secretAccessKey = 'mutated-return';
        expect((await readRegistry({ userRoot })).backends[backendId].s3.secretAccessKey).toBe(s3.secretAccessKey);

        const patched = await patchS3BackendEntry({ userRoot, backendId, expectedS3, s3Patch: { stripIfMatchQuotes: true } });
        expect(patched.s3.stripIfMatchQuotes).toBe(true);
        expect(sanitizeRegistryForClient(await readRegistry({ userRoot })).backends[backendId].s3.stripIfMatchQuotes).toBe(true);
    });

    test('prepared patch retains latest unrelated settings and sync outcome', async () => {
        const s3 = settings(); await create(s3);
        await Promise.all([
            recordLastSync({ userRoot, backendId, success: { head: 'b'.repeat(40) } }),
            setSchedule({ userRoot, idleSeconds: 21, pollSeconds: 89 }),
            setDeviceLabel({ userRoot, label: '  My\n Device  ' }),
            setBackendSettings({ userRoot, backendId, label: 'Latest', categories: ['characters'] }),
            patchS3BackendEntry({ userRoot, backendId, expectedS3: { ...s3, prefix: '/namespace/' }, s3Patch: { region: 'changed' } }),
        ]);
        const registry = await readRegistry({ userRoot });
        expect(registry.schedule).toEqual({ idleSeconds: 21, pollSeconds: 89 });
        expect(registry.device.label).toBe(normalizeDeviceLabel('  My\n Device  '));
        expect(registry.backends[backendId]).toMatchObject({ label: 'Latest', categories: ['characters'], lastSync: { head: 'b'.repeat(40) }, s3: { region: 'changed' } });
    });

    test.each([{}, { accessKeyId: '', secretAccessKey: '' }])('omitted or blank credential pair retains private fields: %j', async s3Patch => {
        const s3 = settings(); await create(s3);
        expect((await patchS3BackendEntry({ userRoot, backendId, expectedS3: s3, s3Patch })).s3).toEqual(s3);
    });

    test.each([
        { accessKeyId: 'replacement' }, { secretAccessKey: 'replacement' }, { accessKeyId: '', secretAccessKey: 'replacement' },
        { phrase: 'secret' }, { passphrase: 'secret' }, { unknown: 'secret' }, { bucket: 'other' }, { prefix: 'other' }, { stripIfMatchQuotes: 'yes' },
    ])('invalid replacement leaves entry and ledger unchanged: %j', async s3Patch => {
        const s3 = settings(); await create(s3);
        const ledger = path.join(userRoot, '.sync', backendId, 's3-packs.json');
        fs.mkdirSync(path.dirname(ledger), { recursive: true });
        fs.writeFileSync(ledger, 'fixture-owned-ledger');
        const before = fs.readFileSync(path.join(userRoot, '.sync/state.json'), 'utf8');
        await expect(patchS3BackendEntry({ userRoot, backendId, expectedS3: s3, s3Patch })).rejects.toMatchObject({ code: 'S3_SETTINGS_INVALID' });
        expect(fs.readFileSync(path.join(userRoot, '.sync/state.json'), 'utf8')).toBe(before);
        expect(fs.readFileSync(ledger, 'utf8')).toBe('fixture-owned-ledger');
    });

    test('explicit fields patch fresh state, stale/removed/colliding/invalid mutations reject, and assertAlive guards writes', async () => {
        const s3 = settings(); await create(s3);
        await expect(create(s3)).rejects.toMatchObject({ code: 'BACKEND_ID_OCCUPIED' });
        for (const invalid of [{ ...s3, accessKeyId: '' }, { ...s3, secretAccessKey: '' }, { ...s3, passphrase: 'never-store' }]) {
            await expect(createS3BackendEntry({ userRoot, backendId: `s3-${randomBytes(16).toString('hex')}`, label: '', categories: ['worlds'], s3: invalid }))
                .rejects.toMatchObject({ code: 'S3_SETTINGS_INVALID' });
        }
        await expect(createS3BackendEntry({ userRoot, backendId: 's3-short', label: '', categories: ['worlds'], s3 }))
            .rejects.toMatchObject({ code: 'INVALID_BACKEND_ID' });

        await expect(patchS3BackendEntry({
            userRoot, backendId, expectedS3: s3, s3Patch: { region: 'never-commit' },
            assertAlive: () => { throw Object.assign(new Error('removed'), { code: 'UNKNOWN_BACKEND' }); },
        })).rejects.toMatchObject({ code: 'UNKNOWN_BACKEND' });
        expect((await readRegistry({ userRoot })).backends[backendId].s3).toEqual(s3);

        const next = await patchS3BackendEntry({ userRoot, backendId, expectedS3: s3, s3Patch: { accessKeyId: 'new-access', secretAccessKey: 'new-secret' }, label: 'Explicit' });
        await expect(patchS3BackendEntry({ userRoot, backendId, expectedS3: s3, s3Patch: { derivedKey: randomBytes(32).toString('base64') } }))
            .rejects.toMatchObject({ code: 'S3_SETTINGS_CHANGED' });
        expect((await readRegistry({ userRoot })).backends[backendId]).toEqual(next);

        await removeBackendCompletely({ userRoot, backendId });
        await expect(patchS3BackendEntry({ userRoot, backendId, expectedS3: next.s3, s3Patch: {} }))
            .rejects.toMatchObject({ code: 'UNKNOWN_BACKEND' });
        expect((await readRegistry({ userRoot })).backends).toEqual({});
    });
});
