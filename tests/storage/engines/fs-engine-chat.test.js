import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FsEngine } from '../../../src/storage/engines/fs-engine.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { parseChatDocument } from '../../../src/storage/engines/chat-record.js';
import { ConflictError, NotFoundError, UnreadableResourceError } from '../../../src/storage/errors.js';
import { currentScopeForResources } from '../../harness/storage-scope.js';

describe('FsEngine chat handler — selected document validation', () => {
    let tmpDir, engine;
    const handle = 'u';
    let chatsDir;
    beforeEach(async () => {
        tmpDir = (await currentScopeForResources().directory('luker-fs-chat')).path;
        const userDir = path.join(tmpDir, handle);
        chatsDir = path.join(userDir, 'chats', 'TestChar');
        fs.mkdirSync(chatsDir, { recursive: true });
        engine = new FsEngine({
            directoriesByHandle: () => ({
                root: userDir,
                chats: path.join(userDir, 'chats'),
                groupChats: path.join(userDir, 'group chats'),
            }),
        });
    });

    const chatKey = (overrides = {}) => ({
        kind: 'chat', handle, charDir: 'TestChar', name: 'chat1',
        isGroup: false, groupId: undefined, ...overrides,
    });

    const plant = (name, raw) => fs.writeFileSync(path.join(chatsDir, `${name}.jsonl`), raw);

    test('get exposes corrupt/non-conformant documents without changing their bytes', async () => {
        plant('corrupt-header', '{not json\n');
        plant('corrupt-body', `${JSON.stringify({ chat_metadata: {} })}\n{not json\n`);
        plant('header-array', `${JSON.stringify([1, 2, 3])}\n`);
        plant('header-string', `${JSON.stringify('hi')}\n`);
        plant('empty-file', '');

        for (const name of ['corrupt-header', 'corrupt-body', 'header-array', 'header-string', 'empty-file']) {
            const original = fs.readFileSync(path.join(chatsDir, `${name}.jsonl`));
            await expect(engine.withTransaction(handle, async tx => tx.getResource(chatKey({ name })))).rejects.toThrow(name);
            expect(fs.readFileSync(path.join(chatsDir, `${name}.jsonl`))).toEqual(original);
        }
    });

    test('get returns null when chat file is missing', async () => {
        const got = await engine.withTransaction(handle, async (tx) => tx.getResource(chatKey({ name: 'never-written' })));
        expect(got).toBeNull();
    });

    test('deleteSidecar returns boolean', async () => {
        // Seed a parent chat so putChatState is allowed (FS doesn't enforce
        // this, but the test reads more honestly when the chat exists).
        await engine.withTransaction(handle, async (tx) =>
            tx.putResource(chatKey(), {
                header: { chat_metadata: {} }, body: [], integrity: 'x',
                updatedAt: 1, createdAt: 1,
            }));
        const missing = await engine.withTransaction(handle, async (tx) =>
            tx.deleteChatState(chatKey(), 'absent'));
        expect(missing).toBe(false);
        await engine.withTransaction(handle, async (tx) =>
            tx.putChatState(chatKey(), 'present', { v: 1 }));
        const present = await engine.withTransaction(handle, async (tx) =>
            tx.deleteChatState(chatKey(), 'present'));
        expect(present).toBe(true);
    });

    test('put preserves caller-supplied updatedAt as file mtime', async () => {
        // saveRaw / migration path: a numeric updatedAt should land as the
        // file mtime so the source's "last edited" time survives a copy.
        const updatedAt = 1700000000000; // 2023-11-14 22:13:20 UTC, in ms
        await engine.withTransaction(handle, async (tx) =>
            tx.putResource(chatKey(), {
                header: { chat_metadata: {} }, body: [], integrity: 'x',
                updatedAt, createdAt: updatedAt,
            }));
        const got = await engine.withTransaction(handle, async (tx) => tx.getResource(chatKey()));
        expect(got.updatedAt).toBe(updatedAt);
    });
});

