import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';

import { authorForDevice, deviceLabelForCommit } from '../../../src/sync/pipeline/commit-provenance.js';
import { ensureShadowRepo, snapshotLiveToShadow } from '../../../src/sync/shadow.js';
import { atomicFs } from '../../../src/sync/pipeline/atomic-fs.js';
import {
    CONFLICTS_PATH, NOTICES_PATH, parseEntries, serializeEntries, mergeEntryMaps, readEntries, writeEntries,
} from '../../../src/sync/pipeline/conflict-records.js';
import { journalPath, writeReconcileJournal, readReconcileJournal, deleteReconcileJournal } from '../../../src/sync/pipeline/reconcile-journal.js';
import {
    snapshotCategoriesPath, readSnapshotCategories, writeSnapshotCategories, markCategoriesSynced,
} from '../../../src/sync/pipeline/snapshot-categories.js';
import { makeUserDirs } from '../_lib/user-dirs.js';
import { commitFiles } from '../_lib/commits.js';

describe('commit provenance', () => {
    let userRoot, gitdir, directories;
    beforeEach(async () => {
        userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-provenance-'));
        directories = makeUserDirs(userRoot);
        ({ gitDir: gitdir } = await ensureShadowRepo({ userRoot, peerId: 'p' }));
    });
    afterEach(() => fs.rmSync(userRoot, { recursive: true, force: true }));

    test.each([
        ['Desk', 'Desk', 'RGVzaw'],
        ['  平板\t<家>\n\u0000\u200b ', '平板 <家>', '5bmz5p2_IDzlrrY-'],
        ['a'.repeat(300), 'a'.repeat(255), Buffer.from('a'.repeat(255)).toString('base64url')],
    ])('normalizes and safely round trips %s', async (input, label, encoded) => {
        const author = authorForDevice(input);
        expect(author).toEqual({ name: `Luker Device v1 ${encoded}`, email: 'device@luker.local' });
        const oid = await commitFiles(gitdir, { 'worlds/w.json': '{}' }, [], author);
        expect(await deviceLabelForCommit({ gitdir, oid })).toBe(label);
    });

    test.each([
        ['historical', 'Desk', 'device@luker.local'],
        ['wrong email', 'Luker Device v1 RGVzaw', 'sync@luker.local'],
        ['wrong version', 'Luker Device v2 RGVzaw', 'device@luker.local'],
        ...['', 'RGVzaw==', 'RGVzax', 'RGVzaw+', '_w', 'IERlc2s', 'QQBC', Buffer.from('a'.repeat(256)).toString('base64url')].map(encoded => [encoded, `Luker Device v1 ${encoded}`, 'device@luker.local']),
        ['generic', 'Luker Sync', 'sync@luker.local'],
    ])('rejects %s provenance without guessing identity', async (_case, name, email) => {
        const oid = await commitFiles(gitdir, { 'worlds/w.json': '{}' }, [], { name, email });
        expect(await deviceLabelForCommit({ gitdir, oid })).toBe('Luker Sync');
    });

    test('empty labels create generic authors and snapshots retain immutable provenance on relabel', async () => {
        expect(authorForDevice(' \u0000\u200b ')).toEqual({ name: 'Luker Sync', email: 'sync@luker.local' });
        fs.mkdirSync(directories.worlds, { recursive: true });
        fs.writeFileSync(path.join(directories.worlds, 'w.json'), 'one');
        const snapshot = deviceLabel => snapshotLiveToShadow({ userRoot, peerId: 'p', directories, enabledCategoryIds: ['worlds'], deviceLabel });
        const first = await snapshot('Origin <家>');
        expect(await deviceLabelForCommit({ gitdir, oid: first.oid })).toBe('Origin <家>');
        expect(await snapshot('Relabeled')).toEqual({ oid: first.oid, committed: false });
        fs.writeFileSync(path.join(directories.worlds, 'w.json'), 'two');
        const next = await snapshot('Relabeled');
        expect(next.oid).not.toBe(first.oid);
        expect(await deviceLabelForCommit({ gitdir, oid: next.oid })).toBe('Relabeled');
        const { commit } = await git.readCommit({ fs: atomicFs, gitdir, oid: next.oid });
        expect(commit.committer).toEqual({ name: 'Luker Sync', email: 'sync@luker.local', timestamp: commit.author.timestamp, timezoneOffset: commit.author.timezoneOffset });
    });
});

