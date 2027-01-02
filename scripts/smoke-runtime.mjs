#!/usr/bin/env node
// Black-box server startup and core HTTP smoke check for Node, Bun, Deno,
// and real staged mobile bundles (Android and jitless iOS/HarmonyOS).
// Usage: node scripts/smoke-runtime.mjs <node|bun|deno|mobile-android|mobile-jitless>

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { builtinModules, createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import WebSocket from 'ws';
import { validateBundleOutputDir } from '../src/frontend-bundles/prebuilt.js';
import { stageMobileRuntime } from './stage-mobile-runtime.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_AVATAR = path.join(REPO_ROOT, 'default', 'content', 'default_Seraphina.png');
const EXPECTED_SERVER_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version.trim();
// downstream-limit(hardware): guards against uncollected build/WASM memory regressions (2x headroom over ~380 MiB post-smoke baseline across Node/Bun/Deno)
const SMOKE_RSS_LIMIT_BYTES = 768 * 1024 * 1024;
// downstream-limit(hardware): guards against unbounded V8 startup heap retention (4x headroom over ~63 MiB post-smoke baseline)
const SMOKE_V8_HEAP_LIMIT_BYTES = 256 * 1024 * 1024;
// downstream-limit(hardware): guards against unbounded JavaScriptCore heap retention under Bun (2.5x headroom over ~202 MiB post-smoke baseline)
const SMOKE_JSC_HEAP_LIMIT_BYTES = 512 * 1024 * 1024;
const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])));

const MOBILE_RUNTIME_TARGETS = Object.freeze({
    'mobile-android': { target: 'android', jitless: false },
    'mobile-jitless': { target: 'harmony', jitless: true },
});

const RUNTIME_LAUNCHERS = Object.freeze({
    node: (args, serverEntry) => ({ command: process.execPath, args: [serverEntry, ...args], useAlienCwd: true }),
    bun: (args, serverEntry) => ({ command: 'bun', args: [serverEntry, ...args], useAlienCwd: true }),
    deno: (args) => ({
        command: 'deno',
        args: ['run', '--allow-run', '--allow-net', '--allow-read', '--allow-write', '--allow-sys', '--allow-env', '--allow-ffi', 'server.js', ...args],
        useAlienCwd: false,
    }),
    'mobile-android': (args, serverEntry) => ({ command: process.execPath, args: [serverEntry, ...args], useAlienCwd: true }),
    'mobile-jitless': (args, serverEntry) => ({ command: process.execPath, args: ['--jitless', serverEntry, ...args], useAlienCwd: true }),
});

function isBuiltinSpecifier(spec) {
    if (NODE_BUILTINS.has(spec)) return true;
    const base = spec.split('/')[0];
    return NODE_BUILTINS.has(base);
}

/**
 * Extracts every `app.use('<prefix>', createLazyRouter(...))` mount prefix from
 * `src/server/private-endpoints.js` via AST so newly added lazy routers enter
 * the smoke probe automatically without duplicating a hand-maintained list.
 * @returns {string[]}
 */
function discoverLazyRouterPrefixes() {
    const filePath = path.join(REPO_ROOT, 'src', 'server', 'private-endpoints.js');
    const source = fs.readFileSync(filePath, 'utf8');
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    const prefixes = new Set(['/api/sync/v1']);

    const containsCreateLazyRouter = (node) => {
        if (!node || typeof node !== 'object') return false;
        if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'createLazyRouter') {
            return true;
        }
        for (const [k, v] of Object.entries(node)) {
            if (k === 'start' || k === 'end' || k === 'type') continue;
            if (Array.isArray(v)) {
                if (v.some((child) => containsCreateLazyRouter(child))) return true;
            } else if (v && typeof v.type === 'string' && containsCreateLazyRouter(v)) {
                return true;
            }
        }
        return false;
    };

    const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (
            node.type === 'CallExpression'
            && node.callee?.type === 'MemberExpression'
            && !node.callee.computed
            && node.callee.object?.type === 'Identifier'
            && node.callee.object.name === 'app'
            && node.callee.property?.type === 'Identifier'
            && node.callee.property.name === 'use'
            && node.arguments.length >= 2
            && node.arguments[0]?.type === 'Literal'
            && typeof node.arguments[0].value === 'string'
            && node.arguments.slice(1).some((arg) => containsCreateLazyRouter(arg))
        ) {
            prefixes.add(node.arguments[0].value);
        }
        for (const [k, v] of Object.entries(node)) {
            if (k === 'start' || k === 'end' || k === 'type') continue;
            if (Array.isArray(v)) {
                for (const child of v) {
                    if (child && typeof child.type === 'string') visit(child);
                }
            } else if (v && typeof v.type === 'string') {
                visit(v);
            }
        }
    };

    visit(ast);
    assert.ok(prefixes.size >= 30, `Expected at least 30 lazy router prefixes, discovered ${prefixes.size}`);
    return [...prefixes];
}