// Regression: legacy chats written before the 128-byte length limit was
// introduced must still flow through save/get/rename/append/patch. The
// endpoint layer enforces 128 bytes on fresh user input, but the engine
// put path only enforces the character / suffix shape check so old data
// remains reachable end-to-end (not just readable/deletable).
describe('FsEngine chat handler — legacy long name (>128 bytes) round-trip', () => {
    let tmpDir, engine;
    const handle = 'u';
    beforeEach(async () => {
        tmpDir = (await currentScopeForResources().directory('luker-fs-chat-long')).path;
        const userDir = path.join(tmpDir, handle);
        fs.mkdirSync(path.join(userDir, 'chats'), { recursive: true });
        engine = new FsEngine({
            directoriesByHandle: () => ({
                root: userDir,
                chats: path.join(userDir, 'chats'),
                groupChats: path.join(userDir, 'group chats'),
            }),
        });
    });

    // Two long-name variants: ASCII 129 bytes and CJK 129 bytes (43 * 3). Both
    // are just over the endpoint's 128-byte cap, which is exactly the
    // legacy-data boundary users report ("chat.name exceeds 128 bytes" when
    // renaming a character that owns an old chat).
    const longAscii = 'a'.repeat(129);
    const longCjk = '我'.repeat(43);

    for (const [label, longName] of [['ASCII 129 bytes', longAscii], ['CJK 129 bytes', longCjk]]) {
        test(`put + get round-trip for legacy chat.name (${label})`, async () => {
            const key = { kind: 'chat', handle, charDir: 'LegacyChar', name: longName, isGroup: false };
            await engine.withTransaction(handle, async (tx) =>
                tx.putResource(key, {
                    header: { chat_metadata: {} }, body: [], integrity: 'x',
                    updatedAt: 1700000000000, createdAt: 1700000000000,
                }));
            const got = await engine.withTransaction(handle, async (tx) => tx.getResource(key));
            expect(got).not.toBeNull();
            expect(got.integrity).toBe('x');
        });
    }

    test('put succeeds when charDir also exceeds 128 bytes', async () => {
        // renameCharDir stays byte-for-byte on charDir; a legacy long charDir
        // must round-trip too so the migration from oldCharDir to newCharDir
        // doesn't stall on either half of the key.
        const key = { kind: 'chat', handle, charDir: 'c'.repeat(150), name: 'chat1', isGroup: false };
        await engine.withTransaction(handle, async (tx) =>
            tx.putResource(key, {
                header: { chat_metadata: {} }, body: [], integrity: 'x',
                updatedAt: 1, createdAt: 1,
            }));
        const got = await engine.withTransaction(handle, async (tx) => tx.getResource(key));
        expect(got).not.toBeNull();
    });

    test('still rejects sanitize-unsafe chat.name even when long', async () => {
        // Length is not the shape check's job, but shape must still hold:
        // a 200-char name that also contains a slash must be refused.
        const key = { kind: 'chat', handle, charDir: 'LegacyChar', name: `${'a'.repeat(150)}/oops`, isGroup: false };
        await expect(engine.withTransaction(handle, async (tx) =>
            tx.putResource(key, {
                header: { chat_metadata: {} }, body: [], integrity: 'x',
                updatedAt: 1, createdAt: 1,
            }))).rejects.toThrow();
    });
});

