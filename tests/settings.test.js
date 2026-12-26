import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { buildSettingsResponse, router } from '../src/endpoints/settings.js';
import { getSettingsRepo, getStorageEngine, initStorage } from '../src/storage/index.js';
import { setConfigFilePath } from '../src/util.js';

const tempRoots = [];
const directoriesByHandle = new Map();

function writeJson(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function createDirectories(root) {
    const directories = {
        root,
        novelAI_Settings: path.join(root, 'NovelAI Settings'),
        openAI_Settings: path.join(root, 'OpenAI Settings'),
        textGen_Settings: path.join(root, 'TextGen Settings'),
        koboldAI_Settings: path.join(root, 'KoboldAI Settings'),
        worlds: path.join(root, 'Worlds'),
        themes: path.join(root, 'themes'),
        movingUI: path.join(root, 'moving-ui'),
        quickreplies: path.join(root, 'QuickReplies'),
        instruct: path.join(root, 'instruct'),
        context: path.join(root, 'context'),
        sysprompt: path.join(root, 'sysprompt'),
        reasoning: path.join(root, 'reasoning'),
    };

    for (const directoryPath of Object.values(directories)) {
        fs.mkdirSync(directoryPath, { recursive: true });
    }

    return directories;
}

function createRequestFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-settings-test-'));
    tempRoots.push(root);
    const directories = createDirectories(root);
    const handle = `test-${path.basename(root)}`;
    directoriesByHandle.set(handle, directories);

    writeJson(path.join(directories.root, 'settings.json'), {
        oai_settings: {
            preset_settings_openai: 'Default',
        },
    });

    return {
        user: {
            directories,
            profile: { handle },
        },
    };
}

describe('buildSettingsResponse', () => {
    beforeAll(async () => {
        await initStorage({
            directoriesByHandle: (handle) => {
                const dirs = directoriesByHandle.get(handle);
                if (!dirs) throw new Error(`unknown handle ${handle}`);
                return dirs;
            },
        });
    });

    afterEach(() => {
        for (const root of tempRoots.splice(0, tempRoots.length)) {
            fs.rmSync(root, { recursive: true, force: true });
        }
        directoriesByHandle.clear();
    });
    test('bootstrap keeps the complete stored settings separate from its partial preset inventory', async () => {
        const request = createRequestFixture();
        const { directories } = request.user;
        const expected = {
            oai_settings: { preset_settings_openai: 'Default', extensions: { replacement: true } },
            extension_settings: { retained: { enabled: true } },
            unknown: { source: 'stored' },
        };
        writeJson(path.join(directories.root, 'settings.json'), expected);
        writeJson(path.join(directories.openAI_Settings, 'Default.json'), { temperature: 0.7 });
        writeJson(path.join(directories.openAI_Settings, 'Other.json'), { temperature: 0.9 });
        writeJson(path.join(directories.quickreplies, 'Watch.json'), { name: 'Watch', qrList: [] });

        const full = await buildSettingsResponse(request);
        const bootstrap = await buildSettingsResponse(request, { includePresetContents: false, includeQuickReplyPresets: false });

        expect(JSON.parse(full.settings)).toEqual(expected);
        expect(JSON.parse(bootstrap.settings)).toEqual(expected);
        expect(bootstrap.openai_setting_names).toEqual(['Default', 'Other']);
        expect(bootstrap.openai_settings).toEqual([JSON.stringify({ temperature: 0.7 }), null]);
        expect(bootstrap.quickReplyPresets).toEqual([]);
        expect(full.quickReplyPresets).toEqual([{ name: 'Watch', qrList: [] }]);
        expect(JSON.parse(fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8'))).toEqual(expected);
    });

    test('excludes preset state sidecars from preset collections', async () => {
        const request = createRequestFixture();
        const { directories } = request.user;

        writeJson(path.join(directories.openAI_Settings, 'Default.json'), { temperature: 0.7 });
        writeJson(
            path.join(directories.openAI_Settings, 'Default.luker-state.completion_preset_assistant_session.json'),
            { version: 1 },
        );
        writeJson(
            path.join(directories.openAI_Settings, 'Default.luker-state.completion_preset_assistant_journal.json'),
            { version: 1 },
        );

        writeJson(path.join(directories.instruct, 'Guide.json'), { name: 'Guide', system_prompt: 'Test prompt' });
        writeJson(
            path.join(directories.instruct, 'Guide.luker-state.completion_preset_assistant_session.json'),
            { version: 1 },
        );

        const response = await buildSettingsResponse(request);

        expect(response.openai_setting_names).toEqual(['Default']);
        expect(response.openai_settings).toHaveLength(1);
        expect(response.instruct).toHaveLength(1);
        expect(response.instruct[0]?.name).toBe('Guide');
    });
});

describe('POST /restore-snapshot', () => {
    let root;
    let current;
    let snapshot;
    let restore;

    beforeAll(() => {
        setConfigFilePath(path.resolve('../default/config.yaml'));
        restore = router.stack.find(layer => layer.route?.path === '/restore-snapshot').route.stack.at(-1).handle;
    });

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-settings-'));
        current = path.join(root, 'settings.json');
        snapshot = path.join(root, 'settings_alice_test.json');
        fs.writeFileSync(current, '{"old":true}');
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root, backups: root }),
        });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    async function restoreSnapshot(content) {
        fs.writeFileSync(snapshot, content);
        const user = { profile: { handle: 'alice' }, directories: { root, backups: root } };
        let code;
        const res = {
            sendStatus: jest.fn(status => { code = status; }),
            status: jest.fn(status => { code = status; return res; }),
            send: jest.fn(),
        };
        await restore({ user, body: { name: path.basename(snapshot) } }, res);
        return code;
    }

    test.each(['{"truncated":', 'null', '[]', '42'])('rejects invalid snapshot %s and keeps the current settings', async content => {
        expect(await restoreSnapshot(content)).toBe(400);
        expect(fs.readFileSync(current, 'utf8')).toBe('{"old":true}');
    });

    test('restores valid settings', async () => {
        const content = '{"theme":"night", "extensions":{"x":false}}';
        expect(await restoreSnapshot(content)).toBe(204);
        expect(JSON.parse(fs.readFileSync(current, 'utf8'))).toEqual({ theme: 'night', extensions: { x: false } });
    });

    test('a failed replacement leaves both files intact', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const repo = getSettingsRepo();
        jest.spyOn(repo, 'save').mockRejectedValueOnce(new Error('Simulated write failure'));
        expect(await restoreSnapshot('{"new":true}')).toBe(500);
        expect(fs.readFileSync(current, 'utf8')).toBe('{"old":true}');
        expect(fs.readFileSync(snapshot, 'utf8')).toBe('{"new":true}');
    });
});
