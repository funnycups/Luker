#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

import { createLukerClient, resolveAppCaptureImage } from './client.js';
import {
    clearPendingAuth,
    getCliConfigPath,
    isLoopbackUrl,
    isSameSavedOrigin,
    mergeHeaders,
    normalizeBaseUrl,
    normalizeHeadersObject,
    parseEnvHeaders,
    parseHeaderFlags,
    readCliConfig,
    readPendingAuth,
    resolveCliConnection,
    writeCliConfig,
    writePendingAuth,
} from './config.js';
import { copyEndpoint } from './cp.js';
import { buildMcpConfigSnippet, runLukerMcpStdio } from './mcp-server.js';
import {
    formatUpdateNotices,
    inspectInstalledSkills,
    isCliOlderThanServer,
    isUpdateNoticeDisabled,
    readCliPackageVersion,
    resolveHarnessSkillPath,
    resolveSkillInstallTargets,
} from './updates.js';

function sleepWithSignal(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(new Error('Aborted'));
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function readAllStdin(stdin = process.stdin) {
    const chunks = [];
    for await (const chunk of stdin) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
}

function buildMultipartForm(rawFields) {
    const form = new FormData();
    const list = Array.isArray(rawFields) ? rawFields : (rawFields ? [rawFields] : []);
    for (const item of list) {
        const str = String(item || '');
        const eq = str.indexOf('=');
        if (eq <= 0) {
            throw new Error(`Invalid form field "${str}" (expected "key=value" or "key=@filepath")`);
        }
        const key = str.slice(0, eq).trim();
        const val = str.slice(eq + 1);
        if (val.startsWith('@')) {
            const filePath = path.resolve(val.slice(1));
            const bytes = fs.readFileSync(filePath);
            form.append(key, new Blob([bytes]), path.basename(filePath));
        } else {
            form.append(key, val);
        }
    }
    return form;
}

function makeClientFromArgs(argv, extra = {}) {
    const conn = resolveCliConnection({
        url: argv.url,
        token: argv.token,
        headers: argv.header,
        tabId: argv.tab,
        sessionId: argv.session,
        defaultSessionId: extra.defaultSessionId,
        configPath: extra.configPath,
    });
    return {
        conn,
        client: createLukerClient({
            url: conn.url,
            token: conn.token,
            headers: conn.headers,
            sessionId: conn.sessionId,
            source: extra.source || 'cli',
            tabId: conn.tabId,
            fetchFn: extra.fetchFn,
            onServerVersion: extra.onServerVersion,
        }),
    };
}

function printOut(io, data, { json = false } = {}) {
    if (json || (typeof data !== 'string')) {
        io.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
    }
    io.stdout.write(data.endsWith('\n') ? data : `${data}\n`);
}

function parseJsonArg(raw, label) {
    try {
        return JSON.parse(raw);
    } catch (err) {
        throw new Error(`Invalid JSON for ${label}: ${err?.message || err}`);
    }
}

function formatOptionalIsoTime(value, fallback = '-') {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return fallback;
        return new Date(value).toISOString();
    }
    const str = String(value).trim();
    return str || fallback;
}

function formatChangeActionCode(action) {
    const lower = String(action || '').toLowerCase();
    if (lower === 'add') return 'A';
    if (lower === 'modify') return 'M';
    if (lower === 'delete') return 'D';
    return lower ? lower.toUpperCase() : '?';
}

function formatTurnListText(turns, { verbose = false } = {}) {
    if (!Array.isArray(turns) || turns.length === 0) {
        return '';
    }
    const blocks = [];
    for (const turn of turns) {
        const changes = Array.isArray(turn?.changes) ? turn.changes : [];
        const revertedIds = new Set(Array.isArray(turn?.revertedResourceIds) ? turn.revertedResourceIds : []);
        let status = String(turn?.status || '-');
        if (revertedIds.size > 0 && status !== 'reverted') {
            status = `${status}(reverted:${revertedIds.size}/${changes.length})`;
        }
        const ts = formatOptionalIsoTime(turn?.finalizedAt || turn?.updatedAt || turn?.startedAt);
        const source = String(turn?.source || '').trim() || '-';
        const countLabel = `${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`;
        const lines = [`${turn?.turnId || '-'}\t${status}\t${ts}\t${source}\t${countLabel}`];
        if (verbose) {
            for (const change of changes) {
                const code = formatChangeActionCode(change?.action);
                const target = change?.path || change?.resourceId || '-';
                const revertedMark = change?.resourceId && revertedIds.has(change.resourceId) ? ' [reverted]' : '';
                lines.push(`  ${code} ${target}${revertedMark}`);
            }
        }
        blocks.push(lines.join('\n'));
    }
    return blocks.join('\n');
}

function formatTokenListText(tokens) {
    if (!Array.isArray(tokens) || tokens.length === 0) {
        return '';
    }
    return tokens.map((tok) => {
        const id = tok?.id || '-';
        const prefix = tok?.prefix || '-';
        const label = String(tok?.label || '').replace(/[\r\n\t]+/g, ' ').trim() || '-';
        const created = formatOptionalIsoTime(tok?.createdAt);
        const lastUsed = formatOptionalIsoTime(tok?.lastUsedAt, 'never');
        const expires = formatOptionalIsoTime(tok?.expiresAt, 'never');
        return `${id}\t${prefix}\t${label}\tcreated=${created}\tlastUsed=${lastUsed}\texpires=${expires}`;
    }).join('\n');
}

/**
 * Execute `luker-cli` with explicit `argv` and injectable I/O streams for
 * deterministic integration testing.
 *
 * @param {string[]} argv
 * @param {{
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 *   stdin?: NodeJS.ReadableStream,
 *   signal?: AbortSignal | null,
 *   configPath?: string,
 *   fetchFn?: typeof fetch,
 * }} [io]
 * @returns {Promise<number>} Process exit code
 */