// Emulated external storage on Android (FUSE + SELinux) and FAT/exFAT volumes
// deny hard links (link(2) -> EACCES / EPERM / ENOTSUP) while supporting
// same-directory rename(2). Run real FsEngine + ChatRepo against real disk in
// a child process whose link(2) entry points reject with EACCES.
describe('FsEngine chat handler — filesystems that deny hard links', () => {
    let tmpDir;
    beforeEach(async () => {
        tmpDir = (await currentScopeForResources().directory('luker-fs-no-hardlink')).path;
    });

    const engineModule = new URL('../../../src/storage/engines/fs-engine.js', import.meta.url).href;
    const repoModule = new URL('../../../src/storage/repositories/chat-repo.js', import.meta.url).href;
    const errorsModule = new URL('../../../src/storage/errors.js', import.meta.url).href;
    const endpointHarnessModule = new URL('../harness/endpoint-harness.js', import.meta.url).href;
    const chatsEndpointModule = new URL('../../../src/endpoints/chats.js', import.meta.url).href;
    const storageIndexModule = new URL('../../../src/storage/index.js', import.meta.url).href;
    const utilModule = new URL('../../../src/util.js', import.meta.url).href;
    const resourceRunModule = new URL('../../harness/resources/run.js', import.meta.url).href;
    const repoRootPath = fileURLToPath(new URL('../../..', import.meta.url));
    const defaultConfigPath = fileURLToPath(new URL('../../../default/config.yaml', import.meta.url));

    function runWithoutHardLinks(scriptBody) {
        const resultFile = path.join(tmpDir, 'result.json');
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
            import fs from 'node:fs';
            import path from 'node:path';
            const denyLink = (src, dest) => {
                throw Object.assign(
                    new Error(\`EACCES: permission denied, link '\${src}' -> '\${dest}'\`),
                    { errno: -13, code: 'EACCES', syscall: 'link', path: String(src), dest: String(dest) },
                );
            };
            fs.linkSync = denyLink;
            fs.link = (src, dest, cb) => queueMicrotask(() => cb(denyLink(src, dest)));
            fs.promises.link = async (src, dest) => denyLink(src, dest);

            const { FsEngine } = await import(${JSON.stringify(engineModule)});
            const { ChatRepo } = await import(${JSON.stringify(repoModule)});
            const { ConflictError } = await import(${JSON.stringify(errorsModule)});
            const userDir = ${JSON.stringify(path.join(tmpDir, 'default-user'))};
            const dirs = {
                root: userDir,
                chats: path.join(userDir, 'chats'),
                groupChats: path.join(userDir, 'group chats'),
            };
            fs.mkdirSync(dirs.chats, { recursive: true });
            fs.mkdirSync(dirs.groupChats, { recursive: true });
            const engine = new FsEngine({ directoriesByHandle: () => dirs });
            const repo = new ChatRepo({ engine });
            const writeResult = (data) => fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(data));
            ${scriptBody}
        `], { encoding: 'utf8' });
        return {
            status: child.status,
            stderr: child.stderr,
            result: fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null,
        };
    }

    test('renames character and group chats with state namespaces without calling link(2)', () => {
        const child = runWithoutHardLinks(`
            const updatedAt = 1700000000000;
            await repo.saveRaw('default-user', 'TestChar', 'source', {
                header: { user_name: 'U', character_name: 'TestChar', chat_metadata: { note: 'keep' } },
                body: [{ name: 'U', is_user: true, mes: 'hello' }],
                integrity: 'orig-integrity',
                updatedAt,
                createdAt: updatedAt,
            });
            await repo.setState('default-user', 'TestChar', 'source', 'memory_graph', { nodes: [{ id: 'n1' }] });
            await repo.setState('default-user', 'TestChar', 'source', 'variables', { count: 3 });

            await repo.rename('default-user', 'TestChar', 'source', 'renamed');

            const moved = await repo.get('default-user', 'TestChar', 'renamed');
            const old = await repo.get('default-user', 'TestChar', 'source');
            const mg = await repo.getState('default-user', 'TestChar', 'renamed', 'memory_graph');
            const vars = await repo.getState('default-user', 'TestChar', 'renamed', 'variables');
            const charEntries = fs.readdirSync(path.join(dirs.chats, 'TestChar')).sort();

            await repo.saveRaw('default-user', '', 'group-old', {
                header: { user_name: 'U', chat_metadata: { is_group_chat: true } },
                body: [{ name: 'U', is_user: true, mes: 'group msg' }],
                integrity: 'group-integrity',
                updatedAt,
                createdAt: updatedAt,
            }, { isGroup: true, groupId: 'group-old' });
            await repo.setState('default-user', '', 'group-old', 'notes', { pinned: true }, { isGroup: true, groupId: 'group-old' });
            await repo.rename('default-user', '', 'group-old', 'group-new', { isGroup: true, groupId: 'group-old' });

            const movedGroup = await repo.get('default-user', '', 'group-new', { isGroup: true, groupId: 'group-new' });
            const groupEntries = fs.readdirSync(dirs.groupChats).sort();

            writeResult({
                old,
                movedBody: moved.body,
                movedIntegrity: moved.integrity,
                movedUpdatedAt: moved.updatedAt,
                mg,
                vars,
                charEntries,
                movedGroupBody: movedGroup.body,
                groupEntries,
            });
        `);

        expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: '' });
        expect(child.result).toEqual({
            old: null,
            movedBody: [{ name: 'U', is_user: true, mes: 'hello' }],
            movedIntegrity: 'orig-integrity',
            movedUpdatedAt: 1700000000000,
            mg: { nodes: [{ id: 'n1' }] },
            vars: { count: 3 },
            charEntries: [
                'renamed.jsonl',
                'renamed.luker-state.memory_graph.json',
                'renamed.luker-state.variables.json',
            ],
            movedGroupBody: [{ name: 'U', is_user: true, mes: 'group msg' }],
            groupEntries: [
                'group-new.jsonl',
                'group-new.luker-state.notes.json',
            ],
        });
    });

    test('insert-only publication preserves occupied targets and cleans up staging files without link(2)', () => {
        const child = runWithoutHardLinks(`
            const key = { kind: 'chat', handle: 'default-user', charDir: 'TestChar', name: 'fresh', isGroup: false };
            const first = await engine.withTransaction('default-user', (tx) =>
                tx.putResourceIfMatch(key, null, {
                    header: { chat_metadata: {} },
                    body: [{ mes: 'first' }],
                    integrity: 'v1',
                    updatedAt: 1700000000000,
                    createdAt: 1700000000000,
                }));
            const second = await engine.withTransaction('default-user', (tx) =>
                tx.putResourceIfMatch(key, null, {
                    header: { chat_metadata: {} },
                    body: [{ mes: 'second' }],
                    integrity: 'v2',
                    updatedAt: 1700000001000,
                    createdAt: 1700000001000,
                }));

            await engine.withTransaction('default-user', (tx) =>
                tx.putChatState(key, 'ns1', { ok: 1 }, { ifAbsent: true }));
            let duplicateStateCode = null;
            try {
                await engine.withTransaction('default-user', (tx) =>
                    tx.putChatState(key, 'ns1', { ok: 2 }, { ifAbsent: true }));
            } catch (err) {
                duplicateStateCode = err instanceof ConflictError ? err.code : String(err);
            }

            // Occupied dangling symlink target must also be refused without overwrite.
            const symlinkTarget = path.join(dirs.chats, 'TestChar', 'dangling.jsonl');
            fs.symlinkSync(path.join(dirs.chats, 'TestChar', 'missing-target'), symlinkTarget);
            const onSymlink = await engine.withTransaction('default-user', (tx) =>
                tx.putResourceIfMatch({ ...key, name: 'dangling' }, null, {
                    header: { chat_metadata: {} },
                    body: [],
                    integrity: 'v3',
                    updatedAt: 1700000000000,
                    createdAt: 1700000000000,
                }));

            const readBack = await repo.get('default-user', 'TestChar', 'fresh');
            const stateBack = await repo.getState('default-user', 'TestChar', 'fresh', 'ns1');
            const danglingStillSymlink = fs.lstatSync(symlinkTarget).isSymbolicLink();
            const stagingRemnants = fs.readdirSync(path.join(dirs.chats, 'TestChar'))
                .filter((name) => name.startsWith('.luker-staging-'));

            writeResult({
                first,
                second,
                duplicateStateCode,
                onSymlink,
                readBackBody: readBack.body,
                readBackIntegrity: readBack.integrity,
                stateBack,
                danglingStillSymlink,
                stagingRemnants,
            });
        `);

        expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: '' });
        expect(child.result).toEqual({
            first: { updated: true },
            second: { updated: false },
            duplicateStateCode: 'rename_target_exists',
            onSymlink: { updated: false },
            readBackBody: [{ mes: 'first' }],
            readBackIntegrity: 'v1',
            stateBack: { ok: 1 },
            danglingStillSymlink: true,
            stagingRemnants: [],
        });
    });

    test('POST /api/chats/rename succeeds for character chats when link(2) fails with EACCES', () => {
        const child = runWithoutHardLinks(`
            const { setConfigFilePath, reloadConfigCache } = await import(${JSON.stringify(utilModule)});
            setConfigFilePath(${JSON.stringify(defaultConfigPath)});
            reloadConfigCache();
            globalThis.DATA_ROOT = userDir;
            const { createRun } = await import(${JSON.stringify(resourceRunModule)});
            const { makeEndpointHarness } = await import(${JSON.stringify(endpointHarnessModule)});
            const { router: chatsRouter } = await import(${JSON.stringify(chatsEndpointModule)});
            const { getChatRepo } = await import(${JSON.stringify(storageIndexModule)});
            const childRun = await createRun({
                projectRoot: ${JSON.stringify(repoRootPath)},
                profile: 'storage-local',
                command: [process.execPath],
                source: 'fs-engine-chat-child',
            });
            const childScope = await childRun.scope({ kind: 'case', label: 'rename-no-hardlinks' });
            const h = await makeEndpointHarness({
                scope: childScope,
                mode: 'fs',
                mount: (app) => app.use('/api/chats', chatsRouter),
            });
            let ok = false;
            try {
                const chatRepo = getChatRepo();
                await chatRepo.save(h.handle, 'TestChar', 'source', {
                    user_name: 'U',
                    character_name: 'TestChar',
                    chat_metadata: { note: 'persisted' },
                }, [{ name: 'U', is_user: true, mes: 'route message' }], null);
                await chatRepo.setState(h.handle, 'TestChar', 'source', 'memory_graph', { version: 1 });

                const baseUrl = \`http://127.0.0.1:\${h.server.address().port}\`;
                const res = await fetch(\`\${baseUrl}/api/chats/rename\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        is_group: false,
                        avatar_url: 'TestChar.png',
                        original_file: 'source.jsonl',
                        renamed_file: 'renamed.jsonl',
                    }),
                });
                const renameBody = await res.json();
                const moved = await chatRepo.get(h.handle, 'TestChar', 'renamed');
                const old = await chatRepo.get(h.handle, 'TestChar', 'source');
                const movedState = await chatRepo.getState(h.handle, 'TestChar', 'renamed', 'memory_graph');

                writeResult({
                    httpStatus: res.status,
                    renameBody,
                    old,
                    movedMessages: moved?.body,
                    movedState,
                });
                ok = true;
            } finally {
                await h.cleanup();
                await childScope.dispose();
                await childRun.finish({ status: ok ? 'passed' : 'failed' });
            }
        `);

        expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: '' });
        expect(child.result).toEqual({
            httpStatus: 200,
            renameBody: { ok: true, sanitizedFileName: 'renamed' },
            old: null,
            movedMessages: [{ name: 'U', is_user: true, mes: 'route message' }],
            movedState: { version: 1 },
        });
    });
});