function ensurePrebuiltFrontendBundlesForStaging() {
    const prebuiltDir = path.join(REPO_ROOT, 'dist', '_prebuilt-bundles');
    if (fs.existsSync(prebuiltDir) && validateBundleOutputDir(prebuiltDir).valid) {
        return;
    }
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'docker', 'build-lib.js')], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
    });
}

function verifyStagedStaticExternalImports(stagedDir) {
    const srcDir = path.join(stagedDir, 'src');
    const reqFromSrc = createRequire(path.join(srcDir, 'server-main.js'));
    const checked = new Set();
    const missing = [];

    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.name.endsWith('.js')) {
                const code = fs.readFileSync(full, 'utf8');
                const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
                for (const stmt of ast.body) {
                    if (
                        (stmt.type === 'ImportDeclaration'
                            || stmt.type === 'ExportNamedDeclaration'
                            || stmt.type === 'ExportAllDeclaration')
                        && stmt.source?.type === 'Literal'
                        && typeof stmt.source.value === 'string'
                    ) {
                        const spec = stmt.source.value;
                        if (isBuiltinSpecifier(spec) || spec.startsWith('./') || spec.startsWith('../')) {
                            continue;
                        }
                        if (checked.has(spec)) continue;
                        checked.add(spec);
                        try {
                            reqFromSrc.resolve(spec);
                        } catch (err) {
                            if (err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
                                const pkgName = spec.startsWith('@')
                                    ? spec.split('/').slice(0, 2).join('/')
                                    : spec.split('/')[0];
                                if (fs.existsSync(path.join(stagedDir, 'node_modules', pkgName, 'package.json'))) {
                                    continue;
                                }
                            }
                            missing.push({ file: path.relative(stagedDir, full), spec, error: err?.code || err?.message });
                        }
                    }
                }
            }
        }
    };

    walk(srcDir);
    assert.equal(
        missing.length,
        0,
        `Staged mobile bundle has unresolvable static external imports:\n${JSON.stringify(missing, null, 2)}`,
    );
    return checked.size;
}

