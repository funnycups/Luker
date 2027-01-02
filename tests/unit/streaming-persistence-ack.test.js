// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, expect, jest, test } from '@jest/globals';

import { createChatPersistenceController } from '../../public/scripts/chats/persistence.js';
import { createChatStateClient } from '../../public/scripts/chats/state-client.js';
import { shouldUseLukerServerPersistenceForType } from '../../public/scripts/generation/recovery-client.js';
import { createStreamingProcessorClass } from '../../public/scripts/generation/streaming-processor.js';
import { createChatIntegrityStore } from '../../public/scripts/lib/chat-integrity-recovery.js';
import { resetAllRuntimeStores, setCharacters, setChat, setChatMetadata, setMainApi, setThisChid } from '../../public/scripts/state/index.js';
import { flushChatBackups } from '../../src/chats/backups.js';
import { router as chatsRouter } from '../../src/endpoints/chats.js';
import {
    acknowledgePersistedTasksById,
    attachChatPersistence,
    captureChatBodyAnchor,
    completePersistedTask,
    persistTaskIfUnacked,
} from '../../src/luker-dispatch/chat-persistence.js';
import { initStorage } from '../../src/storage/index.js';
import { createDeliveryTask } from '../../src/ws-delivery/task-store.js';
import { currentScopeForResources } from '../harness/storage-scope.js';

afterEach(() => resetAllRuntimeStores());

// Dispatch to the real chat routes without a listening socket. A successful
// patch response alone does not mean the generation was acknowledged.
function post(user, url, body) {
    return new Promise((resolve, reject) => {
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            send(value) { resolve(Response.json(value, { status: this.statusCode })); },
            sendStatus(code) { this.status(code).send({}); },
        };
        chatsRouter.handle({ method: 'POST', url, user, body, headers: {} }, res,
            error => reject(error ?? new Error(`Unhandled chat route: ${url}`)));
    });
}

async function createFixture() {
    const { path: root } = await currentScopeForResources().directory('stream-ack');
    const directories = { root, chats: path.join(root, 'chats'), backups: path.join(root, 'backups') };
    await mkdir(path.join(directories.chats, 'Hero'), { recursive: true });
    await mkdir(directories.backups);
    await initStorage({ mode: 'fs', directoriesByHandle: () => directories });

    const user = { profile: { handle: 'stream-test' }, directories };
    const key = { avatar_url: 'Hero.png', file_name: 'room' };
    const question = { name: 'User', is_user: true, is_system: false, mes: 'question' };
    const seed = await post(user, '/save', {
        ...key, new_chat: true,
        chat: [{ user_name: 'User', character_name: 'Hero', chat_metadata: {} }, question],
    });
    expect(seed.status).toBe(200);
    const { integrity } = await seed.json();
    expect(integrity).toBeTruthy();
    const request = { user, body: { chat_completion_source: 'openai' } };
    const persistTarget = { ...key, kind: 'character', char_name: 'Hero', integrity };
    const bodyAnchor = await captureChatBodyAnchor({ request, persistTarget });
    expect(bodyAnchor.messageCount).toBe(1);

    const reply = {
        name: 'Hero', is_user: false, is_system: false, mes: 'partial', extra: { plugin: 'retained' },
        send_date: new Date(), gen_started: new Date(),
    };
    const metadata = { integrity };
    setMainApi('openai');
    setCharacters([{ name: 'Hero', avatar: key.avatar_url, chat: key.file_name }]);
    setThisChid(0);
    setChatMetadata(metadata);
    setChat([question, reply]);
    const host = {
        getSelectedGroup: () => null,
        getCurrentChatId: () => key.file_name,
        getCharacterName: character => character.name,
        getRequestHeaders: () => ({}),
        chatIntegrityStore: createChatIntegrityStore({
            getActiveTarget: () => ({ ...key, is_group: false }),
            getLiveChatMetadata: () => metadata,
        }),
        fetchImpl: (url, init) => post(user, url.replace('/api/chats', ''), JSON.parse(init.body)),
        saveTokenCacheDebounced: jest.fn(),
        saveItemizedPromptsDebounced: jest.fn(),
        isChatTransitionInProgress: () => false,
        toastr: { error: jest.fn() },
        t: String.raw,
    };
    const client = createChatStateClient(host);
    const target = client.resolveChatStateTarget();
    client.seedChatMessageSnapshot(target, [question]);
    client.seedChatMetadataSnapshot(target, metadata);
    const controller = createChatPersistenceController({ ...host, ...client });
    const task = createDeliveryTask(request, { taskId: randomUUID(), endpoint: 'chat-completions' });
    attachChatPersistence(task, { request, persistTarget, bodyAnchor });
    return { request, task, controller, reply, read: async () => (await post(user, '/get', key)).json() };
}

