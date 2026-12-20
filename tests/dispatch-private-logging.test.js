// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { dispatchLog, withDispatchLogging } from '../src/luker-dispatch/logging.js';
import { runLukerDispatch } from '../src/luker-dispatch/runner.js';
import {
    closeTransientSession,
    createTransientSession,
    TRANSIENT_SESSION_HEADER,
} from '../src/transient-sessions.js';
import { getTaskFromRequest, TERMINAL_DELIVERY_STATUSES } from '../src/ws-delivery/task-store.js';

function makeMockRequest({ userHandle = 'alice', directories, headers = {}, body = {} }) {
    const normalizedHeaders = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return {
        user: {
            profile: { handle: userHandle },
            directories,
        },
        headers: normalizedHeaders,
        get(name) {
            return normalizedHeaders[String(name).toLowerCase()];
        },
        body,
    };
}

function makeMockResponse() {
    const headers = {};
    const res = {
        statusCode: 200,
        headers,
        jsonPayload: null,
        status(code) {
            res.statusCode = code;
            return res;
        },
        setHeader(name, value) {
            headers[String(name).toLowerCase()] = value;
            return res;
        },
        json(payload) {
            res.jsonPayload = payload;
            return res;
        },
    };
    return res;
}

async function waitForRequestTaskTerminal(req) {
    const task = getTaskFromRequest(req);
    expect(task).toBeDefined();
    for (let i = 0; i < 100; i++) {
        if (TERMINAL_DELIVERY_STATUSES.has(task.status)) {
            return task;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for task ${task.taskId} to reach terminal status (current: ${task.status})`);
}

describe('private dispatch logging boundaries', () => {
    let tempDir;
    let directories;
    let logSpy;
    let infoSpy;
    let warnSpy;
    let errorSpy;
    let debugSpy;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-dispatch-log-'));
        directories = {
            root: tempDir,
            userImages: path.join(tempDir, 'images'),
        };
        fs.mkdirSync(directories.userImages, { recursive: true });

        logSpy = jest.spyOn(globalThis.console, 'log').mockImplementation(() => {});
        infoSpy = jest.spyOn(globalThis.console, 'info').mockImplementation(() => {});
        warnSpy = jest.spyOn(globalThis.console, 'warn').mockImplementation(() => {});
        errorSpy = jest.spyOn(globalThis.console, 'error').mockImplementation(() => {});
        debugSpy = jest.spyOn(globalThis.console, 'debug').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('withDispatchLogging suppresses all dispatchLog methods across async continuations when private and redacts Error secrets when public', async () => {
        await withDispatchLogging(true, async () => {
            dispatchLog.log('private-log');
            await Promise.resolve();
            dispatchLog.info('private-info');
            await new Promise((resolve) => setImmediate(resolve));
            dispatchLog.warn('private-warn');
            dispatchLog.error('private-error', new Error('Authorization: Bearer sk-secret-private-987654321'));
            dispatchLog.debug('private-debug');
        });

        expect(logSpy).not.toHaveBeenCalled();
        expect(infoSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(debugSpy).not.toHaveBeenCalled();

        await withDispatchLogging(false, async () => {
            await Promise.resolve();
            dispatchLog.error('public-error', new Error('Authorization: Bearer sk-secret-public-987654321'));
        });

        expect(errorSpy).toHaveBeenCalledTimes(1);
        const loggedText = errorSpy.mock.calls[0].map(arg => (arg instanceof Error ? arg.message : String(arg))).join(' ');
        expect(loggedText).toContain('public-error');
        expect(loggedText).not.toContain('sk-secret-public-987654321');
    });

    test('runLukerDispatch silences provider logs, pipeline error logs, and session-close aborts for transient sessions while logging redacted errors for regular requests', async () => {
        const session = await createTransientSession({
            userHandle: 'alice',
            directories,
            owner: { id: 'owner-1' },
        });

        const throwingErrorPipeline = {
            onDispatchError() {
                throw new Error('Pipeline hook failure Bearer sk-pipeline-secret-777888999');
            },
        };

        try {
            // 1. Failing transient-session dispatch produces zero console output
            const privateReq = makeMockRequest({
                directories,
                headers: { [TRANSIENT_SESSION_HEADER]: session.id },
                body: { prompt: 'confidential prompt' },
            });
            const privateRes = makeMockResponse();

            await runLukerDispatch(privateReq, privateRes, {
                endpoint: '/api/backends/chat-completions/generate',
                pipeline: throwingErrorPipeline,
                select: () => async () => {
                    dispatchLog.info('Starting private upstream call');
                    await Promise.resolve();
                    dispatchLog.error('Private provider failure', new Error('Bearer sk-private-secret-111222333'));
                    throw new Error('Upstream rejected key Bearer sk-private-secret-111222333');
                },
            });

            expect(privateRes.statusCode).toBe(200);
            expect(typeof privateRes.headers['x-luker-generation-id']).toBe('string');
            await waitForRequestTaskTerminal(privateReq);

            // 2. Closing transient session while an in-flight private request aborts also produces zero console output
            let markDispatchStarted;
            const dispatchStartedPromise = new Promise((resolve) => {
                markDispatchStarted = resolve;
            });
            let markAbortObserved;
            const abortObservedPromise = new Promise((resolve) => {
                markAbortObserved = resolve;
            });

            const inFlightReq = makeMockRequest({
                directories,
                headers: { [TRANSIENT_SESSION_HEADER]: session.id },
                body: { prompt: 'in-flight private prompt' },
            });
            const inFlightRes = makeMockResponse();

            await runLukerDispatch(inFlightReq, inFlightRes, {
                endpoint: '/api/backends/chat-completions/generate',
                select: () => async (ctx) => new Promise((_resolve, reject) => {
                    const onAbort = () => {
                        dispatchLog.warn('Private dispatch aborted');
                        markAbortObserved();
                        const abortErr = new Error('Aborted');
                        abortErr.name = 'AbortError';
                        reject(abortErr);
                    };
                    if (ctx.signal.aborted) {
                        markDispatchStarted();
                        onAbort();
                        return;
                    }
                    ctx.signal.addEventListener('abort', onAbort, { once: true });
                    markDispatchStarted();
                }),
            });

            await dispatchStartedPromise;
            await closeTransientSession(session);
            await abortObservedPromise;

            expect(logSpy).not.toHaveBeenCalled();
            expect(infoSpy).not.toHaveBeenCalled();
            expect(warnSpy).not.toHaveBeenCalled();
            expect(errorSpy).not.toHaveBeenCalled();
            expect(debugSpy).not.toHaveBeenCalled();

            // 3. Regular non-transient dispatch logs redacted failure via console.error
            const publicReq = makeMockRequest({
                directories,
                body: { prompt: 'ordinary prompt' },
            });
            const publicRes = makeMockResponse();

            await runLukerDispatch(publicReq, publicRes, {
                endpoint: '/api/backends/chat-completions/generate',
                pipeline: throwingErrorPipeline,
                select: () => async () => {
                    dispatchLog.error('Public provider failure', new Error('Bearer sk-public-secret-444555666'));
                    throw new Error('Upstream rejected key Bearer sk-public-secret-444555666');
                },
            });

            await waitForRequestTaskTerminal(publicReq);

            expect(errorSpy).toHaveBeenCalledTimes(2);
            const serialized = errorSpy.mock.calls
                .flat()
                .map(arg => (arg instanceof Error ? `${arg.message}\n${arg.stack || ''}` : String(arg)))
                .join('\n');
            expect(serialized).toContain('Public provider failure');
            expect(serialized).toContain('[Runner] pipeline.onDispatchError threw:');
            expect(serialized).not.toContain('sk-public-secret-444555666');
            expect(serialized).not.toContain('sk-pipeline-secret-777888999');
        } finally {
            await closeTransientSession(session).catch(() => {});
        }
    });
});
