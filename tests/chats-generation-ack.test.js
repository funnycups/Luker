// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { describe, test, expect } from '@jest/globals';
import { router as chatsRouter } from '../src/endpoints/chats.js';
import { flushChatBackups } from '../src/chats/backups.js';
import { initStorage } from '../src/storage/index.js';
import {
    acknowledgeGenerationJobsForRequest,
    appendGenerationEvent,
    completeGenerationJobFromText,
    createGenerationJob,
} from '../src/endpoints/backends/luker-generation.js';
import { currentScopeForResources } from './harness/storage-scope.js';

async function createChatRouteHarness(label) {
    const tempRoot = (await currentScopeForResources().directory(label)).path;
    const chatsDir = path.join(tempRoot, 'chats');
    const groupChatsDir = path.join(tempRoot, 'group_chats');
    const backupsDir = path.join(tempRoot, 'backups');
    const charDir = path.join(chatsDir, 'Hero');
    await fs.mkdir(charDir, { recursive: true });
    await fs.mkdir(groupChatsDir, { recursive: true });
    await fs.mkdir(backupsDir, { recursive: true });

    const directories = {
        root: tempRoot,
        chats: chatsDir,
        groupChats: groupChatsDir,
        backups: backupsDir,
    };
    await initStorage({
        mode: 'fs',
        directoriesByHandle: () => directories,
    });

    const chatFile = `${label}.jsonl`;
    await fs.writeFile(
        path.join(charDir, chatFile),
        [
            JSON.stringify({ user_name: 'User', character_name: 'Hero', chat_metadata: {} }),
            JSON.stringify({ name: 'User', is_user: true, mes: 'hello', extra: {} }),
        ].join('\n') + '\n',
        'utf8',
    );

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: 'ack-tester' },
            directories,
        };
        next();
    });
    app.use('/api/chats', chatsRouter);

    const mockReq = {
        user: { profile: { handle: 'ack-tester' }, directories },
        body: { model: 'gpt-4o', chat_completion_source: 'openai' },
    };
    const persistTarget = {
        kind: 'character',
        avatar_url: 'Hero.png',
        file_name: chatFile,
        char_name: 'Hero',
    };

    return { app, mockReq, persistTarget, chatFile, backupsDir };
}