export async function runCli(argv, io = {}) {
    const stdout = io.stdout || process.stdout;
    const stderr = io.stderr || process.stderr;
    const stdin = io.stdin || process.stdin;
    const signal = io.signal ?? null;
    const homeDir = io.homeDir || os.homedir();
    const cwd = io.cwd || process.cwd();
    const cliVersion = io.cliVersion || readCliPackageVersion();
    const procEnv = io.env || process.env;
    const outIo = { stdout, stderr, stdin };

    let exitCode = 0;
    let observedServerVersion = null;
    let skipUpdateNotice = false;
    let cachedOutdatedSkills = null;
    const onServerVersion = (version) => {
        if (typeof version === 'string' && version.trim()) {
            observedServerVersion = version.trim();
        }
    };
    const clientIo = { ...io, onServerVersion };

    const parser = yargs(argv)
        .scriptName('luker-cli')
        .version(cliVersion)
        .usage('Usage: $0 <command> [options]')
        .option('url', { type: 'string', describe: 'Luker server base URL (env: LUKER_URL)' })
        .option('token', { type: 'string', describe: 'Personal Access Token lkr_... (env: LUKER_TOKEN)' })
        .option('header', { alias: 'H', type: 'array', describe: 'Extra HTTP header ("Name: Value", repeatable; env: LUKER_HEADERS JSON)' })
        .option('tab', { type: 'string', describe: 'Target browser tabId (env: LUKER_TAB_ID)' })
        .option('session', { type: 'string', describe: 'AI sessionId for /scratch (env: LUKER_SESSION_ID)' })
        .option('json', { type: 'boolean', default: false, describe: 'Format output as JSON' })
        .strictCommands()
        .demandCommand(1, 'Specify a command. Run "luker-cli --help" for usage.')
        .exitProcess(false)
        .fail((msg, err) => {
            if (err) throw err;
            throw new Error(msg || 'Invalid command arguments');
        });

    // ── auth ──
    parser.command('auth', 'Manage Luker server URL, Device Auth login, and Personal Access Tokens', (y) => {
        y.demandCommand(1, 'Specify an auth subcommand (login|status|logout|token).').strictCommands();
        y.command('login [mode]', 'Authenticate via RFC 8628 browser Device Auth, Personal Access Token, or local single-user mode', (sub) => sub
            .positional('mode', {
                choices: ['start', 'finish'],
                describe: 'Optional two-step mode for non-interactive agents (start|finish)',
            })
            .option('save-url', { type: 'string', describe: 'Server URL to save (alias for --url)' })
            .option('save-token', { type: 'string', describe: 'PAT token to save directly (alias for --token)' })
            .option('web', { type: 'boolean', default: false, describe: 'Force browser RFC 8628 Device Authorization flow' })
            .option('no-wait', { type: 'boolean', default: false, describe: 'Start Device Auth and exit immediately with verification URL (same as "auth login start")' })
            .option('wait', { type: 'boolean', default: false, describe: 'When used with "finish", keep polling until approved or aborted' })
            .option('client-id', { type: 'string', default: 'luker-cli', describe: 'RFC 8628 public client_id' })
            .option('client-name', { type: 'string', describe: 'Human-readable client label shown on the approval screen' })
            .option('label', { type: 'string', describe: 'Suggested Personal Access Token label' })
            .option('scope', { type: 'string', default: 'full', describe: 'OAuth scope string (default "full")' })
            .option('expires-in-days', { type: 'number', describe: 'Optional expiration days for the issued token' })
            .option('clear-headers', { type: 'boolean', default: false, describe: 'Clear saved custom HTTP headers instead of merging with existing saved headers' }),
        async (args) => {
            const configPath = io.configPath || getCliConfigPath();
            const existing = readCliConfig(configPath);
            const envHeaders = parseEnvHeaders(process.env.LUKER_HEADERS);
            const cliHeaders = parseHeaderFlags(args.header, '--header');
            const resolveLoginHeaders = (targetUrl, pendingHeaders = null, clearSaved = Boolean(args.clearHeaders)) => {
                const sameOrigin = isSameSavedOrigin(targetUrl, existing.url);
                const savedHeaders = (!clearSaved && sameOrigin && existing.headers !== undefined)
                    ? normalizeHeadersObject(existing.headers, `config "${configPath}" headers`)
                    : {};
                const stagedHeaders = (!args.clearHeaders && pendingHeaders)
                    ? normalizeHeadersObject(pendingHeaders, 'pending auth headers')
                    : {};
                // Never persist process-level LUKER_HEADERS env vars to disk (consistent with LUKER_TOKEN)
                const persistedHeaders = mergeHeaders(savedHeaders, stagedHeaders, cliHeaders);
                const requestHeaders = mergeHeaders(persistedHeaders, envHeaders, cliHeaders);
                return { persistedHeaders, requestHeaders };
            };
            const withSavedHeaders = (cfg, headersMap) => {
                const next = { ...cfg };
                if (Object.keys(headersMap).length > 0) {
                    next.headers = headersMap;
                } else {
                    delete next.headers;
                }
                return next;
            };
            const saveApprovedDeviceToken = ({ targetUrl, outcome, headersMap }) => {
                const nextConfig = withSavedHeaders({
                    ...readCliConfig(configPath),
                    url: targetUrl,
                    token: outcome.access_token,
                }, headersMap);
                writeCliConfig(nextConfig, configPath);
                clearPendingAuth(configPath);
                const headerNames = Object.keys(headersMap);
                return {
                    ok: true,
                    url: targetUrl,
                    configPath,
                    authenticatedWithToken: true,
                    ...(headerNames.length > 0 ? { headerNames } : {}),
                    handle: outcome.handle || null,
                    isAdmin: Boolean(outcome.is_admin),
                    tokenId: outcome.token_id || null,
                    scope: outcome.scope || 'full',
                };
            };

            // Two-step finish mode: claim pending device authorization without exposing secrets on stdout
            if (args.mode === 'finish') {
                const pending = readPendingAuth(configPath);
                if (!pending || !pending.deviceCode || !pending.url) {
                    throw new Error('No pending device authorization found. Run "luker-cli auth login start --url <URL>" first.');
                }
                const targetUrl = normalizeBaseUrl(pending.url);
                const clearSaved = Boolean(args.clearHeaders || pending.clearHeaders);
                const { persistedHeaders: finishPersistedHeaders, requestHeaders: finishRequestHeaders } = resolveLoginHeaders(targetUrl, pending.headers, clearSaved);
                const deviceClient = createLukerClient({ url: targetUrl, headers: finishRequestHeaders, fetchFn: io.fetchFn });
                let intervalSec = Math.max(1, Number(pending.interval) || 2);

                while (true) {
                    const outcome = await deviceClient.pollDeviceAuthOnce({
                        deviceCode: pending.deviceCode,
                        clientId: pending.clientId || 'luker-cli',
                        tokenEndpoint: pending.tokenEndpoint || '',
                        signal,
                    });
                    if (outcome.status === 'approved') {
                        printOut(outIo, saveApprovedDeviceToken({ targetUrl, outcome, headersMap: finishPersistedHeaders }), { json: args.json });
                        return;
                    }
                    if (outcome.status === 'denied' || outcome.status === 'expired') {
                        clearPendingAuth(configPath);
                        exitCode = 1;
                        printOut(outIo, {
                            ok: false,
                            status: outcome.status,
                            error: outcome.error_description || outcome.status,
                        }, { json: args.json });
                        return;
                    }
                    if (outcome.status === 'slow_down') {
                        intervalSec = outcome.interval ? Math.max(1, outcome.interval) : intervalSec + 2;
                    }
                    if (!args.wait) {
                        exitCode = 2;
                        printOut(outIo, {
                            ok: false,
                            status: 'pending',
                            url: targetUrl,
                            userCode: pending.userCode,
                            verificationUri: pending.verificationUri,
                            verificationUriComplete: pending.verificationUriComplete,
                        }, { json: args.json });
                        return;
                    }
                    await sleepWithSignal(intervalSec * 1000, signal);
                }
            }

            let targetUrl = args.saveUrl || args.url || process.env.LUKER_URL || existing.url || 'http://127.0.0.1:8000';
            const explicitToken = args.saveToken || args.token || '';
            const normalizedForReuse = normalizeBaseUrl(targetUrl);
            const reusableToken = (!explicitToken && !args.web && args.mode !== 'start' && !args.noWait
                && Boolean(args.clearHeaders) && isSameSavedOrigin(normalizedForReuse, existing.url) && existing.token)
                ? String(existing.token).trim()
                : '';
            const directToken = explicitToken || reusableToken;

            // Explicit token provided (or reusing same-origin saved token with --clear-headers): validate and save directly
            if (directToken) {
                const normalizedUrl = normalizeBaseUrl(targetUrl);
                const { persistedHeaders, requestHeaders } = resolveLoginHeaders(normalizedUrl);
                const testClient = createLukerClient({
                    url: normalizedUrl,
                    token: directToken,
                    headers: requestHeaders,
                    fetchFn: io.fetchFn,
                    onServerVersion,
                });
                const env = await testClient.getEnv({ signal });
                writeCliConfig(withSavedHeaders({ ...existing, url: normalizedUrl, token: directToken }, persistedHeaders), configPath);
                clearPendingAuth(configPath);
                const headerNames = Object.keys(persistedHeaders);
                printOut(outIo, {
                    ok: true,
                    url: normalizedUrl,
                    configPath,
                    authenticatedWithToken: true,
                    ...(headerNames.length > 0 ? { headerNames } : {}),
                    isAdmin: Boolean(env.isAdmin),
                    pageConnected: Boolean(env.pageConnected),
                }, { json: args.json });
                return;
            }

            const startMode = args.mode === 'start' || Boolean(args.noWait);
            if (!startMode && !args.url && !args.saveUrl && !args.web && stdin.isTTY) {
                const rl = readline.createInterface({ input: stdin, output: stdout });
                try {
                    const urlInput = await rl.question(`Luker URL [${targetUrl}]: `);
                    if (urlInput.trim()) targetUrl = urlInput.trim();
                } finally {
                    rl.close();
                }
            }

            const normalizedUrl = normalizeBaseUrl(targetUrl);
            const { persistedHeaders, requestHeaders } = resolveLoginHeaders(normalizedUrl);

            // Local single-user loopback fast path when not forcing Device Auth
            if (!startMode && !args.web && isLoopbackUrl(normalizedUrl)) {
                const probeClient = createLukerClient({ url: normalizedUrl, token: '', headers: requestHeaders, fetchFn: io.fetchFn, onServerVersion });
                try {
                    const env = await probeClient.getEnv({ signal });
                    const nextConfig = withSavedHeaders({ ...existing, url: normalizedUrl }, persistedHeaders);
                    delete nextConfig.token;
                    writeCliConfig(nextConfig, configPath);
                    clearPendingAuth(configPath);
                    const headerNames = Object.keys(persistedHeaders);
                    printOut(outIo, {
                        ok: true,
                        url: normalizedUrl,
                        configPath,
                        authenticatedWithToken: false,
                        ...(headerNames.length > 0 ? { headerNames } : {}),
                        isAdmin: Boolean(env.isAdmin),
                        pageConnected: Boolean(env.pageConnected),
                    }, { json: args.json });
                    return;
                } catch (err) {
                    const isLukerAuthChallenge = (err?.status === 401 || err?.status === 403)
                        && err?.code !== 'proxy_auth_required';
                    if (!isLukerAuthChallenge) {
                        throw err;
                    }
                    // Local multi-user / BasicAuth server requires login -> continue seamlessly into RFC 8628 Device Auth
                }
            }

            // RFC 8628 Device Authorization Grant flow
            const defaultClientName = args.clientName || `luker-cli (${os.hostname()})`;
            const deviceClient = createLukerClient({ url: normalizedUrl, headers: requestHeaders, fetchFn: io.fetchFn });
            const started = await deviceClient.startDeviceAuth({
                clientId: args.clientId || 'luker-cli',
                clientName: defaultClientName,
                scope: args.scope || 'full',
                label: args.label || defaultClientName,
                expiresInDays: args.expiresInDays ?? null,
                signal,
            });

            writePendingAuth({
                url: normalizedUrl,
                ...(Object.keys(persistedHeaders).length > 0 ? { headers: persistedHeaders } : {}),
                ...(args.clearHeaders ? { clearHeaders: true } : {}),
                clientId: started.client_id,
                deviceCode: started.device_code,
                userCode: started.user_code,
                verificationUri: started.verification_uri,
                verificationUriComplete: started.verification_uri_complete,
                tokenEndpoint: started.token_endpoint,
                interval: started.interval || 2,
                expiresAt: Date.now() + (Number(started.expires_in) || 600) * 1000,
            }, configPath);

            if (startMode) {
                const startSummary = {
                    ok: true,
                    status: 'pending',
                    url: normalizedUrl,
                    userCode: started.user_code,
                    verificationUri: started.verification_uri,
                    verificationUriComplete: started.verification_uri_complete,
                    expiresIn: started.expires_in,
                    interval: started.interval,
                    nextCommand: 'luker-cli auth login finish',
                };
                if (args.json) {
                    printOut(outIo, startSummary, { json: true });
                } else {
                    printOut(outIo, [
                        'Open this link in your browser to authorize luker-cli:',
                        `  ${started.verification_uri_complete}`,
                        `Verification code: ${started.user_code}`,
                        'After approving, run: luker-cli auth login finish',
                    ].join('\n'));
                }
                return;
            }

            // Blocking interactive mode: display link immediately, then poll until resolved or aborted
            stderr.write(
                'Open this link in your browser to authorize luker-cli:\n'
                + `  ${started.verification_uri_complete}\n`
                + `Verification code: ${started.user_code}\n`
                + 'Waiting for approval...\n',
            );

            let intervalSec = Math.max(1, Number(started.interval) || 2);
            while (true) {
                await sleepWithSignal(intervalSec * 1000, signal);
                const outcome = await deviceClient.pollDeviceAuthOnce({
                    deviceCode: started.device_code,
                    clientId: started.client_id,
                    tokenEndpoint: started.token_endpoint,
                    signal,
                });
                if (outcome.status === 'approved') {
                    printOut(outIo, saveApprovedDeviceToken({ targetUrl: normalizedUrl, outcome, headersMap: persistedHeaders }), { json: args.json });
                    return;
                }
                if (outcome.status === 'denied' || outcome.status === 'expired') {
                    clearPendingAuth(configPath);
                    throw new Error(outcome.error_description || `Device authorization ${outcome.status}`);
                }
                if (outcome.status === 'slow_down') {
                    intervalSec = outcome.interval ? Math.max(1, outcome.interval) : intervalSec + 2;
                }
            }
        });

        y.command('status', 'Check current connection and authentication status', {}, async (args) => {
            const { conn, client } = makeClientFromArgs(args, clientIo);
            const env = await client.getEnv({ signal });
            const headerNames = Object.keys(conn.headers);
            printOut(outIo, {
                url: conn.url,
                configPath: conn.configPath,
                hasToken: Boolean(conn.token),
                ...(headerNames.length > 0 ? { headerNames } : {}),
                isAdmin: Boolean(env.isAdmin),
                pageConnected: Boolean(env.pageConnected),
                activeTabContext: env.activeTabContext || null,
            }, { json: args.json });
        });

        y.command('logout', 'Remove saved PAT token and custom headers from CLI config', {}, async (args) => {
            const configPath = io.configPath || getCliConfigPath();
            const existing = readCliConfig(configPath);
            delete existing.token;
            delete existing.headers;
            writeCliConfig(existing, configPath);
            clearPendingAuth(configPath);
            printOut(outIo, { ok: true, configPath }, { json: args.json });
        });

        y.command('token <op> [id]', 'Manage Personal Access Tokens on the server (list|create|revoke)', (sub) => sub
            .positional('op', { choices: ['list', 'create', 'revoke'] })
            .positional('id', { type: 'string', describe: 'Token ID for revoke' })
            .option('label', { type: 'string', describe: 'Label for create' })
            .option('expires-in-days', { type: 'number', describe: 'Optional expiration days for create' }),
        async (args) => {
            const { client } = makeClientFromArgs(args, clientIo);
            if (args.op === 'list') {
                const res = await client.listTokens({ signal });
                if (args.json) {
                    printOut(outIo, res, { json: true });
                } else {
                    const text = formatTokenListText(res?.tokens);
                    if (text) printOut(outIo, text);
                }
            } else if (args.op === 'create') {
                if (!args.label) throw new Error('--label is required to create a token');
                printOut(outIo, await client.createToken({ label: args.label, expiresInDays: args.expiresInDays ?? null }, { signal }), { json: args.json });
            } else if (args.op === 'revoke') {
                if (!args.id) throw new Error('Token ID is required for revoke');
                await client.revokeToken(args.id, { signal });
                printOut(outIo, { ok: true, revoked: args.id }, { json: args.json });
            }
        });
    });

    // ── env ──
    parser.command('env', 'Inspect Luker runtime environment and active browser tab context', {}, async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        const envData = await client.getEnv({ signal });
        const serverVersion = (typeof envData?.serverVersion === 'string' && envData.serverVersion.trim())
            ? envData.serverVersion.trim()
            : observedServerVersion;
        if (serverVersion) {
            observedServerVersion = serverVersion;
        }
        cachedOutdatedSkills = inspectInstalledSkills({ homeDir, cwd }).outdated;
        printOut(outIo, {
            ...envData,
            cliVersion,
            cliUpdateAvailable: isCliOlderThanServer(cliVersion, serverVersion),
            outdatedSkills: cachedOutdatedSkills,
        }, { json: args.json });
    });

    // ── VFS primitives ──
    parser.command('ls [path]', 'List entries in a LukerVfs directory', (y) => y
        .positional('path', { type: 'string', default: '/' })
        .option('recursive', { alias: 'r', type: 'boolean', default: false }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        const res = await client.list(args.path, { recursive: args.recursive, signal });
        if (args.json) {
            printOut(outIo, res, { json: true });
            return;
        }
        const lines = res.entries.map((entry) => {
            const display = args.recursive ? entry.path : entry.name;
            if (entry.kind === 'directory') return `${display}/`;
            if (entry.kind === 'symlink') return `${display} -> ${entry.target || ''}`;
            return display;
        });
        printOut(outIo, lines.join('\n'));
    });

    parser.command('stat <path>', 'Show metadata for a LukerVfs path', (y) => y
        .positional('path', { type: 'string' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        printOut(outIo, await client.stat(args.path, { signal }), { json: args.json });
    });

    parser.command('read <path>', 'Read a file from LukerVfs with line numbers (use --raw or `cat` for unmodified bytes)', (y) => y
        .positional('path', { type: 'string' })
        .option('offset', { type: 'number', describe: '1-based start line' })
        .option('limit', { type: 'number', describe: 'Max lines to return' })
        .option('raw', { type: 'boolean', default: false, describe: 'Write raw unmodified bytes to stdout' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        if (args.raw) {
            const res = await client.readRaw(args.path, { signal });
            if (args.json) {
                printOut(outIo, {
                    path: res.path,
                    mime: res.mime,
                    bytes: res.buffer.byteLength,
                    content: res.buffer.toString('utf8'),
                }, { json: true });
                return;
            }
            stdout.write(res.buffer);
            return;
        }
        const res = await client.read(args.path, { offset: args.offset, limit: args.limit, signal });
        if (args.json) {
            printOut(outIo, res, { json: true });
            return;
        }
        const totalLines = Number(res.totalLines) || 0;
        const startLine = Number(res.offset) || 1;
        const endLine = Math.min(totalLines, startLine + (Number(res.limit) || 0) - 1);
        const isSliced = totalLines > 0 && (startLine > 1 || endLine < totalLines);
        if (isSliced) {
            const header = `[${res.path} | lines ${startLine}-${endLine} of ${totalLines}]`;
            printOut(outIo, res.content ? `${header}\n${res.content}` : header);
            return;
        }
        printOut(outIo, res.content);
    });

    parser.command('cat <path>', 'Stream raw unmodified bytes of a LukerVfs file to stdout (pipe-friendly for jq)', (y) => y
        .positional('path', { type: 'string' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        const res = await client.readRaw(args.path, { signal });
        if (args.json) {
            printOut(outIo, {
                path: res.path,
                mime: res.mime,
                bytes: res.buffer.byteLength,
                content: res.buffer.toString('utf8'),
            }, { json: true });
            return;
        }
        stdout.write(res.buffer);
    });

    parser.command('write <path> [content]', 'Create or overwrite a text file in LukerVfs (reads stdin when content and --file are omitted)', (y) => y
        .positional('path', { type: 'string' })
        .positional('content', { type: 'string' })
        .option('file', { alias: 'f', type: 'string', describe: 'Read content from local file' })
        .option('delete', { type: 'boolean', default: false, describe: 'Delete target path' })
        .option('recursive', { alias: 'r', type: 'boolean', default: false })
        .option('force', { type: 'boolean', default: false }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        if (args.delete) {
            printOut(outIo, await client.write(args.path, '', {
                delete: true,
                recursive: args.recursive,
                force: args.force,
                signal,
            }), { json: args.json });
            return;
        }
        let content;
        if (args.file) {
            content = fs.readFileSync(path.resolve(args.file), 'utf8');
        } else if (args.content !== undefined) {
            content = args.content;
        } else {
            content = await readAllStdin(stdin);
        }
        printOut(outIo, await client.write(args.path, content, { signal }), { json: args.json });
    });

    parser.command('edit <path>', 'Perform exact anchor string replacement on a LukerVfs file', (y) => y
        .positional('path', { type: 'string' })
        .option('old', { type: 'string', describe: 'Exact old_string anchor' })
        .option('new', { type: 'string', describe: 'Replacement new_string' })
        .option('replace-all', { type: 'boolean', default: false })
        .option('edits-file', { type: 'string', describe: 'JSON file containing an array of { old_string, new_string, replace_all? } edits' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        let edits;
        if (args.editsFile) {
            edits = parseJsonArg(fs.readFileSync(path.resolve(args.editsFile), 'utf8'), '--edits-file');
        }
        const res = await client.edit(args.path, {
            old_string: args.old,
            new_string: args.new,
            replace_all: args.replaceAll,
            edits,
            signal,
        });
        if (!res.ok) {
            exitCode = 1;
        }
        printOut(outIo, res, { json: args.json });
    });

    parser.command('rm <path>', 'Remove a file or directory from LukerVfs', (y) => y
        .positional('path', { type: 'string' })
        .option('recursive', { alias: 'r', type: 'boolean', default: false })
        .option('force', { alias: 'f', type: 'boolean', default: false }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        printOut(outIo, await client.rm(args.path, { recursive: args.recursive, force: args.force, signal }), { json: args.json });
    });

    parser.command('mv <src> <dest>', 'Move or atomically rename a LukerVfs resource', (y) => y
        .positional('src', { type: 'string' })
        .positional('dest', { type: 'string' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        printOut(outIo, await client.mv(args.src, args.dest, { signal }), { json: args.json });
    });

    parser.command('mkdir <path>', 'Create a directory in LukerVfs', (y) => y
        .positional('path', { type: 'string' })
        .option('parents', { alias: 'p', type: 'boolean', default: false }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        printOut(outIo, await client.mkdir(args.path, { recursive: args.parents, signal }), { json: args.json });
    });

    parser.command('cp <src> <dest>', 'Copy files or directories between local host (or "-") and LukerVfs ("vfs:/...")', (y) => y
        .positional('src', { type: 'string' })
        .positional('dest', { type: 'string' })
        .option('recursive', { alias: 'r', type: 'boolean', default: false }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        const res = await copyEndpoint(client, {
            src: args.src,
            dest: args.dest,
            recursive: args.recursive,
            signal,
            stdin,
            stdout,
        });
        if (!res.wroteStdout) {
            printOut(outIo, res, { json: args.json });
        }
    });

    parser.command('bash [command]', 'Execute a sandboxed Bash pipeline on the server over LukerVfs, including python3 when env reports bashPython (reads stdin when command is omitted)', (y) => y
        .positional('command', { type: 'string' })
        .option('cwd', { type: 'string', default: '/' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        const command = args.command !== undefined ? args.command : await readAllStdin(stdin);
        const res = await client.bash(command, { cwd: args.cwd, signal });
        exitCode = res.exitCode;
        if (args.json) {
            printOut(outIo, res, { json: true });
            return;
        }
        if (res.stdout) stdout.write(res.stdout.endsWith('\n') ? res.stdout : `${res.stdout}\n`);
        if (res.stderr) stderr.write(res.stderr.endsWith('\n') ? res.stderr : `${res.stderr}\n`);
    });

    // ── page & api ──
    const PAGE_ACTIONS_HELP = [
        'Supported actions:',
        '  app_snapshot           DOM accessibility snapshot (params: { root?, selector?, depth?, cursor?, pageSize? })',
        '  app_capture            Page JPEG screenshot (params: { ref?, selector?, root?, marks? }; use --out <file.jpg>)',
        '  app_interact           Operate UI control (params: { action, ref?, selector?, root?, value?, checked?, direction? })',
        '  app_evaluate           Run JS in active tab (params: { code } or --file script.js)',
        '  prompt_simulate        Dry-run prompt assembly (params: { user_message? })',
        '  regex_test             Test regex scripts (params: { sample_text?, floor_index?, scope?, script_id?, find_regex?, replace_string?, trim_strings?, substitute_regex?, placement? })',
        '  perf_report            Capture frontend perf snapshot or profile (params: { mode?, duration_ms? })',
        '  read_perf_report       Read last frontend perf report',
        '  read_frontend_logs     Read browser console/runtime logs',
        '  read_world_info_trace  Read last World Info activation trace',
        '  read_last_budget       Read last prompt token budget breakdown',
        '  read_plugin_regex      Read active extension regex scripts',
    ].join('\n');

    parser.command('page <action>', 'Invoke a live browser Page Bridge action', (y) => y
        .positional('action', { type: 'string' })
        .option('params', { alias: 'p', type: 'string', describe: 'JSON params object' })
        .option('file', { alias: 'f', type: 'string', describe: 'File containing JS code (for app_evaluate) or JSON params' })
        .option('out', { alias: 'o', type: 'string', describe: 'Write screenshot bytes (for app_capture) or result to local file' })
        .epilogue(PAGE_ACTIONS_HELP),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        let params = {};
        if (args.params) {
            params = parseJsonArg(args.params, '--params');
        }
        if (args.file) {
            const raw = fs.readFileSync(path.resolve(args.file), 'utf8');
            if (args.action === 'app_evaluate') {
                params = { ...params, code: raw };
            } else {
                params = { ...parseJsonArg(raw, '--file'), ...params };
            }
        }
        const res = await client.pageAction(args.action, params, { signal });
        if (res && typeof res === 'object' && res.ok === false) {
            exitCode = 1;
            printOut(outIo, res, { json: args.json });
            return;
        }
        if (args.out && args.action === 'app_capture') {
            const img = await resolveAppCaptureImage(client, res, { signal });
            if (!img || img.buffer.byteLength === 0) {
                throw new Error('app_capture did not return image bytes (expected attachment.path or base64 dataUrl)');
            }
            const outPath = path.resolve(args.out);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, img.buffer);
            const summary = { ...res, savedTo: outPath, bytes: img.buffer.byteLength, mimeType: img.mimeType };
            delete summary.dataUrl;
            printOut(outIo, summary, { json: args.json });
            return;
        }
        if (args.out) {
            const outPath = path.resolve(args.out);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, typeof res === 'string' ? res : `${JSON.stringify(res, null, 2)}\n`, 'utf8');
            printOut(outIo, { ok: true, savedTo: outPath }, { json: args.json });
            return;
        }
        printOut(outIo, res, { json: args.json });
    });

    parser.command('api <method> <path>', 'Call any authenticated Luker HTTP REST endpoint', (y) => y
        .positional('method', { type: 'string' })
        .positional('path', { type: 'string' })
        .option('data', { alias: 'd', type: 'string', describe: 'JSON request body (use --raw-body or non-JSON Content-Type for plain text)' })
        .option('raw-body', { type: 'boolean', default: false, describe: 'Send --data verbatim as raw text instead of parsing JSON' })
        .option('file', { alias: 'f', type: 'string', describe: 'Read request body from local file' })
        .option('form', { alias: 'F', type: 'array', describe: 'Multipart form field (key=val or key=@filepath)' })
        .option('out', { alias: 'o', type: 'string', describe: 'Save raw response bytes to local file' }),
    async (args) => {
        const { conn, client } = makeClientFromArgs(args, clientIo);
        const explicitCt = Object.entries(conn.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';
        const isNonJsonCt = Boolean(explicitCt) && !/\bjson\b/i.test(explicitCt);
        let body;
        if (args.form && args.form.length > 0) {
            body = buildMultipartForm(args.form);
        } else if (args.file) {
            body = fs.readFileSync(path.resolve(args.file));
        } else if (args.data !== undefined) {
            body = (args.rawBody || isNonJsonCt) ? args.data : parseJsonArg(args.data, '--data');
        }
        if (args.out) {
            const rawRes = await client.api(args.method, args.path, { body, signal, rawResponse: true });
            const outPath = path.resolve(args.out);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, rawRes.buffer);
            printOut(outIo, { ok: true, status: rawRes.status, bytes: rawRes.buffer.byteLength, savedTo: outPath }, { json: args.json });
            return;
        }
        const res = await client.api(args.method, args.path, { body, signal });
        printOut(outIo, res, { json: args.json });
    });

    // ── tx & undo ──
    parser.command('tx', 'Inspect recorded TurnLedger change history (list|diff)', (y) => {
        y.demandCommand(1, 'Specify a tx subcommand (list|diff).').strictCommands();
        y.command('list', 'List recorded TurnLedger turns', (sub) => sub
            .option('verbose', { alias: 'v', type: 'boolean', default: false, describe: 'List every changed path under each turn' }),
        async (args) => {
            const { client } = makeClientFromArgs(args, clientIo);
            const res = await client.listTurns({ signal });
            if (args.json) {
                printOut(outIo, res, { json: true });
                return;
            }
            const text = formatTurnListText(res?.turns, { verbose: Boolean(args.verbose) });
            if (text) printOut(outIo, text);
        });
        y.command('diff <turnId>', 'Show unified diff summary for a recorded turn', (sub) => sub
            .positional('turnId', { type: 'string', describe: 'Turn identifier returned by a write operation or tx list' }),
        async (args) => {
            const { client } = makeClientFromArgs(args, clientIo);
            const turnId = String(args.turnId || '').trim();
            const summary = await client.getTurnSummary(turnId, { signal });
            if (args.json) {
                printOut(outIo, summary, { json: true });
                return;
            }
            const blocks = (summary?.changes || []).map((c) => `# ${c.action.toUpperCase()} ${c.path} (${c.resourceId})\n${c.unifiedDiff || ''}`);
            printOut(outIo, blocks.length ? blocks.join('\n\n') : '(no changes)');
        });
    });

    parser.command('undo <turnId>', 'Revert a recorded TurnLedger turn via 3-way merge', (y) => y
        .positional('turnId', { type: 'string', describe: 'Turn identifier returned by a write operation or tx list' })
        .option('resource', { type: 'array', describe: 'Optional resourceId(s) to revert selectively' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        const turnId = String(args.turnId || '').trim();
        const resourceIds = Array.isArray(args.resource) ? args.resource.map(String) : undefined;
        const res = await client.revertTurn(turnId, { resourceIds, signal });
        if (!res.ok) exitCode = 1;
        printOut(outIo, res, { json: args.json });
    });

    // ── Deterministic thin helpers ──
    parser.command('skill', 'List, read, or search Luker & extension skills', (y) => {
        y.demandCommand(1, 'Specify a skill subcommand (list|read|search|export-harness|install).').strictCommands();
        y.command('list', 'List available skills across all scopes and enabled extensions', (sub) => sub
            .option('scope', { type: 'string', default: 'all' }),
        async (args) => {
            const { client } = makeClientFromArgs(args, clientIo);
            const skills = await client.listSkills({ scope: args.scope, signal });
            if (args.json) {
                printOut(outIo, { skills }, { json: true });
                return;
            }
            const lines = skills.map((s) => `${s.name}\t[${s.scope}${s.extension ? `:${s.extension}` : ''}]\t${s.path}\t${s.description || ''}`);
            printOut(outIo, lines.join('\n'));
        });

        y.command('read <name> [ref]', 'Read a skill SKILL.md or one of its reference files by name', {}, async (args) => {
            const { client } = makeClientFromArgs(args, clientIo);
            const res = await client.readSkill(args.name, args.ref || '', { signal });
            if (args.json) {
                printOut(outIo, res, { json: true });
                return;
            }
            printOut(outIo, res.content);
        });

        y.command('search <query>', 'Search text across all skill documents', {}, async (args) => {
            const { client } = makeClientFromArgs(args, clientIo);
            const hits = await client.searchSkills(args.query, { signal });
            if (args.json) {
                printOut(outIo, { hits }, { json: true });
                return;
            }
            const lines = hits.map((h) => `${h.path}:${h.line}: ${h.text}`);
            printOut(outIo, lines.join('\n'));
        });

        y.command('export-harness', 'Print the built-in luker-cli harness SKILL.md', {}, async (args) => {
            const skillPath = resolveHarnessSkillPath();
            const content = fs.readFileSync(skillPath, 'utf8');
            if (args.json) {
                printOut(outIo, { path: skillPath, content }, { json: true });
                return;
            }
            printOut(outIo, content);
        });

        y.command('install', 'Install the built-in luker-cli SKILL.md into local AI agent harness directories', (sub) => sub
            .option('target', {
                choices: ['agents', 'claude', 'codex', 'opencode', 'project', 'all'],
                default: 'agents',
                describe: 'Target harness directory (default "agents" -> ~/.agents/skills/luker-cli/SKILL.md)',
            })
            .option('dir', { type: 'string', describe: 'Install into a custom directory instead of --target' }),
        async (args) => {
            const sourcePath = resolveHarnessSkillPath();
            const content = fs.readFileSync(sourcePath, 'utf8');
            const targets = resolveSkillInstallTargets({
                target: args.target,
                customDir: args.dir || '',
                homeDir,
                cwd,
            });
            const installed = [];
            for (const dest of targets) {
                fs.mkdirSync(path.dirname(dest.path), { recursive: true });
                fs.writeFileSync(dest.path, content, 'utf8');
                installed.push(dest);
            }
            skipUpdateNotice = true;
            if (args.json) {
                printOut(outIo, { ok: true, source: sourcePath, installed }, { json: true });
                return;
            }
            const lines = installed.map((item) => `Installed luker-cli skill (${item.target}): ${item.path}`);
            printOut(outIo, lines.join('\n'));
        });
    });

    parser.command('logs [source]', 'Read runtime logs (frontend or admin-only server)', (y) => y
        .positional('source', { choices: ['server', 'frontend'], default: 'frontend' })
        .option('tail', { alias: 'n', type: 'number', describe: 'Show only the last N lines' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        const vfsPath = args.source === 'server' ? '/runtime/logs/server.log' : '/runtime/logs/frontend.log';
        const raw = await client.readRaw(vfsPath, { signal });
        let text = raw.buffer.toString('utf8');
        if (Number.isInteger(args.tail) && args.tail >= 0) {
            if (args.tail === 0) {
                text = '';
            } else {
                const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
                const lines = normalized ? normalized.split('\n') : [];
                text = lines.slice(-args.tail).join('\n');
            }
        }
        printOut(outIo, args.json ? { path: vfsPath, content: text } : text, { json: args.json });
    });

    parser.command('inspect [subcmd] [requestId]', 'Inspect captured LLM requests (list|show|messages|tools|reply)', (y) => y
        .positional('subcmd', { choices: ['list', 'show', 'messages', 'tools', 'reply'], default: 'list' })
        .positional('requestId', { type: 'string', default: 'latest' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        if (args.subcmd === 'list') {
            const raw = await client.readRaw('/runtime/requests/index.jsonl', { signal });
            const text = raw.buffer.toString('utf8').trim();
            if (args.json) {
                const items = text ? text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
                printOut(outIo, { requests: items }, { json: true });
                return;
            }
            printOut(outIo, text);
            return;
        }
        const fileMap = { show: 'meta.json', messages: 'messages.json', tools: 'tools.json', reply: 'reply.md' };
        const target = `/runtime/requests/${args.requestId}/${fileMap[args.subcmd]}`;
        const raw = await client.readRaw(target, { signal });
        const text = raw.buffer.toString('utf8');
        if (args.json) {
            if (fileMap[args.subcmd].endsWith('.json')) {
                printOut(outIo, JSON.parse(text), { json: true });
            } else {
                printOut(outIo, { path: target, content: text }, { json: true });
            }
            return;
        }
        printOut(outIo, text);
    });

    parser.command('perf [target]', 'Inspect frontend or admin-only backend performance (frontend|backend|heap)', (y) => y
        .positional('target', { choices: ['frontend', 'backend', 'heap'], default: 'frontend' })
        .option('profile', { type: 'number', describe: 'Run frontend Self-Profiler for duration_ms instead of snapshot' })
        .option('out', { alias: 'o', type: 'string', describe: 'Output file path for target="heap"' }),
    async (args) => {
        const { client } = makeClientFromArgs(args, clientIo);
        if (args.target === 'frontend') {
            const params = args.profile ? { mode: 'profile', duration_ms: args.profile } : { mode: 'snapshot' };
            const res = await client.pageAction('perf_report', params, { signal });
            if (res && typeof res === 'object' && res.ok === false) {
                exitCode = 1;
            }
            printOut(outIo, res, { json: args.json });
            return;
        }
        if (args.target === 'backend') {
            const raw = await client.readRaw('/runtime/perf/server.json', { signal });
            printOut(outIo, JSON.parse(raw.buffer.toString('utf8')), { json: true });
            return;
        }
        if (args.target === 'heap') {
            const captured = await client.api('POST', '/api/debug/capture/node-heap', { signal });
            const artifactName = captured?.name;
            if (!artifactName) {
                throw new Error('Backend heap capture did not return an artifact name');
            }
            let outPath;
            if (args.out) {
                outPath = path.resolve(args.out);
            } else {
                const rawName = String(artifactName).trim();
                const safeName = path.basename(rawName);
                if (!safeName || safeName === '.' || safeName === '..' || safeName !== rawName || rawName.includes('\\') || rawName.includes('\0')) {
                    throw new Error(`Refusing unsafe heap artifact filename from server: "${artifactName}"`);
                }
                outPath = path.resolve(safeName);
            }
            const raw = await client.api('GET', `/api/debug/capture/artifact/${encodeURIComponent(artifactName)}`, {
                signal,
                rawResponse: true,
            });
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, raw.buffer);
            printOut(outIo, { ok: true, name: artifactName, bytes: raw.buffer.byteLength, savedTo: outPath }, { json: args.json });
        }
    });

    // ── mcp ──
    parser.command('mcp [subcmd]', 'Run Luker stdio MCP server or print client config (print-config)', (y) => y
        .positional('subcmd', { choices: ['serve', 'print-config'], default: 'serve' })
        .option('include-env', { type: 'boolean', default: false, describe: 'Include LUKER_URL, LUKER_TOKEN, and LUKER_HEADERS env placeholders in printed config' })
        .option('npx', { type: 'boolean', default: false, describe: 'Generate a zero-install npx @funnycups/luker-cli config snippet' }),
    async (args) => {
        const { conn } = makeClientFromArgs(args, { ...clientIo, defaultSessionId: 'luker-mcp', source: 'mcp' });
        skipUpdateNotice = true;
        if (args.subcmd === 'print-config') {
            printOut(outIo, buildMcpConfigSnippet({
                url: conn.url,
                includeEnv: args.includeEnv,
                useNpx: args.npx,
                headerNames: Object.keys(conn.headers),
            }), { json: true });
            return;
        }
        await runLukerMcpStdio({
            url: conn.url,
            token: conn.token,
            headers: conn.headers,
            sessionId: conn.sessionId,
            source: 'mcp',
            tabId: conn.tabId,
            fetchFn: io.fetchFn,
            cliVersion,
            homeDir,
            cwd,
            env: procEnv,
            stderr,
        });
    });

    try {
        await parser.parseAsync();
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        stderr.write(`Error: ${message}\n`);
        exitCode = 1;
    }

    if (!skipUpdateNotice && !isUpdateNoticeDisabled(procEnv)) {
        const outdatedSkills = cachedOutdatedSkills ?? inspectInstalledSkills({ homeDir, cwd }).outdated;
        const notices = formatUpdateNotices({
            cliVersion,
            serverVersion: observedServerVersion,
            outdatedSkills,
            onError: exitCode !== 0,
        });
        for (const line of notices) {
            stderr.write(`${line}\n`);
        }
    }

    return exitCode;
}

function isDirectCliEntrypoint() {
    if (!process.argv[1]) return false;
    try {
        return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
}

if (isDirectCliEntrypoint()) {
    process.stdout.on('error', (err) => {
        if (err?.code === 'EPIPE') {
            process.exit(0);
        }
        throw err;
    });
    const ac = new AbortController();
    const onSignal = () => ac.abort();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const code = await runCli(hideBin(process.argv), { signal: ac.signal });
    if (code !== 0) {
        process.exit(code);
    }
}
