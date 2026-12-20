// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from '@jest/globals';
import { flushChatBackups } from '../../src/chats/backups.js';
import { initStorage, getChatRepo, getStorageEngine } from '../../src/storage/index.js';
import {
    createDeliveryTask,
    failDeliveryTask,
    markDeliveryTaskPersisted,
    completeDeliveryTask,
} from '../../src/ws-delivery/task-store.js';
import {
    createTextStreamState,
    feedTextStreamChunk,
    finalizeTextStream,
} from '../../src/luker-dispatch/text-stream-parser.js';
import {
    attachChatPersistence,
    completePersistedTask,
    getChatPersistenceState,
    persistTaskIfUnacked,
} from '../../src/luker-dispatch/chat-persistence.js';

let seq = 0;
function makeReq(body = {}) {
    return {
        user: { profile: { handle: 'proto-alice' }, directories: {} },
        body,
    };
}

describe('text-stream-parser SSE framing detection & chat-persistence terminal guards', () => {
    test('non-streaming JSON with blank-line keepalives or pretty-printed blank lines is not misclassified as SSE', () => {
        const chatState = createTextStreamState({ api: 'openai', isStream: false });
        feedTextStreamChunk(chatState, Buffer.from('\n\n'));
        feedTextStreamChunk(chatState, Buffer.from(
            '{\n\n  "choices": [\n\n    { "message": { "role": "assistant", "content": "Clean JSON reply" } }\n  ]\n}',
        ));
        finalizeTextStream(chatState);
        expect(chatState.parseError).toBeFalsy();
        expect(chatState.streamMode).toBe('json');
        expect(chatState.text).toBe('Clean JSON reply');

        const legacyState = createTextStreamState({ api: 'kobold', isStream: false });
        feedTextStreamChunk(legacyState, Buffer.from('\n\n{\n\n  "results": [{ "text": "Legacy JSON reply" }]\n}'));
        finalizeTextStream(legacyState);
        expect(legacyState.streamMode).not.toBe('sse');
        expect(legacyState.text).toBe('Legacy JSON reply');
    });

    test('genuine SSE frames preceded by blank lines are still detected as SSE', () => {
        const state = createTextStreamState({ api: 'openai' });
        feedTextStreamChunk(state, Buffer.from('\n\n'));
        feedTextStreamChunk(state, Buffer.from('data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\ndata: [DONE]\n\n'));
        finalizeTextStream(state);
        expect(state.streamMode).toBe('sse');
        expect(state.parseError).toBeFalsy();
        expect(state.text).toBe('Streamed');
    });

    test('finalizeTextStream records json parseError for malformed non-streaming response bodies', () => {
        const htmlState = createTextStreamState({ api: 'openai', isStream: false });
        feedTextStreamChunk(htmlState, Buffer.from('<html>502 Bad Gateway</html>'));
        finalizeTextStream(htmlState);
        expect(htmlState.parseError?.stage).toBe('json');

        const truncState = createTextStreamState({ api: 'openai', isStream: false });
        feedTextStreamChunk(truncState, Buffer.from('{"choices": ['));
        finalizeTextStream(truncState);
        expect(truncState.parseError?.stage).toBe('json');
    });

    test('explicit non-streaming state rejects SSE-framed response body instead of switching to SSE mode', () => {
        const state = createTextStreamState({ api: 'openai', isStream: false });
        feedTextStreamChunk(state, Buffer.from('data: {"choices":[{"delta":{"content":"leaked"}}]}\n\ndata: [DONE]\n\n'));
        finalizeTextStream(state);
        expect(state.streamMode).not.toBe('sse');
        expect(state.text).toBe('');
        expect(state.parsedTurn ?? null).toBeNull();
        expect(state.parseError?.stage).toBe('json');
    });

    test('completePersistedTask guards failed, cancelled, completed, and aborted tasks', async () => {
        const req = makeReq({ model: 'gpt-4o' });
        const target = { kind: 'group', id: 'guard-g1' };

        const failedTask = createDeliveryTask(req, { taskId: `guard-failed-${++seq}` });
        attachChatPersistence(failedTask, { request: req, persistTarget: target });
        failDeliveryTask(failedTask, 'aborted by client');
        await completePersistedTask(failedTask, { text: 'should not overwrite', modelName: 'gpt-4o' });
        expect(failedTask.status).toBe('failed');
        expect(failedTask.error).toBe('aborted by client');
        expect(getChatPersistenceState(failedTask).persistenceTimer).toBeNull();

        const abortedTask = createDeliveryTask(req, { taskId: `guard-aborted-${++seq}` });
        attachChatPersistence(abortedTask, { request: req, persistTarget: target });
        const ac = new AbortController();
        abortedTask.abortController = ac;
        ac.abort('user stopped');
        await completePersistedTask(abortedTask, { text: 'partial', modelName: 'gpt-4o' });
        expect(abortedTask.status).toBe('failed');
        expect(getChatPersistenceState(abortedTask).persistenceTimer).toBeNull();

        const completedTask = createDeliveryTask(req, { taskId: `guard-completed-${++seq}` });
        attachChatPersistence(completedTask, { request: req, persistTarget: target });
        markDeliveryTaskPersisted(completedTask);
        completeDeliveryTask(completedTask);
        const result = await completePersistedTask(completedTask, { text: 'duplicate', modelName: 'gpt-4o' });
        expect(result).toBe(true);
        expect(completedTask.status).toBe('completed');
        expect(getChatPersistenceState(completedTask).persistenceTimer).toBeNull();
    });

    test('failDeliveryTask does not overwrite terminal tasks and persistTaskIfUnacked skips failed tasks', async () => {
        const req = makeReq({ chat_completion_source: 'openai', model: 'gpt-4o' });

        const doneTask = createDeliveryTask(req, { taskId: `term-done-${++seq}` });
        completeDeliveryTask(doneTask);
        failDeliveryTask(doneTask, 'late error');
        expect(doneTask.status).toBe('completed');

        const failedTask = createDeliveryTask(req, { taskId: `term-failed-${++seq}` });
        failDeliveryTask(failedTask, 'first error');
        failDeliveryTask(failedTask, 'second error');
        expect(failedTask.error).toBe('first error');

        const errTask = createDeliveryTask(req, { taskId: `parse-err-persist-${++seq}` });
        attachChatPersistence(errTask, {
            request: req,
            persistTarget: { kind: 'group', id: 'g1', char_name: 'Iris' },
        });
        failDeliveryTask(errTask, 'Overloaded');
        const persisted = await persistTaskIfUnacked(errTask);
        expect(persisted).toBe(false);
    });

    test('updates parsedRawNonStreamPayload on buffered JSON chunks', () => {
        const state = createTextStreamState({ api: 'openai', isStream: false });
        expect(state.parsedRawNonStreamPayload).toBeNull();

        const firstPayload = { id: 'resp_1', choices: [{ message: { role: 'assistant', content: 'first' } }] };
        const secondPayload = { id: 'resp_2', choices: [{ message: { role: 'assistant', content: 'second' } }] };
        feedTextStreamChunk(state, Buffer.from(JSON.stringify(firstPayload)));
        expect(state.streamMode).toBe('json');
        expect(state.parsedRawNonStreamPayload).toEqual(firstPayload);

        feedTextStreamChunk(state, Buffer.from(JSON.stringify(secondPayload)));
        expect(state.parsedRawNonStreamPayload).toEqual(secondPayload);
    });

    test('persistTaskIfUnacked strips uppercase .PNG extension when persisting character chats', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-gen-upper-png-'));
        const handle = 'proto-upper-png';
        const directories = {
            root: tmpRoot,
            chats: path.join(tmpRoot, 'chats'),
            groupChats: path.join(tmpRoot, 'group chats'),
            backups: path.join(tmpRoot, 'backups'),
        };
        for (const dir of Object.values(directories)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        try {
            await initStorage({
                mode: 'fs',
                directoriesByHandle: () => directories,
            });
            const req = {
                user: { profile: { handle }, directories },
                body: { chat_completion_source: 'openai', model: 'gpt-4o' },
            };
            const task = createDeliveryTask(req, { taskId: `upper-png-persist-${++seq}` });
            attachChatPersistence(task, {
                request: req,
                persistTarget: {
                    kind: 'character',
                    avatar_url: 'Alice.PNG',
                    file_name: 'session-1.jsonl',
                    char_name: 'Alice',
                },
            });
            await completePersistedTask(task, { text: 'Persisted reply', modelName: 'gpt-4o' });

            const persisted = await persistTaskIfUnacked(task);
            expect(persisted).toBe(true);

            const saved = await getChatRepo().get(handle, 'Alice', 'session-1', { isGroup: false });
            expect(saved).not.toBeNull();
            expect(saved.body.map(m => m.mes)).toEqual(['Persisted reply']);
        } finally {
            flushChatBackups(directories.backups);
            const engine = getStorageEngine();
            if (engine && typeof engine.close === 'function') {
                await engine.close();
            }
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
