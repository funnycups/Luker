// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { describe, test, expect } from '@jest/globals';
import { router as chatsRouter } from '../src/endpoints/chats.js';
import { flushChatBackups } from '../src/chats/backups.js';
import { patchOperationsTouchMessageContent } from '../src/chats/transforms.js';
import { initStorage } from '../src/storage/index.js';
import {
    appendDeliveryEvent,
    createDeliveryTask,
} from '../src/ws-delivery/task-store.js';
import {
    acknowledgePersistedTasksById,
    attachChatPersistence,
    completePersistedTask,
    persistTaskIfUnacked,
} from '../src/luker-dispatch/chat-persistence.js';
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

    const initialMessage = {
        name: 'User',
        is_user: true,
        is_system: false,
        mes: 'hello',
        extra: { ext_state: { step: 1 } },
        swipe_info: [{ extra: { flag: false } }],
    };
    const chatFile = `${label}.jsonl`;
    await fs.writeFile(
        path.join(charDir, chatFile),
        [
            JSON.stringify({ user_name: 'User', character_name: 'Hero', chat_metadata: {} }),
            JSON.stringify(initialMessage),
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

    return { app, mockReq, persistTarget, chatFile, backupsDir, initialMessage };
}

describe('patchOperationsTouchMessageContent RFC 6902 classification', () => {
    test('ignores read-only test guards, catches move from content, and handles swipe_info extra', () => {
        expect(patchOperationsTouchMessageContent([
            { op: 'test', path: '/0', value: { mes: 'hello', extra: { a: 1 } } },
            { op: 'replace', path: '/0/extra/a', value: 2 },
        ])).toBe(false);
        expect(patchOperationsTouchMessageContent([
            { op: 'test', path: '/0', value: { mes: 'hello' } },
            { op: 'remove', path: '/0/extra/a' },
        ])).toBe(false);
        expect(patchOperationsTouchMessageContent([
            { op: 'test', path: '/0', value: { mes: 'hello' } },
            { op: 'replace', path: '/0/swipe_info/0/extra/flag', value: true },
        ])).toBe(false);
        expect(patchOperationsTouchMessageContent([
            { op: 'move', from: '/0/extra/a', path: '/0/extra/b' },
        ])).toBe(false);
        expect(patchOperationsTouchMessageContent([
            { op: 'move', from: '/0/mes', path: '/0/extra/archived_mes' },
        ])).toBe(true);
        expect(patchOperationsTouchMessageContent([
            { op: 'add', path: '/0/extra_custom', value: 1 },
        ])).toBe(true);
        expect(patchOperationsTouchMessageContent([
            { op: 'replace', path: '/0/mes', value: 'edited' },
        ])).toBe(true);
    });
});

describe('chats endpoint generation ACK and dedup precision', () => {
    test('POST /api/chats/append honors top-level body.luker_generation_id even with concurrent awaiting_ack jobs', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir } = await createChatRouteHarness('chats-ack-body-id');

        const jobId1 = `ack-body-1-${randomUUID()}`;
        const jobId2 = `ack-body-2-${randomUUID()}`;
        const job1 = createDeliveryTask(mockReq, { taskId: jobId1, endpoint: 'chat-completions' });
        const job2 = createDeliveryTask(mockReq, { taskId: jobId2, endpoint: 'chat-completions' });
        attachChatPersistence(job1, { request: mockReq, persistTarget });
        attachChatPersistence(job2, { request: mockReq, persistTarget });
        try {
            appendDeliveryEvent(job1, { kind: 'chunk', data: Buffer.from('one') });
            appendDeliveryEvent(job2, { kind: 'chunk', data: Buffer.from('two') });
            await completePersistedTask(job1, { text: 'one' });
            await completePersistedTask(job2, { text: 'two' });

            const res = await request(app)
                .post('/api/chats/append')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId1,
                    messages: [{ name: 'Hero', is_user: false, is_system: false, mes: 'one', extra: {} }],
                });

            expect(res.status).toBe(200);
            expect(res.body.appended).toBe(1);
            expect(job1.acked).toBe(true);
            expect(job1.status).toBe('completed');
            expect(job2.acked).toBe(false);
            expect(job2.status).toBe('awaiting_ack');
            expect(job2.events).toHaveLength(1);
        } finally {
            acknowledgePersistedTasksById(mockReq, [jobId1, jobId2]);
            flushChatBackups(backupsDir);
        }
    });

    test('POST /api/chats/patch with client test+/0 guard + replace /0/extra neither ACKs nor pollutes generation-id dedup for subsequent /append', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir, initialMessage } = await createChatRouteHarness('chats-ack-guarded-meta');

        const jobId = `ack-guarded-meta-${randomUUID()}`;
        const job = createDeliveryTask(mockReq, { taskId: jobId, endpoint: 'chat-completions' });
        attachChatPersistence(job, { request: mockReq, persistTarget });
        try {
            appendDeliveryEvent(job, { kind: 'chunk', data: Buffer.from('pending reply') });
            await completePersistedTask(job, { text: 'pending reply' });

            // Mirrors real frontend saveChat()/patchChatMessages() output for updating
            // an existing extra key: prepends `{ op: 'test', path: '/0', value }`.
            const metaRes = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [
                        { op: 'test', path: '/0', value: initialMessage },
                        { op: 'replace', path: '/0/extra/ext_state/step', value: 2 },
                        { op: 'replace', path: '/0/swipe_info/0/extra/flag', value: true },
                    ],
                });

            expect(metaRes.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');
            expect(job.events).toHaveLength(1);

            // Real reply append arriving afterwards with the SAME luker_generation_id
            // must NOT be falsely deduped as matched_existing_generation_id.
            const appendRes = await request(app)
                .post('/api/chats/append')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId,
                    messages: [{ name: 'Hero', is_user: false, is_system: false, mes: 'pending reply', extra: {} }],
                });

            expect(appendRes.status).toBe(200);
            expect(appendRes.body.appended).toBe(1);
            expect(appendRes.body.skipped ?? 0).toBe(0);
            expect(job.acked).toBe(true);
            expect(job.status).toBe('completed');
        } finally {
            acknowledgePersistedTasksById(mockReq, [jobId]);
            flushChatBackups(backupsDir);
        }
    });

    test('untagged /save, /append, /patch, and group writes never implicitly ACK awaiting_ack jobs or clear replay buffers', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir, initialMessage } = await createChatRouteHarness('chats-no-implicit-ack');
        const groupId = 'group-no-implicit-ack';
        const initialGroupMsg = { name: 'User', is_user: true, is_system: false, mes: 'hi', extra: {} };
        await fs.writeFile(
            path.join(mockReq.user.directories.groupChats, `${groupId}.jsonl`),
            [
                JSON.stringify({ chat_metadata: {} }),
                JSON.stringify(initialGroupMsg),
            ].join('\n') + '\n',
            'utf8',
        );

        const soloJobId = `no-implicit-solo-${randomUUID()}`;
        const soloJob = createDeliveryTask(mockReq, { taskId: soloJobId, endpoint: 'chat-completions' });
        attachChatPersistence(soloJob, { request: mockReq, persistTarget });

        const groupTarget = { kind: 'group', id: groupId, char_name: 'Hero' };
        const groupJobId = `no-implicit-group-${randomUUID()}`;
        const groupJob = createDeliveryTask(mockReq, { taskId: groupJobId, endpoint: 'chat-completions' });
        attachChatPersistence(groupJob, { request: mockReq, persistTarget: groupTarget });
        try {
            appendDeliveryEvent(soloJob, { kind: 'chunk', data: Buffer.from('solo reply') });
            await completePersistedTask(soloJob, { text: 'solo reply' });
            appendDeliveryEvent(groupJob, { kind: 'chunk', data: Buffer.from('group reply') });
            await completePersistedTask(groupJob, { text: 'group reply' });

            // Untagged /patch touching message content must NOT ACK the job.
            const patchRes = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    operations: [
                        { op: 'test', path: '/0', value: initialMessage },
                        { op: 'replace', path: '/0/mes', value: 'user edited previous turn' },
                    ],
                });
            expect(patchRes.status).toBe(200);
            expect(soloJob.acked).toBe(false);
            expect(soloJob.status).toBe('awaiting_ack');
            expect(soloJob.events).toHaveLength(1);

            // Untagged /append must NOT ACK the job.
            const appendRes = await request(app)
                .post('/api/chats/append')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    messages: [{ name: 'User', is_user: true, is_system: false, mes: 'another note', extra: {} }],
                });
            expect(appendRes.status).toBe(200);
            expect(soloJob.acked).toBe(false);
            expect(soloJob.status).toBe('awaiting_ack');
            expect(soloJob.events).toHaveLength(1);

            // Untagged /save must NOT ACK the job.
            const saveRes = await request(app)
                .post('/api/chats/save')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    chat: [
                        { user_name: 'User', character_name: 'Hero', chat_metadata: {} },
                        initialMessage,
                    ],
                });
            expect(saveRes.status).toBe(200);
            expect(soloJob.acked).toBe(false);
            expect(soloJob.status).toBe('awaiting_ack');
            expect(soloJob.events).toHaveLength(1);

            // Untagged group writes must NOT ACK group job either.
            const groupPatchRes = await request(app)
                .post('/api/chats/group/patch')
                .send({
                    id: groupId,
                    force: true,
                    operations: [{ op: 'replace', path: '/0/mes', value: 'edited group msg' }],
                });
            expect(groupPatchRes.status).toBe(200);
            expect(groupJob.acked).toBe(false);
            expect(groupJob.status).toBe('awaiting_ack');
            expect(groupJob.events).toHaveLength(1);

            const groupAppendRes = await request(app)
                .post('/api/chats/group/append')
                .send({
                    id: groupId,
                    force: true,
                    messages: [{ name: 'User', is_user: true, is_system: false, mes: 'untagged group append', extra: {} }],
                });
            expect(groupAppendRes.status).toBe(200);
            expect(groupJob.acked).toBe(false);
            expect(groupJob.status).toBe('awaiting_ack');

            const groupSaveRes = await request(app)
                .post('/api/chats/group/save')
                .send({
                    id: groupId,
                    force: true,
                    chat: [{ chat_metadata: {} }, initialGroupMsg],
                });
            expect(groupSaveRes.status).toBe(200);
            expect(groupJob.acked).toBe(false);
            expect(groupJob.status).toBe('awaiting_ack');

            // Explicit luker_generation_id and luker_generation_ids ACK only the specified jobs.
            const explicitPatchRes = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: soloJobId,
                    operations: [{ op: 'replace', path: '/0/mes', value: 'solo reply saved' }],
                });
            expect(explicitPatchRes.status).toBe(200);
            expect(soloJob.acked).toBe(true);
            expect(soloJob.status).toBe('completed');
            expect(soloJob.events).toHaveLength(0);
            expect(groupJob.acked).toBe(false);

            const explicitGroupSaveRes = await request(app)
                .post('/api/chats/group/save')
                .send({
                    id: groupId,
                    force: true,
                    luker_generation_ids: [groupJobId],
                    chat: [{ chat_metadata: {} }, initialGroupMsg],
                });
            expect(explicitGroupSaveRes.status).toBe(200);
            expect(groupJob.acked).toBe(true);
            expect(groupJob.status).toBe('completed');
            expect(groupJob.events).toHaveLength(0);
        } finally {
            acknowledgePersistedTasksById(mockReq, [soloJobId, groupJobId]);
            flushChatBackups(backupsDir);
        }
    });

    test('POST /api/chats/group/patch touching only metadata neither ACKs nor blocks subsequent /group/append', async () => {
        const { app, mockReq, backupsDir } = await createChatRouteHarness('chats-ack-group-meta');
        const groupId = 'group-ack-meta-test';
        const initialGroupMsg = { name: 'User', is_user: true, is_system: false, mes: 'hi', extra: { step: 1 } };
        await fs.writeFile(
            path.join(mockReq.user.directories.groupChats, `${groupId}.jsonl`),
            [
                JSON.stringify({ chat_metadata: { note: 'init' } }),
                JSON.stringify(initialGroupMsg),
            ].join('\n') + '\n',
            'utf8',
        );
        const groupTarget = { kind: 'group', id: groupId, char_name: 'Hero' };
        const jobId = `ack-group-meta-id-${randomUUID()}`;
        const job = createDeliveryTask(mockReq, { taskId: jobId, endpoint: 'chat-completions' });
        attachChatPersistence(job, { request: mockReq, persistTarget: groupTarget });
        try {
            appendDeliveryEvent(job, { kind: 'chunk', data: Buffer.from('group reply') });
            await completePersistedTask(job, { text: 'group reply' });

            const docMetaRes = await request(app)
                .post('/api/chats/group/patch')
                .send({
                    id: groupId,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [
                        { op: 'add', path: '/header/chat_metadata/ext_flag', value: true },
                        { op: 'replace', path: '/body/0/extra/step', value: 2 },
                    ],
                });
            expect(docMetaRes.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');

            const guardedRelMetaRes = await request(app)
                .post('/api/chats/group/patch')
                .send({
                    id: groupId,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [
                        { op: 'test', path: '/0', value: { ...initialGroupMsg, extra: { step: 2 } } },
                        { op: 'replace', path: '/0/extra/step', value: 3 },
                    ],
                });
            expect(guardedRelMetaRes.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');

            const appendRes = await request(app)
                .post('/api/chats/group/append')
                .send({
                    id: groupId,
                    force: true,
                    luker_generation_id: jobId,
                    messages: [{ name: 'Hero', is_user: false, is_system: false, mes: 'group reply', extra: {} }],
                });
            expect(appendRes.status).toBe(200);
            expect(appendRes.body.appended).toBe(1);
            expect(job.acked).toBe(true);
            expect(job.status).toBe('completed');
        } finally {
            acknowledgePersistedTasksById(mockReq, [jobId]);
            flushChatBackups(backupsDir);
        }
    });

    test('server fallback persistence records incomingGenerationId so a racing client /append deduplicates cleanly', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir } = await createChatRouteHarness('chats-fallback-dedup');

        const jobId = `fallback-dedup-${randomUUID()}`;
        const job = createDeliveryTask(mockReq, {
            taskId: jobId,
            endpoint: 'chat-completions',
        });
        attachChatPersistence(job, { request: mockReq, persistTarget });
        try {
            await completePersistedTask(job, { text: 'persisted by server' });
            const persisted = await persistTaskIfUnacked(job);
            expect(persisted).toBe(true);

            // Racing client appends the same generation with different send_date/extra formatting.
            const racingAppend = await request(app)
                .post('/api/chats/append')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId,
                    messages: [{
                        name: 'Hero',
                        is_user: false,
                        is_system: false,
                        send_date: 'December 10, 2026 11:00am',
                        mes: 'persisted by server',
                        extra: {},
                    }],
                });

            expect(racingAppend.status).toBe(200);
            expect(racingAppend.body.appended).toBe(0);
            expect(racingAppend.body.skipped).toBe(1);
            expect(racingAppend.body.matched_existing_generation_id).toBe(true);
        } finally {
            acknowledgePersistedTasksById(mockReq, [jobId]);
            flushChatBackups(backupsDir);
        }
    });

    test('POST /api/chats/patch skips RFC 6902 test-op nested luker_generation_id snapshots on metadata patches', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir } = await createChatRouteHarness('chats-ack-test-op-skip');

        const jobId = `ack-test-op-${randomUUID()}`;
        const seedRes = await request(app)
            .post('/api/chats/patch')
            .send({
                avatar_url: 'Hero.png',
                file_name: chatFile,
                force: true,
                operations: [
                    { op: 'add', path: '/0/extra/slot', value: 1 },
                    { op: 'add', path: '/0/extra/nested_check', value: { snapshot: { extra: { luker_generation_id: jobId } } } },
                ],
            });
        expect(seedRes.status).toBe(200);

        const job = createDeliveryTask(mockReq, {
            taskId: jobId,
            endpoint: 'chat-completions',
        });
        attachChatPersistence(job, { request: mockReq, persistTarget });
        try {
            appendDeliveryEvent(job, { kind: 'chunk', data: Buffer.from('pending reply') });
            await completePersistedTask(job, { text: 'pending reply' });

            const res = await request(app)
                .post('/api/chats/patch')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    force: true,
                    luker_generation_id: jobId,
                    operations: [
                        { op: 'test', path: '/0/extra/nested_check', value: { snapshot: { extra: { luker_generation_id: jobId } } } },
                        { op: 'replace', path: '/0/extra/slot', value: 2 },
                    ],
                });

            expect(res.status).toBe(200);
            expect(job.acked).toBe(false);
            expect(job.status).toBe('awaiting_ack');
        } finally {
            acknowledgePersistedTasksById(mockReq, [jobId]);
            flushChatBackups(backupsDir);
        }
    });

    test('POST /api/chats/append and /group/append deduplicate matching luker_generation_id BEFORE integrity check so stale-integrity racing append gets 200 instead of 409', async () => {
        const { app, mockReq, persistTarget, chatFile, backupsDir } = await createChatRouteHarness('chats-dedup-before-integrity');
        const groupId = 'group-dedup-before-integrity';
        await fs.writeFile(
            path.join(mockReq.user.directories.groupChats, `${groupId}.jsonl`),
            [
                JSON.stringify({ chat_metadata: {} }),
                JSON.stringify({ name: 'User', is_user: true, is_system: false, mes: 'hi', extra: {} }),
            ].join('\n') + '\n',
            'utf8',
        );

        // Establish real initial integrity tokens before server persistence rotates them.
        const seedSoloSave = await request(app)
            .post('/api/chats/save')
            .send({
                avatar_url: 'Hero.png',
                file_name: chatFile,
                force: true,
                chat: [
                    { user_name: 'User', character_name: 'Hero', chat_metadata: {} },
                    { name: 'User', is_user: true, is_system: false, mes: 'hello', extra: {} },
                ],
            });
        expect(seedSoloSave.status).toBe(200);
        const staleSoloIntegrity = seedSoloSave.body.integrity;
        expect(staleSoloIntegrity).toBeTruthy();

        const seedGroupSave = await request(app)
            .post('/api/chats/group/save')
            .send({
                id: groupId,
                force: true,
                chat: [
                    { chat_metadata: {} },
                    { name: 'User', is_user: true, is_system: false, mes: 'hi', extra: {} },
                ],
            });
        expect(seedGroupSave.status).toBe(200);
        const staleGroupIntegrity = seedGroupSave.body.integrity;
        expect(staleGroupIntegrity).toBeTruthy();

        const soloJobId = `dedup-integrity-solo-${randomUUID()}`;
        const soloJob = createDeliveryTask(mockReq, { taskId: soloJobId, endpoint: 'chat-completions' });
        attachChatPersistence(soloJob, {
            request: mockReq,
            persistTarget: { ...persistTarget, integrity: staleSoloIntegrity },
        });

        const groupJobId = `dedup-integrity-group-${randomUUID()}`;
        const groupJob = createDeliveryTask(mockReq, { taskId: groupJobId, endpoint: 'chat-completions' });
        attachChatPersistence(groupJob, {
            request: mockReq,
            persistTarget: { kind: 'group', id: groupId, char_name: 'Hero', integrity: staleGroupIntegrity },
        });

        try {
            await completePersistedTask(soloJob, { text: 'solo server persisted' });
            expect(await persistTaskIfUnacked(soloJob)).toBe(true);

            await completePersistedTask(groupJob, { text: 'group server persisted' });
            expect(await persistTaskIfUnacked(groupJob)).toBe(true);

            // Client races with MISMATCHED integrity (force: false) and SAME luker_generation_id -> 200 idempotent dedup!
            const mismatchedSoloIntegrity = 'mismatched-solo-integrity';
            const racingSoloAppend = await request(app)
                .post('/api/chats/append')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    integrity: mismatchedSoloIntegrity,
                    force: false,
                    luker_generation_id: soloJobId,
                    messages: [{ name: 'Hero', is_user: false, is_system: false, mes: 'solo server persisted', extra: {} }],
                });
            expect(racingSoloAppend.status).toBe(200);
            expect(racingSoloAppend.body.appended).toBe(0);
            expect(racingSoloAppend.body.skipped).toBe(1);
            expect(racingSoloAppend.body.matched_existing_generation_id).toBe(true);
            expect(racingSoloAppend.body.integrity).toBe(staleSoloIntegrity);

            const mismatchedGroupIntegrity = 'mismatched-group-integrity';
            const racingGroupAppend = await request(app)
                .post('/api/chats/group/append')
                .send({
                    id: groupId,
                    integrity: mismatchedGroupIntegrity,
                    force: false,
                    luker_generation_id: groupJobId,
                    messages: [{ name: 'Hero', is_user: false, is_system: false, mes: 'group server persisted', extra: {} }],
                });
            expect(racingGroupAppend.status).toBe(200);
            expect(racingGroupAppend.body.appended).toBe(0);
            expect(racingGroupAppend.body.skipped).toBe(1);
            expect(racingGroupAppend.body.matched_existing_generation_id).toBe(true);
            expect(racingGroupAppend.body.integrity).toBe(staleGroupIntegrity);

            // Non-duplicate append with mismatched integrity and DIFFERENT generation id MUST still fail with 409!
            const conflictingSoloAppend = await request(app)
                .post('/api/chats/append')
                .send({
                    avatar_url: 'Hero.png',
                    file_name: chatFile,
                    integrity: mismatchedSoloIntegrity,
                    force: false,
                    luker_generation_id: 'other-gen-id',
                    messages: [{ name: 'Hero', is_user: false, is_system: false, mes: 'unrelated new message', extra: {} }],
                });
            expect(conflictingSoloAppend.status).toBe(409);
            expect(conflictingSoloAppend.body.error).toBe('integrity');
        } finally {
            acknowledgePersistedTasksById(mockReq, [soloJobId, groupJobId]);
            flushChatBackups(backupsDir);
        }
    });
});
