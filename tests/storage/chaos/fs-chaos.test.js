import fs from 'node:fs';
import path from 'node:path';

import { makeTempFsEngineHarness as makeFs } from '../harness/contract-harness.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { WorldInfoRepo } from '../../../src/storage/repositories/world-info-repo.js';

const platformSpecific = process.platform === 'win32' ? test.skip : test;

function restorePermissionsRecursive(root) {
    if (!fs.existsSync(root)) return;
    let stat;
    try { stat = fs.statSync(root); } catch { return; }
    if (stat.isDirectory()) {
        try { fs.chmodSync(root, 0o755); } catch { /* may already be permissive */ }
        let entries = [];
        try { entries = fs.readdirSync(root); } catch { return; }
        for (const entry of entries) {
            restorePermissionsRecursive(path.join(root, entry));
        }
    } else {
        try { fs.chmodSync(root, 0o644); } catch { /* nothing to do */ }
    }
}

describe('FS engine corruption recovery', () => {
    let h;
    beforeEach(async () => { h = await makeFs(); });
    afterEach(() => h.cleanup());

    test('chat with garbage JSON line exposes the selected line without altering stored data', async () => {
        const repo = new ChatRepo({ engine: h.engine });
        await repo.save(
            h.handle, 'TestChar', 'chat1',
            { chat_metadata: { foo: 'bar' }, user_name: 'U' },
            [{ mes: 'hi' }],
            null,
        );
        const fp = path.join(h.dirs.chats, 'TestChar', 'chat1.jsonl');
        const text = fs.readFileSync(fp, 'utf-8');
        const lines = text.split('\n').filter((l) => l.length > 0);
        lines.splice(1, 0, '{not valid json');
        fs.writeFileSync(fp, lines.join('\n') + '\n');

        const damaged = fs.readFileSync(fp);
        await expect(repo.get(h.handle, 'TestChar', 'chat1')).rejects.toThrow(/chat1\.jsonl line 2: invalid JSON/);
        expect(fs.readFileSync(fp)).toEqual(damaged);
    });

    test('settings.json containing literal "null" round-trips to JS null', async () => {
        const repo = new SettingsRepo({ engine: h.engine });
        const fp = path.join(h.dirs.root, 'settings.json');
        fs.mkdirSync(h.dirs.root, { recursive: true });
        fs.writeFileSync(fp, 'null');
        expect(await repo.get(h.handle)).toBeNull();
    });

    test('chat sidecar with array root is returned verbatim as an array', async () => {
        const repo = new ChatRepo({ engine: h.engine });
        await repo.save(h.handle, 'TestChar', 'chat1', { chat_metadata: {}, user_name: 'U' }, [], null);
        const sidecarPath = path.join(h.dirs.chats, 'TestChar', 'chat1.luker-state.bad.json');
        fs.writeFileSync(sidecarPath, '[1, 2, 3]');

        const got = await repo.getState(h.handle, 'TestChar', 'chat1', 'bad');
        expect(Array.isArray(got)).toBe(true);
        expect(got).toEqual([1, 2, 3]);
    });

    test('world file with no entries key is still returned as the parsed object', async () => {
        const repo = new WorldInfoRepo({ engine: h.engine });
        const fp = path.join(h.dirs.worlds, 'X.json');
        fs.mkdirSync(h.dirs.worlds, { recursive: true });
        fs.writeFileSync(fp, JSON.stringify({ randomKey: 'value' }));
        expect(await repo.get(h.handle, 'X')).toEqual({ randomKey: 'value' });
    });
});

describe('Permission errors', () => {
    let h;
    beforeEach(async () => { h = await makeFs(); });
    afterEach(() => {
        try { restorePermissionsRecursive(h.dirs.root); } catch { /* best-effort */ }
        h.cleanup();
    });

    platformSpecific('SettingsRepo.get surfaces EACCES when settings.json is unreadable', async () => {
        const repo = new SettingsRepo({ engine: h.engine });
        await repo.save(h.handle, { x: 1 });
        const fp = path.join(h.dirs.root, 'settings.json');
        fs.chmodSync(fp, 0o000);
        await expect(repo.get(h.handle)).rejects.toThrow(/EACCES|permission/i);
    });

    platformSpecific('ChatRepo.save surfaces EACCES when the chat dir is unwritable', async () => {
        const repo = new ChatRepo({ engine: h.engine });
        const charDir = path.join(h.dirs.chats, 'TestChar');
        fs.mkdirSync(charDir, { recursive: true });
        fs.chmodSync(charDir, 0o555);
        await expect(repo.save(
            h.handle, 'TestChar', 'chat1',
            { chat_metadata: {}, user_name: 'U' },
            [],
            null,
        )).rejects.toThrow(/EACCES|permission/i);
    });
});
