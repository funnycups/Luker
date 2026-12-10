// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, test } from '@jest/globals';
import {
    accumulateChunkTextIntoJob,
    acknowledgeGenerationJobsForRequest,
    appendGenerationEvent,
    completeGenerationJobFromText,
    createGenerationJob,
    getGenerationJobByteBudgetStats,
    getGenerationJobForRequest,
    persistGenerationJobIfUnacked,
    releaseTransientGenerationJobs,
    setGenerationJobByteBudgetForTest,
    subscribeToJob,
} from '../src/endpoints/backends/luker-generation.js';
import {
    TRANSIENT_SESSION_HEADER,
    closeTransientSession,
    createTransientSession,
} from '../src/transient-sessions.js';
import { currentScopeForResources } from './harness/storage-scope.js';

function baseReq(overrides = {}) {
    return {
        user: { profile: { handle: 'mem-alice' }, directories: { root: '/tmp/mem-alice' } },
        body: { model: 'test-model' },
        headers: {},
        ...overrides,
    };
}

describe('Task B1: generationJobs memory bounds and buffer release', () => {
    afterEach(() => {
        setGenerationJobByteBudgetForTest(null);
    });

    test('accumulateChunkTextIntoJob skips sd/* image jobs and clears _sseBuffer on non-text JSON payloads', () => {
        const imagePayload = JSON.stringify({ image: 'A'.repeat(256 * 1024) });

        const sdJob = createGenerationJob(baseReq(), {
            job_id: `sd-job-${randomUUID()}`,
            endpoint: 'sd/openai',
        });
        accumulateChunkTextIntoJob(sdJob, Buffer.from(imagePayload, 'utf8'));
        expect(sdJob._sseBuffer || '').toBe('');
        expect(sdJob.text).toBe('');

        const genericJob = createGenerationJob(baseReq(), {
            job_id: `generic-json-${randomUUID()}`,
        });
        accumulateChunkTextIntoJob(genericJob, Buffer.from(imagePayload, 'utf8'));
        expect(genericJob._sseBuffer).toBe('');
        expect(genericJob.text).toBe('');
    });

    test('acknowledgeGenerationJobsForRequest releases chunk buffers while keeping completed metadata', async () => {
        const req = baseReq();
        const jobId = `ack-release-${randomUUID()}`;
        const job = createGenerationJob(req, { job_id: jobId });
        appendGenerationEvent(job, { kind: 'chunk', data: Buffer.alloc(128 * 1024, 65) });
        job._sseBuffer = 'leftover-buffer';
        job._parsedRawNonStreamPayload = { large: 'x'.repeat(1024) };
        job.parsedTurn = { text: 'hello' };
        job._toolCallPreview = 'stale preview';
        const statusUpdates = [];
        const unsub = subscribeToJob(jobId, (payload) => {
            if (payload?.type === 'status') statusUpdates.push(payload.status);
        });

        await completeGenerationJobFromText(req, job, 'hello');
        const beforeBytes = getGenerationJobByteBudgetStats().totalBytes;
        expect(beforeBytes).toBeGreaterThanOrEqual(128 * 1024);

        const acked = acknowledgeGenerationJobsForRequest(req, [jobId]);
        unsub();
        expect(acked).toEqual([jobId]);
        expect(job.status).toBe('completed');
        expect(job.acked).toBe(true);
        expect(job.events).toEqual([]);
        expect(job._sseBuffer).toBe('');
        expect(job._toolCallPreview).toBe('');
        expect(job._parsedRawNonStreamPayload).toBeNull();
        expect(job.parsedTurn).toBeNull();
        expect(statusUpdates).toContain('completed');
        expect(getGenerationJobByteBudgetStats().totalBytes).toBeLessThan(beforeBytes);
    });

    test('persistGenerationJobIfUnacked releases payload buffers when completing without persistable text', async () => {
        const req = baseReq();
        const jobId = `sd-complete-${randomUUID()}`;
        const job = createGenerationJob(req, { job_id: jobId, endpoint: 'sd/google' });
        appendGenerationEvent(job, { kind: 'chunk', data: Buffer.alloc(64 * 1024, 66) });
        await completeGenerationJobFromText(req, job, '');

        const persisted = await persistGenerationJobIfUnacked(job);
        expect(persisted).toBe(false);
        expect(job.status).toBe('completed');
        expect(job.events).toEqual([]);
    });

    test('persistGenerationJobIfUnacked retains bounded WS replay events for non-image jobs while releasing parser buffers and parsedTurn', async () => {
        setGenerationJobByteBudgetForTest(64 * 1024);
        const req = baseReq();
        const jobId = `chat-tool-retain-${randomUUID()}`;
        const job = createGenerationJob(req, { job_id: jobId, endpoint: 'chat-completions' });
        appendGenerationEvent(job, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 67) });
        job._sseBuffer = 'leftover-parser-buf';
        job.parsedTurn = { text: '', images: ['data:image/png;base64,' + 'A'.repeat(1024)] };
        await completeGenerationJobFromText(req, job, '');

        const persisted = await persistGenerationJobIfUnacked(job);
        expect(persisted).toBe(false);
        expect(job.status).toBe('completed');
        expect(job._sseBuffer).toBe('');
        expect(job.parsedTurn).toBeNull();
        expect(job.events).toHaveLength(1);

        // Once global byte budget is exceeded by newer jobs, this completed job is evicted cleanly.
        const activeId = `active-push-${randomUUID()}`;
        const activeJob = createGenerationJob(req, { job_id: activeId, endpoint: 'chat-completions' });
        appendGenerationEvent(activeJob, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 68) });
        expect(getGenerationJobForRequest(req, jobId)).toBeNull();
        expect(getGenerationJobForRequest(req, activeId)?.id).toBe(activeId);

        await completeGenerationJobFromText(req, activeJob, 'done');
        acknowledgeGenerationJobsForRequest(req, [activeId]);
    });

    test('byte budget evicts oldest terminal jobs including completed transient-session jobs while protecting active jobs', async () => {
        const tempRoot = (await currentScopeForResources().directory('luker-gen-budget')).path;
        const directories = { userImages: path.join(tempRoot, 'images') };
        await fs.mkdir(directories.userImages, { recursive: true });
        let session;
        try {
            session = await createTransientSession({ userHandle: 'mem-alice', directories, owner: {} });
            setGenerationJobByteBudgetForTest(64 * 1024);

            const transientReq = baseReq({
                headers: { [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id },
            });
            const oldTransientId = `transient-old-${randomUUID()}`;
            const oldTransient = createGenerationJob(transientReq, { job_id: oldTransientId, endpoint: 'sd/google' });
            appendGenerationEvent(oldTransient, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 67) });
            await completeGenerationJobFromText(transientReq, oldTransient, '');
            expect(oldTransient.status).toBe('completed');

            const activeReq = baseReq();
            const activeId = `active-keep-${randomUUID()}`;
            const activeJob = createGenerationJob(activeReq, { job_id: activeId });
            appendGenerationEvent(activeJob, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 68) });
            expect(activeJob.status).toBe('running');

            // Triggering prune via another job pushes total bytes over 64 KB.
            // The oldest completed transient job must be evicted; the active running job must stay.
            const newestId = `newest-${randomUUID()}`;
            const newest = createGenerationJob(activeReq, { job_id: newestId });
            appendGenerationEvent(newest, { kind: 'chunk', data: Buffer.alloc(8 * 1024, 69) });

            expect(getGenerationJobForRequest(transientReq, oldTransientId)).toBeNull();
            expect(getGenerationJobForRequest(activeReq, activeId)?.id).toBe(activeId);

            // Clean up active jobs created by this test so module state stays tidy.
            await completeGenerationJobFromText(activeReq, activeJob, 'done');
            acknowledgeGenerationJobsForRequest(activeReq, [activeId]);
            await completeGenerationJobFromText(activeReq, newest, 'done');
            acknowledgeGenerationJobsForRequest(activeReq, [newestId]);
        } finally {
            if (session) {
                releaseTransientGenerationJobs(session);
                await closeTransientSession(session).catch(() => {});
            }
        }
    });
});