describe('conflict & notice records', () => {
    const OID = c => c.repeat(40);
    const e = (createdAt, extra = {}) => ({ kept: OID('a'), ours: OID('b'), theirs: OID('c'), oursDevice: 'A', theirsDevice: 'B', mergeParents: [OID('d'), OID('e')], createdAt, ...extra });
    const bytes = value => Buffer.from(JSON.stringify(value));

    test('mergeEntryMaps handles removals, additions, one-sided updates, ties, and __proto__ keys', () => {
        expect(mergeEntryMaps({ p: e('1') }, {}, { p: e('1') })).toEqual({});
        expect(mergeEntryMaps({ p: e('1') }, { p: e('1', { kept: OID('f') }) }, {})).toEqual({});
        expect(mergeEntryMaps({ p: e('1') }, {}, {})).toEqual({});

        const later = e('2026-10-13T11:00:00.000Z', { theirs: OID('9') });
        expect(mergeEntryMaps({}, { p: e('2026-10-13T10:00:00.000Z') }, { p: later })).toEqual({ p: later });
        expect(mergeEntryMaps({}, { p: e('1') }, { p: e('1') })).toEqual({ p: e('1') });
        expect(mergeEntryMaps({ p: e('1') }, { p: e('1') }, { p: e('1', { kept: OID('7') }) })).toEqual({ p: e('1', { kept: OID('7') }) });

        const o = e('2', { kept: OID('5') });
        const t = e('2', { kept: OID('6') });
        expect(mergeEntryMaps({ p: e('1') }, { p: o }, { p: t })).toEqual({ p: o });
        expect(mergeEntryMaps({ p: e('1') }, { p: o }, { p: e('3', { kept: OID('6') }) }).p.kept).toBe(OID('6'));

        const ours = parseEntries(Buffer.from(`{"entries":{"__proto__":${JSON.stringify(e('1'))}}}`), 'conflicts');
        const merged = mergeEntryMaps({}, ours, {});
        expect(Object.keys(merged)).toEqual(['__proto__']);
        expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    });

    test('parseEntries/serializeEntries validate shapes, drop hostile paths/targets, and classify notices', () => {
        expect(() => parseEntries(Buffer.from('not json'), 'conflicts')).toThrow(expect.objectContaining({ code: 'PENDING_DOCUMENT_INVALID' }));
        expect(() => parseEntries(Buffer.from('{"entries":[]}'), 'conflicts')).toThrow(expect.objectContaining({ code: 'PENDING_DOCUMENT_INVALID' }));
        expect(parseEntries(null, 'notices')).toEqual({});
        expect(() => parseEntries(null, 'bogus')).toThrow('unknown sync record kind: bogus');
        expect(() => parseEntries(bytes({ entries: { a: e('1') } }), 'bogus')).toThrow('unknown sync record kind: bogus');

        const parsed = parseEntries(bytes({
            entries: {
                '../outside.json': e('1'),
                'worlds/../x.json': e('1'),
                '.luker-sync': e('1'),
                '.luker-sync/conflicts.json': e('1'),
                '.luker-sync/x/y.json': e('1'),
                '.luker-sync-other/ok.json': e('1'),
                'worlds/bad-oid.json': e('1', { ours: 'not-an-oid' }),
                'worlds/bad-label.json': e('1', { oursDevice: { html: '<img src=x onerror=alert(1)>' } }),
                'worlds/ok.json': e('1', { theirsDevice: '<b>Phone</b>' }),
            },
        }), 'conflicts');
        expect(Object.keys(parsed).sort()).toEqual(['.luker-sync-other/ok.json', 'worlds/ok.json']);
        expect(parsed['worlds/ok.json'].theirsDevice).toBe('<b>Phone</b>');

        const target = { kind: 'character', avatar: 'S.png', name: 'c' };
        const notices = parseEntries(bytes({
            entries: {
                'chats/S/a.jsonl': { chat: 'chats/S/c.jsonl', device: 'Phone', createdAt: '1', target },
                'chats/S/b.jsonl': { kind: 'fork', chat: 'chats/S/c.jsonl', device: 'Phone', createdAt: '1', target },
                'group chats/b.jsonl': { chat: 'chats/S/c.jsonl', device: 'Phone', createdAt: '1', target: { kind: 'group', groupId: null, name: 'b' } },
                'group chats/bad.jsonl': { chat: '.luker-sync', device: 'Phone', createdAt: '1', target: { kind: 'group', groupId: null, name: 'b' } },
                'chats/S/c.jsonl': { kind: 'restored', device: 'Phone', createdAt: '1', target },
                'chats/S/d.jsonl': { kind: 'restored', device: 'Phone', createdAt: '1', target: { kind: 'script', name: 'd' } },
                'chats/S/e.jsonl': { kind: 'moved', chat: 'chats/S/c.jsonl', device: 'Phone', createdAt: '1', target },
                'chats/S/f.jsonl': { kind: 'restored', device: 'Phone', deletedBy: 'Desk', createdAt: '1', target },
                'chats/S/g.jsonl': { kind: 'restored', device: 'Phone', deletedBy: 7, createdAt: '1', target },
                'chats/S/h.jsonl': { chat: '../d.jsonl', device: 'Phone', createdAt: '1', target },
            },
        }), 'notices');
        expect(Object.keys(notices).sort()).toEqual(['chats/S/a.jsonl', 'chats/S/b.jsonl', 'chats/S/c.jsonl', 'chats/S/f.jsonl', 'group chats/b.jsonl']);
        expect(notices['chats/S/a.jsonl'].kind).toBe('fork');
        expect(notices['chats/S/f.jsonl']).toEqual({ kind: 'restored', device: 'Phone', deletedBy: 'Desk', createdAt: '1', target });

        const text = serializeEntries({ b: e('1'), a: e('2') }).toString('utf8');
        expect(Object.keys(JSON.parse(text).entries)).toEqual(['a', 'b']);
        expect(parseEntries(Buffer.from(text), 'conflicts')).toEqual({ a: e('2'), b: e('1') });
    });

    test('writeEntries round-trips in a shadow repository and removes empty files', async () => {
        const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-records-'));
        try {
            const { gitDir: gitdir } = await ensureShadowRepo({ userRoot, peerId: 'p' });
            const files = new Map();
            await writeEntries({ gitdir, files, path: CONFLICTS_PATH, entries: { 'worlds/w.json': e('1') } });
            expect(await readEntries({ gitdir, files, path: CONFLICTS_PATH, kind: 'conflicts' })).toEqual({ 'worlds/w.json': e('1') });
            expect(files.get(CONFLICTS_PATH).mode).toBe('100644');
            await writeEntries({ gitdir, files, path: CONFLICTS_PATH, entries: {} });
            expect(files.has(CONFLICTS_PATH)).toBe(false);
            expect(await readEntries({ gitdir, files, path: NOTICES_PATH, kind: 'notices' })).toEqual({});
        } finally {
            fs.rmSync(userRoot, { recursive: true, force: true });
        }
    });
});

