#!/usr/bin/env node
// Black-box server startup and core HTTP smoke check for Node, Bun, and Deno.
// Usage: node scripts/smoke-runtime.mjs <node|bun|deno>

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_AVATAR = path.join(REPO_ROOT, 'default', 'content', 'default_Seraphina.png');
// downstream-limit(hardware): guards against uncollected build/WASM memory regressions (2x headroom over ~380 MiB post-smoke baseline across Node/Bun/Deno)
const SMOKE_RSS_LIMIT_BYTES = 768 * 1024 * 1024;
// downstream-limit(hardware): guards against unbounded V8 startup heap retention (4x headroom over ~63 MiB post-smoke baseline)
const SMOKE_V8_HEAP_LIMIT_BYTES = 256 * 1024 * 1024;
// downstream-limit(hardware): guards against unbounded JavaScriptCore heap retention under Bun (2.5x headroom over ~202 MiB post-smoke baseline)
const SMOKE_JSC_HEAP_LIMIT_BYTES = 512 * 1024 * 1024;

const RUNTIME_LAUNCHERS = Object.freeze({
    node: (args) => ({ command: process.execPath, args: ['server.js', ...args] }),
    bun: (args) => ({ command: 'bun', args: ['server.js', ...args] }),
    deno: (args) => ({
        command: 'deno',
        args: ['run', '--allow-run', '--allow-net', '--allow-read', '--allow-write', '--allow-sys', '--allow-env', 'server.js', ...args],
    }),
});

function allocatePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close((err) => (err ? reject(err) : resolve(port)));
        });
        srv.on('error', reject);
    });
}

function startMockOpenAiServer() {
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
                const chunks = [];
                req.on('data', (c) => chunks.push(c));
                req.on('end', () => {
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache',
                        Connection: 'keep-alive',
                    });
                    const first = JSON.stringify({
                        id: 'smoke-cmpl-1',
                        object: 'chat.completion.chunk',
                        created: 1700000000,
                        model: 'smoke-model',
                        choices: [{ index: 0, delta: { role: 'assistant', content: 'Smoke ' }, finish_reason: null }],
                    });
                    const second = JSON.stringify({
                        id: 'smoke-cmpl-1',
                        object: 'chat.completion.chunk',
                        created: 1700000000,
                        model: 'smoke-model',
                        choices: [{ index: 0, delta: { content: 'stream ok' }, finish_reason: 'stop' }],
                    });
                    res.write(`data: ${first}\n\n`);
                    res.write(`data: ${second}\n\n`);
                    res.write('data: [DONE]\n\n');
                    res.end();
                });
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'not found' }));
        });
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            resolve({
                url: `http://127.0.0.1:${port}/v1`,
                close: () => new Promise((done) => server.close(() => done())),
            });
        });
        server.on('error', reject);
    });
}

function seedWorkspace(dataRoot) {
    const userRoot = path.join(dataRoot, 'default-user');
    const charsDir = path.join(userRoot, 'characters');
    const chatsDir = path.join(userRoot, 'chats', 'Seraphina');
    const worldsDir = path.join(userRoot, 'worlds');
    fs.mkdirSync(charsDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });

    fs.copyFileSync(SEED_AVATAR, path.join(charsDir, 'Seraphina.png'));
    fs.writeFileSync(
        path.join(chatsDir, 'smoke-chat.jsonl'),
        [
            JSON.stringify({ user_name: 'User', character_name: 'Seraphina', create_date: '2026-12-28@12h00m00s' }),
            JSON.stringify({ name: 'Seraphina', is_user: false, mes: 'Runtime smoke greeting.', send_date: '2026-12-28@12h00m01s' }),
        ].join('\n') + '\n',
        'utf8',
    );
    fs.writeFileSync(
        path.join(worldsDir, 'SmokeWorld.json'),
        JSON.stringify({
            entries: {
                0: { uid: 0, key: ['beacon'], content: 'Harbor beacon burns through fog.' },
            },
        }),
        'utf8',
    );
}

