// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import WebSocket from 'ws';
import { InMemoryFs } from 'just-bash';

import { executeVfsBash } from '../../src/ai/bash-runner.js';
import { editVfsFile, readVfsLines, writeVfsFile } from '../../src/ai/file-ops.js';
import { attachAiPageBridgeServer, createAiPageBridgeHub } from '../../src/ai/page-bridge.js';
import { createAiService } from '../../src/ai/service.js';
import { createTurnLedgerManager } from '../../src/ai/turn-ledger.js';
import { createLukerVfs } from '../../src/ai/vfs/index.js';
import { createCharacter } from '../../src/characters/service.js';
import { saveChat } from '../../src/chats/service.js';
import { diskCache } from '../../src/characters/cache.js';
import { createAiRouter } from '../../src/endpoints/ai.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';
import { flushSettingsBackups, getSettings, saveSettings } from '../../src/settings/service.js';
import { initStorage, setReadOnly } from '../../src/storage/index.js';
import { saveWorldInfo } from '../../src/worldinfo/service.js';
import { rehydrateMutations } from '../../public/scripts/ai-bridge/rehydrate.js';

function makeOwnerDirs(rootDir, handle) {
    const userRoot = path.join(rootDir, handle);
    const dirs = {
        root: userRoot,
        characters: path.join(userRoot, 'characters'),
        chats: path.join(userRoot, 'chats'),
        groupChats: path.join(userRoot, 'group chats'),
        groups: path.join(userRoot, 'groups'),
        worlds: path.join(userRoot, 'worlds'),
        openAI_Settings: path.join(userRoot, 'OpenAI Settings'),
        novelAI_Settings: path.join(userRoot, 'NovelAI Settings'),
        koboldAI_Settings: path.join(userRoot, 'KoboldAI Settings'),
        textGen_Settings: path.join(userRoot, 'TextGen Settings'),
        instruct: path.join(userRoot, 'instruct'),
        context: path.join(userRoot, 'context'),
        sysprompt: path.join(userRoot, 'sysprompt'),
        reasoning: path.join(userRoot, 'reasoning'),
        states: path.join(userRoot, 'states'),
        themes: path.join(userRoot, 'themes'),
        quickReplies: path.join(userRoot, 'QuickReplies'),
        movingUI: path.join(userRoot, 'movingUI'),
        backups: path.join(userRoot, 'backups'),
        extensions: path.join(userRoot, 'extensions'),
        skills: path.join(userRoot, 'skills'),
        cardApps: path.join(userRoot, 'card-apps'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

function connectWs(url, protocols) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, protocols);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
    });
}

function waitForCondition(fn, maxTicks = 50) {
    return new Promise((resolve, reject) => {
        let count = 0;
        const step = () => {
            if (fn()) return resolve();
            count += 1;
            if (count >= maxTicks) return reject(new Error('Condition not met'));
            setTimeout(step, 10);
        };
        step();
    });
}

