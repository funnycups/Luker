// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import os from 'node:os';
import process from 'node:process';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { createLukerClient, resolveAppCaptureImage } from './client.js';
import {
    formatUpdateNotices,
    inspectInstalledSkills,
    isCliOlderThanServer,
    isUpdateNoticeDisabled,
    readCliPackageVersion,
} from './updates.js';

export const MCP_TOOL_DEFINITIONS = Object.freeze([
    {
        name: 'luker_vfs_read',
        description: 'Read a text file with 1-based line numbers, list a directory, or stat a path in LukerVfs (e.g. "/env.json", "/skills/index.json", "/character/catalog.json").',
        inputSchema: {
            type: 'object',
            properties: {
                op: {
                    type: 'string',
                    enum: ['read', 'list', 'stat'],
                    description: 'Operation mode (defaults to "read").',
                },
                path: { type: 'string', description: 'Absolute VFS path.' },
                offset: { type: 'integer', description: '1-based start line for op="read".' },
                limit: { type: 'integer', description: 'Line count for op="read".' },
                recursive: { type: 'boolean', description: 'Recursive directory walk for op="list".' },
                tab_id: { type: 'string', description: 'Optional target browser tabId.' },
            },
            required: ['path'],
            additionalProperties: false,
        },
    },
    {
        name: 'luker_vfs_edit',
        description: 'Perform exact anchor string replacement (single or ordered batch) on a writable LukerVfs or /scratch file. Persistent edits are recorded automatically as an undoable turn and return turnId. Returns compact diff hunk or structured anchor-miss diagnosis.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Absolute VFS path to edit.' },
                old_string: { type: 'string', description: 'Exact text to match (single edit).' },
                new_string: { type: 'string', description: 'Replacement text (single edit).' },
                replace_all: { type: 'boolean', description: 'Replace every occurrence.' },
                edits: {
                    type: 'array',
                    description: 'Ordered batch of { old_string, new_string, replace_all? } edits.',
                    items: {
                        type: 'object',
                        properties: {
                            old_string: { type: 'string' },
                            new_string: { type: 'string' },
                            replace_all: { type: 'boolean' },
                        },
                        required: ['old_string', 'new_string'],
                        additionalProperties: false,
                    },
                },
                tab_id: { type: 'string', description: 'Optional target browser tabId.' },
            },
            required: ['path'],
            additionalProperties: false,
        },
    },
    {
        name: 'luker_vfs_write',
        description: 'Write (UTF-8 text or base64 binary), delete, move/rename, or create directories in LukerVfs or /scratch. Persistent mutations are recorded automatically as an undoable turn and return turnId.',
        inputSchema: {
            type: 'object',
            properties: {
                op: {
                    type: 'string',
                    enum: ['write', 'write_base64', 'delete', 'mv', 'mkdir'],
                    description: 'Mutation mode (defaults to "write").',
                },
                path: { type: 'string', description: 'Absolute VFS path (or source path for op="mv").' },
                dest: { type: 'string', description: 'Destination absolute VFS path for op="mv".' },
                content: { type: 'string', description: 'UTF-8 content for op="write", or base64 payload for op="write_base64".' },
                recursive: { type: 'boolean', description: 'Recursive flag for op="delete" or op="mkdir".' },
                force: { type: 'boolean', description: 'Ignore missing path for op="delete".' },
                tab_id: { type: 'string', description: 'Optional target browser tabId.' },
            },
            required: ['path'],
            additionalProperties: false,
        },
    },
    {
        name: 'luker_vfs_bash',
        description: 'Execute a sandboxed Bash pipeline (rg, grep, jq, python3 when bashPython is true in /env.json, sed, awk, ls, find, wc, diff, cp, mv, rm) on the server directly over LukerVfs and /scratch. Persistent mutations performed within one bash call are recorded together as a single undoable turn and return turnId.',
        inputSchema: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'Bash command or pipeline.' },
                cwd: { type: 'string', description: 'Working directory inside LukerVfs (default "/").' },
                tab_id: { type: 'string', description: 'Optional target browser tabId.' },
            },
            required: ['command'],
            additionalProperties: false,
        },
    },
    {
        name: 'luker_page_action',
        description: 'Invoke a live browser Page Bridge action on the connected Luker tab (prompt_simulate, regex_test, perf_report, app_snapshot, app_interact, app_capture, app_evaluate, read_perf_report, read_frontend_logs, read_world_info_trace, read_last_budget, read_plugin_regex).',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', description: 'Page Bridge action name.' },
                params: { type: 'object', description: 'Action parameters object.' },
                tab_id: { type: 'string', description: 'Optional explicit browser tabId.' },
            },
            required: ['action'],
            additionalProperties: false,
        },
    },
    {
        name: 'luker_api',
        description: 'Call any authenticated Luker HTTP REST endpoint (/api/*) with the exact permissions of the configured account (e.g. chat branch/split/merge, tokenizers, Data Maid, Trash restore, backups, generation abort, admin heap capture).',
        inputSchema: {
            type: 'object',
            properties: {
                method: {
                    type: 'string',
                    enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
                    description: 'HTTP method.',
                },
                path: { type: 'string', description: 'Server path starting with "/" (e.g. "/api/stats/get").' },
                body: { description: 'Optional JSON request body.' },
                headers: {
                    type: 'object',
                    additionalProperties: { type: 'string' },
                    description: 'Optional extra HTTP headers.',
                },
            },
            required: ['method', 'path'],
            additionalProperties: false,
        },
    },
    {
        name: 'luker_turn',
        description: 'Inspect recorded Luker change history, read unified diffs, or revert a recorded turn via non-destructive 3-way undo using a turn_id returned by a write operation or op="list".',
        inputSchema: {
            type: 'object',
            properties: {
                op: {
                    type: 'string',
                    enum: ['list', 'summary', 'revert'],
                    description: 'Turn inspection or undo operation.',
                },
                turn_id: { type: 'string', description: 'Recorded turn identifier (required for summary and revert).' },
                resource_ids: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional subset of resourceIds to revert.',
                },
                tab_id: { type: 'string', description: 'Optional target browser tabId.' },
            },
            required: ['op'],
            additionalProperties: false,
        },
    },
]);

