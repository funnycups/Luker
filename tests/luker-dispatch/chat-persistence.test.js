// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, jest, test } from '@jest/globals';
import {
    acknowledgeDeliveredTask,
    acknowledgeExternalTaskPersistence,
    appendDeliveryEvent,
    cancelDeliveryTaskForRequest,
    createDeliveryTask,
    failDeliveryTask,
    releaseTransientDeliveryTasks,
    subscribeToTask,
} from '../../src/ws-delivery/task-store.js';
import {
    appendMessages,
    getChat,
    patchMetadata,
    saveChat,
    updateMetadata,
} from '../../src/chats/service.js';
import {
    acknowledgePersistedTasksById,
    attachChatPersistence,
    captureChatBodyAnchor,
    completePersistedTask,
    deferPersistedTask,
    getActivePersistedTasks,
    getChatPersistenceState,
    getPersistChatKey,
    getTaskDisplayText,
    notifyTaskTextProgress,
    persistTaskIfUnacked,
    releasePersistedTaskDeferral,
    syncPersistedTaskPreview,
} from '../../src/luker-dispatch/chat-persistence.js';
import { initStorage } from '../../src/storage/index.js';
import { flushChatBackups } from '../../src/chats/backups.js';
import {
    TRANSIENT_SESSION_HEADER,
    closeTransientSession,
    createTransientSession,
} from '../../src/transient-sessions.js';
import { currentScopeForResources } from '../harness/storage-scope.js';

