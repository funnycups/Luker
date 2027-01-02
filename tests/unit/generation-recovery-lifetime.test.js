// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { createGenerationRecoveryController } from '../../public/scripts/generation/recovery-client.js';
import { replaceChat, resetAllRuntimeStores } from '../../public/scripts/state/index.js';

const originalEventSource = globalThis.EventSource;
const response = data => ({ ok: true, json: async () => data });
const active = id => response({ jobs: [{ id }] });
const pending = mes => ({ mes, extra: { luker_pending_client_finalize: true } });
let controller, host, epoch, chatId, sources;

beforeEach(() => {
    epoch = 1;
    chatId = 'room';
    sources = [];
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(response({ jobs: [] }));
    // Retain callbacks after close to simulate events already queued for delivery.
    globalThis.EventSource = class {
        static CLOSED = 2;
        close = jest.fn();
        constructor() { sources.push(this); }
        addEventListener(name, listener) {
            this[name] = data => listener({ data: JSON.stringify(data) });
        }
    };
    const preview = { length: 1, remove: jest.fn(), find: () => ({ text: jest.fn() }) };
    host = {
        getSelectedGroup: () => 'group',
        getGroups: () => [{ id: 'group', chat_id: chatId }],
        getChatElement: () => ({ find: () => preview }),
        getChatTransitionEpoch: () => epoch,
        getCurrentChatId: () => chatId,
        getRequestHeaders: () => ({}),
        reloadCurrentChat: jest.fn(),
        isGenerating: () => false,
        finalizeAssistantMessageCore: jest.fn(),
        saveChatConditional: jest.fn(),
        playMessageSound: jest.fn(),
        notifyMessageComplete: jest.fn(),
    };
    controller = createGenerationRecoveryController(host);
});

afterEach(() => {
    controller.stopLukerGenerationRecovery();
    if (originalEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = originalEventSource;
    resetAllRuntimeStores();
    jest.restoreAllMocks();
    jest.useRealTimers();
});

test.each(['other', 'room'])('an older save cannot block a new open of %s or release its lock', async nextId => {
    const old = Promise.withResolvers();
    const current = Promise.withResolvers();
    host.saveChatConditional.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    replaceChat([pending('old')]);
    const first = controller.finalizePendingServerPersistedMessages();
    epoch++;
    chatId = nextId;
    replaceChat([pending('current')]);
    const second = controller.startLukerGenerationRecovery();
    await new Promise(resolve => setImmediate(resolve));
    expect(host.saveChatConditional).toHaveBeenCalledTimes(2);
    old.resolve(true);
    expect(await first).toBe(false);
    await controller.startLukerGenerationRecovery();
    expect(fetch).toHaveBeenCalledTimes(1);
    current.resolve(true);
    await second;
    expect(host.notifyMessageComplete.mock.calls).toEqual([['current', '']]);
});

test('queued SSE callbacks cannot stop the successor; its own reload does not repeat the lookup', async () => {
    fetch.mockResolvedValueOnce(active('old')).mockResolvedValueOnce(active('current'));
    await controller.startLukerGenerationRecovery();
    await controller.startLukerGenerationRecovery();
    sources[0].readyState = EventSource.CLOSED;
    sources[0].onerror();
    sources[0].status({ status: 'completed' });
    expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    expect(sources[1].close).not.toHaveBeenCalled();
    host.reloadCurrentChat.mockImplementation(() => {
        epoch++;
        return controller.startLukerGenerationRecovery();
    });
    sources[1].status({ status: 'completed' });
    await new Promise(resolve => setImmediate(resolve));
    expect(host.reloadCurrentChat).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
});

test('a late poll body cannot cancel the next recovery', async () => {
    jest.useFakeTimers();
    delete globalThis.EventSource;
    const late = Promise.withResolvers();
    fetch.mockResolvedValueOnce(active('old')).mockResolvedValueOnce(response(late.promise))
        .mockResolvedValueOnce(active('current')).mockResolvedValueOnce(response({ status: 'running' }));
    await controller.startLukerGenerationRecovery();
    await jest.advanceTimersByTimeAsync(1000);
    await controller.startLukerGenerationRecovery();
    late.resolve({ status: 'cancelled' });
    await jest.advanceTimersByTimeAsync(1000);
    expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(4);
});