test.each(['none', 'identical', 'extra only', 'partial'])('stream ACK after early plugin save: %s', async mode => {
    const { request, task, controller, reply, read } = await createFixture();
    try {
        await completePersistedTask(task, { text: 'final' });
        expect(task.status).toBe('awaiting_ack');

        // Simulate a plugin observing an earlier preview, the last frame before
        // finish_reason is stamped, or the final redraw before append is queued.
        let earlySave;
        const save = () => { earlySave = controller.saveChatConditional(); };
        const events = [];
        const emit = (name, id) => events.push([name, id, task.acked]);
        const Processor = createStreamingProcessorClass({
            getPowerUser: () => ({}),
            getChatTransitionEpoch: () => 1,
            shouldUseLukerServerPersistenceForType,
            getLastLukerGenerationIdForApi: () => task.id,
            isLastLukerReplyPersistedByServerForApi: () => false,
            getChatElement: () => ({ find: () => null }),
            finalizeAssistantMessageCore: () => { if (mode === 'identical') queueMicrotask(save); },
            appendChatMessages: controller.appendChatMessages,
            saveChatConditional: controller.saveChatConditional,
            eventSource: { emit },
            logLukerPersistenceDebug: jest.fn(),
            addCopyToCodeBlocks: jest.fn(),
            syncMesToSwipe: jest.fn(),
            saveLogprobsForActiveMessage: jest.fn(),
            unblockGeneration: jest.fn(),
            updateSwipeCounter: jest.fn(),
            playMessageSound: jest.fn(),
            notifyMessageComplete: jest.fn(),
        });
        // Bypass the DOM-bound constructor, retaining the real finish and save logic.
        const stream = Object.assign(Object.create(Processor.prototype), {
            type: 'normal', messageId: 1, chatEpoch: 1, finishReason: 'stop',
            abortController: new AbortController(), messageLogprobs: [],
            reasoningHandler: { finish: jest.fn() },
            onProgressStreaming: async (_id, text) => {
                reply.mes = text;
                if (mode === 'extra only') queueMicrotask(save);
            },
        });
        if (mode === 'partial') save();
        await stream.onFinishStreaming(1, 'final');
        expect(await earlySave).toBe(mode === 'none' ? undefined : true);

        const atFinish = { status: task.status, acked: task.acked };
        await persistTaskIfUnacked(task); // run the grace-period fallback without sleeping
        const [, ...messages] = await read();
        expect(messages).toHaveLength(2);
        expect(messages[1]).toMatchObject({ mes: 'final', extra: { plugin: 'retained', finish_reason: 'stop' } });
        expect(atFinish).toEqual({ status: 'completed', acked: true });
        expect(task.status).toBe('completed');
        expect(events).toEqual([
            ['message_received', 1, true],
            ['character_message_rendered', 1, true],
        ]);
    } finally {
        acknowledgePersistedTasksById(request, [task.id]);
        await flushChatBackups(request.user.directories.backups);
    }
});