describe('Layer 2 chat-persistence', () => {
    test('getPersistChatKey normalizes character and group targets stripping .jsonl', () => {
        expect(getPersistChatKey(null)).toBe('');
        expect(getPersistChatKey({ kind: 'group', id: 'grp-1.jsonl' })).toBe('group:grp-1');
        expect(getPersistChatKey({ kind: 'character', avatar_url: 'Alice.png', file_name: 'chat-1.jsonl' }))
            .toBe('char:Alice.png:chat-1');
        expect(getPersistChatKey({ kind: 'character', avatar_url: 'Alice.png' })).toBe('');
    });

    test('refuses to attach chat-persistence to transient-session tasks even when persistTarget is supplied (Review Focus #4)', async () => {
        const dir = (await currentScopeForResources().directory('cp-transient')).path;
        const session = await createTransientSession({
            userHandle: 'cp-alice',
            directories: { root: dir, userImages: dir },
            owner: { id: 'o1' },
        });
        try {
            const req = {
                user: { profile: { handle: 'cp-alice' }, directories: { root: dir } },
                headers: { [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id },
                body: { model: 'gpt-4o' },
            };
            const task = createDeliveryTask(req, { taskId: 'cp-priv-1', endpoint: 'chat-completions' });
            const attached = attachChatPersistence(task, {
                request: req,
                persistTarget: { kind: 'group', id: 'g-1' },
            });
            expect(attached).toBeNull();
            expect(task.externalAckRequired).toBe(false);
            expect(getChatPersistenceState(task)).toBeNull();
            expect(getTaskDisplayText(task)).toBe('');
            releaseTransientDeliveryTasks(session);
        } finally {
            await closeTransientSession(session);
        }
    });

    test('attaching chat-persistence sets externalAckRequired, blocks WS ack, throttles 300ms preview, and persists unacked reply to disk', async () => {
        const tempRoot = (await currentScopeForResources().directory('cp-persist')).path;
        const chatsDir = path.join(tempRoot, 'chats');
        const groupChatsDir = path.join(tempRoot, 'group_chats');
        const backupsDir = path.join(tempRoot, 'backups');
        await fs.mkdir(path.join(chatsDir, 'Hero'), { recursive: true });
        await fs.mkdir(groupChatsDir, { recursive: true });
        await fs.mkdir(backupsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir }),
        });
        await fs.writeFile(path.join(chatsDir, 'Hero', 'session1.jsonl'), `${JSON.stringify({ chat_metadata: {} })}\n`, 'utf8');

        try {
            const persistTarget = {
                kind: 'character',
                avatar_url: 'Hero.png',
                file_name: 'session1.jsonl',
                char_name: 'Hero',
            };
            const req = {
                user: {
                    profile: { handle: 'cp-alice' },
                    directories: { root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir },
                },
                body: { model: 'claude-sonnet', chat_completion_source: 'claude' },
            };
            const task = createDeliveryTask(req, { taskId: 'cp-persist-1', endpoint: 'chat-completions' });
            attachChatPersistence(task, { request: req, persistTarget });

            expect(task.externalAckRequired).toBe(true);
            const statuses = [];
            const unsub = subscribeToTask(task.id, (p) => {
                if (p.type === 'status') statuses.push(p);
            });

            try {
                syncPersistedTaskPreview(task, { text: 'Hel' });
                expect(getTaskDisplayText(task)).toBe('Hel');
                expect(statuses.at(-1)).toMatchObject({ status: 'running', text: 'Hel' });
                expect(getActivePersistedTasks(req, persistTarget)).toEqual([
                    expect.objectContaining({ id: 'cp-persist-1', status: 'running', text: 'Hel' }),
                ]);

                appendDeliveryEvent(task, { kind: 'head', data: { status: 200, headers: {} } });
                appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from('Hello world') });
                appendDeliveryEvent(task, { kind: 'end', data: null });

                await completePersistedTask(task, {
                    text: 'Hello world',
                    parsedTurn: {
                        text: 'Hello world',
                        reasoning: 'thinking...',
                        finishReason: 'end_turn',
                        citations: [{ url: 'https://example.com' }],
                    },
                    modelName: 'claude-sonnet',
                });

                expect(task.status).toBe('awaiting_ack');
                const state = getChatPersistenceState(task);
                expect(state.persistenceTimer).not.toBeNull();

                // WS ack MUST be ignored while externalAckRequired === true (Review Focus #3).
                expect(acknowledgeDeliveredTask(task, 3, 1)).toBe(false);
                expect(task.events).toHaveLength(3);

                // Auto-persist writes to chat jsonl and retains bounded replay events.
                const persisted = await persistTaskIfUnacked(task);
                expect(persisted).toBe(true);
                expect(task.persisted).toBe(true);
                expect(task.status).toBe('completed');
                expect(task.events).toHaveLength(3);
                expect(state.parsedTurn).toBeNull();

                const raw = await fs.readFile(path.join(chatsDir, 'Hero', 'session1.jsonl'), 'utf8');
                const lines = raw.trim().split('\n').map(l => JSON.parse(l));
                const savedMsg = lines.at(-1);
                expect(savedMsg.mes).toBe('Hello world');
                expect(savedMsg.extra).toMatchObject({
                    luker_pending_client_finalize: true,
                    reasoning: 'thinking...',
                    finish_reason: 'end_turn',
                });
                expect(savedMsg.extra.luker_generation_id).toBeUndefined();
            } finally {
                unsub();
            }
        } finally {
            flushChatBackups(backupsDir);
        }
    });

    test('explicit chat-write ack by id releases events, clears timers, and removes from active list', async () => {
        const persistTarget = { kind: 'group', id: 'grp-ack-1', char_name: 'Aria' };
        const req = {
            user: { profile: { handle: 'cp-bob' }, directories: {} },
            body: { model: 'gpt-4o' },
        };

        const task1 = createDeliveryTask(req, { taskId: 'cp-ack-by-id', endpoint: 'chat-completions' });
        attachChatPersistence(task1, { request: req, persistTarget });
        appendDeliveryEvent(task1, { kind: 'chunk', data: Buffer.from('one') });
        await completePersistedTask(task1, { text: 'one', parsedTurn: { text: 'one' } });

        const ackedIds = acknowledgePersistedTasksById(req, ['cp-ack-by-id']);
        expect(ackedIds).toEqual(['cp-ack-by-id']);
        expect(task1.status).toBe('completed');
        expect(task1.acked).toBe(true);
        expect(task1.events).toHaveLength(0);
        expect(getChatPersistenceState(task1).persistenceTimer).toBeNull();
        expect(getChatPersistenceState(task1).parsedTurn).toBeNull();
        expect(getActivePersistedTasks(req, persistTarget)).toEqual([]);
    });

    test('deferPersistedTask suspends fallback persistence across healthy multi-turn rounds and releasePersistedTaskDeferral resumes fallback persistence on disconnect', async () => {
        const tempRoot = (await currentScopeForResources().directory('cp-defer')).path;
        const chatsDir = path.join(tempRoot, 'chats');
        const groupChatsDir = path.join(tempRoot, 'group_chats');
        const backupsDir = path.join(tempRoot, 'backups');
        await fs.mkdir(chatsDir, { recursive: true });
        await fs.mkdir(groupChatsDir, { recursive: true });
        await fs.mkdir(backupsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir }),
        });
        const groupId = 'grp-defer-1';
        await fs.writeFile(path.join(groupChatsDir, `${groupId}.jsonl`), `${JSON.stringify({ chat_metadata: {} })}\n`, 'utf8');

        try {
            const persistTarget = { kind: 'group', id: groupId, char_name: 'Aria' };
            const req = {
                user: {
                    profile: { handle: 'cp-defer-user' },
                    directories: { root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir },
                },
                body: { model: 'gpt-4o', chat_completion_source: 'openai' },
            };
            const socketToken = { id: 'ws-1' };

            // Case A: Healthy multi-turn stays deferred well past grace period without premature server persistence.
            jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
            try {
                const taskA = createDeliveryTask(req, { taskId: 'cp-defer-healthy', endpoint: 'chat-completions' });
                attachChatPersistence(taskA, { request: req, persistTarget, ackGraceMs: 35 });
                await completePersistedTask(taskA, { text: 'round 1 partial', modelName: 'gpt-4o' });
                expect(deferPersistedTask(taskA, socketToken)).toBe(true);
                expect(getChatPersistenceState(taskA).persistenceTimer).toBeNull();

                await jest.advanceTimersByTimeAsync(80);
                expect(taskA.persisted).toBe(false);
                expect(taskA.status).toBe('awaiting_ack');

                // Final client save ACKs cleanly.
                expect(acknowledgePersistedTasksById(req, ['cp-defer-healthy'])).toEqual(['cp-defer-healthy']);
                expect(taskA.status).toBe('completed');
                expect(taskA.persisted).toBe(false);

                // Case B: Mid-turn disconnect releases deferral and server persists after grace period.
                const taskB = createDeliveryTask(req, { taskId: 'cp-defer-disconnect', endpoint: 'chat-completions' });
                attachChatPersistence(taskB, { request: req, persistTarget, ackGraceMs: 35 });
                await completePersistedTask(taskB, { text: 'recovered after drop', modelName: 'gpt-4o' });
                expect(deferPersistedTask(taskB, socketToken)).toBe(true);

                await jest.advanceTimersByTimeAsync(60);
                expect(taskB.persisted).toBe(false);

                let resolvePersistedStatus;
                const persistedDone = new Promise((resolve) => { resolvePersistedStatus = resolve; });
                const unsub = subscribeToTask(taskB.id, (p) => {
                    if (p.type === 'status' && p.status === 'completed') {
                        resolvePersistedStatus();
                    }
                });
                try {
                    expect(releasePersistedTaskDeferral(taskB, socketToken)).toBe(true);
                    expect(getChatPersistenceState(taskB).persistenceTimer).not.toBeNull();

                    await jest.advanceTimersByTimeAsync(40);
                    await persistedDone;
                } finally {
                    unsub();
                }
                expect(taskB.persisted).toBe(true);
                expect(taskB.status).toBe('completed');
            } finally {
                jest.useRealTimers();
            }

            const raw = await fs.readFile(path.join(groupChatsDir, `${groupId}.jsonl`), 'utf8');
            const savedLines = raw.trim().split('\n').map(l => JSON.parse(l));
            expect(savedLines.at(-1).mes).toBe('recovered after drop');
        } finally {
            flushChatBackups(backupsDir);
        }
    });

    test('onReset and failDeliveryTask clear persistence timers and drop stale state cleanly', async () => {
        const persistTarget = { kind: 'group', id: 'grp-clean-1' };
        const req = {
            user: { profile: { handle: 'cp-carol' }, directories: {} },
            body: { model: 'gpt-4o' },
        };
        const task = createDeliveryTask(req, { taskId: 'cp-clean-1', endpoint: 'chat-completions' });
        attachChatPersistence(task, { request: req, persistTarget });
        syncPersistedTaskPreview(task, { text: 'draft' });
        notifyTaskTextProgress(task);
        await completePersistedTask(task, { text: 'draft', parsedTurn: { text: 'draft' } });
        expect(getChatPersistenceState(task).persistenceTimer).not.toBeNull();

        // Recycling taskId resets persistence state cleanly.
        createDeliveryTask(req, { taskId: 'cp-clean-1', endpoint: 'chat-completions' });
        expect(getChatPersistenceState(task)).toBeNull();
        expect(getTaskDisplayText(task)).toBe('');
        expect(getActivePersistedTasks(req, persistTarget)).toEqual([]);

        // awaiting_ack protects completed output from late failDeliveryTask clobbering,
        // while an explicit allowFromPersisting failure or reset clears persistence state.
        const task2 = createDeliveryTask(req, { taskId: 'cp-clean-2', endpoint: 'chat-completions' });
        attachChatPersistence(task2, { request: req, persistTarget });
        await completePersistedTask(task2, { text: 'draft2', parsedTurn: { text: 'draft2' } });
        const timerBeforeFail = getChatPersistenceState(task2).persistenceTimer;
        expect(timerBeforeFail).not.toBeNull();
        failDeliveryTask(task2, 'late error');
        expect(task2.status).toBe('awaiting_ack');
        expect(getChatPersistenceState(task2).persistenceTimer).toBe(timerBeforeFail);

        // Failing during persisting clears timer & parsedTurn.
        task2.status = 'persisting';
        failDeliveryTask(task2, 'disk write failed', { allowFromPersisting: true });
        expect(getChatPersistenceState(task2).persistenceTimer).toBeNull();
        expect(getChatPersistenceState(task2).parsedTurn).toBeNull();
    });

    test('notifyTaskTextProgress throttles bursts with leading + trailing edge and cancels pending trailing frame on terminal transition', async () => {
        jest.useFakeTimers();
        const persistTarget = { kind: 'group', id: 'grp-throttle-1' };
        const req = {
            user: { profile: { handle: 'cp-throttle' }, directories: {} },
            body: { model: 'gpt-4o' },
        };
        const task = createDeliveryTask(req, { taskId: 'cp-throttle-1', endpoint: 'chat-completions' });
        attachChatPersistence(task, { request: req, persistTarget });
        const received = [];
        const unsub = subscribeToTask(task.id, p => { if (p.type === 'status') received.push(p); });
        try {
            syncPersistedTaskPreview(task, { text: 'a' });
            syncPersistedTaskPreview(task, { text: 'a' }); // dedup unchanged
            syncPersistedTaskPreview(task, { text: 'ab' });
            await jest.advanceTimersByTimeAsync(50);
            syncPersistedTaskPreview(task, { text: 'abc' });
            expect(received).toHaveLength(1);
            expect(received[0].text).toBe('a');

            await jest.advanceTimersByTimeAsync(300);
            expect(received).toHaveLength(2);
            expect(received[1].text).toBe('abc');

            // Pending trailing timer is cancelled when task leaves running.
            syncPersistedTaskPreview(task, { text: 'abcd' });
            syncPersistedTaskPreview(task, { text: 'abcde' });
            failDeliveryTask(task, 'upstream gone');
            await jest.advanceTimersByTimeAsync(400);
            expect(received.at(-1)).toMatchObject({ status: 'failed', error: 'upstream gone' });
            expect(received.filter(f => f.status === 'running').map(f => f.text)).toEqual(['a', 'abc']);
        } finally {
            unsub();
            jest.useRealTimers();
        }
    });

    test('persists refusal-only replies and creates chat backups for solo and group chats', async () => {
        const tempRoot = (await currentScopeForResources().directory('cp-refusal-backup')).path;
        const chatsDir = path.join(tempRoot, 'chats');
        const groupChatsDir = path.join(tempRoot, 'group_chats');
        const backupsDir = path.join(tempRoot, 'backups');
        await fs.mkdir(path.join(chatsDir, 'Iris'), { recursive: true });
        await fs.mkdir(groupChatsDir, { recursive: true });
        await fs.mkdir(backupsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir }),
        });

        try {
            const soloFile = path.join(chatsDir, 'Iris', 'solo-chat.jsonl');
            await fs.writeFile(soloFile, `${JSON.stringify({ chat_metadata: {} })}\n`, 'utf8');
            const soloReq = {
                user: { profile: { handle: 'cp-backup' }, directories: { root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir } },
                body: { model: 'gpt-5', chat_completion_source: 'openai' },
            };
            const soloTask = createDeliveryTask(soloReq, { taskId: 'cp-solo-backup-1', endpoint: 'chat-completions' });
            attachChatPersistence(soloTask, {
                request: soloReq,
                persistTarget: { kind: 'character', avatar_url: 'Iris.png', file_name: 'solo-chat.jsonl', char_name: 'Iris' },
            });
            await completePersistedTask(soloTask, { text: 'Solo persisted.', modelName: 'gpt-5' });
            expect(await persistTaskIfUnacked(soloTask)).toBe(true);

            const groupId = 'group-refusal-backup';
            const groupFile = path.join(groupChatsDir, `${groupId}.jsonl`);
            await fs.writeFile(groupFile, `${JSON.stringify({ chat_metadata: {} })}\n`, 'utf8');
            const groupTask = createDeliveryTask(soloReq, { taskId: 'cp-group-refusal-1', endpoint: 'chat-completions' });
            attachChatPersistence(groupTask, {
                request: soloReq,
                persistTarget: { kind: 'group', id: groupId, char_name: 'Iris' },
            });
            await completePersistedTask(groupTask, {
                text: '',
                parsedTurn: {
                    text: '',
                    refusal: 'I cannot fulfill that request.',
                    finishReason: 'content_filter',
                    nativeContentBlocks: [{ type: 'text', text: '' }],
                    usage: { completion_tokens: 18 },
                },
                modelName: 'gpt-5',
            });
            expect(await persistTaskIfUnacked(groupTask)).toBe(true);

            const groupLines = (await fs.readFile(groupFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
            expect(groupLines.at(-1).mes).toBe('I cannot fulfill that request.');
            expect(groupLines.at(-1).extra).toMatchObject({
                refusal: 'I cannot fulfill that request.',
                finish_reason: 'content_filter',
                token_count: 18,
            });

            const backupFiles = await fs.readdir(backupsDir);
            expect(backupFiles.some(f => f.startsWith('chat_iris_') && f.endsWith('.jsonl'))).toBe(true);
            expect(backupFiles.some(f => f.startsWith('chat_group_refusal_backup_') && f.endsWith('.jsonl'))).toBe(true);
        } finally {
            flushChatBackups(backupsDir);
        }
    });

    test('completePersistedTask allows explicit empty string to clear masked raw plain-text trigger text (C1)', async () => {
        const persistTarget = { kind: 'group', id: 'grp-empty-plain-text-1' };
        const req = {
            user: { profile: { handle: 'cp-c1' }, directories: {} },
            body: { model: 'gpt-4o' },
        };
        const task = createDeliveryTask(req, { taskId: 'cp-c1-1', endpoint: 'chat-completions' });
        attachChatPersistence(task, { request: req, persistTarget });

        syncPersistedTaskPreview(task, {
            text: '<trigger><function_calls><invoke name="tool"/></function_calls></trigger>',
            plainTextMaskActive: true,
            plainTextVisibleText: '',
        });
        expect(getTaskDisplayText(task)).toBe('');

        await completePersistedTask(task, { text: '', modelName: 'gpt-4o' });
        expect(getTaskDisplayText(task)).toBe('');
        expect(getChatPersistenceState(task).text).toBe('');

        // Unacked persistence must see empty text and NOT persist raw XML.
        const persisted = await persistTaskIfUnacked(task);
        expect(persisted).toBe(false);
        expect(task.status).toBe('completed');
        expect(task.persisted).toBe(false);
    });

    test('active/ack entry points prune expired terminal tasks beyond 2h TTL while retaining non-terminal tasks (C2)', () => {
        const persistTarget = { kind: 'group', id: 'grp-ttl-prune-1' };
        const req = {
            user: { profile: { handle: 'cp-c2' }, directories: {} },
            body: { model: 'gpt-4o' },
        };
        const expiredTerminal = createDeliveryTask(req, { taskId: 'cp-c2-terminal-1', endpoint: 'chat-completions' });
        attachChatPersistence(expiredTerminal, { request: req, persistTarget });
        failDeliveryTask(expiredTerminal, 'upstream error');
        expiredTerminal.updatedAt = Date.now() - (3 * 60 * 60 * 1000);

        const runningTask = createDeliveryTask(req, { taskId: 'cp-c2-active-1', endpoint: 'chat-completions' });
        attachChatPersistence(runningTask, { request: req, persistTarget });
        runningTask.updatedAt = Date.now() - (3 * 60 * 60 * 1000);

        expect(getActivePersistedTasks(req, persistTarget).map(t => t.id)).toEqual(['cp-c2-active-1']);
        expect(getChatPersistenceState(expiredTerminal)).toBeNull();
        expect(getChatPersistenceState(runningTask)).not.toBeNull();
        failDeliveryTask(runningTask, 'done');

        const awaitingTask = createDeliveryTask(req, { taskId: 'cp-c2-ack-1', endpoint: 'chat-completions' });
        attachChatPersistence(awaitingTask, { request: req, persistTarget });
        awaitingTask.status = 'awaiting_ack';
        awaitingTask.updatedAt = Date.now() - (3 * 60 * 60 * 1000);
        expect(acknowledgePersistedTasksById(req, [awaitingTask.id])).toEqual([awaitingTask.id]);
        awaitingTask.updatedAt = Date.now() - (3 * 60 * 60 * 1000);
        expect(getActivePersistedTasks(req, persistTarget)).toEqual([]);
        expect(getChatPersistenceState(awaitingTask)).toBeNull();
    });

    test('failing or cancelling during active plain-text mask preserves safe visible prefix instead of raw trigger text (C3)', () => {
        const persistTarget = { kind: 'group', id: 'grp-mask-abort-1' };
        const req = {
            user: { profile: { handle: 'cp-c3' }, directories: {} },
            body: { model: 'gpt-4o' },
        };
        const task = createDeliveryTask(req, { taskId: 'cp-c3-1', endpoint: 'chat-completions' });
        attachChatPersistence(task, { request: req, persistTarget });
        const statusFrames = [];
        const unsub = subscribeToTask(task.id, (p) => {
            if (p.type === 'status') statusFrames.push(p);
        });
        try {
            syncPersistedTaskPreview(task, {
                text: 'Safe prefix <trigger><invoke name="secret">',
                plainTextMaskActive: true,
                plainTextVisibleText: 'Safe prefix ',
            });
            failDeliveryTask(task, 'aborted by client');

            expect(getTaskDisplayText(task)).toBe('Safe prefix ');
            const terminalFrame = statusFrames.at(-1);
            expect(terminalFrame).toMatchObject({ status: 'failed', text: 'Safe prefix ' });
        } finally {
            unsub();
        }
    });

    test('persistTaskIfUnacked skips cancelled task before write and cancel during active persist awaits real completion', async () => {
        const tempRoot = (await currentScopeForResources().directory('cp-cancel-fence')).path;
        const chatsDir = path.join(tempRoot, 'chats');
        const groupChatsDir = path.join(tempRoot, 'group_chats');
        const backupsDir = path.join(tempRoot, 'backups');
        await fs.mkdir(chatsDir, { recursive: true });
        await fs.mkdir(groupChatsDir, { recursive: true });
        await fs.mkdir(backupsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir }),
        });
        const groupId = 'grp-cancel-fence';
        const groupFile = path.join(groupChatsDir, `${groupId}.jsonl`);
        await fs.writeFile(groupFile, `${JSON.stringify({ chat_metadata: {} })}\n`, 'utf8');

        try {
            const req = {
                user: {
                    profile: { handle: 'cp-fence-alice' },
                    directories: { root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir },
                },
                body: { model: 'gpt-4o', chat_completion_source: 'openai' },
            };
            const persistTarget = { kind: 'group', id: groupId, char_name: 'Aria' };

            // 1) Cancelled while running -> must never write to disk.
            const preCancelled = createDeliveryTask(req, { taskId: 'cp-fence-pre-cancel', endpoint: 'chat-completions' });
            attachChatPersistence(preCancelled, { request: req, persistTarget });
            const preCancelRes = await cancelDeliveryTaskForRequest(req, 'cp-fence-pre-cancel');
            expect(preCancelRes).toMatchObject({ ok: true, cancelled: true, persisted: false });
            expect(await persistTaskIfUnacked(preCancelled)).toBe(false);

            const afterPreCancel = (await fs.readFile(groupFile, 'utf8')).trim().split('\n');
            expect(afterPreCancel).toHaveLength(1);

            // 1b) Cancel invoked during awaiting_ack -> idempotent alreadyCompleted,
            // preserves awaiting_ack status and persistenceTimer so disk write succeeds.
            const awaitingTask = createDeliveryTask(req, { taskId: 'cp-fence-awaiting-ack', endpoint: 'chat-completions' });
            attachChatPersistence(awaitingTask, { request: req, persistTarget });
            await completePersistedTask(awaitingTask, { text: 'already finished before abort', modelName: 'gpt-4o' });
            const timerBefore = getChatPersistenceState(awaitingTask).persistenceTimer;
            expect(timerBefore).not.toBeNull();
            const awaitingCancelRes = await cancelDeliveryTaskForRequest(req, 'cp-fence-awaiting-ack');
            expect(awaitingCancelRes).toMatchObject({ ok: true, cancelled: false, alreadyCompleted: true });
            expect(awaitingTask.status).toBe('awaiting_ack');
            expect(getChatPersistenceState(awaitingTask).persistenceTimer).toBe(timerBefore);
            clearTimeout(timerBefore);

            // 2) Cancel invoked concurrently while persistTaskIfUnacked is already persisting ->
            // waits for disk write and reports accurate persisted:true, cancelled:false.
            const midPersist = createDeliveryTask(req, { taskId: 'cp-fence-mid-persist', endpoint: 'chat-completions' });
            attachChatPersistence(midPersist, { request: req, persistTarget });
            await completePersistedTask(midPersist, { text: 'committed on disk', modelName: 'gpt-4o' });

            const persistPromise = persistTaskIfUnacked(midPersist);
            expect(midPersist.status).toBe('persisting');
            const midCancelRes = await cancelDeliveryTaskForRequest(req, 'cp-fence-mid-persist');
            expect(await persistPromise).toBe(true);

            expect(midCancelRes).toMatchObject({ ok: true, cancelled: false, persisted: true });
            expect(midPersist.status).toBe('completed');
            expect(midPersist.persisted).toBe(true);

            const savedLines = (await fs.readFile(groupFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
            expect(savedLines.at(-1).mes).toBe('committed on disk');
        } finally {
            flushChatBackups(backupsDir);
        }
    });

    test('releases parsedTurn on WS ack_persist completion and reconciles concurrent client save/append races without false persisted or failed status', async () => {
        const tempRoot = (await currentScopeForResources().directory('cp-save-races')).path;
        const chatsDir = path.join(tempRoot, 'chats');
        const groupChatsDir = path.join(tempRoot, 'group_chats');
        const backupsDir = path.join(tempRoot, 'backups');
        await fs.mkdir(path.join(chatsDir, 'Luna'), { recursive: true });
        await fs.mkdir(groupChatsDir, { recursive: true });
        await fs.mkdir(backupsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir }),
        });

        const owner = {
            handle: 'cp-race-alice',
            directories: { root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir },
        };
        const req = {
            user: {
                profile: { handle: owner.handle },
                directories: owner.directories,
            },
            body: { model: 'claude-sonnet', chat_completion_source: 'claude' },
        };

        try {
            // 1) WS ack_persist (`acknowledgeExternalTaskPersistence`) releases `state.parsedTurn` while preserving tool-call completion flag.
            const wsAckTask = createDeliveryTask(req, { taskId: 'cp-ws-ack-parsed-turn', endpoint: 'chat-completions' });
            attachChatPersistence(wsAckTask, {
                request: req,
                persistTarget: { kind: 'character', avatar_url: 'Luna.png', file_name: 'race1.jsonl', char_name: 'Luna' },
            });
            await completePersistedTask(wsAckTask, {
                text: '',
                toolCallPreview: 'Calling search...',
                parsedTurn: {
                    text: '',
                    toolCalls: [{ id: 'tc_1', type: 'function', function: { name: 'search', arguments: '{}' } }],
                    nativeContentBlocks: [{ type: 'tool_use', id: 'tc_1', name: 'search', input: {} }],
                },
            });
            expect(getChatPersistenceState(wsAckTask).parsedTurn).not.toBeNull();
            expect(acknowledgeExternalTaskPersistence(wsAckTask, 1)).toBe(true);
            expect(wsAckTask.status).toBe('completed');
            expect(getChatPersistenceState(wsAckTask).parsedTurn).toBeNull();
            expect(getTaskDisplayText(wsAckTask)).toBe('');

            // 2) Concurrent client append/patch wrote the generation ID first -> persistTaskIfUnacked must NOT falsely set task.persisted = true.
            await saveChat(
                owner,
                { isGroup: false, charDir: 'Luna', avatarUrl: 'Luna.png', name: 'race1' },
                { chatData: [{ chat_metadata: {} }, { name: 'User', is_user: true, mes: 'Hi' }], force: true },
            );
            const initialRead = await getChat(owner, { isGroup: false, charDir: 'Luna', avatarUrl: 'Luna.png', name: 'race1' });
            const initialIntegrity = initialRead.integrity;

            const dedupTask = createDeliveryTask(req, { taskId: 'cp-race-dedup-1', endpoint: 'chat-completions' });
            attachChatPersistence(dedupTask, {
                request: req,
                persistTarget: {
                    kind: 'character',
                    avatar_url: 'Luna.png',
                    file_name: 'race1.jsonl',
                    char_name: 'Luna',
                    integrity: initialIntegrity,
                },
            });
            await completePersistedTask(dedupTask, { text: 'raw server reply', modelName: 'claude-sonnet' });

            // Client append commits first with incomingGenerationId === dedupTask.id.
            const clientAppend = await appendMessages(
                owner,
                { isGroup: false, charDir: 'Luna', avatarUrl: 'Luna.png', name: 'race1' },
                {
                    messages: [{ name: 'Luna', is_user: false, mes: 'client macroed reply', extra: {} }],
                    chatMetadata: {},
                    integrity: initialIntegrity,
                    incomingGenerationId: dedupTask.id,
                },
            );
            expect(clientAppend.appended).toBe(1);

            // Server fallback timer fires before acknowledgePersistedTasksById runs.
            const serverPersisted = await persistTaskIfUnacked(dedupTask);
            expect(serverPersisted).toBe(false);
            expect(dedupTask.persisted).toBe(false);
            expect(dedupTask.acked).toBe(true);
            expect(dedupTask.status).toBe('completed');

            // 3) Client full saveChat appends the reply right before persistTaskIfUnacked runs ->
            // body-anchor conflict is reconciled to completed/acked when acknowledgePersistedTasksById runs.
            const preSaveRead = await getChat(owner, { isGroup: false, charDir: 'Luna', avatarUrl: 'Luna.png', name: 'race1' });
            const staleIntegrity = preSaveRead.integrity;
            const saveRacePersistTarget = {
                kind: 'character',
                avatar_url: 'Luna.png',
                file_name: 'race1.jsonl',
                char_name: 'Luna',
                integrity: staleIntegrity,
            };
            const saveRaceAnchor = await captureChatBodyAnchor({ request: req, persistTarget: saveRacePersistTarget });

            const saveRaceTask = createDeliveryTask(req, { taskId: 'cp-race-save-after-fail', endpoint: 'chat-completions' });
            attachChatPersistence(saveRaceTask, {
                request: req,
                persistTarget: saveRacePersistTarget,
                bodyAnchor: saveRaceAnchor,
            });
            await completePersistedTask(saveRaceTask, { text: 'raw server reply before client macro', modelName: 'claude-sonnet' });

            await saveChat(
                owner,
                { isGroup: false, charDir: 'Luna', avatarUrl: 'Luna.png', name: 'race1' },
                {
                    chatData: [
                        { chat_metadata: { integrity: staleIntegrity } },
                        ...preSaveRead.body,
                        { name: 'Luna', is_user: false, mes: 'reply saved via full save' },
                    ],
                },
            );

            // Fallback runs during saveChat's post-lock window and hits body-anchor conflict.
            expect(await persistTaskIfUnacked(saveRaceTask)).toBe(false);
            expect(saveRaceTask.status).toBe('failed');

            // Route finishes and acknowledges the generation id.
            expect(acknowledgePersistedTasksById(req, [saveRaceTask.id])).toEqual([saveRaceTask.id]);
            expect(saveRaceTask.status).toBe('completed');
            expect(saveRaceTask.error).toBe('');
            expect(saveRaceTask.persisted).toBe(false);
            expect(saveRaceTask.acked).toBe(true);

            // 4) Client acknowledgePersistedTasksById arrives WHILE persistTaskIfUnacked is in-flight ->
            // in-flight write conflict converges directly to completed/acked instead of failed.
            const preInFlightRead = await getChat(owner, { isGroup: false, charDir: 'Luna', avatarUrl: 'Luna.png', name: 'race1' });
            const staleInFlightIntegrity = preInFlightRead.integrity;
            const inFlightPersistTarget = {
                kind: 'character',
                avatar_url: 'Luna.png',
                file_name: 'race1.jsonl',
                char_name: 'Luna',
                integrity: staleInFlightIntegrity,
            };
            const inFlightAnchor = await captureChatBodyAnchor({ request: req, persistTarget: inFlightPersistTarget });

            const inFlightTask = createDeliveryTask(req, { taskId: 'cp-race-inflight-ack', endpoint: 'chat-completions' });
            attachChatPersistence(inFlightTask, {
                request: req,
                persistTarget: inFlightPersistTarget,
                bodyAnchor: inFlightAnchor,
            });
            await completePersistedTask(inFlightTask, { text: 'raw inflight server reply', modelName: 'claude-sonnet' });

            await saveChat(
                owner,
                { isGroup: false, charDir: 'Luna', avatarUrl: 'Luna.png', name: 'race1' },
                {
                    chatData: [
                        { chat_metadata: { integrity: staleInFlightIntegrity } },
                        ...preInFlightRead.body,
                        { name: 'Luna', is_user: false, mes: 'inflight reply' },
                    ],
                },
            );

            const inFlightPersist = persistTaskIfUnacked(inFlightTask);
            expect(inFlightTask.status).toBe('persisting');
            expect(acknowledgePersistedTasksById(req, [inFlightTask.id])).toEqual([inFlightTask.id]);
            expect(await inFlightPersist).toBe(false);
            expect(inFlightTask.status).toBe('completed');
            expect(inFlightTask.error).toBe('');
            expect(inFlightTask.persisted).toBe(false);
            expect(inFlightTask.acked).toBe(true);
        } finally {
            flushChatBackups(backupsDir);
        }
    });

    test('metadata-only writes keep integrity stable and allow active persisted tasks without masking body divergence', async () => {
        const tempRoot = (await currentScopeForResources().directory('cp-meta-rotate')).path;
        const chatsDir = path.join(tempRoot, 'chats');
        const groupChatsDir = path.join(tempRoot, 'group_chats');
        const backupsDir = path.join(tempRoot, 'backups');
        await fs.mkdir(path.join(chatsDir, 'Seraphina'), { recursive: true });
        await fs.mkdir(groupChatsDir, { recursive: true });
        await fs.mkdir(backupsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir }),
        });

        const owner = {
            handle: 'cp-meta-alice',
            directories: { root: tempRoot, chats: chatsDir, groupChats: groupChatsDir, backups: backupsDir },
        };
        const req = {
            user: {
                profile: { handle: owner.handle },
                directories: owner.directories,
            },
            body: { model: 'mock-gpt-4o', chat_completion_source: 'custom' },
        };

        try {
            // 1) Solo chat: reopened tab patches chat_metadata (variables, note_*, last_user_persona)
            // while a generation is active. Metadata writes preserve integrity and leave bodyAnchor valid.
            await saveChat(
                owner,
                { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' },
                { chatData: [{ chat_metadata: {} }, { name: 'User', is_user: true, mes: 'Please stream slowly.' }], force: true },
            );
            const soloInitial = await getChat(owner, { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' });
            const soloPersistTarget = {
                kind: 'character',
                avatar_url: 'Seraphina.PNG',
                file_name: 'solo-meta.jsonl',
                char_name: 'Seraphina',
                integrity: soloInitial.integrity,
            };
            const soloAnchor = await captureChatBodyAnchor({ request: req, persistTarget: soloPersistTarget });

            const soloTask = createDeliveryTask(req, { taskId: 'cp-meta-solo-1', endpoint: 'chat-completions' });
            attachChatPersistence(soloTask, {
                request: req,
                persistTarget: soloPersistTarget,
                bodyAnchor: soloAnchor,
            });

            const patchRes = await patchMetadata(
                owner,
                { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' },
                {
                    operations: [
                        { op: 'add', path: '/variables', value: {} },
                        { op: 'add', path: '/last_user_persona', value: { avatar: 'user-default.png', name: 'User' } },
                    ],
                    integrity: soloInitial.integrity,
                },
            );
            expect(patchRes.integrity).toBe(soloInitial.integrity);

            const updateRes = await updateMetadata(
                owner,
                { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' },
                {
                    chatMetadata: { note_prompt: 'Keep watch.' },
                    integrity: patchRes.integrity,
                },
            );
            expect(updateRes.integrity).toBe(soloInitial.integrity);

            await completePersistedTask(soloTask, { text: 'chunk01 chunk20', modelName: 'mock-gpt-4o' });
            expect(await persistTaskIfUnacked(soloTask)).toBe(true);
            expect(soloTask.status).toBe('completed');
            expect(soloTask.persisted).toBe(true);

            const soloAfter = await getChat(owner, { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' });
            expect(soloAfter.integrity).toBe(soloInitial.integrity);
            expect(soloAfter.body.at(-1).mes).toBe('chunk01 chunk20');
            expect(soloAfter.header.chat_metadata.note_prompt).toBe('Keep watch.');
            expect(soloAfter.header.chat_metadata.last_user_persona).toEqual({ avatar: 'user-default.png', name: 'User' });

            // 2) Group chat: patchMetadata while task is active -> integrity stays stable and persistence succeeds.
            await saveChat(
                owner,
                { isGroup: true, groupId: 'grp-meta' },
                { chatData: [{ chat_metadata: {} }, { name: 'User', is_user: true, mes: 'Hello group' }], force: true },
            );
            const groupInitial = await getChat(owner, { isGroup: true, groupId: 'grp-meta' });
            const groupPersistTarget = {
                kind: 'group',
                id: 'grp-meta',
                char_name: 'Seraphina',
                integrity: groupInitial.integrity,
            };
            const groupAnchor = await captureChatBodyAnchor({ request: req, persistTarget: groupPersistTarget });

            const groupTask = createDeliveryTask(req, { taskId: 'cp-meta-group-1', endpoint: 'chat-completions' });
            attachChatPersistence(groupTask, {
                request: req,
                persistTarget: groupPersistTarget,
                bodyAnchor: groupAnchor,
            });

            await patchMetadata(
                owner,
                { isGroup: true, groupId: 'grp-meta' },
                {
                    operations: [{ op: 'add', path: '/note_depth', value: 4 }],
                    integrity: groupInitial.integrity,
                },
            );
            await completePersistedTask(groupTask, { text: 'group recovered reply', modelName: 'mock-gpt-4o' });
            expect(await persistTaskIfUnacked(groupTask)).toBe(true);
            expect(groupTask.status).toBe('completed');
            const groupAfter = await getChat(owner, { isGroup: true, groupId: 'grp-meta' });
            expect(groupAfter.integrity).toBe(groupInitial.integrity);
            expect(groupAfter.body.at(-1).mes).toBe('group recovered reply');
            expect(groupAfter.header.chat_metadata.note_depth).toBe(4);

            // 3) Security/invariant check: if a body write diverged the chat first
            // and THEN a metadata patch ran, a stale task anchored before the body
            // write MUST still fail with a write conflict.
            const baseBeforeBody = await getChat(owner, { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' });
            const stalePersistTarget = {
                kind: 'character',
                avatar_url: 'Seraphina.png',
                file_name: 'solo-meta.jsonl',
                char_name: 'Seraphina',
                integrity: baseBeforeBody.integrity,
            };
            const staleAnchor = await captureChatBodyAnchor({ request: req, persistTarget: stalePersistTarget });
            const staleTask = createDeliveryTask(req, { taskId: 'cp-meta-diverged-body', endpoint: 'chat-completions' });
            attachChatPersistence(staleTask, {
                request: req,
                persistTarget: stalePersistTarget,
                bodyAnchor: staleAnchor,
            });
            await completePersistedTask(staleTask, { text: 'stale diverged reply', modelName: 'mock-gpt-4o' });

            const bodyWrite = await appendMessages(
                owner,
                { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' },
                {
                    messages: [{ name: 'User', is_user: true, mes: 'Different branch turn' }],
                    integrity: baseBeforeBody.integrity,
                },
            );
            await patchMetadata(
                owner,
                { isGroup: false, charDir: 'Seraphina', avatarUrl: 'Seraphina.png', name: 'solo-meta' },
                {
                    operations: [{ op: 'add', path: '/note_interval', value: 2 }],
                    integrity: bodyWrite.integrity,
                },
            );

            expect(await persistTaskIfUnacked(staleTask)).toBe(false);
            expect(staleTask.status).toBe('failed');
            expect(staleTask.persisted).toBe(false);
            expect(staleTask.error).toMatch(/patch|conflict/i);
        } finally {
            flushChatBackups(backupsDir);
        }
    });
});
