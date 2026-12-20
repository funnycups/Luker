// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies runLukerDispatch reads `task.persisted` and `task.status` AFTER the
// pipeline's `completeTask` hook finishes, running the real Layer 1 task-store
// and runner with zero module mocks.

import { describe, test, expect } from '@jest/globals';
import { runLukerDispatch } from '../../src/luker-dispatch/runner.js';
import {
    completeDeliveryTask,
    markDeliveryTaskPersisted,
} from '../../src/ws-delivery/task-store.js';

function fakeRequest({ requestId, body = {}, handle = 'trailer-persisted-alice' } = {}) {
    return {
        headers: requestId ? { 'x-luker-request-id': requestId } : {},
        body,
        user: { profile: { handle }, directories: {} },
    };
}

function fakeResponse() {
    const state = { statusCode: 200, headers: {}, body: null, ended: false };
    return {
        state,
        status(code) { state.statusCode = code; return this; },
        setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
        json(obj) { state.body = obj; state.ended = true; },
        send(obj) { state.body = obj; state.ended = true; },
    };
}

describe('runLukerDispatch — meta frame reads task.persisted AFTER pipeline completeTask', () => {
    test('persisted=true + status=completed round-trip into the out-of-band meta frame before end', async () => {
        const req = fakeRequest({ requestId: 'meta-persisted-1', body: { stream: true } });
        const res = fakeResponse();
        const metaFrames = [];
        const pipeline = {
            async finalizeSuccess(_runState, { task }) {
                return {
                    failedReason: null,
                    extraMeta: null,
                    async completeTask() {
                        markDeliveryTaskPersisted(task);
                        completeDeliveryTask(task);
                    },
                };
            },
        };
        const select = () => async (ctx) => {
            const orig = ctx.emit.meta;
            ctx.emit.meta = (metaObj) => { metaFrames.push(metaObj); orig(metaObj); };
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"y"}\n\n'));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'test', pipeline, select });
        await new Promise(r => setTimeout(r, 20));
        expect(metaFrames).toHaveLength(1);
        expect(metaFrames[0]).toEqual({
            generation_id: 'meta-persisted-1',
            persisted: true,
            status: 'completed',
        });
        expect(req.lukerGenerationJob.events.map(e => e.data?.kind)).toEqual(['chunk', 'meta', 'end']);
    });
});