describe('ChatRepo unreadable recovery, BOM, and patchState', () => {
    let tmpDir, userDir, chatsDir, engine, repo;
    const handle = 'u';

    beforeEach(async () => {
        tmpDir = (await currentScopeForResources().directory('luker-fs-chat-recovery')).path;
        userDir = path.join(tmpDir, handle);
        chatsDir = path.join(userDir, 'chats', 'TestChar');
        fs.mkdirSync(chatsDir, { recursive: true });
        engine = new FsEngine({
            directoriesByHandle: () => ({
                root: userDir,
                chats: path.join(userDir, 'chats'),
                groupChats: path.join(userDir, 'group chats'),
            }),
        });
        repo = new ChatRepo({ engine });
    });

    const chatKey = (overrides = {}) => ({
        kind: 'chat', handle, charDir: 'TestChar', name: 'chat1',
        isGroup: false, groupId: undefined, ...overrides,
    });
    const chatFile = (name) => path.join(chatsDir, `${name}.jsonl`);
    const plant = (name, raw) => fs.writeFileSync(chatFile(name), raw);

    test('getResource throws UnreadableResourceError for corrupt or empty chat files without altering bytes', async () => {
        const cases = [
            ['corrupt-header', '{not json\n', /corrupt-header\.jsonl line 1: invalid JSON$/],
            ['empty-file', '', /empty-file\.jsonl: empty file$/],
            ['header-array', `${JSON.stringify([1, 2, 3])}\n`, /header-array\.jsonl line 1: expected an object$/],
            ['corrupt-body', `${JSON.stringify({ chat_metadata: {} })}\n{not json\n`, /corrupt-body\.jsonl line 2: invalid JSON$/],
        ];
        for (const [name, raw] of cases) plant(name, raw);

        for (const [name, , msgPattern] of cases) {
            const filePath = chatFile(name);
            const original = fs.readFileSync(filePath);
            const error = await engine.withTransaction(handle, tx => tx.getResource(chatKey({ name }))).catch(e => e);
            expect(error).toBeInstanceOf(UnreadableResourceError);
            expect(error.code).toBe('unreadable_resource');
            expect(error.kind).toBe('chat');
            expect(error.message).toMatch(msgPattern);
            expect(fs.readFileSync(filePath)).toEqual(original);
        }
    });

    test('parseChatDocument throws UnreadableResourceError for malformed JSON or invalid document shape', () => {
        const key = chatKey({ name: 'bad-doc' });
        for (const raw of ['{not json', JSON.stringify({ header: [1], body: [] }), JSON.stringify({ header: {}, body: 'not-array' })]) {
            let caught;
            try {
                parseChatDocument(raw, key);
            } catch (e) {
                caught = e;
            }
            expect(caught).toBeInstanceOf(UnreadableResourceError);
            expect(caught.code).toBe('unreadable_resource');
            expect(caught.kind).toBe('chat');
        }
    });

    test('repo.get parses valid JSONL chat files with a leading UTF-8 BOM', async () => {
        const header = { user_name: 'U', character_name: 'TestChar', chat_metadata: { integrity: 'bom-int-1' } };
        const message = { name: 'U', is_user: true, mes: 'hello with bom' };
        plant('bom-chat', `\uFEFF${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);

        const got = await repo.get(handle, 'TestChar', 'bom-chat');
        expect(got).not.toBeNull();
        expect(got.header).toEqual(header);
        expect(got.body).toEqual([message]);
        expect(got.integrity).toBe('bom-int-1');
    });

    test('repo.save overwrites empty and corrupt-header files when expectedIntegrity is null, and refuses with UnreadableResourceError when non-null', async () => {
        plant('empty-file', '');
        plant('corrupt-header', '{not json\n');
        const fixedNow = 1700000000000;
        const putRecords = [];
        const recordingEngine = {
            withTransaction: (h, fn) => engine.withTransaction(h, (tx) => fn({
                getResource: (k) => tx.getResource(k),
                getChatHeader: (k) => tx.getChatHeader(k),
                putResource: (k, record) => {
                    putRecords.push(record);
                    return tx.putResource(k, record);
                },
            })),
        };
        const clockedRepo = new ChatRepo({ engine: recordingEngine, now: () => fixedNow });

        for (const name of ['empty-file', 'corrupt-header']) {
            const filePath = chatFile(name);
            const original = fs.readFileSync(filePath);
            const err = await clockedRepo.save(
                handle, 'TestChar', name,
                { user_name: 'U', chat_metadata: {} },
                [{ name: 'U', mes: 'should not overwrite' }],
                'some-slug',
            ).catch(e => e);
            expect(err).toBeInstanceOf(UnreadableResourceError);
            expect(fs.readFileSync(filePath)).toEqual(original);

            putRecords.length = 0;
            const { integrity } = await clockedRepo.save(
                handle, 'TestChar', name,
                { user_name: 'U', chat_metadata: {} },
                [{ name: 'U', mes: `recovered ${name}` }],
                null,
            );
            expect(typeof integrity).toBe('string');
            expect(integrity.length).toBeGreaterThan(0);
            expect(putRecords).toHaveLength(1);
            expect(putRecords[0].createdAt).toBe(fixedNow);
            expect(putRecords[0].updatedAt).toBe(fixedNow);

            const recovered = await clockedRepo.get(handle, 'TestChar', name);
            expect(recovered.header.user_name).toBe('U');
            expect(recovered.body).toEqual([{ name: 'U', mes: `recovered ${name}` }]);
            expect(recovered.integrity).toBe(integrity);
            expect(recovered.updatedAt).toBe(fixedNow);
        }
    });

    test('repo.save rejects non-null expectedIntegrity (including empty string) when existing chat has empty integrity, and succeeds with null', async () => {
        plant('legacy-no-integrity', `${JSON.stringify({ user_name: 'U', chat_metadata: {} })}\n${JSON.stringify({ name: 'U', mes: 'legacy' })}\n`);
        const loaded = await repo.get(handle, 'TestChar', 'legacy-no-integrity');
        expect(loaded.integrity).toBe('');

        const filePath = chatFile('legacy-no-integrity');
        const original = fs.readFileSync(filePath);
        for (const expected of ['some-slug', '']) {
            const err = await repo.save(
                handle, 'TestChar', 'legacy-no-integrity',
                { user_name: 'U', chat_metadata: {} },
                [{ name: 'U', mes: 'blocked' }],
                expected,
            ).catch(e => e);
            expect(err).toBeInstanceOf(ConflictError);
            expect(err.code).toBe('integrity_mismatch');
            expect(err.details).toEqual({ expected, actual: '' });
            expect(fs.readFileSync(filePath)).toEqual(original);
        }

        const { integrity } = await repo.save(
            handle, 'TestChar', 'legacy-no-integrity',
            { user_name: 'U', chat_metadata: {} },
            [{ name: 'U', mes: 'upgraded' }],
            null,
        );
        expect(typeof integrity).toBe('string');
        expect(integrity.length).toBeGreaterThan(0);

        const after = await repo.get(handle, 'TestChar', 'legacy-no-integrity');
        expect(after.body).toEqual([{ name: 'U', mes: 'upgraded' }]);
        expect(after.integrity).toBe(integrity);
    });

    test('repo.save with null expectedIntegrity rethrows non-UnreadableResourceError (e.g. unsafe symlink)', async () => {
        const outside = path.join(tmpDir, 'outside.jsonl');
        fs.writeFileSync(outside, 'keep-me');
        fs.symlinkSync(outside, chatFile('linked-chat'));

        await expect(
            repo.save(handle, 'TestChar', 'linked-chat', { chat_metadata: {} }, [], null),
        ).rejects.toThrow(/Unsafe chat entry/);
        expect(fs.readFileSync(outside, 'utf8')).toBe('keep-me');
    });

    test('repo.patchState throws NotFoundError without creating orphan sidecar when parent chat does not exist', async () => {
        await expect(
            repo.patchState(
                handle, 'TestChar', 'orphan-chat', 'notes',
                (seed) => ({ state: { ...seed, ok: true }, applied: 1 }),
            ),
        ).rejects.toThrow(NotFoundError);
        expect(fs.existsSync(path.join(chatsDir, 'orphan-chat.luker-state.notes.json'))).toBe(false);
        expect(await repo.getState(handle, 'TestChar', 'orphan-chat', 'notes')).toBeNull();

        await repo.save(handle, 'TestChar', 'existing-chat', { chat_metadata: {} }, [], null);
        const first = await repo.patchState(
            handle, 'TestChar', 'existing-chat', 'notes',
            (seed) => ({ state: { ...seed, ok: true }, applied: 1 }),
        );
        expect(first).toEqual({
            created: true,
            state: { ok: true },
            meta: { applied: 1 },
        });
        const second = await repo.patchState(
            handle, 'TestChar', 'existing-chat', 'notes',
            (seed) => ({ state: { ...seed, count: 2 }, applied: 1 }),
        );
        expect(second).toEqual({
            created: false,
            state: { ok: true, count: 2 },
            meta: { applied: 1 },
        });
    });

    test('repo.patchState seeds {} for non-object existing sidecar and supports group chats', async () => {
        await repo.save(handle, 'TestChar', 'chat-arr', { chat_metadata: {} }, [], null);
        fs.writeFileSync(path.join(chatsDir, 'chat-arr.luker-state.arr.json'), '[1, 2, 3]');
        const patchedArr = await repo.patchState(
            handle, 'TestChar', 'chat-arr', 'arr',
            (seed) => ({ state: { ...seed, reset: true }, applied: 1 }),
        );
        expect(patchedArr).toEqual({
            created: false,
            state: { reset: true },
            meta: { applied: 1 },
        });
        expect(await repo.getState(handle, 'TestChar', 'chat-arr', 'arr')).toEqual({ reset: true });

        await repo.save(handle, '', 'group-chat-1', { chat_metadata: {} }, [], null, { isGroup: true, groupId: 'group-chat-1' });
        const groupPatch = await repo.patchState(
            handle, '', 'group-chat-1', 'notes',
            (seed) => ({ state: { ...seed, pinned: true }, applied: 1 }),
            { isGroup: true, groupId: 'group-chat-1' },
        );
        expect(groupPatch).toEqual({
            created: true,
            state: { pinned: true },
            meta: { applied: 1 },
        });
        expect(await repo.getState(handle, '', 'group-chat-1', 'notes', { isGroup: true, groupId: 'group-chat-1' })).toEqual({ pinned: true });
    });
});