function verifyStagedOutOfBandEntrypoints(stagedDir, { jitless, alienCwd }) {
    // 1. Standalone plugins CLI entry
    let pluginsUsageSeen = false;
    try {
        execFileSync(
            process.execPath,
            [...(jitless ? ['--jitless'] : []), path.join(stagedDir, 'plugins.js')],
            { cwd: alienCwd, encoding: 'utf8', stdio: 'pipe' },
        );
    } catch (err) {
        if (err.status === 1 && String(err.stdout || '').includes('Usage: node plugins.js')) {
            pluginsUsageSeen = true;
        } else {
            throw new Error(`Staged plugins.js failed unexpectedly (status=${err.status}):\n${err.stderr || err.stdout}`);
        }
    }
    assert.ok(pluginsUsageSeen, 'Staged plugins.js did not exit cleanly with usage output');

    // 2. Standalone S3 pack verification Worker entry (round-trip a real op)
    const workerUrl = pathToFileURL(path.join(stagedDir, 'src', 'sync', 'backends', 's3', 'verify-worker.js')).href;
    execFileSync(
        process.execPath,
        [
            ...(jitless ? ['--jitless'] : []),
            '-e',
            [
                'const { Worker } = require("node:worker_threads");',
                `const w = new Worker(new URL(${JSON.stringify(workerUrl)}));`,
                'let done = false;',
                'w.on("error", (e) => { console.error(e); process.exit(1); });',
                'w.on("exit", (code) => { if (!done) { console.error("worker exited early:", code); process.exit(code || 1); } });',
                'w.on("message", (msg) => {',
                '  if (msg?.id === 1 && msg?.ok === true && msg?.result?.ok === true) {',
                '    done = true;',
                '    w.terminate().then(() => process.exit(0));',
                '  } else {',
                '    console.error("unexpected worker reply:", msg);',
                '    process.exit(1);',
                '  }',
                '});',
                'w.postMessage({ id: 1, op: "evictClosureCache", payload: { gitDir: "/tmp/luker-smoke-probe" } });',
            ].join(' '),
        ],
        { cwd: alienCwd, stdio: 'pipe' },
    );

    // 3. Standalone VFS Bash Worker entry (verify file exists and execute a real sandboxed command)
    const bashWorkerFile = path.join(stagedDir, 'src', 'ai', 'bash-worker.js');
    assert.ok(fs.existsSync(bashWorkerFile), `Missing staged bash-worker entry: ${bashWorkerFile}`);
    const bashWorkerUrl = pathToFileURL(bashWorkerFile).href;
    execFileSync(
        process.execPath,
        [
            ...(jitless ? ['--jitless'] : []),
            '-e',
            [
                'const { Worker } = require("node:worker_threads");',
                `const w = new Worker(new URL(${JSON.stringify(bashWorkerUrl)}));`,
                'let done = false;',
                'w.on("error", (e) => { console.error(e); process.exit(1); });',
                'w.on("exit", (code) => { if (!done) { console.error("bash-worker exited early:", code); process.exit(code || 1); } });',
                'w.on("message", (msg) => {',
                '  if (msg?.type === "fs_call") {',
                '    w.postMessage({ type: "fs_result", execId: msg.execId, id: msg.id, ok: true, value: msg.method === "exists" ? false : null });',
                '    return;',
                '  }',
                '  if (msg?.type === "exec_result" && msg?.execId === 1 && msg?.ok === true && msg?.result?.exitCode === 0 && msg?.result?.stdout === "smoke-bash-ok") {',
                '    done = true;',
                '    w.terminate().then(() => process.exit(0));',
                '  } else {',
                '    console.error("unexpected bash-worker reply:", msg);',
                '    process.exit(1);',
                '  }',
                '});',
                'w.postMessage({ type: "exec_start", execId: 1, command: "printf smoke-bash-ok", cwd: "/", capabilities: {}, initialAllPaths: [] });',
            ].join(' '),
        ],
        { cwd: alienCwd, stdio: 'pipe' },
    );

    // 4. Verify sandboxed CPython (`python3`) works in JIT-capable staged runtimes
    // (`mobile-android`) and stays unregistered on `--jitless` targets.
    execFileSync(
        process.execPath,
        [
            ...(jitless ? ['--jitless'] : []),
            '-e',
            [
                'const { Worker } = require("node:worker_threads");',
                `const w = new Worker(new URL(${JSON.stringify(bashWorkerUrl)}));`,
                `const expectPython = ${JSON.stringify(!jitless)};`,
                'let done = false;',
                'w.on("error", (e) => { console.error(e); process.exit(1); });',
                'w.on("exit", (code) => { if (!done) { console.error("bash-worker python probe exited early:", code); process.exit(code || 1); } });',
                'w.on("message", (msg) => {',
                '  if (msg?.type === "fs_call") {',
                '    w.postMessage({ type: "fs_result", execId: msg.execId, id: msg.id, ok: true, value: msg.method === "exists" ? false : null });',
                '    return;',
                '  }',
                '  if (msg?.type === "exec_result" && msg?.execId === 1 && msg?.ok === true) {',
                '    const ok = expectPython ? (msg.result?.exitCode === 0 && msg.result?.stdout === "{\\"sum\\": 3}\\n") : (msg.result?.exitCode === 127);',
                '    if (ok) { done = true; w.terminate().then(() => process.exit(0)); return; }',
                '  }',
                '  console.error("unexpected bash-worker python probe reply:", msg);',
                '  process.exit(1);',
                '});',
                `w.postMessage({ type: "exec_start", execId: 1, command: ${JSON.stringify('python3 -c \'import json; print(json.dumps({"sum": 1 + 2}))\'')}, cwd: "/", capabilities: {}, initialAllPaths: [] });`,
            ].join(' '),
        ],
        { cwd: alienCwd, stdio: 'pipe' },
    );
}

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
    const dataRoot = path.join(tmpRoot, 'data');
    const alienCwd = path.join(tmpRoot, 'unrelated-cwd');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(alienCwd, { recursive: true });
    seedWorkspace(dataRoot);
    const mockLlm = await startMockOpenAiServer();

    const mobileConfig = MOBILE_RUNTIME_TARGETS[runtime] ?? null;
    let serverRoot = REPO_ROOT;
    const extraEnv = {};
    let verifiedStaticExternals = 0;

    if (mobileConfig) {
        ensurePrebuiltFrontendBundlesForStaging();
        const stagedDir = path.join(tmpRoot, 'staged-runtime');
        fs.mkdirSync(stagedDir, { recursive: true });
        stageMobileRuntime({
            repoRoot: REPO_ROOT,
            outputDir: stagedDir,
            target: mobileConfig.target,
        });
        verifiedStaticExternals = verifyStagedStaticExternalImports(stagedDir);
        verifyStagedOutOfBandEntrypoints(stagedDir, { jitless: mobileConfig.jitless, alienCwd });
        serverRoot = stagedDir;
        extraEnv.LUKER_PREBUILT_BUNDLES_DIR = path.join(stagedDir, '_prebuilt-bundles');
    }

    const serverEntry = path.join(serverRoot, 'server.js');
    const serverArgs = [
        '--port', String(port),
        '--dataRoot', dataRoot,
        '--configPath', path.join(dataRoot, 'config.yaml'),
        '--disableCsrf',
        '--browserLaunchEnabled=false',
    ];
    const { command, args, useAlienCwd } = RUNTIME_LAUNCHERS[runtime](serverArgs, serverEntry);
    const child = spawn(command, args, {
        cwd: useAlienCwd ? alienCwd : serverRoot,
        env: {
            ...process.env,
            NODE_ENV: 'production',
            ...extraEnv,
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

        // 8. AI endpoints, version headers, static/doc assets, and all lazy routers
        const turnRes = await postJson(baseUrl, '/api/ai/turns/begin', { sessionId: `smoke-${runtime}` });
        assert.equal(turnRes.status, 200, `/api/ai/turns/begin returned ${turnRes.status}:\n${await turnRes.clone().text()}`);
        assert.equal(
            turnRes.headers.get('x-luker-version'),
            EXPECTED_SERVER_VERSION,
            'expected X-Luker-Version header on /api/ai/turns/begin',
        );

        const envRes = await fetch(`${baseUrl}/api/ai/vfs/raw?path=%2Fenv.json`);
        assert.equal(envRes.status, 200, `/api/ai/vfs/raw?path=/env.json returned ${envRes.status}`);
        assert.equal(
            envRes.headers.get('x-luker-version'),
            EXPECTED_SERVER_VERSION,
            'expected X-Luker-Version header on /api/ai/vfs/raw',
        );
        const envJson = await envRes.json();
        assert.equal(envJson?.serverVersion, EXPECTED_SERVER_VERSION, 'expected serverVersion in /env.json');

        for (const assetPath of [
            '/api/docs/list',
            '/api/docs/file?path=changelog.md',
            '/lib/katex/katex.min.css',
            '/lib/tokenizers/sentencepiece-js-bundle.js',
            '/lib/tokenizers/tiktoken/encoders/cl100k_base.json',
            '/tokenizers/command-a.json',
        ]) {
            const assetRes = await fetch(`${baseUrl}${assetPath}`);
            assert.equal(assetRes.status, 200, `${assetPath} returned ${assetRes.status}`);
        }

        // Explicitly load users-admin lazy router mounted behind usersPrivateRouter on /api/users.
        const adminOverviewRes = await postJson(baseUrl, '/api/users/overview');
        assert.ok(
            adminOverviewRes.status < 500,
            `/api/users/overview returned ${adminOverviewRes.status}:\n${await adminOverviewRes.clone().text()}`,
        );

        // Probe every lazy router mounted via createLazyRouter so top-level module
        // load/path/dependency errors cannot hide behind cold endpoints.
        const lazyPrefixes = discoverLazyRouterPrefixes();
        const lazyFailures = [];
        for (const prefix of lazyPrefixes) {
            const probePath = `${prefix.replace(/\/+$/, '')}/__smoke_probe__`;
            const probeRes = await postJson(baseUrl, probePath, {});
            if (probeRes.status >= 500) {
                lazyFailures.push({
                    route: probePath,
                    status: probeRes.status,
                    body: (await probeRes.text()).slice(0, 300),
                });
            }
        }
        assert.equal(
            lazyFailures.length,
            0,
            `[${runtime}] Lazy router probes failed with 5xx:\n${JSON.stringify(lazyFailures, null, 2)}\n${getLogs()}`,
        );

        // 9. Verify post-boot resident memory stays well below build/WASM leak levels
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

        // 10. Verify stderr has no fatal runtime/module/native-binding failures
        const forbiddenPatterns = [
            'Failed to initialize linked native binding',
            'did not return an exports object',
            'ERR_MODULE_NOT_FOUND',
            'UnhandledPromiseRejection',
        ];
        for (const pat of forbiddenPatterns) {
            assert.ok(!stderr.includes(pat), `Found fatal pattern "${pat}" in stderr:\n${getLogs()}`);
        }

        const mobileSummary = mobileConfig ? `, stagedExternals=${verifiedStaticExternals}, plugins+worker=ok` : '';
        console.log(`[smoke-runtime] ${runtime}: PASS (health, index, settings, characters+thumbnail, chats recent/get/save, worldinfo, tokenizer, streaming generate, ai+assets, lazyRouters=${lazyPrefixes.length}${mobileSummary}, memory rss=${rssMiB}MiB heap=${heapMiB}MiB ext=${extMiB}MiB)`);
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