function textResult(data) {
    const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    return { content: [{ type: 'text', text }] };
}

function errorResult(err) {
    const message = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * Create an MCP `Server` instance backed by a shared `createLukerClient` SDK.
 *
 * @param {{
 *   client: ReturnType<typeof createLukerClient>,
 *   version?: string,
 *   homeDir?: string,
 *   cwd?: string,
 * }} options
 */
export function createLukerMcpServer({
    client,
    version = readCliPackageVersion(),
    homeDir = os.homedir(),
    cwd = process.cwd(),
}) {
    if (!client || typeof client.read !== 'function') {
        throw new TypeError('createLukerMcpServer: valid Luker client is required');
    }

    const server = new Server(
        { name: 'luker-cli', version },
        { capabilities: { tools: {}, resources: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [...MCP_TOOL_DEFINITIONS],
    }));

    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [
            {
                uri: 'luker://env',
                name: 'Luker Runtime Environment',
                description: 'Active tab pointers, enabled/disabled extensions, admin flag, and page bridge status (/env.json).',
                mimeType: 'application/json',
            },
            {
                uri: 'luker://skills/index',
                name: 'Luker Skills Index',
                description: 'Compact index of all user, workbench, and enabled extension skills (/skills/index.json).',
                mimeType: 'application/json',
            },
        ],
    }));

    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
        resourceTemplates: [
            {
                uriTemplate: 'luker://skills/{path}',
                name: 'Luker Skill Document',
                description: 'Read any skill file under /skills/ (e.g. luker://skills/workbench/luker-vfs-and-schemas/SKILL.md).',
                mimeType: 'text/markdown',
            },
        ],
    }));

    server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
        const uri = String(request.params?.uri || '');
        const signal = extra?.signal ?? null;

        if (uri === 'luker://env') {
            const raw = await client.readRaw('/env.json', { signal });
            const envData = JSON.parse(raw.buffer.toString('utf8'));
            const serverVersion = typeof envData?.serverVersion === 'string'
                ? envData.serverVersion
                : (typeof client.getObservedServerVersion === 'function' ? client.getObservedServerVersion() : null);
            const { outdated: outdatedSkills } = inspectInstalledSkills({ homeDir, cwd });
            const enriched = {
                ...envData,
                cliVersion: version,
                cliUpdateAvailable: isCliOlderThanServer(version, serverVersion),
                outdatedSkills,
            };
            return {
                contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(enriched, null, 2) }],
            };
        }

        if (uri === 'luker://skills/index') {
            const raw = await client.readRaw('/skills/index.json', { signal });
            return {
                contents: [{ uri, mimeType: 'application/json', text: raw.buffer.toString('utf8') }],
            };
        }

        if (uri.startsWith('luker://skills/')) {
            const rel = decodeURIComponent(uri.slice('luker://skills/'.length)).replace(/^\/+/, '');
            if (!rel) {
                throw new Error(`Invalid skill resource URI: ${uri}`);
            }
            const raw = await client.readRaw(`/skills/${rel}`, { signal });
            return {
                contents: [{ uri, mimeType: raw.mime || 'text/markdown', text: raw.buffer.toString('utf8') }],
            };
        }

        throw new Error(`Unknown Luker MCP resource URI: ${uri}`);
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        const name = String(request.params?.name || '');
        const args = (request.params?.arguments && typeof request.params.arguments === 'object')
            ? request.params.arguments
            : {};
        const signal = extra?.signal ?? null;
        const scopeOpts = {
            ...(args.tab_id !== undefined ? { tabId: args.tab_id } : {}),
            signal,
        };

        try {
            switch (name) {
                case 'luker_vfs_read': {
                    const op = args.op || 'read';
                    if (op === 'list') {
                        return textResult(await client.list(args.path, { recursive: Boolean(args.recursive), ...scopeOpts }));
                    }
                    if (op === 'stat') {
                        return textResult(await client.stat(args.path, scopeOpts));
                    }
                    const res = await client.read(args.path, {
                        offset: args.offset,
                        limit: args.limit,
                        ...scopeOpts,
                    });
                    if (res.binary) {
                        return textResult(res);
                    }
                    const header = `[${res.path} | lines ${res.offset}-${Math.min(res.totalLines, res.offset + res.limit - 1)} of ${res.totalLines}]`;
                    return textResult(res.content ? `${header}\n${res.content}` : header);
                }

                case 'luker_vfs_edit': {
                    const res = await client.edit(args.path, {
                        old_string: args.old_string,
                        new_string: args.new_string,
                        replace_all: args.replace_all,
                        edits: args.edits,
                        ...scopeOpts,
                    });
                    return textResult(res);
                }

                case 'luker_vfs_write': {
                    const op = args.op || 'write';
                    if (op === 'write_base64') {
                        if (typeof args.content !== 'string') {
                            throw new Error('luker_vfs_write: "content" (base64 string) is required for op="write_base64"');
                        }
                        const buf = Buffer.from(args.content, 'base64');
                        return textResult(await client.writeRaw(args.path, buf, scopeOpts));
                    }
                    if (op === 'delete') {
                        return textResult(await client.rm(args.path, {
                            recursive: Boolean(args.recursive),
                            force: Boolean(args.force),
                            ...scopeOpts,
                        }));
                    }
                    if (op === 'mv') {
                        if (typeof args.dest !== 'string' || !args.dest.trim()) {
                            throw new Error('luker_vfs_write: "dest" is required for op="mv"');
                        }
                        return textResult(await client.mv(args.path, args.dest, scopeOpts));
                    }
                    if (op === 'mkdir') {
                        return textResult(await client.mkdir(args.path, { recursive: Boolean(args.recursive), ...scopeOpts }));
                    }
                    if (typeof args.content !== 'string') {
                        throw new Error('luker_vfs_write: "content" string is required for op="write"');
                    }
                    return textResult(await client.write(args.path, args.content, scopeOpts));
                }

                case 'luker_vfs_bash': {
                    const res = await client.bash(String(args.command ?? ''), {
                        cwd: args.cwd || '/',
                        ...scopeOpts,
                    });
                    return textResult(res);
                }

                case 'luker_page_action': {
                    const res = await client.pageAction(String(args.action || ''), args.params || {}, scopeOpts);
                    if (args.action === 'app_capture' && res?.ok) {
                        const img = await resolveAppCaptureImage(client, res, { signal });
                        if (img && img.buffer.byteLength > 0) {
                            const meta = { ...res, bytes: img.buffer.byteLength, mimeType: img.mimeType };
                            delete meta.dataUrl;
                            return {
                                content: [
                                    { type: 'image', data: img.buffer.toString('base64'), mimeType: img.mimeType },
                                    { type: 'text', text: JSON.stringify(meta, null, 2) },
                                ],
                            };
                        }
                    }
                    return textResult(res);
                }

                case 'luker_api': {
                    const res = await client.api(String(args.method || 'GET'), String(args.path || '/'), {
                        body: args.body,
                        headers: args.headers || {},
                        signal,
                    });
                    return textResult(res);
                }

                case 'luker_turn': {
                    const op = String(args.op || '');
                    const turnId = typeof args.turn_id === 'string' ? args.turn_id.trim() : '';
                    if (op === 'list') {
                        return textResult(await client.listTurns({ signal }));
                    }
                    if (op === 'summary') {
                        if (!turnId) {
                            return errorResult(new Error('luker_turn: turn_id is required for op="summary"'));
                        }
                        return textResult(await client.getTurnSummary(turnId, { signal }));
                    }
                    if (op === 'revert') {
                        if (!turnId) {
                            return errorResult(new Error('luker_turn: turn_id is required for op="revert"'));
                        }
                        return textResult(await client.revertTurn(turnId, {
                            resourceIds: args.resource_ids,
                            ...scopeOpts,
                        }));
                    }
                    return errorResult(new Error(`Unsupported luker_turn op: "${op}"`));
                }

                default:
                    return errorResult(new Error(`Unknown Luker MCP tool: "${name}"`));
            }
        } catch (err) {
            return errorResult(err);
        }
    });

    return server;
}