describe('src/ai/bash-runner, file-ops, service & /api/ai endpoints', () => {
    let tempRoot;
    let owner;
    let hub;
    let aiService;
    let app;
    let httpServer;
    let bridgeServer;
    let wsUrl;
    const openSockets = [];

    beforeEach(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ai-t4-'));
        const handle = 'tester';
        const directories = makeOwnerDirs(tempRoot, handle);
        owner = { handle, directories, isAdmin: true };

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h !== handle) throw new Error(`unexpected handle: ${h}`);
                return directories;
            },
        });
        setReadOnly(false);

        await saveSettings(owner, {
            main_api: 'openai',
            power_user: {},
            oai_settings: { temperature: 0.7 },
            extension_settings: {
                variables: {
                    global: {
                        alpha: 'one',
                        beta: 'two',
                        gamma: 'three',
                    },
                },
                regex: [],
            },
        });

        await saveWorldInfo(owner, 'LoreMain', {
            entries: {
                0: {
                    uid: 0,
                    key: ['crystal'],
                    content: 'Ancient crystal of the citadel.',
                    comment: 'Crystal Entry',
                    disable: false,
                },
            },
            extensions: {},
        });

        hub = createAiPageBridgeHub();
        aiService = createAiService({ pageBridgeHub: hub });

        app = express();
        const jsonParser = express.json({ limit: '5mb' });
        app.use((req, res, next) => {
            if (req.path === '/api/ai/vfs/raw') return next();
            return jsonParser(req, res, next);
        });
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: owner.handle, admin: true },
                directories: owner.directories,
            };
            next();
        });
        app.use('/api/ai', createAiRouter(aiService));
        app.use(storageErrorHandler);

        httpServer = http.createServer(app);
        bridgeServer = attachAiPageBridgeServer({
            httpServer,
            verifyTicket: (t) => {
                if (t === 'ticket-tester') return { user_handle: owner.handle };
                throw new Error('invalid ticket');
            },
            hub,
            path: '/api/ai/ws-bridge',
        });
        await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
        const { port } = httpServer.address();
        wsUrl = `ws://127.0.0.1:${port}/api/ai/ws-bridge`;
    });

    afterEach(async () => {
        setReadOnly(false);
        while (openSockets.length > 0) {
            const ws = openSockets.pop();
            try { ws.close(); } catch { /* ignore */ }
        }
        bridgeServer.close();
        await new Promise((resolve) => httpServer.close(resolve));
        await flushSettingsBackups(owner.directories.root).catch(() => {});
        diskCache.dispose();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('executeVfsBash runs rg, jq, sed, awk, pipes, and mv across LukerVfs and blocks curl', async () => {
        const scratchFs = new InMemoryFs();
        const vfs = createLukerVfs({ owner, sessionId: 's-bash', scratchFs });

        const jqRes = await executeVfsBash({
            vfs,
            scratchFs,
            command: 'jq -r .alpha /settings/global_variables.json',
            callId: 'c1',
        });
        expect(jqRes.exitCode).toBe(0);
        expect(jqRes.stdout.trim()).toBe('one');

        const rgRes = await executeVfsBash({
            vfs,
            scratchFs,
            command: 'rg "citadel" /worldbooks/all/LoreMain/entries/0.json | sed "s/citadel/spire/" | awk \'{print $0}\'',
            callId: 'c2',
        });
        expect(rgRes.exitCode).toBe(0);
        expect(rgRes.stdout).toContain('Ancient crystal of the spire.');

        const redirected = '/skills/global/notes/redirect.md';
        const note = '/skills/global/notes/usage.md';
        const nonAsciiText = 'notes\ncafé 世界 🌸\n';
        await vfs.mkdir('/skills/global/notes', { recursive: true });
        await vfs.writeFile('/skills/global/notes/SKILL.md', '---\nname: notes\ndescription: notes\n---\n');
        await scratchFs.writeFile('/note.md', nonAsciiText);

        const mvRes = await executeVfsBash({
            vfs,
            scratchFs,
            command: [
                'echo "hello" > /scratch/src.txt',
                'mv /scratch/src.txt /scratch/dst.txt',
                'cat /scratch/dst.txt',
                `cat /scratch/note.md > ${redirected}`,
                `cat /scratch/note.md | tee ${note} > /dev/null`,
                `tail -n 1 /scratch/note.md >> ${note}`,
            ].join(' && '),
            callId: 'c3',
        });
        expect(mvRes.exitCode).toBe(0);
        expect(mvRes.stdout.trim()).toBe('hello');
        expect(await vfs.readFile(redirected)).toBe(nonAsciiText);
        expect(await vfs.readFile(note)).toBe(`${nonAsciiText}café 世界 🌸\n`);

        const curlRes = await executeVfsBash({
            vfs,
            scratchFs,
            command: 'curl https://example.com',
            callId: 'c4',
        });
        expect(curlRes.exitCode).not.toBe(0);
        expect(curlRes.stderr).toMatch(/command not found/i);
    });

    test('executeVfsBash honors AbortSignal and spills 600-line output to /scratch/tool-outputs/<id>.txt', async () => {
        const scratchFs = new InMemoryFs();
        const vfs = createLukerVfs({ owner, sessionId: 's-spill', scratchFs });

        const ac = new AbortController();
        ac.abort();
        await expect(executeVfsBash({
            vfs,
            scratchFs,
            command: 'echo should-not-run',
            callId: 'c-abort',
            signal: ac.signal,
        })).rejects.toMatchObject({ name: 'AbortError' });

        const spillRes = await executeVfsBash({
            vfs,
            scratchFs,
            command: 'seq 1 600 | awk \'{printf "line-%03d\\n", $1}\'',
            callId: 'call_600',
        });
        expect(spillRes.exitCode).toBe(0);
        expect(spillRes.spilledPath).toBe('/scratch/tool-outputs/call_600.txt');
        expect(spillRes.totalLines).toBe(600);
        expect(spillRes.totalBytes).toBeGreaterThan(4000);
        expect(spillRes.stdout).toContain('line-001');
        expect(spillRes.stdout).toContain('line-120');
        expect(spillRes.stdout).not.toContain('line-300');
        expect(spillRes.stdout).toContain('line-561');
        expect(spillRes.stdout).toContain('line-600');
        expect(spillRes.stdout).toContain('[Output spilled to /scratch/tool-outputs/call_600.txt');

        // Full 600 lines are readable from /scratch/tool-outputs/call_600.txt
        const readBack = await readVfsLines(vfs, { path: spillRes.spilledPath, offset: 299, limit: 3 });
        expect(readBack.totalLines).toBe(600);
        expect(readBack.content).toBe('299 | line-299\n300 | line-300\n301 | line-301');

        // Wide single-line 60,000-byte JSON triggers spillover AND bounds inline stdout <= 32 KiB body
        const widePayload = JSON.stringify({ data: 'x'.repeat(60000) });
        await vfs.writeFile('/scratch/wide.json', `${widePayload}\n`);
        const wideRes = await executeVfsBash({
            vfs,
            scratchFs,
            command: 'cat /scratch/wide.json',
            callId: 'call_wide_60k',
        });
        expect(wideRes.exitCode).toBe(0);
        expect(wideRes.spilledPath).toBe('/scratch/tool-outputs/call_wide_60k.txt');
        expect(wideRes.totalBytes).toBeGreaterThanOrEqual(60000);
        expect(wideRes.stdout).toContain('[wide lines truncated in inline preview]');
        expect(wideRes.stdout).toContain('[Output spilled to /scratch/tool-outputs/call_wide_60k.txt');
        const inlinePreviewBody = wideRes.stdout.slice(0, wideRes.stdout.lastIndexOf('\n[Output spilled to '));
        expect(Buffer.byteLength(inlinePreviewBody, 'utf8')).toBeLessThanOrEqual(32768);
        const fullSpilled = await vfs.readFile(wideRes.spilledPath, 'utf8');
        expect(fullSpilled.trim()).toBe(widePayload);
    });

    test('file-ops readVfsLines, editVfsFile (exact, batch, anchor diagnosis, multiple_matches), and writeVfsFile', async () => {
        const scratchFs = new InMemoryFs();
        const vfs = createLukerVfs({ owner, sessionId: 's-ops', scratchFs });

        await writeVfsFile(vfs, {
            path: '/scratch/sample.txt',
            content: '  indented line 1\n  indented line 2\nrepeat\nrepeat\n',
        });

        const page = await readVfsLines(vfs, { path: '/scratch/sample.txt', offset: 1, limit: 2 });
        expect(page).toEqual({
            path: '/scratch/sample.txt',
            offset: 1,
            limit: 2,
            totalLines: 4,
            content: '1 |   indented line 1\n2 |   indented line 2',
        });

        // Dedent miss returns diagnosis without mutating
        const miss = await editVfsFile(vfs, {
            path: '/scratch/sample.txt',
            old_string: 'indented line 1\nindented line 2',
            new_string: 'changed',
        });
        expect(miss.ok).toBe(false);
        expect(miss.diagnosis?.kind).toBe('whitespace_drift');

        // Multiple matches rejected unless replace_all: true
        const multi = await editVfsFile(vfs, {
            path: '/scratch/sample.txt',
            old_string: 'repeat',
            new_string: 'once',
        });
        expect(multi.ok).toBe(false);
        expect(multi.error).toMatch(/multiple_matches/i);

        // Batch edits succeed atomically and return unified diff
        const okEdit = await editVfsFile(vfs, {
            path: '/scratch/sample.txt',
            edits: [
                { old_string: '  indented line 1', new_string: '  updated line 1' },
                { old_string: 'repeat', new_string: 'unique', replace_all: true },
            ],
        });
        expect(okEdit.ok).toBe(true);
        expect(okEdit.replacements).toBe(3);
        expect(okEdit.snippetDiff).toContain('-  indented line 1');
        expect(okEdit.snippetDiff).toContain('+  updated line 1');

        const delRes = await writeVfsFile(vfs, { path: '/scratch/sample.txt', delete: true });
        expect(delRes).toEqual({ ok: true, path: '/scratch/sample.txt', action: 'deleted' });
        await expect(vfs.exists('/scratch/sample.txt')).resolves.toBe(false);
    });

    test('executeVfsBash isolates CPU-bound AWK nested loops in a Worker thread without blocking concurrent HTTP requests and terminates immediately on AbortSignal', async () => {
        const scratchFs = new InMemoryFs();
        const baseVfs = createLukerVfs({ owner, sessionId: 's-awk-kill', scratchFs });
        await baseVfs.writeFile('/scratch/awk-trigger.txt', 'go\n');

        let notifyWorkerEnteredAwk;
        const workerEnteredAwk = new Promise((resolve) => {
            notifyWorkerEnteredAwk = resolve;
        });
        const vfs = new Proxy(baseVfs, {
            get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                if (prop !== 'readFile' || typeof value !== 'function') {
                    return typeof value === 'function' ? value.bind(target) : value;
                }
                return async (...args) => {
                    const content = await value.apply(target, args);
                    if (String(args[0]) === '/scratch/awk-trigger.txt') {
                        setImmediate(notifyWorkerEnteredAwk);
                    }
                    return content;
                };
            },
        });

        const ac = new AbortController();
        const bashPromise = executeVfsBash({
            vfs,
            scratchFs,
            command: 'awk \'{ c=0; for(i=0;i<100000;i++) for(j=0;j<100000;j++) c++; print c }\' /scratch/awk-trigger.txt',
            callId: 'c-awk-loop',
            signal: ac.signal,
        });

        // Wait deterministically until the worker receives the trigger file and
        // enters the tight AWK loop, then verify HTTP traffic stays responsive.
        await workerEnteredAwk;
        const probeStart = Date.now();
        await request(app).get('/api/ai/turns').expect(200);
        const probeElapsedMs = Date.now() - probeStart;
        expect(probeElapsedMs).toBeLessThan(1000);

        // Aborting immediately terminates the Worker and rejects with AbortError.
        const abortStart = Date.now();
        ac.abort();
        await expect(bashPromise).rejects.toMatchObject({ name: 'AbortError' });
        const abortElapsedMs = Date.now() - abortStart;
        expect(abortElapsedMs).toBeLessThan(1500);

        // Subsequent commands cleanly spawn and reuse a fresh healthy Worker.
        const recoveryRes = await executeVfsBash({
            vfs: baseVfs,
            scratchFs,
            command: 'printf "recovered-ok"',
            callId: 'c-after-abort',
        });
        expect(recoveryRes.exitCode).toBe(0);
        expect(recoveryRes.stdout).toBe('recovered-ok');
    });

    test('editVfsFile replace_all treats special replacement tokens literally, preserves multibyte UTF-8, and handles multi-megabyte files cleanly', async () => {
        const scratchFs = new InMemoryFs();
        const vfs = createLukerVfs({ owner, sessionId: 's-replace-all', scratchFs });

        // Literal $&, $1, $$, $`, $' and multibyte UTF-8 (CJK + surrogate-pair emoji)
        await writeVfsFile(vfs, {
            path: '/scratch/tokens.txt',
            content: 'token-α token-α 🌙 token-α\n',
        });
        const literalReplacement = '$&-$1-$$-$`-$\\-星✨';
        const litRes = await editVfsFile(vfs, {
            path: '/scratch/tokens.txt',
            old_string: 'token-α',
            new_string: literalReplacement,
            replace_all: true,
        });
        expect(litRes.ok).toBe(true);
        expect(litRes.replacements).toBe(3);
        expect(await vfs.readFile('/scratch/tokens.txt', 'utf8')).toBe(
            `${literalReplacement} ${literalReplacement} 🌙 ${literalReplacement}\n`,
        );

        // Multi-megabyte full-file replace_all skips retaining duplicate diff copy cleanly
        const largeSize = 2 * 1024 * 1024;
        await writeVfsFile(vfs, {
            path: '/scratch/large.txt',
            content: 'a'.repeat(largeSize),
        });
        const largeRes = await editVfsFile(vfs, {
            path: '/scratch/large.txt',
            old_string: 'a',
            new_string: 'b',
            replace_all: true,
        });
        expect(largeRes.ok).toBe(true);
        expect(largeRes.replacements).toBe(largeSize);
        expect(largeRes.snippetDiff).toContain('Unified diff omitted');
        const updated = await vfs.readFile('/scratch/large.txt', 'utf8');
        expect(updated.length).toBe(largeSize);
        expect(updated.startsWith('bbbb')).toBe(true);
        expect(updated.endsWith('bbbb')).toBe(true);
        expect(updated.includes('a')).toBe(false);
    });

    test('full HTTP turn lifecycle: bash mutation -> WS ai_vfs_mutated -> finalize -> concurrent edit -> 3-way revert -> WS broadcast', async () => {
        const ws = await connectWs(wsUrl, ['luker-ws-ticket.ticket-tester']);
        openSockets.push(ws);
        const receivedFrames = [];
        ws.on('message', (data) => receivedFrames.push(JSON.parse(String(data))));

        ws.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-main',
            context: { characterAvatar: null, focusedAt: 1000 },
        }));
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-main') !== null);

        // Begin turn
        const beginRes = await request(app)
            .post('/api/ai/turns/begin')
            .send({ sessionId: 'sess-1', turnId: 'turn-1', tabId: 'tab-main' })
            .expect(200);
        expect(beginRes.body.turnId).toBe('turn-1');

        // Mutate /settings/global_variables.json via wb_bash (write to /scratch first, then install)
        const bashRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({
                sessionId: 'sess-1',
                turnId: 'turn-1',
                tabId: 'tab-main',
                callId: 'c-mutate',
                command: 'jq \'.alpha = "ONE_BY_AI"\' /settings/global_variables.json > /scratch/gv.json && cp /scratch/gv.json /settings/global_variables.json',
            })
            .expect(200);
        expect(bashRes.body.exitCode).toBe(0);

        // Verify ai_vfs_mutated broadcast over /api/ai/ws-bridge
        await waitForCondition(() => receivedFrames.some((f) => f.type === 'ai_vfs_mutated'));
        const mutFrame1 = receivedFrames.find((f) => f.type === 'ai_vfs_mutated');
        expect(mutFrame1).toMatchObject({
            type: 'ai_vfs_mutated',
            sourceTabId: 'tab-main',
            mutations: expect.arrayContaining([
                expect.objectContaining({ domain: 'settings', target: 'extension_settings.variables.global' }),
            ]),
        });

        // Finalize turn
        const finRes = await request(app)
            .post('/api/ai/turns/finalize')
            .send({ sessionId: 'sess-1', turnId: 'turn-1' })
            .expect(200);
        expect(finRes.body.turnId).toBe('turn-1');
        expect(finRes.body.changes).toHaveLength(1);
        expect(finRes.body.changes[0].unifiedDiff).toContain('-alpha: one');
        expect(finRes.body.changes[0].unifiedDiff).toContain('+alpha: ONE_BY_AI');

        // Make a non-overlapping manual/later edit to `gamma`
        const currentSettings = await getSettings(owner);
        currentSettings.extension_settings.variables.global.gamma = 'THREE_BY_USER';
        await saveSettings(owner, currentSettings);

        receivedFrames.length = 0;

        // Three-way revert turn-1: restores alpha -> "one" while preserving gamma -> "THREE_BY_USER"
        const revRes = await request(app)
            .post('/api/ai/turns/revert')
            .send({ turnId: 'turn-1', tabId: 'tab-main' })
            .expect(200);
        expect(revRes.body).toMatchObject({
            ok: true,
            reverted: ['settings:global_variables'],
            conflicts: [],
        });

        const afterRevert = await getSettings(owner);
        expect(afterRevert.variables).toBeUndefined();
        expect(afterRevert.extension_settings.variables.global).toEqual({
            alpha: 'one',
            beta: 'two',
            gamma: 'THREE_BY_USER',
        });

        await waitForCondition(() => receivedFrames.some((f) => f.type === 'ai_vfs_mutated'));
        expect(receivedFrames.find((f) => f.type === 'ai_vfs_mutated')).toMatchObject({
            type: 'ai_vfs_mutated',
            mutations: expect.arrayContaining([
                expect.objectContaining({ domain: 'settings', target: 'extension_settings.variables.global' }),
            ]),
        });
    });

    test('page/action prompt_simulate persists into session /scratch and VFS normalizes pageRpc readers + session DELETE evicts /scratch', async () => {
        // Offline first: /env.json reports pageConnected: false
        const envOffline = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-sim', path: '/env.json' })
            .expect(200);
        expect(envOffline.body.content).toContain('"pageConnected": false');

        // Connect browser tab and wire RPC responder
        const ws = await connectWs(wsUrl, ['luker-ws-ticket.ticket-tester']);
        openSockets.push(ws);
        ws.on('message', (raw) => {
            const frame = JSON.parse(String(raw));
            if (frame.type !== 'rpc_request') return;
            if (frame.action === 'prompt_simulate') {
                ws.send(JSON.stringify({
                    type: 'rpc_response',
                    callId: frame.callId,
                    ok: true,
                    result: {
                        ok: true,
                        messages: [{ role: 'system', content: 'Sys prompt' }, { role: 'user', content: 'Hi' }],
                        activation: { scopeKey: 'chat:1', entries: [{ uid: 0, active: true }] },
                        totalTokens: 123,
                        maxContext: 4096,
                        breakdown: { system: 100, chat: 23 },
                    },
                }));
            } else if (frame.action === 'read_frontend_logs') {
                ws.send(JSON.stringify({
                    type: 'rpc_response',
                    callId: frame.callId,
                    ok: true,
                    result: {
                        ok: true,
                        entries: [{ timestamp: '2026-12-21T10:00:00Z', level: 'error', source: 'ui', message: 'Boom' }],
                    },
                }));
            } else if (frame.action === 'read_world_info_trace') {
                ws.send(JSON.stringify({
                    type: 'rpc_response',
                    callId: frame.callId,
                    ok: true,
                    result: {
                        ok: true,
                        scopeKey: 's1',
                        entries: [{ uid: 0, matched: true }],
                    },
                }));
            } else if (frame.action === 'read_last_budget') {
                ws.send(JSON.stringify({
                    type: 'rpc_response',
                    callId: frame.callId,
                    ok: true,
                    result: {
                        ok: true,
                        available: true,
                        budget: { total: 500, max: 4096 },
                    },
                }));
            } else if (frame.action === 'read_plugin_regex') {
                ws.send(JSON.stringify({
                    type: 'rpc_response',
                    callId: frame.callId,
                    ok: true,
                    result: {
                        ok: true,
                        total: 1,
                        scripts: [{ id: 'plug-1', scriptName: 'PluginRx' }],
                    },
                }));
            }
        });

        ws.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-sim',
            context: { characterAvatar: null, focusedAt: 1000 },
        }));
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-sim') !== null);

        // Online: /env.json reports pageConnected: true
        const envOnline = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-sim', tabId: 'tab-sim', path: '/env.json' })
            .expect(200);
        expect(envOnline.body.content).toContain('"pageConnected": true');

        // Normalized pageRpc VFS mounts
        const feLog = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-sim', tabId: 'tab-sim', path: '/runtime/logs/frontend.log' })
            .expect(200);
        expect(feLog.body.content).toContain('[2026-12-21T10:00:00Z] [ERROR] (ui) Boom');

        const wiTrace = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-sim', tabId: 'tab-sim', path: '/runtime/prompt/world-info-trace.jsonl' })
            .expect(200);
        expect(wiTrace.body.content).toContain('"uid":0');

        const budget = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-sim', tabId: 'tab-sim', path: '/runtime/prompt/last-budget.json' })
            .expect(200);
        expect(budget.body.content).toContain('"total": 500');

        const plugRx = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-sim', tabId: 'tab-sim', path: '/settings/regex/plugin.json' })
            .expect(200);
        expect(plugRx.body.content).toContain('"PluginRx"');

        // prompt_simulate writes into session /scratch/simulations/<simId>/
        const simRes = await request(app)
            .post('/api/ai/page/action')
            .send({ sessionId: 'sess-sim', tabId: 'tab-sim', action: 'prompt_simulate', params: { user_message: 'Hi' } })
            .expect(200);
        expect(simRes.body).toMatchObject({
            ok: true,
            totalTokens: 123,
            maxContext: 4096,
            breakdown: { system: 100, chat: 23 },
            messageCount: 2,
        });
        expect(simRes.body.messagesPath).toMatch(/^\/scratch\/simulations\/sim_[^/]+\/messages\.json$/);
        expect(simRes.body.activationPath).toMatch(/^\/scratch\/simulations\/sim_[^/]+\/activation\.json$/);

        // Subsequent wb_bash in same session reads the simulated messages directly
        const inspectRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({
                sessionId: 'sess-sim',
                tabId: 'tab-sim',
                command: `jq -r '.[0].content' ${simRes.body.messagesPath}`,
            })
            .expect(200);
        expect(inspectRes.body.stdout.trim()).toBe('Sys prompt');

        // DELETE /api/ai/sessions/:sessionId evicts /scratch
        await request(app)
            .delete('/api/ai/sessions/sess-sim')
            .expect(200);

        const afterEvict = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-sim', path: simRes.body.messagesPath });
        expect(afterEvict.status).toBe(404);
    });

    test('read-only mode maps persistent mutations to HTTP 503 storage_read_only while allowing /vfs/read', async () => {
        // Prepare a finalized turn while writable so revert can also be tested under read-only
        await request(app)
            .post('/api/ai/turns/begin')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro-saved' })
            .expect(200);
        await request(app)
            .post('/api/ai/vfs/edit')
            .send({
                sessionId: 'sess-ro',
                turnId: 'turn-ro-saved',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "one"',
                new_string: '"alpha": "pre-ro"',
            })
            .expect(200);
        await request(app)
            .post('/api/ai/turns/finalize')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro-saved' })
            .expect(200);

        setReadOnly(true, 'storage migration in progress');

        // Read still succeeds
        await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-ro', path: '/settings/global_variables.json' })
            .expect(200);

        // Persistent edit -> 503
        const editRes = await request(app)
            .post('/api/ai/vfs/edit')
            .send({
                sessionId: 'sess-ro',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "pre-ro"',
                new_string: '"alpha": "blocked"',
            });
        expect(editRes.status).toBe(503);
        expect(editRes.body).toMatchObject({ error: 'storage_read_only' });

        // Persistent write -> 503
        const writeRes = await request(app)
            .post('/api/ai/vfs/write')
            .send({
                sessionId: 'sess-ro',
                path: '/settings/global_variables.json',
                content: '{"alpha":"blocked"}\n',
            });
        expect(writeRes.status).toBe(503);
        expect(writeRes.body).toMatchObject({ error: 'storage_read_only' });

        // Persistent bash redirect -> 503
        const bashRo = await request(app)
            .post('/api/ai/vfs/bash')
            .send({
                sessionId: 'sess-ro',
                command: 'echo \'{"alpha":"blocked"}\' > /settings/global_variables.json',
            });
        expect(bashRo.status).toBe(503);
        expect(bashRo.body).toMatchObject({ error: 'storage_read_only' });

        // Revert -> 503
        const revertRo = await request(app)
            .post('/api/ai/turns/revert')
            .send({ turnId: 'turn-ro-saved' });
        expect(revertRo.status).toBe(503);
        expect(revertRo.body).toMatchObject({ error: 'storage_read_only' });

        // Normalized scratch path ('scratch/foo.txt') is still allowed under read-only mode
        const relScratchWrite = await request(app)
            .post('/api/ai/vfs/write')
            .send({ sessionId: 'sess-ro', path: 'scratch/foo.txt', content: 'ephemeral-ok\n' });
        expect(relScratchWrite.status).toBe(200);
        expect(relScratchWrite.body).toEqual({ ok: true, path: '/scratch/foo.txt', action: 'written' });

        // Traversal out of /scratch ('/scratch/../settings/power_user.json') is rejected with 503
        const traversalWrite = await request(app)
            .post('/api/ai/vfs/write')
            .send({
                sessionId: 'sess-ro',
                path: '/scratch/../settings/power_user.json',
                content: '{"theme":"blocked"}\n',
            });
        expect(traversalWrite.status).toBe(503);
        expect(traversalWrite.body).toMatchObject({ error: 'storage_read_only' });

        const traversalEdit = await request(app)
            .post('/api/ai/vfs/edit')
            .send({
                sessionId: 'sess-ro',
                path: '/scratch/../settings/power_user.json',
                old_string: '{',
                new_string: '{',
            });
        expect(traversalEdit.status).toBe(503);
        expect(traversalEdit.body).toMatchObject({ error: 'storage_read_only' });
    });

    test('ai_vfs_mutated broadcasts coalesced, normalized mutations with RFC 6902 settingsDelta that drive rehydrateMutations 1:1', async () => {
        const created = await createCharacter(owner, {
            body: { ch_name: 'Alice', description: 'Original' },
        });
        const avatar = created.avatarName;
        await saveChat(owner, { isGroup: false, avatarUrl: avatar, fileName: 'chat-1' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                { name: 'Alice', is_user: false, is_system: false, mes: 'Welcome.' },
            ],
        });

        const ws = await connectWs(wsUrl, ['luker-ws-ticket.ticket-tester']);
        openSockets.push(ws);
        const receivedFrames = [];
        ws.on('message', (data) => receivedFrames.push(JSON.parse(String(data))));

        ws.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-rehydrate',
            context: {
                characterAvatar: avatar,
                chatId: 'chat-1',
                isGroup: false,
                focusedAt: 2000,
            },
        }));
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-rehydrate') !== null);

        const bashRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({
                sessionId: 'sess-rehydrate',
                tabId: 'tab-rehydrate',
                command: [
                    'jq \'.alpha = "DELTA_VAL"\' /settings/global_variables.json > /scratch/gv.json',
                    'cp /scratch/gv.json /settings/global_variables.json',
                    'echo \'{"temperature":0.9,"prompts":[]}\' > /scratch/bp.json',
                    `cp /scratch/bp.json /character/by-avatar/${avatar}/bound-presets/MyBound.json`,
                    'echo \'{"mood":"bright"}\' > /scratch/cs.json',
                    `cp /scratch/cs.json /character/by-avatar/${avatar}/state/profile.json`,
                    'echo \'{"step":2}\' > /scratch/fs.json',
                    'cp /scratch/fs.json /chat/floor-state/quest.json',
                    'echo \'{"uid":1,"key":["a"],"content":"entry one"}\' > /scratch/w1.json',
                    'echo \'{"uid":2,"key":["b"],"content":"entry two"}\' > /scratch/w2.json',
                    'echo \'{"uid":3,"key":["c"],"content":"entry three"}\' > /scratch/w3.json',
                    'cp /scratch/w1.json /worldbooks/all/LoreMain/entries/1.json',
                    'cp /scratch/w2.json /worldbooks/all/LoreMain/entries/2.json',
                    'cp /scratch/w3.json /worldbooks/all/LoreMain/entries/3.json',
                ].join(' && '),
            })
            .expect(200);
        expect(bashRes.body.exitCode).toBe(0);

        await waitForCondition(() => receivedFrames.some((f) => f.type === 'ai_vfs_mutated'));
        const frame = receivedFrames.find((f) => f.type === 'ai_vfs_mutated');

        // 3 entry writes to LoreMain coalesce into a single worldbook mutation
        const wbMutations = frame.mutations.filter((m) => m.domain === 'worldbook');
        expect(wbMutations).toHaveLength(1);
        expect(wbMutations[0].target).toBe('LoreMain');

        const reconcileServerSettingsDelta = jest.fn();
        const refreshCharacterBoundPreset = jest.fn(async () => {});
        const invalidateCharacterResource = jest.fn(async () => {});
        const invalidateFloorStateCache = jest.fn();
        const evictWorldInfoCache = jest.fn(async () => {});
        const updateWorldInfoList = jest.fn(async () => {});
        const invalidateResourceReadsByPrefix = jest.fn();

        const rehydrateRes = await rehydrateMutations(frame.mutations, {
            reconcileServerSettingsDelta,
            refreshCharacterBoundPreset,
            invalidateCharacterResource,
            invalidateFloorStateCache,
            evictWorldInfoCache,
            updateWorldInfoList,
            invalidateResourceReadsByPrefix,
            getOpenWorldInfoEditorBook: () => '',
            reloadWorldInfoEditor: jest.fn(async () => {}),
            emitEvent: jest.fn(async () => {}),
            eventTypes: {},
        });

        expect(rehydrateRes.errors).toEqual([]);
        expect(reconcileServerSettingsDelta).toHaveBeenCalledTimes(1);
        expect(reconcileServerSettingsDelta).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({
                    op: 'replace',
                    path: '/extension_settings/variables/global/alpha',
                    value: 'DELTA_VAL',
                }),
            ]),
        );
        expect(refreshCharacterBoundPreset).toHaveBeenCalledWith({
            avatar,
            name: 'MyBound',
        });
        expect(invalidateCharacterResource).toHaveBeenCalledWith(avatar);
        for (const call of invalidateCharacterResource.mock.calls) {
            expect(call[0]).not.toContain('#');
        }
        expect(invalidateFloorStateCache).toHaveBeenCalledWith('quest');
        expect(evictWorldInfoCache).toHaveBeenCalledTimes(1);
        expect(evictWorldInfoCache).toHaveBeenCalledWith('LoreMain');
    });

    test('reclaims /scratch and activeTurns deterministically via deleteSession, tab disconnect (respecting in-flight ops), and evictUser without arbitrary caps or clocks', async () => {
        const localHub = createAiPageBridgeHub();
        const localLedger = createTurnLedgerManager();
        const localSvc = createAiService({
            pageBridgeHub: localHub,
            turnLedger: localLedger,
        });

        // 1. No arbitrary 256-session cap or wall-clock eviction drops live /scratch sessions
        const fsFirst = localSvc.getOrCreateSessionScratchFs(owner.handle, 'sess-0');
        await fsFirst.writeFile('/keep.txt', 'still-alive');
        for (let i = 1; i <= 260; i += 1) {
            localSvc.getOrCreateSessionScratchFs(owner.handle, `sess-${i}`);
        }
        expect(localSvc.getOrCreateSessionScratchFs(owner.handle, 'sess-0')).toBe(fsFirst);
        expect(await fsFirst.readFile('/keep.txt')).toBe('still-alive');

        // 2. Deterministic session deletion reclaims /scratch and idle activeTurn for that session
        localSvc.beginTurn(owner, { sessionId: 'sess-del', turnId: 'turn-del', tabId: 'tab-other' });
        localSvc.getOrCreateSessionScratchFs(owner.handle, 'sess-del');
        expect(localLedger.getActiveTurnCount()).toBe(1);
        expect(localSvc.deleteSession(owner, { sessionId: 'sess-del' })).toEqual({ ok: true, deleted: true });
        expect(localSvc.deleteSession(owner, { sessionId: 'sess-del' })).toEqual({ ok: true, deleted: false });
        expect(localLedger.getActiveTurnCount()).toBe(0);

        // 3. Browser tab WS disconnect reclaims orphaned activeTurns once no HTTP write op is in flight
        const localHttp = http.createServer();
        const bridgeServer = attachAiPageBridgeServer({
            httpServer: localHttp,
            hub: localHub,
            verifyTicket: (ticket) => {
                if (ticket !== 'valid') throw new Error('bad ticket');
                return { user_handle: owner.handle };
            },
        });
        await new Promise((resolve) => localHttp.listen(0, '127.0.0.1', resolve));
        const { port: localPort } = localHttp.address();
        const wsTab1 = await connectWs(`ws://127.0.0.1:${localPort}/api/ai/ws-bridge`, ['luker-ws-ticket.valid']);
        let wsTab2 = null;
        try {
            wsTab1.send(JSON.stringify({ type: 'hello', tabId: 'tab-1', context: { focusedAt: Date.now() } }));
            await waitForCondition(() => localHub.getTabContext(owner.handle, 'tab-1') !== null);

            let ws2Closed = false;
            wsTab2 = await connectWs(`ws://127.0.0.1:${localPort}/api/ai/ws-bridge`, ['luker-ws-ticket.valid']);
            wsTab2.once('close', () => { ws2Closed = true; });
            wsTab2.send(JSON.stringify({ type: 'hello', tabId: 'tab-2', context: { focusedAt: Date.now() - 1000 } }));
            await waitForCondition(() => localHub.getTabContext(owner.handle, 'tab-2') !== null);

            // Server-plugin beginTurn without explicit tabId stays tab-independent (tabId === null)
            const begunPlugin = localSvc.beginTurn(owner, { sessionId: 'sess-plugin', turnId: 'turn-plugin' });
            expect(begunPlugin.tabId).toBeNull();

            const begunTab1Idle = localSvc.beginTurn(owner, { sessionId: 'sess-t1-idle', turnId: 'turn-t1-idle', tabId: 'tab-1' });
            expect(begunTab1Idle.tabId).toBe('tab-1');
            localSvc.beginTurn(owner, { sessionId: 'sess-t1-persisted', turnId: 'turn-t1-persisted', tabId: 'tab-1' });
            await localSvc.editFile(owner, {
                sessionId: 'sess-t1-persisted',
                turnId: 'turn-t1-persisted',
                tabId: 'tab-1',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "one"',
                new_string: '"alpha": "before-disconnect"',
            });
            localSvc.beginTurn(owner, { sessionId: 'sess-t1-busy', turnId: 'turn-t1-busy', tabId: 'tab-1' });
            await localSvc.editFile(owner, {
                sessionId: 'sess-t1-busy',
                turnId: 'turn-t1-busy',
                tabId: 'tab-1',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "before-disconnect"',
                new_string: '"alpha": "busy-step"',
            });
            localLedger.beginTurnOperation(owner.handle, 'turn-t1-busy');
            const begunTab2 = localSvc.beginTurn(owner, { sessionId: 'sess-t2', turnId: 'turn-t2', tabId: 'tab-2' });
            expect(begunTab2.tabId).toBe('tab-2');
            expect(localLedger.getActiveTurnCount()).toBe(5);

            wsTab1.close();
            // Tab-1 disconnect offloads only tab-1's idle persisted turn from RAM; idle zero-mutation turn, busy turn, plugin turn, and tab-2 turn stay active in memory
            await waitForCondition(() => localLedger.getActiveTurnCount() === 4);
            localLedger.endTurnOperation(owner.handle, 'turn-t1-busy', {
                isTabConnected: (tid) => Boolean(localHub.getTabContext(owner.handle, tid)),
            });
            expect(localLedger.getActiveTurnCount()).toBe(3);

            // Offloaded persisted turn resumes seamlessly on finalize without losing its diff
            const finalizedOffloaded = await localSvc.finalizeTurn(owner, {
                sessionId: 'sess-t1-persisted',
                turnId: 'turn-t1-persisted',
            });
            expect(finalizedOffloaded.changes).toHaveLength(1);
            const finalizedBusy = await localSvc.finalizeTurn(owner, {
                sessionId: 'sess-t1-busy',
                turnId: 'turn-t1-busy',
            });
            expect(finalizedBusy.changes).toHaveLength(1);

            // Idle zero-mutation turn also survived tab-1 disconnect and finalizes cleanly
            const finalizedIdle = await localSvc.finalizeTurn(owner, {
                sessionId: 'sess-t1-idle',
                turnId: 'turn-t1-idle',
            });
            expect(finalizedIdle).toEqual({ turnId: 'turn-t1-idle', changes: [] });
            expect(localLedger.getActiveTurnCount()).toBe(2);

            // Server-plugin turn survived tab-1 disconnect and finalizes cleanly
            const finalizedPlugin = await localSvc.finalizeTurn(owner, {
                sessionId: 'sess-plugin',
                turnId: 'turn-plugin',
            });
            expect(finalizedPlugin).toEqual({ turnId: 'turn-plugin', changes: [] });
            expect(localLedger.getActiveTurnCount()).toBe(1);

            // 4. evictUser() tears down remaining tab-2 socket, /scratch, and tab-2 activeTurn deterministically
            const evicted = localSvc.evictUser(owner.handle);
            expect(evicted.evictedScratches).toBeGreaterThanOrEqual(260);
            expect(evicted.evictedTurns).toBe(1);
            expect(evicted.disconnectedSockets).toBe(1);
            expect(localLedger.getActiveTurnCount()).toBe(0);
            expect(localHub.getTabContext(owner.handle)).toBeNull();
            await waitForCondition(() => ws2Closed);
        } finally {
            try { wsTab1.close(); } catch { /* ignore */ }
            try { wsTab2?.close(); } catch { /* ignore */ }
            bridgeServer.close();
            await new Promise((resolve) => localHttp.close(resolve));
            localHub.dispose();
        }
    });

    test('preserves # in character avatars, chat names, preset names, and state namespaces across ai_vfs_mutated and rehydrateMutations', async () => {
        const created = await createCharacter(owner, {
            body: { ch_name: 'Alice #1', description: 'Hash character' },
        });
        const avatar = created.avatarName;
        expect(avatar).toContain('#');

        const chatFileName = 'Branch #2';
        await saveChat(owner, { isGroup: false, avatarUrl: avatar, fileName: chatFileName }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice #1', chat_metadata: {} },
                { name: 'User', is_user: true, is_system: false, mes: 'Floor 0' },
                { name: 'Alice #1', is_user: false, is_system: false, mes: 'Floor 1' },
            ],
        });

        const ws = await connectWs(wsUrl, ['luker-ws-ticket.ticket-tester']);
        openSockets.push(ws);
        const receivedFrames = [];
        ws.on('message', (data) => receivedFrames.push(JSON.parse(String(data))));

        ws.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-hash',
            context: {
                characterAvatar: avatar,
                chatId: chatFileName,
                isGroup: false,
                focusedAt: 3000,
            },
        }));
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-hash') !== null);

        // Perform VFS writes touching #-bearing avatar, bound preset, character state, multiple chat floors, floor state, and memory graph
        await request(app)
            .post('/api/ai/vfs/write')
            .send({
                sessionId: 'sess-hash',
                tabId: 'tab-hash',
                path: `/character/by-avatar/${avatar}/bound-presets/Preset #2.json`,
                content: JSON.stringify({ temperature: 0.88, prompts: [] }),
            })
            .expect(200);
        await request(app)
            .post('/api/ai/vfs/write')
            .send({
                sessionId: 'sess-hash',
                tabId: 'tab-hash',
                path: `/character/by-avatar/${avatar}/state/profile#v2.json`,
                content: JSON.stringify({ rank: 'S' }),
            })
            .expect(200);
        await request(app)
            .post('/api/ai/vfs/bash')
            .send({
                sessionId: 'sess-hash',
                tabId: 'tab-hash',
                command: [
                    'echo \'{"name":"User","is_user":true,"is_system":false,"mes":"Updated Floor 0","extra":{}}\' > /scratch/f0.json',
                    'echo \'{"name":"Alice #1","is_user":false,"is_system":false,"mes":"Updated Floor 1","extra":{}}\' > /scratch/f1.json',
                    'cp /scratch/f0.json /chat/floors/0.json',
                    'cp /scratch/f1.json /chat/floors/1.json',
                    'echo \'{"stage":3}\' > /scratch/fs.json',
                    'cp /scratch/fs.json "/chat/floor-state/quest#sub.json"',
                    'echo \'{"id":"n_1","type":"fact","title":"Hash Fact","seqTo":1,"fields":{}}\' > /scratch/mg.json',
                    'cp /scratch/mg.json /memory-graph/nodes/n_1.json',
                ].join(' && '),
            })
            .expect(200);

        await waitForCondition(() => receivedFrames.filter((f) => f.type === 'ai_vfs_mutated').length >= 3);
        const allMutations = receivedFrames
            .filter((f) => f.type === 'ai_vfs_mutated')
            .flatMap((f) => f.mutations);

        // Multi-floor edits in the same bash run coalesce into a single chat mutation
        const chatMutations = allMutations.filter((m) => m.domain === 'chat');
        expect(chatMutations).toHaveLength(1);

        const activeChatKey = `${avatar.replace(/\.png$/i, '')}/${chatFileName}`;
        const refreshCharacterBoundPreset = jest.fn(async () => {});
        const invalidateCharacterResource = jest.fn(async () => {});
        const invalidateFloorStateCache = jest.fn();
        const invalidateChatStateCache = jest.fn();
        const reloadCurrentChat = jest.fn(async () => {});
        const mgApi = {
            reloadActiveStore: jest.fn(async () => ({ ok: true })),
            syncVectorsForMutation: jest.fn(async () => ({ skipped: false })),
        };

        const rehydrateRes = await rehydrateMutations(allMutations, {
            getActiveChatKey: () => activeChatKey,
            hasActiveChat: () => true,
            isGenerationInFlight: () => false,
            refreshCharacterBoundPreset,
            invalidateCharacterResource,
            invalidateFloorStateCache,
            invalidateChatStateCache,
            reloadCurrentChat,
            getExtensionApi: (name) => (name === 'memory-graph' ? mgApi : null),
            invalidateResourceReadsByPrefix: jest.fn(),
            emitEvent: jest.fn(async () => {}),
            eventTypes: {},
        });

        expect(rehydrateRes.errors).toEqual([]);
        expect(refreshCharacterBoundPreset).toHaveBeenCalledWith({
            avatar,
            name: 'Preset #2',
        });
        expect(invalidateCharacterResource).toHaveBeenCalledWith(avatar);
        for (const [calledAvatar] of invalidateCharacterResource.mock.calls) {
            expect(calledAvatar).toBe(avatar);
        }
        expect(invalidateFloorStateCache).toHaveBeenCalledWith('quest#sub');
        expect(reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(mgApi.reloadActiveStore).toHaveBeenCalledTimes(1);
    });

    test('POST /api/ai/turns/checkpoint and GET /api/ai/turns/:turnId expose incremental persisted diffs and survive missing finalize', async () => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: owner.handle, admin: true }, directories: owner.directories };
            next();
        });
        app.use('/api/ai', createAiRouter(aiService));

        await request(app)
            .post('/api/ai/turns/begin')
            .send({ sessionId: 'sess-inc', turnId: 'turn-inc-1' })
            .expect(200);

        await request(app)
            .post('/api/ai/vfs/edit')
            .send({
                sessionId: 'sess-inc',
                turnId: 'turn-inc-1',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "one"',
                new_string: '"alpha": "mid-step"',
            })
            .expect(200);

        const cpRes = await request(app)
            .post('/api/ai/turns/checkpoint')
            .send({ sessionId: 'sess-inc', turnId: 'turn-inc-1' })
            .expect(200);
        expect(cpRes.body.status).toBe('in_progress');
        expect(cpRes.body.changes).toHaveLength(1);
        expect(cpRes.body.changes[0].unifiedDiff).toContain('mid-step');

        const getRes = await request(app)
            .get('/api/ai/turns/turn-inc-1')
            .expect(200);
        expect(getRes.body.turnId).toBe('turn-inc-1');
        expect(getRes.body.changes).toHaveLength(1);

        // Missing turn returns 404
        await request(app)
            .get('/api/ai/turns/turn-does-not-exist')
            .expect(404);

        // Revert works directly on the incrementally persisted turn even without /turns/finalize
        const revertRes = await request(app)
            .post('/api/ai/turns/revert')
            .send({ turnId: 'turn-inc-1' })
            .expect(200);
        expect(revertRes.body.ok).toBe(true);
        const afterRevert = await getSettings(owner);
        expect(afterRevert.extension_settings.variables.global.alpha).toBe('one');
    });

    test('survives transient WS disconnect mid-turn and rejects persistent writes on finalized turns without mutating disk', async () => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: owner.handle, admin: true }, directories: owner.directories };
            next();
        });
        app.use('/api/ai', createAiRouter(aiService));

        const ws1 = await connectWs(wsUrl, ['luker-ws-ticket.ticket-tester']);
        openSockets.push(ws1);
        ws1.send(JSON.stringify({ type: 'hello', tabId: 'tab-drop', context: { focusedAt: Date.now() } }));
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-drop') !== null);

        await request(app)
            .post('/api/ai/turns/begin')
            .send({ sessionId: 'sess-drop', turnId: 'turn-drop-1', tabId: 'tab-drop' })
            .expect(200);

        // First WS drop while turn has zero mutations (simulating disconnect while waiting for LLM)
        ws1.close();
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-drop') === null);

        // First write succeeds despite prior WS drop
        await request(app)
            .post('/api/ai/vfs/edit')
            .send({
                sessionId: 'sess-drop',
                turnId: 'turn-drop-1',
                tabId: 'tab-drop',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "one"',
                new_string: '"alpha": "after-drop-1"',
            })
            .expect(200);

        // Reconnect WS, then drop a second time after a persisted checkpoint
        const ws2 = await connectWs(wsUrl, ['luker-ws-ticket.ticket-tester']);
        openSockets.push(ws2);
        ws2.send(JSON.stringify({ type: 'hello', tabId: 'tab-drop', context: { focusedAt: Date.now() } }));
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-drop') !== null);
        ws2.close();
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-drop') === null);

        // Reconnect WS to receive live rehydration broadcast for the resumed write
        const ws3 = await connectWs(wsUrl, ['luker-ws-ticket.ticket-tester']);
        openSockets.push(ws3);
        const frames = [];
        ws3.on('message', (data) => frames.push(JSON.parse(String(data))));
        ws3.send(JSON.stringify({ type: 'hello', tabId: 'tab-drop', context: { focusedAt: Date.now() } }));
        await waitForCondition(() => hub.getTabContext(owner.handle, 'tab-drop') !== null);

        // Second write rehydrates from disk in_progress doc and broadcasts ai_vfs_mutated
        await request(app)
            .post('/api/ai/vfs/edit')
            .send({
                sessionId: 'sess-drop',
                turnId: 'turn-drop-1',
                tabId: 'tab-drop',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "after-drop-1"',
                new_string: '"alpha": "after-drop-2"',
            })
            .expect(200);

        await waitForCondition(() => frames.some((f) => f.type === 'ai_vfs_mutated'));

        // Finalize produces coalesced diff from original "one" -> "after-drop-2"
        const finRes = await request(app)
            .post('/api/ai/turns/finalize')
            .send({ sessionId: 'sess-drop', turnId: 'turn-drop-1' })
            .expect(200);
        expect(finRes.body.changes).toHaveLength(1);
        expect(finRes.body.changes[0].unifiedDiff).toContain('-alpha: one');
        expect(finRes.body.changes[0].unifiedDiff).toContain('+alpha: after-drop-2');

        // Writing with an already-finalized turnId must fail BEFORE mutating disk
        const staleEdit = await request(app)
            .post('/api/ai/vfs/edit')
            .send({
                sessionId: 'sess-drop',
                turnId: 'turn-drop-1',
                tabId: 'tab-drop',
                path: '/settings/global_variables.json',
                old_string: '"alpha": "after-drop-2"',
                new_string: '"alpha": "must-not-write"',
            });
        expect(staleEdit.status).toBe(409);
        expect(staleEdit.body.error).toBe('turn_not_active');
        expect(staleEdit.body.message).toMatch(/is not active/);

        const liveSettings = await getSettings(owner);
        expect(liveSettings.extension_settings.variables.global.alpha).toBe('after-drop-2');
    });

    test('supports VFS stat, list, mkdir, mv, rm, binary raw round-trip, and GET /turns listing', async () => {
        await request(app)
            .post('/api/ai/turns/begin')
            .send({ sessionId: 'sess-prim', turnId: 'turn-prim-1' })
            .expect(200);

        // mkdir + PUT /vfs/raw + GET /vfs/raw inside /scratch
        await request(app)
            .post('/api/ai/vfs/mkdir')
            .send({ sessionId: 'sess-prim', path: '/scratch/nested/dir', recursive: true })
            .expect(200);

        const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xfe]);
        const putRes = await request(app)
            .put('/api/ai/vfs/raw?path=%2Fscratch%2Fnested%2Fdir%2Fblob.bin&sessionId=sess-prim')
            .set('Content-Type', 'application/octet-stream')
            .send(payload)
            .expect(200);
        expect(putRes.body).toMatchObject({ ok: true, path: '/scratch/nested/dir/blob.bin', bytes: payload.length });

        // PUT /vfs/raw accepts arbitrary MIME types (including application/json) as raw bytes
        const jsonRawText = '{"hello":"world"}\n';
        const jsonRawPayload = Buffer.from(jsonRawText, 'utf8');
        const jsonPut = await request(app)
            .put('/api/ai/vfs/raw?path=%2Fscratch%2Fraw-json.json&sessionId=sess-prim')
            .set('Content-Type', 'application/json')
            .send(jsonRawText)
            .expect(200);
        expect(jsonPut.body).toMatchObject({ ok: true, path: '/scratch/raw-json.json', bytes: jsonRawPayload.length });
        const jsonGet = await request(app)
            .get('/api/ai/vfs/raw?path=%2Fscratch%2Fraw-json.json&sessionId=sess-prim')
            .buffer(true)
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
            })
            .expect(200);
        expect(Buffer.compare(jsonGet.body, jsonRawPayload)).toBe(0);

        const getRes = await request(app)
            .get('/api/ai/vfs/raw?path=%2Fscratch%2Fnested%2Fdir%2Fblob.bin&sessionId=sess-prim')
            .buffer(true)
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
            })
            .expect(200);
        expect(Buffer.compare(getRes.body, payload)).toBe(0);

        // stat + list (recursive) + mv + rm
        const statRes = await request(app)
            .post('/api/ai/vfs/stat')
            .send({ sessionId: 'sess-prim', path: '/scratch/nested/dir/blob.bin' })
            .expect(200);
        expect(statRes.body).toMatchObject({ path: '/scratch/nested/dir/blob.bin', kind: 'file', size: payload.length });

        const listRes = await request(app)
            .post('/api/ai/vfs/list')
            .send({ sessionId: 'sess-prim', path: '/scratch/nested', recursive: true })
            .expect(200);
        expect(listRes.body.entries.map((e) => e.path)).toEqual([
            '/scratch/nested/dir',
            '/scratch/nested/dir/blob.bin',
        ]);

        await request(app)
            .post('/api/ai/vfs/mv')
            .send({ sessionId: 'sess-prim', src: '/scratch/nested/dir/blob.bin', dest: '/scratch/nested/moved.bin' })
            .expect(200);
        await request(app)
            .post('/api/ai/vfs/rm')
            .send({ sessionId: 'sess-prim', path: '/scratch/nested/moved.bin' })
            .expect(200);

        // Persistent write + finalize + GET /turns listing
        await request(app)
            .post('/api/ai/vfs/write')
            .send({
                sessionId: 'sess-prim',
                turnId: 'turn-prim-1',
                path: '/settings/global_variables.json',
                content: JSON.stringify({ alpha: 'prim-updated' }, null, 2),
            })
            .expect(200);
        await request(app)
            .post('/api/ai/turns/finalize')
            .send({ sessionId: 'sess-prim', turnId: 'turn-prim-1' })
            .expect(200);

        const turnsRes = await request(app).get('/api/ai/turns').expect(200);
        const primTurn = turnsRes.body.turns.find((t) => t.turnId === 'turn-prim-1');
        expect(primTurn).toMatchObject({
            turnId: 'turn-prim-1',
            status: 'finalized',
            changes: [
                expect.objectContaining({ path: '/settings/global_variables.json', action: 'modify' }),
            ],
        });

        // Persistent write without explicit turnId auto-records a single-step turn with source and supports revert
        const implicitRes = await request(app)
            .post('/api/ai/vfs/write')
            .send({
                sessionId: 'sess-implicit',
                source: 'cli',
                path: '/settings/global_variables.json',
                content: JSON.stringify({ alpha: 'implicit-auto' }, null, 2),
            })
            .expect(200);
        expect(typeof implicitRes.body.turnId).toBe('string');
        expect(implicitRes.body.turnId).toMatch(/^auto_/);

        const turnsAfterImplicit = await request(app).get('/api/ai/turns').expect(200);
        const autoTurn = turnsAfterImplicit.body.turns.find((t) => t.turnId === implicitRes.body.turnId);
        expect(autoTurn).toMatchObject({
            turnId: implicitRes.body.turnId,
            source: 'cli',
            status: 'finalized',
            changes: [
                expect.objectContaining({ path: '/settings/global_variables.json', action: 'modify' }),
            ],
        });

        const revAuto = await request(app)
            .post('/api/ai/turns/revert')
            .send({ turnId: implicitRes.body.turnId })
            .expect(200);
        expect(revAuto.body.ok).toBe(true);
        const summaryAfterRev = await request(app)
            .get(`/api/ai/turns/${encodeURIComponent(implicitRes.body.turnId)}`)
            .expect(200);
        expect(summaryAfterRev.body.status).toBe('reverted');
    });

    test('gates backend server diagnostics strictly to admin/single-user while keeping user stats and generation views scoped per handle', async () => {
        const { createLukerVfs } = await import('../../src/ai/vfs/index.js');

        // Multi-user non-admin: /runtime/perf/server.json is hidden and EACCES; /env.json omits storageEngine
        const regularVfs = createLukerVfs({
            owner: { ...owner, isAdmin: false },
            enableUserAccounts: true,
        });
        const regPerfDir = await regularVfs.readdir('/runtime/perf');
        expect(regPerfDir).toEqual(['report.json']);
        await expect(regularVfs.readFile('/runtime/perf/server.json')).rejects.toThrow(/EACCES/);
        const regEnv = JSON.parse(await regularVfs.readFile('/env.json'));
        expect(regEnv.isAdmin).toBe(false);
        expect(regEnv.storageEngine).toBeUndefined();

        // User-scoped stats and active generations are readable for regular user
        const regStats = JSON.parse(await regularVfs.readFile('/runtime/stats.json'));
        expect(regStats && typeof regStats === 'object').toBe(true);
        const regGen = JSON.parse(await regularVfs.readFile('/runtime/generation/active.json'));
        expect(regGen).toMatchObject({ count: 0, tasks: [] });

        // Multi-user admin: /runtime/perf/server.json is listed & readable; /env.json includes storageEngine
        const adminVfs = createLukerVfs({
            owner: { ...owner, isAdmin: true },
            enableUserAccounts: true,
        });
        const adminPerfDir = await adminVfs.readdir('/runtime/perf');
        expect(adminPerfDir).toContain('server.json');
        const serverPerf = JSON.parse(await adminVfs.readFile('/runtime/perf/server.json'));
        expect(serverPerf).toMatchObject({
            runtime: expect.objectContaining({ node: expect.any(String), pid: expect.any(Number) }),
            memory: expect.any(Object),
            storage: expect.objectContaining({ initialized: true, ok: true }),
            http: expect.objectContaining({ inFlightCount: expect.any(Number) }),
        });
        const adminEnv = JSON.parse(await adminVfs.readFile('/env.json'));
        expect(adminEnv.isAdmin).toBe(true);
        expect(typeof adminEnv.storageEngine).toBe('string');
    });

    test('enforces configured per-user storage quota on writes without deadlocking rm, delete, read-only bash, or turn finalize', async () => {
        const quotaHub = createAiPageBridgeHub();
        const quotaDirs = makeOwnerDirs(tempRoot, 'quota-user');
        const quotaSvc = createAiService({
            pageBridgeHub: quotaHub,
            enableUserAccounts: true,
            resolveUserQuotaBytes: async () => 512,
        });
        const quotaApp = express();
        quotaApp.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'quota-user', admin: false },
                directories: quotaDirs,
            };
            next();
        });
        const jp = express.json({ limit: '5mb' });
        quotaApp.use((req, res, next) => (req.path === '/api/ai/vfs/raw' ? next() : jp(req, res, next)));
        quotaApp.use('/api/ai', createAiRouter(quotaSvc));

        try {
            // Read-only stat on /tmp symlink reports targetKind: 'directory' and does not allocate a scratch dir
            const tmpStat = await request(quotaApp)
                .post('/api/ai/vfs/stat')
                .send({ sessionId: 'readonly-probe', path: '/tmp' })
                .expect(200);
            expect(tmpStat.body).toMatchObject({ kind: 'symlink', target: '/scratch', targetKind: 'directory' });
            expect(await quotaSvc.getUserScratchBytes('quota-user')).toBe(0);

            // Seed small scratch files under quota, then push persistent usage over quota
            await request(quotaApp)
                .put('/api/ai/vfs/raw?path=%2Fscratch%2Fkeep.txt&sessionId=sess-q')
                .set('Content-Type', 'application/octet-stream')
                .send(Buffer.from('keep-me', 'utf8'))
                .expect(200);
            await request(quotaApp)
                .put('/api/ai/vfs/raw?path=%2Fscratch%2Fdrop.txt&sessionId=sess-q')
                .set('Content-Type', 'application/octet-stream')
                .send(Buffer.from('drop-me', 'utf8'))
                .expect(200);

            // Simulate user persistent directory already over 512-byte quota
            fs.writeFileSync(path.join(quotaDirs.root, 'oversized-seed.bin'), Buffer.alloc(1024, 0x42));

            // Growth write via /vfs/write (delete: false) -> HTTP 413 quota_exceeded
            const overWrite = await request(quotaApp)
                .post('/api/ai/vfs/write')
                .send({ sessionId: 'sess-q', path: '/scratch/blocked.txt', content: 'nope' })
                .expect(413);
            expect(overWrite.body.error).toBe('quota_exceeded');

            // Growth write via /vfs/raw -> HTTP 413 quota_exceeded
            const tooBig = await request(quotaApp)
                .put('/api/ai/vfs/raw?path=%2Fscratch%2Fbig.bin&sessionId=sess-big')
                .set('Content-Type', 'application/octet-stream')
                .send(Buffer.alloc(1024, 0x41))
                .expect(413);
            expect(tooBig.body.error).toBe('quota_exceeded');

            // Over-quota user can still delete files via /vfs/rm and /vfs/write(delete: true) without 413 or wiping sibling /scratch files
            await request(quotaApp)
                .post('/api/ai/vfs/rm')
                .send({ sessionId: 'sess-q', path: '/scratch/drop.txt' })
                .expect(200);
            const stillKept = await request(quotaApp)
                .get('/api/ai/vfs/raw?path=%2Fscratch%2Fkeep.txt&sessionId=sess-q')
                .expect(200);
            expect(stillKept.text).toBe('keep-me');

            await request(quotaApp)
                .post('/api/ai/vfs/write')
                .send({ sessionId: 'sess-q', path: '/scratch/keep.txt', delete: true })
                .expect(200);

            // Over-quota user can still run read-only bash and finalize active turns, while bash writes fail with ENOSPC
            const roBash = await request(quotaApp)
                .post('/api/ai/vfs/bash')
                .send({ sessionId: 'sess-q', command: 'ls /scratch' })
                .expect(200);
            expect(roBash.body.exitCode).toBe(0);

            const writeBash = await request(quotaApp)
                .post('/api/ai/vfs/bash')
                .send({ sessionId: 'sess-q', command: 'echo blocked > /scratch/from-bash.txt' })
                .expect(413);
            expect(writeBash.body.error).toBe('quota_exceeded');

            await request(quotaApp)
                .post('/api/ai/turns/begin')
                .send({ sessionId: 'sess-q', turnId: 'turn-q-fin' })
                .expect(200);
            await request(quotaApp)
                .post('/api/ai/turns/finalize')
                .send({ sessionId: 'sess-q', turnId: 'turn-q-fin' })
                .expect(200);

            // PluginUserOwner shape ({ handle, directories, profile: { admin: true } }) maps to VFS isAdmin: true
            const { createLukerVfs } = await import('../../src/ai/vfs/index.js');
            const pluginAdminVfs = createLukerVfs({
                owner: { handle: owner.handle, directories: owner.directories, profile: { admin: true } },
                enableUserAccounts: true,
            });
            const pluginEnv = JSON.parse(await pluginAdminVfs.readFile('/env.json'));
            expect(pluginEnv.isAdmin).toBe(true);
            expect(pluginEnv.bashPython).toBe(true);
            expect(await pluginAdminVfs.readdir('/runtime/perf')).toContain('server.json');
        } finally {
            quotaSvc.dispose();
            quotaHub.dispose();
        }
    });

    test('sandboxed CPython python3 mutates LukerVfs with TurnLedger undo, enforces host isolation and read-only mode, and aborts cleanly', async () => {
        const hostSecretPath = path.join(tempRoot, 'host-secret-outside-vfs.txt');
        fs.writeFileSync(hostSecretPath, 'TOP_SECRET_HOST_ONLY\n', 'utf8');

        const beginRes = await request(app)
            .post('/api/ai/turns/begin')
            .send({ sessionId: 'sess-py', turnId: 'turn-py-1' })
            .expect(200);
        expect(beginRes.body.capabilities).toEqual({ bashPython: true });

        // Read/modify persistent LukerVfs JSON via python3 -> /scratch -> cp (and verify host file cannot be read)
        const pyRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({
                sessionId: 'sess-py',
                turnId: 'turn-py-1',
                command: [
                    'python3 -c \'',
                    'import json, os',
                    `host_visible = os.path.exists(${JSON.stringify(hostSecretPath)})`,
                    'd = json.load(open("/settings/global_variables.json"))',
                    'd["py_updated"] = "from-cpython"',
                    'with open("/scratch/gv_py.json", "w", encoding="utf-8") as f:',
                    '    json.dump(d, f, indent=2)',
                    '    f.write("\\n")',
                    'print(json.dumps({"host_visible": host_visible, "alpha": d.get("alpha")}))',
                    '\' && cp /scratch/gv_py.json /settings/global_variables.json',
                ].join('\n'),
            })
            .expect(200);
        expect(pyRes.body.exitCode).toBe(0);
        expect(JSON.parse(pyRes.body.stdout.trim())).toEqual({
            host_visible: false,
            alpha: 'one',
        });

        const finRes = await request(app)
            .post('/api/ai/turns/finalize')
            .send({ sessionId: 'sess-py', turnId: 'turn-py-1' })
            .expect(200);
        expect(finRes.body.changes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ path: '/settings/global_variables.json', action: 'modify' }),
            ]),
        );

        const afterPy = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-py', path: '/settings/global_variables.json' })
            .expect(200);
        expect(afterPy.body.content).toContain('"py_updated": "from-cpython"');

        // TurnLedger revert undoes the python3 mutation cleanly
        await request(app)
            .post('/api/ai/turns/revert')
            .send({ turnId: 'turn-py-1' })
            .expect(200);
        const afterRevert = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-py', path: '/settings/global_variables.json' })
            .expect(200);
        expect(afterRevert.body.content).not.toContain('py_updated');

        // Read-only mode blocks persistent python3 writes with HTTP 503 storage_read_only
        setReadOnly(true, 'readonly python check');
        try {
            const roPy = await request(app)
                .post('/api/ai/vfs/bash')
                .send({
                    sessionId: 'sess-py',
                    command: 'python3 -c \'open("/settings/global_variables.json", "w").write("{}\\n")\'',
                });
            expect(roPy.status).toBe(503);
            expect(roPy.body).toMatchObject({ error: 'storage_read_only' });
        } finally {
            setReadOnly(false);
        }

        // AbortSignal terminates an infinite CPython loop cleanly without hanging
        const scratchFs = new InMemoryFs();
        const vfs = createLukerVfs({ owner, sessionId: 'sess-py-abort', scratchFs });
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('abort-python-loop')), 250);
        try {
            await expect(executeVfsBash({
                vfs,
                scratchFs,
                command: 'python3 -c "while True: pass"',
                signal: ac.signal,
            })).rejects.toMatchObject({ name: 'AbortError' });
        } finally {
            clearTimeout(timer);
        }
    });
});