describe('reconcile journal & snapshot categories persistence', () => {
    const L = 'a'.repeat(40);
    const M = 'b'.repeat(40);
    const CATS = ['characters', 'worlds'];
    let userRoot;

    beforeEach(() => { userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-pipeline-records-')); });
    afterEach(() => fs.rmSync(userRoot, { recursive: true, force: true }));

    test('reconcile journal round-trips, atomically rewrites, reads legacy v1, and validates inputs', async () => {
        const jp = journalPath({ userRoot, backendId: 'b1' });
        expect(jp).toBe(path.join(userRoot, '.sync', 'b1', 'reconcile-journal.json'));
        expect(readReconcileJournal({ userRoot, backendId: 'b1' })).toBeNull();
        await deleteReconcileJournal({ userRoot, backendId: 'b1' });

        await writeReconcileJournal({ userRoot, backendId: 'b1', base: L, target: M, categories: CATS });
        expect(readReconcileJournal({ userRoot, backendId: 'b1' })).toEqual({ base: L, target: M, categories: CATS, advanceOnSkip: false });
        expect(JSON.parse(fs.readFileSync(jp, 'utf8'))).toEqual({ version: 2, base: L, target: M, categories: CATS });

        const beforeIno = fs.statSync(jp).ino;
        await writeReconcileJournal({ userRoot, backendId: 'b1', base: null, target: M, categories: CATS, advanceOnSkip: true });
        expect(fs.statSync(jp).ino).not.toBe(beforeIno);
        expect(readReconcileJournal({ userRoot, backendId: 'b1' })).toEqual({ base: null, target: M, categories: CATS, advanceOnSkip: true });

        await deleteReconcileJournal({ userRoot, backendId: 'b1' });
        await deleteReconcileJournal({ userRoot, backendId: 'b1' });
        expect(readReconcileJournal({ userRoot, backendId: 'b1' })).toBeNull();

        fs.mkdirSync(path.dirname(jp), { recursive: true });
        fs.writeFileSync(jp, JSON.stringify({ version: 1, base: L, target: M }));
        expect(readReconcileJournal({ userRoot, backendId: 'b1' })).toEqual({ base: L, target: M, categories: null, advanceOnSkip: false });

        await expect(writeReconcileJournal({ userRoot, backendId: 'b1', base: 'nope', target: M, categories: CATS })).rejects.toThrow(TypeError);
        await expect(writeReconcileJournal({ userRoot, backendId: 'b1', base: L, target: null, categories: CATS })).rejects.toThrow(TypeError);
        await expect(writeReconcileJournal({ userRoot, backendId: 'b1', base: L, target: M })).rejects.toThrow(TypeError);
        await expect(writeReconcileJournal({ userRoot, backendId: 'b1', base: L, target: M, categories: 'worlds' })).rejects.toThrow(TypeError);
        await expect(writeReconcileJournal({ userRoot, backendId: 'b1', base: L, target: M, categories: CATS, advanceOnSkip: 'yes' })).rejects.toThrow(TypeError);

        for (const bad of [
            JSON.stringify({ version: 2, base: L, target: M, categories: CATS, advanceOnSkip: 1 }),
            '{"version":1,"base":null}',
            JSON.stringify({ version: 2, base: null, target: M, categories: [1] }),
            '{trunc',
        ]) {
            fs.writeFileSync(jp, bad);
            expect(() => readReconcileJournal({ userRoot, backendId: 'b1' })).toThrow();
        }
    });

    test('snapshot category record round-trips, upgrades v1, validates, and updates individual synced points', async () => {
        const sp = snapshotCategoriesPath({ userRoot, backendId: 'b1' });
        expect(sp).toBe(path.join(userRoot, '.sync', 'b1', 'snapshot-categories.json'));
        expect(readSnapshotCategories({ userRoot, backendId: 'b1' })).toBeNull();

        await markCategoriesSynced({ userRoot, backendId: 'b1', categories: ['worlds'], oid: M });
        expect(readSnapshotCategories({ userRoot, backendId: 'b1' })).toBeNull();

        await writeSnapshotCategories({ userRoot, backendId: 'b1', categories: ['characters', 'worlds'], syncedAt: { characters: L, worlds: L } });
        expect(readSnapshotCategories({ userRoot, backendId: 'b1' })).toEqual({ categories: ['characters', 'worlds'], syncedAt: { characters: L, worlds: L } });
        await markCategoriesSynced({ userRoot, backendId: 'b1', categories: ['worlds'], oid: M });
        expect(readSnapshotCategories({ userRoot, backendId: 'b1' })).toEqual({ categories: ['characters', 'worlds'], syncedAt: { characters: L, worlds: M } });

        await expect(writeSnapshotCategories({ userRoot, backendId: 'b1', categories: ['worlds'], syncedAt: { worlds: null } })).rejects.toThrow(TypeError);

        fs.writeFileSync(sp, JSON.stringify({ version: 1, categories: ['characters'] }));
        expect(readSnapshotCategories({ userRoot, backendId: 'b1' })).toEqual({ categories: ['characters'], syncedAt: {} });

        fs.writeFileSync(sp, JSON.stringify({ version: 1, categories: 'characters' }));
        expect(() => readSnapshotCategories({ userRoot, backendId: 'b1' })).toThrow(/unexpected shape/);
        fs.writeFileSync(sp, JSON.stringify({ version: 2, categories: ['characters'], syncedAt: { characters: 'nope' } }));
        expect(() => readSnapshotCategories({ userRoot, backendId: 'b1' })).toThrow(/unexpected shape/);
    });
});