/**
 * Build a ready-to-paste `mcpServers` JSON config snippet for MCP clients.
 *
 * @param {{ url?: string, includeEnv?: boolean, useNpx?: boolean, headerNames?: string[] }} [options]
 */
export function buildMcpConfigSnippet({ url = '', includeEnv = false, useNpx = false, headerNames = [] } = {}) {
    const entry = useNpx
        ? {
            command: 'npx',
            args: ['-y', '@funnycups/luker-cli', 'mcp'],
        }
        : {
            command: 'luker-cli',
            args: ['mcp'],
        };
    if (includeEnv) {
        entry.env = {
            LUKER_URL: url || 'http://127.0.0.1:8000',
            LUKER_TOKEN: '<your-lkr-token>',
        };
        const cleanNames = Array.isArray(headerNames)
            ? headerNames.map((n) => String(n || '').trim()).filter(Boolean)
            : [];
        if (cleanNames.length > 0) {
            entry.env.LUKER_HEADERS = JSON.stringify(
                Object.fromEntries(cleanNames.map((name) => [name, `<${name}>`])),
            );
        }
    }
    return {
        mcpServers: {
            luker: entry,
        },
    };
}

/**
 * Launch the stdio MCP server connected to a Luker server.
 *
 * @param {Parameters<typeof createLukerClient>[0] & {
 *   cliVersion?: string,
 *   homeDir?: string,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   stderr?: NodeJS.WritableStream,
 * }} clientOptions
 */