describe('chats endpoint generation ACK precision', () => {
    test('POST /api/chats/append honors top-level body.luker_generation_id even with concurrent awaiting_ack jobs', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir } = await createChatRouteHarness('chats-ack-body-id');

        const jobId1 = `ack-body-1-${randomUUID()}`;
        const jobId2 = `ack-body-2-${randomUUID()}`;
        const job1 = createGenerationJob(mockReq, { job_id: jobId1, persist_target: persistTarget });
        const job2 = createGenerationJob(mockReq, { job_id: jobId2, persist_target: persistTarget });
        try {
            appendGenerationEvent(job1, { kind: 'chunk', data: Buffer.from('one') });
            appendGenerationEvent(job2, { kind: 'chunk', data: Buffer.from('two') });
            await completeGenerationJobFromText(mockReq, job1, 'one');
            await completeGenerationJobFromText(mockReq, job2, 'two');

            const res = await request(app)
                .post('/api/chats/append')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId1,
                    messages: [{ name: 'Hero', is_user: false, mes: 'one', extra: {} }],
                });

            expect(res.status).toBe(200);
            expect(job1.acked).toBe(true);
            expect(job1.status).toBe('completed');
            expect(job2.acked).toBe(false);
            expect(job2.status).toBe('awaiting_ack');
            expect(job2.events).toHaveLength(1);
        } finally {
            acknowledgeGenerationJobsForRequest(mockReq, [jobId1, jobId2]);
            flushChatBackups(backupsDir);
        }
    });

    test('POST /api/chats/patch touching only /extra metadata without luker_generation_id does not prematurely ACK awaiting_ack job', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir } = await createChatRouteHarness('chats-ack-meta-patch');

        const jobId = `ack-meta-guard-${randomUUID()}`;
        const job = createGenerationJob(mockReq, { job_id: jobId, persist_target: persistTarget });
        try {
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from('pending reply') });
            await completeGenerationJobFromText(mockReq, job, 'pending reply');

            // Extension updates floor metadata on message 0 without a generation id.
            const metaRes = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    operations: [{ op: 'add', path: '/0/extra/ext_state', value: { updated: true } }],
                });

            expect(metaRes.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');
            expect(job.events).toHaveLength(1);

            // Content patch on /mes without explicit generation id still ACKs as fallback.
            const contentRes = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    operations: [{ op: 'replace', path: '/0/mes', value: 'edited reply' }],
                });

            expect(contentRes.status).toBe(200);
            expect(job.acked).toBe(true);
            expect(job.status).toBe('completed');
        } finally {
            acknowledgeGenerationJobsForRequest(mockReq, [jobId]);
            flushChatBackups(backupsDir);
        }
    });

    test('POST /api/chats/patch touching only /extra metadata does NOT ACK even when top-level body.luker_generation_id matches', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir } = await createChatRouteHarness('chats-ack-meta-with-body-id');

        const jobId = `ack-meta-body-id-${randomUUID()}`;
        const job = createGenerationJob(mockReq, { job_id: jobId, persist_target: persistTarget });
        try {
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from('tool reply chunk') });
            await completeGenerationJobFromText(mockReq, job, 'tool reply chunk');

            // Real frontend saveChat() unconditionally forwards top-level
            // body.luker_generation_id even when an extension only patches /extra.
            const metaRes = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [
                        { op: 'add', path: '/0/extra/ext_state', value: { step: 2 } },
                    ],
                });

            expect(metaRes.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');
            expect(job.events).toHaveLength(1);

            // Once a content-touching patch arrives with the top-level id, it ACKs.
            const contentRes = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [{ op: 'replace', path: '/0/mes', value: 'committed reply' }],
                });

            expect(contentRes.status).toBe(200);
            expect(job.acked).toBe(true);
            expect(job.status).toBe('completed');
        } finally {
            acknowledgeGenerationJobsForRequest(mockReq, [jobId]);
            flushChatBackups(backupsDir);
        }
    });

    test('POST /api/chats/group/patch touching only /extra or /chat_metadata does NOT ACK even with top-level body.luker_generation_id', async () => {
        const { app, mockReq, backupsDir } = await createChatRouteHarness('chats-ack-group-meta-with-body-id');
        const groupId = 'group-ack-meta-test';
        await fs.writeFile(
            path.join(mockReq.user.directories.groupChats, `${groupId}.jsonl`),
            [
                JSON.stringify({ chat_metadata: { note: 'init' } }),
                JSON.stringify({ name: 'User', is_user: true, mes: 'hi', extra: {} }),
            ].join('\n') + '\n',
            'utf8',
        );
        const groupTarget = { kind: 'group', id: groupId, char_name: 'Hero' };
        const jobId = `ack-group-meta-id-${randomUUID()}`;
        const job = createGenerationJob(mockReq, { job_id: jobId, persist_target: groupTarget });
        try {
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from('group reply') });
            await completeGenerationJobFromText(mockReq, job, 'group reply');

            // Group document-pointer metadata patch (`/header/chat_metadata` + `/body/0/extra`)
            const docMetaRes = await request(app)
                .post('/api/chats/group/patch')
                .send({
                    id: groupId,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [
                        { op: 'add', path: '/header/chat_metadata/ext_flag', value: true },
                        { op: 'add', path: '/body/0/extra/ext_state', value: { ok: true } },
                    ],
                });

            expect(docMetaRes.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');
            expect(job.events).toHaveLength(1);

            // Message-relative metadata patch (`/0/extra`)
            const relMetaRes = await request(app)
                .post('/api/chats/group/patch')
                .send({
                    id: groupId,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [
                        { op: 'add', path: '/0/extra/ext_step', value: 2 },
                    ],
                });

            expect(relMetaRes.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');
            expect(job.events).toHaveLength(1);
        } finally {
            acknowledgeGenerationJobsForRequest(mockReq, [jobId]);
            flushChatBackups(backupsDir);
        }
    });
});