async function waitForReady(baseUrl, child, getLogs) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`Server exited prematurely (code=${child.exitCode}, signal=${child.signalCode}):\n${getLogs()}`);
        }
        try {
            const res = await fetch(`${baseUrl}/api/ping`, { method: 'POST' });
            if (res.status === 200 || res.status === 204) {
                return;
            }
        } catch {
            // Still booting.
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Timed out waiting for server at ${baseUrl}:\n${getLogs()}`);
}

async function postJson(baseUrl, route, body = {}) {
    const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return res;
}

async function main() {
    const runtime = String(process.argv[2] || '').trim().toLowerCase();
    if (!Object.hasOwn(RUNTIME_LAUNCHERS, runtime)) {
        console.error(`Usage: node scripts/smoke-runtime.mjs <${Object.keys(RUNTIME_LAUNCHERS).join('|')}>`);
        process.exit(2);
    }

    const port = await allocatePort();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-smoke-${runtime}-`));
    seedWorkspace(tmpRoot);
    const mockLlm = await startMockOpenAiServer();

    const serverArgs = [
        '--port', String(port),
        '--dataRoot', tmpRoot,
        '--configPath', path.join(tmpRoot, 'config.yaml'),
        '--disableCsrf',
        '--browserLaunchEnabled=false',
    ];
    const { command, args } = RUNTIME_LAUNCHERS[runtime](serverArgs);
    const child = spawn(command, args, {
        cwd: REPO_ROOT,
        env: {
            ...process.env,
            NODE_ENV: 'production',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const getLogs = () => `--- STDOUT ---\n${stdout}\n--- STDERR ---\n${stderr}`;

    try {
        const baseUrl = `http://127.0.0.1:${port}`;
        await waitForReady(baseUrl, child, getLogs);

        // 1. Health & version
        const versionRes = await fetch(`${baseUrl}/version`);
        assert.equal(versionRes.status, 200, `/version returned ${versionRes.status}`);
        const versionJson = await versionRes.json();
        assert.ok(versionJson.pkgVersion, 'expected pkgVersion in /version');

        const healthRes = await fetch(`${baseUrl}/api/storage/health`);
        assert.equal(healthRes.status, 200, `/api/storage/health returned ${healthRes.status}`);
        const healthJson = await healthRes.json();
        assert.equal(healthJson.ok, true, 'expected storage health ok=true');

        // 2. Index HTML
        const indexRes = await fetch(`${baseUrl}/`);
        assert.equal(indexRes.status, 200, `GET / returned ${indexRes.status}`);
        const indexHtml = await indexRes.text();
        assert.ok(indexHtml.includes('<!DOCTYPE html>') || indexHtml.includes('<html'), 'GET / did not return HTML');

        // 3. Settings
        const settingsRes = await postJson(baseUrl, '/api/settings/get');
        assert.equal(settingsRes.status, 200, `/api/settings/get returned ${settingsRes.status}`);

        // 4. Characters + avatar thumbnail
        const charsRes = await postJson(baseUrl, '/api/characters/all');
        assert.equal(charsRes.status, 200, `/api/characters/all returned ${charsRes.status}`);
        const chars = await charsRes.json();
        assert.ok(
            Array.isArray(chars) && chars.some((c) => c.avatar === 'Seraphina.png'),
            'expected seeded Seraphina.png in /api/characters/all',
        );

        const thumbRes = await fetch(`${baseUrl}/thumbnail?type=avatar&file=Seraphina.png`);
        assert.equal(thumbRes.status, 200, `/thumbnail returned ${thumbRes.status}`);
        const thumbBytes = new Uint8Array(await thumbRes.arrayBuffer());
        assert.ok(thumbBytes.byteLength > 100, 'expected non-empty avatar thumbnail bytes');

        // 5. Recent chats + get + save
        const recentRes = await postJson(baseUrl, '/api/chats/recent');
        assert.equal(recentRes.status, 200, `/api/chats/recent returned ${recentRes.status}`);
        const recent = await recentRes.json();
        assert.ok(
            Array.isArray(recent) && recent.some((c) => c.file_id === 'smoke-chat'),
            'expected seeded smoke-chat in /api/chats/recent',
        );

        const getChatRes = await postJson(baseUrl, '/api/chats/get', {
            ch_name: 'Seraphina',
            file_name: 'smoke-chat',
            avatar_url: 'Seraphina.png',
        });
        assert.equal(getChatRes.status, 200, `/api/chats/get returned ${getChatRes.status}`);
        const chatBody = await getChatRes.json();
        assert.ok(Array.isArray(chatBody) && chatBody.length === 2, 'expected 2 chat lines from /api/chats/get');

        const saveChatRes = await postJson(baseUrl, '/api/chats/save', {
            ch_name: 'Seraphina',
            file_name: 'smoke-chat',
            avatar_url: 'Seraphina.png',
            chat: [
                ...chatBody,
                { name: 'User', is_user: true, mes: 'Saved from runtime smoke.', send_date: '2026-12-28@12h00m02s' },
            ],
        });
        assert.equal(saveChatRes.status, 200, `/api/chats/save returned ${saveChatRes.status}`);

        // 6. World Info + OpenAI tokenizer
        const wiRes = await postJson(baseUrl, '/api/worldinfo/get', { name: 'SmokeWorld' });
        assert.equal(wiRes.status, 200, `/api/worldinfo/get returned ${wiRes.status}`);
        const wiJson = await wiRes.json();
        assert.equal(wiJson?.entries?.['0']?.content, 'Harbor beacon burns through fog.');

        const tokRes = await postJson(baseUrl, '/api/tokenizers/openai/encode?model=gpt-4o', {
            text: 'Runtime smoke tokenizer check.',
        });
        assert.equal(tokRes.status, 200, `/api/tokenizers/openai/encode returned ${tokRes.status}`);
        const tokJson = await tokRes.json();
        assert.ok(Array.isArray(tokJson?.ids) && tokJson.ids.length > 0, 'expected non-empty token ids');

        // 7. Streaming chat completion dispatch over real WebSocket delivery
        const ticketRes = await postJson(baseUrl, '/api/ws-ticket');
        assert.equal(ticketRes.status, 200, `/api/ws-ticket returned ${ticketRes.status}`);
        const { ticket } = await ticketRes.json();
        assert.ok(ticket, 'expected ticket from /api/ws-ticket');

        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws-delivery`, [`luker-ws-ticket.${ticket}`]);
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', () => resolve(), { once: true });
            ws.addEventListener('error', (err) => reject(new Error(`WS delivery connect failed: ${err?.message ?? err}`)), { once: true });
        });

        try {
            const genReqId = `smoke-${runtime}-${Date.now()}`;
            const genRes = await fetch(`${baseUrl}/api/backends/chat-completions/generate`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Luker-Request-Id': genReqId,
                },
                body: JSON.stringify({
                    chat_completion_source: 'custom',
                    custom_url: mockLlm.url,
                    model: 'smoke-model',
                    stream: true,
                    messages: [{ role: 'user', content: 'Say ok.' }],
                }),
            });
            assert.equal(genRes.status, 200, `/api/backends/chat-completions/generate returned ${genRes.status}:\n${await genRes.clone().text()}`);

            const streamText = await new Promise((resolve, reject) => {
                let collected = '';
                const timer = setTimeout(() => reject(new Error(`Timed out waiting for WS delivery end frame; got: ${collected}\n${getLogs()}`)), 15_000);
                ws.addEventListener('message', (event) => {
                    const frame = JSON.parse(String(event.data));
                    if (frame.request_id !== genReqId) return;
                    if (frame.type === 'chunk' && typeof frame.data === 'string') {
                        collected += Buffer.from(frame.data, 'base64').toString('utf8');
                    } else if (frame.type === 'error') {
                        clearTimeout(timer);
                        reject(new Error(`WS delivery error frame: ${JSON.stringify(frame)}\n${getLogs()}`));
                    } else if (frame.type === 'end') {
                        clearTimeout(timer);
                        resolve(collected);
                    }
                });
                ws.send(JSON.stringify({ type: 'subscribe', request_id: genReqId, last_seq: 0 }));
            });
            assert.ok(streamText.includes('Smoke ') && streamText.includes('stream ok'), `unexpected stream payload: ${streamText.slice(0, 300)}\n${getLogs()}`);
        } finally {
            ws.close();
        }

        // 8. Verify post-boot resident memory stays well below build/WASM leak levels
        const perfRes = await fetch(`${baseUrl}/api/ai/vfs/raw?path=%2Fruntime%2Fperf%2Fserver.json`);
        assert.equal(perfRes.status, 200, `/api/ai/vfs/raw?path=/runtime/perf/server.json returned ${perfRes.status}`);
        const perfJson = await perfRes.json();
        const mem = perfJson?.memory?.memoryUsage;
        assert.ok(mem && typeof mem.rss === 'number' && mem.rss > 0, `expected positive memoryUsage.rss in server.json:\n${JSON.stringify(perfJson)}`);
        const toMiB = (bytes) => (bytes / (1024 * 1024)).toFixed(1);
        const rssMiB = toMiB(mem.rss);
        const heapMiB = typeof mem.heapUsed === 'number' ? toMiB(mem.heapUsed) : 'n/a';
        const extMiB = typeof mem.external === 'number' ? toMiB(mem.external) : 'n/a';
        assert.ok(
            mem.rss < SMOKE_RSS_LIMIT_BYTES,
            `[${runtime}] Post-boot RSS ${rssMiB} MiB exceeded ${toMiB(SMOKE_RSS_LIMIT_BYTES)} MiB ceiling (heap=${heapMiB} MiB, external=${extMiB} MiB). Check for in-process bundler or WASM memory retention.`,
        );
        const heapLimitBytes = runtime === 'bun' ? SMOKE_JSC_HEAP_LIMIT_BYTES : SMOKE_V8_HEAP_LIMIT_BYTES;
        if (typeof mem.heapUsed === 'number' && mem.heapUsed > 0) {
            assert.ok(
                mem.heapUsed < heapLimitBytes,
                `[${runtime}] Post-boot heapUsed ${heapMiB} MiB exceeded ${toMiB(heapLimitBytes)} MiB ceiling (rss=${rssMiB} MiB, external=${extMiB} MiB).`,
            );
        }

        // 9. Verify stderr has no fatal runtime/module/native-binding failures
        const forbiddenPatterns = [
            'Failed to initialize linked native binding',
            'did not return an exports object',
            'ERR_MODULE_NOT_FOUND',
            'UnhandledPromiseRejection',
        ];
        for (const pat of forbiddenPatterns) {
            assert.ok(!stderr.includes(pat), `Found fatal pattern "${pat}" in stderr:\n${getLogs()}`);
        }

        console.log(`[smoke-runtime] ${runtime}: PASS (health, index, settings, characters+thumbnail, chats recent/get/save, worldinfo, tokenizer, streaming generate, memory rss=${rssMiB}MiB heap=${heapMiB}MiB ext=${extMiB}MiB)`);
    } finally {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 300));
        if (child.exitCode === null) {
            child.kill('SIGKILL');
        }
        await mockLlm.close();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

await main();