export async function runLukerMcpStdio(clientOptions) {
    const {
        cliVersion = readCliPackageVersion(),
        homeDir = os.homedir(),
        cwd = process.cwd(),
        env = process.env,
        stderr = process.stderr,
        onServerVersion: userOnServerVersion = null,
        ...restClientOptions
    } = clientOptions || {};

    const noticesEnabled = !isUpdateNoticeDisabled(env);
    let cliNoticeEmitted = false;
    const client = createLukerClient({
        sessionId: 'luker-mcp',
        source: 'mcp',
        ...restClientOptions,
        onServerVersion: (serverVersion) => {
            if (typeof userOnServerVersion === 'function') {
                userOnServerVersion(serverVersion);
            }
            if (noticesEnabled && !cliNoticeEmitted && isCliOlderThanServer(cliVersion, serverVersion)) {
                cliNoticeEmitted = true;
                for (const line of formatUpdateNotices({ cliVersion, serverVersion })) {
                    stderr.write(`${line}\n`);
                }
            }
        },
    });

    if (noticesEnabled) {
        const { outdated } = inspectInstalledSkills({ homeDir, cwd });
        for (const line of formatUpdateNotices({ outdatedSkills: outdated })) {
            stderr.write(`${line}\n`);
        }
    }

    const server = createLukerMcpServer({ client, version: cliVersion, homeDir, cwd });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    return server;
}
