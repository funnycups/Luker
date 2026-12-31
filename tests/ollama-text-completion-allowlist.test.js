import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';

/** @type {{ url: string, args: any }[]} */
const upstreamCalls = [];

const fetchMock = jest.fn(async (url, args) => {
    upstreamCalls.push({ url: String(url), args });
    return new Response(JSON.stringify({ response: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
});

jest.unstable_mockModule('../src/net/fetch.js', () => ({ default: fetchMock }));

jest.unstable_mockModule('../src/additional-headers.js', () => ({
    setAdditionalHeaders: jest.fn(),
    addClientNameHeaders: jest.fn(),
    getOverrideHeaders: jest.fn(() => ({})),
}));

// Real modules under test: the router, the OLLAMA_KEYS allowlist and the payload construction.
const { router } = await import('../src/endpoints/backends/text-completions.js');
const { TEXTGEN_TYPES, OLLAMA_KEYS } = await import('../src/constants.js');
const { getTaskByRequestId } = await import('../src/ws-delivery/task-store.js');

/** @type {import('node:http').Server} */
let server;
let baseUrl = '';
let tmpDir = '';
let jobSeq = 0;

/** Sends a /generate request through the real router and awaits dispatch completion. */
async function generate(body) {
    upstreamCalls.length = 0;
    const jobId = `ollama-allowlist-${++jobSeq}`;
    const response = await fetch(`${baseUrl}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            ...body,
            luker_generation: { job_id: jobId },
        }),
    });
    await response.text();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
        const job = getTaskByRequestId(jobId, 'test-user');
        if (job && job.status !== 'running') break;
        await new Promise(r => setTimeout(r, 10));
    }
    expect(upstreamCalls).toHaveLength(1);
    return upstreamCalls[0];
}

beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ollama-allowlist-'));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'test-user' }, directories: { root: tmpDir } };
        next();
    });
    app.use(router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
    jest.spyOn(console, 'debug').mockImplementation(() => { });
    jest.spyOn(console, 'error').mockImplementation(() => { });
});

describe('Ollama server-side payload allowlist', () => {
    test('does not forward typical_p upstream when a client posts it directly', async () => {
        // A direct API caller or an extension mutating the body still supplies the key.
        const { args } = await generate({
            api_type: TEXTGEN_TYPES.OLLAMA,
            api_server: 'http://127.0.0.1:11434',
            model: 'test-model',
            prompt: 'hello',
            stream: false,
            typical_p: 0.9,
        });

        expect(args.body).not.toContain('typical_p');
        expect(JSON.parse(args.body).options).not.toHaveProperty('typical_p');
    });

    test('still forwards every other allowed Ollama sampling option', async () => {
        const { args } = await generate({
            api_type: TEXTGEN_TYPES.OLLAMA,
            api_server: 'http://127.0.0.1:11434',
            model: 'test-model',
            prompt: 'hello',
            stream: false,
            top_p: 0.9,
            top_k: 40,
            min_p: 0.05,
            tfs_z: 1,
            temperature: 0.7,
            seed: 42,
            num_ctx: 8192,
        });

        const { options } = JSON.parse(args.body);
        expect(options).toEqual({
            top_p: 0.9,
            top_k: 40,
            min_p: 0.05,
            tfs_z: 1,
            temperature: 0.7,
            seed: 42,
            num_ctx: 8192,
        });
    });

    test('keeps the allowlist limited to the removal of typical_p', async () => {
        expect(OLLAMA_KEYS).not.toContain('typical_p');
        // `typical` was never allowlisted, matching the reviewer note.
        expect(OLLAMA_KEYS).not.toContain('typical');
    });

    test('leaves non-Ollama backends forwarding typical_p untouched', async () => {
        // Dreamgen re-serializes the body without filtering, so it still receives typical_p.
        const { args } = await generate({
            api_type: TEXTGEN_TYPES.DREAMGEN,
            api_server: 'http://127.0.0.1:8000',
            model: 'test-model',
            prompt: 'hello',
            stream: false,
            typical_p: 0.9,
        });

        expect(JSON.parse(args.body).typical_p).toBe(0.9);
    });
});
