/**
 * @jest-environment jsdom
 */
import { expect, test } from '@jest/globals';
import {
    messageFingerprint, getLastAssistantMessage, buildJobKey, createIllustrationPipeline,
} from '../public/scripts/extensions/stable-diffusion/illustration/pipeline.js';
import { getFailedIllustrationRecords } from '../public/scripts/extensions/stable-diffusion/illustration/records.js';

// The jsdom environment used by this suite predates the platform clone helper
// the illustration modules call; the values cloned here are plain data.
globalThis.structuredClone ??= value => JSON.parse(JSON.stringify(value));

const SETTINGS = {
    enabled: true,
    autoGenerate: true,
    currentPresetId: 'p',
    presets: [{ id: 'p', illustrationPrompt: 'TASK', llm: { apiPresetName: '', llmPresetName: '' } }],
    contextMessageCount: 0,
    maxConcurrentGenerations: 1,
    minGenerationInterval: 0,
    imageDisplayWidth: 100,
};

function makeMessage(extra = {}) {
    return {
        name: 'Seraphina',
        is_user: false,
        is_system: false,
        mes: 'alpha <img src="/user/images/old.png" data-illustration-id="old"> beta',
        send_date: 1,
        original_avatar: 'a.png',
        swipe_id: 0,
        swipes: ['alpha <img src="/user/images/old.png" data-illustration-id="old"> beta'],
        swipe_info: [{ extra: {} }],
        ...extra,
    };
}

function makeHarness({ message, generate, confirmReplace, activityJob, generateTaskResult, notifyError } = {}) {
    const chat = [message];
    const toasts = [];
    const errors = [];
    const calls = {
        generateTask: 0,
        taskArgs: [],
        generateOptions: [],
        confirmReplace: 0,
        activityJobs: [],
        messageChanges: [],
    };
    const pipeline = createIllustrationPipeline({
        context: {
            chat,
            chatId: 'chat-1',
            generateTask: async taskArgs => {
                calls.generateTask += 1;
                calls.taskArgs.push(taskArgs);
                return generateTaskResult ?? {
                    toolCalls: [{
                        name: 'add_image_prompt',
                        args: {
                            prompt: 'new prompt',
                            insert_after: 'alpha',
                            insert_before: 'beta',
                            loras: [{ name: 'a.safetensors', weight: 0.8 }],
                        },
                    }],
                };
            },
        },
        imageService: {
            configure() {},
            getAvailableLoras: async () => ({ names: ['a.safetensors'], includeWeight: true }),
            generate: async (prompt, options) => {
                calls.generateOptions.push(options);
                return generate(prompt, options);
            },
        },
        settings: SETTINGS,
        hooks: {
            toast: text => toasts.push(text),
            notifyError: message => {
                errors.push(String(message));
                if (typeof notifyError === 'function') {
                    notifyError(message);
                }
            },
            t: (strings, ...values) => strings.reduce((out, string, index) => out + string + (values[index] ?? ''), ''),
            saveChat: async () => {},
            updateMessageBlock: () => {},
            ensureSwipes: () => {},
            getChatId: () => 'chat-1',
            getChat: () => chat,
            notifyMessageChanged: messageId => calls.messageChanges.push(messageId),
            beginActivityJob: activityJob
                ? options => {
                    calls.activityJobs.push(options);
                    return activityJob;
                }
                : undefined,
            confirmReplace: confirmReplace
                ? async () => {
                    calls.confirmReplace += 1;
                    return confirmReplace();
                }
                : undefined,
        },
    });
    return { pipeline, chat, toasts, errors, calls };
}

function makeFakeActivityJob() {
    const calls = { sections: [], updates: [], errors: [], finished: [] };
    return {
        calls,
        addSection(key, { kind, title, body = '', meta = null } = {}) {
            calls.sections.push({ key, kind, title, body, meta });
            return key;
        },
        updateSection(key, { status, meta } = {}) {
            calls.updates.push({ key, status, meta });
        },
        setError(message) {
            calls.errors.push(message);
        },
        setRetry() {},
        finish(status) {
            calls.finished.push(status);
        },
    };
}

test('message fingerprint changes with text and send date', () => {
    const base = { send_date: 1, original_avatar: 'a.png', mes: 'hello' };
    expect(messageFingerprint(base)).toBe(messageFingerprint({ ...base }));
    expect(messageFingerprint(base)).not.toBe(messageFingerprint({ ...base, mes: 'hello!' }));
    expect(messageFingerprint(base)).not.toBe(messageFingerprint({ ...base, send_date: 2 }));
});

test('finds the last assistant message and skips user/system', () => {
    const chat = [
        { mes: 'user', is_user: true },
        { mes: 'assistant', name: 'A' },
        { mes: 'system', is_system: true },
    ];
    expect(getLastAssistantMessage(chat)).toEqual({ message: chat[1], index: 1 });
    expect(getLastAssistantMessage([{ mes: 'user', is_user: true }])).toBeNull();
});

test('builds stable job keys', () => {
    expect(buildJobKey({ chatId: 'c', messageId: 2, swipeId: 1 })).toBe('c:2:1');
});

test('manual run confirms, then replaces existing illustrations', async () => {
    const message = makeMessage({
        extra: {
            illustrations: [{
                id: 'old', prompt: 'old', imageUrl: '/user/images/old.png', status: 'ready',
                parentId: null, anchorAfter: 'alpha', anchorBefore: 'beta', createdAt: 1,
            }],
        },
    });
    const { pipeline, calls } = makeHarness({
        message,
        generate: async () => '/user/images/new.png',
        confirmReplace: () => true,
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(calls.confirmReplace).toBe(1);
    expect(message.mes).not.toContain('data-illustration-id="old"');
    expect(message.mes).toContain('/user/images/new.png');
    expect(message.extra.illustrations).toHaveLength(1);
    expect(message.extra.illustrations[0].prompt).toBe('new prompt');
    expect(message.swipes[0]).toBe(message.mes);
    expect(calls.messageChanges).toEqual([0, 0]);
});

test('manual run leaves everything untouched when the replace prompt is declined', async () => {
    const message = makeMessage({
        extra: {
            illustrations: [{
                id: 'old', prompt: 'old', imageUrl: '/user/images/old.png', status: 'ready',
                parentId: null, anchorAfter: 'alpha', anchorBefore: 'beta', createdAt: 1,
            }],
        },
    });
    const before = { mes: message.mes, records: message.extra.illustrations };
    const { pipeline, calls } = makeHarness({
        message,
        generate: async () => '/user/images/new.png',
        confirmReplace: () => false,
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(calls.confirmReplace).toBe(1);
    expect(calls.generateTask).toBe(0);
    expect(message.mes).toBe(before.mes);
    expect(message.extra.illustrations).toBe(before.records);
});

test('illustration jobs open activity rounds before the prompt request and report prompts plus images', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const activityJob = makeFakeActivityJob();
    const { pipeline, calls } = makeHarness({
        message,
        generate: async () => '/user/images/new.png',
        activityJob,
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(calls.activityJobs).toHaveLength(1);
    expect(calls.activityJobs[0]).toMatchObject({ kind: 'illustration', messageIndex: 0 });
    expect(typeof calls.activityJobs[0].abort).toBe('function');
    expect(activityJob.calls.sections).toEqual([
        { key: 'prompt-0', kind: 'prompt', title: 'Prompt 1', body: 'new prompt', meta: null },
        { key: 'image-0', kind: 'image', title: 'Image 1', body: '', meta: null },
    ]);
    expect(activityJob.calls.updates).toEqual([
        { key: 'prompt-0', status: 'done', meta: undefined },
        { key: 'image-0', status: 'done', meta: { imageUrl: '/user/images/new.png' } },
    ]);
    expect(activityJob.calls.finished).toEqual(['done']);
    expect(calls.messageChanges).toEqual([0]);
});

test('failed illustration images keep the round open with an error section', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const activityJob = makeFakeActivityJob();
    const { pipeline, errors } = makeHarness({
        message,
        generate: async () => { throw new Error('upstream refused'); },
        activityJob,
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(activityJob.calls.updates).toEqual([
        { key: 'prompt-0', status: 'done', meta: undefined },
        { key: 'image-0', status: 'failed', meta: undefined },
        { key: 'error-0', status: 'failed', meta: undefined },
    ]);
    expect(activityJob.calls.sections).toContainEqual({
        key: 'error-0', kind: 'error', title: 'Error 1', body: 'upstream refused', meta: null,
    });
    expect(activityJob.calls.finished).toEqual(['failed']);
    expect(errors).toEqual(['Image generation failed for 1 prompt(s). upstream refused']);
});

test('rejected prompts fail the round and surface the rejection reason', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const activityJob = makeFakeActivityJob();
    const { pipeline, calls, errors } = makeHarness({
        message,
        generate: async () => {
            throw new Error('image generation must not run');
        },
        activityJob,
        generateTaskResult: {
            toolCalls: [{
                name: 'add_image_prompt',
                args: { prompt: 'new prompt', insert_after: 'missing-after', insert_before: 'missing-before' },
            }],
            assistantText: '',
            finishReason: 'stop',
        },
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    // 1 initial attempt + MAX_VALIDATION_SELF_HEAL_RETRIES (2) self-heal turns
    expect(calls.generateTask).toBe(3);
    expect(message.mes).toBe('alpha beta');
    expect(activityJob.calls.sections).toEqual([]);
    expect(activityJob.calls.finished).toEqual(['failed']);
    expect(activityJob.calls.errors).toHaveLength(1);
    expect(activityJob.calls.errors[0]).toContain('No image prompts could be used: quoted text not found ×1.');
    expect(activityJob.calls.errors[0]).toContain('Rejected calls:');
    expect(activityJob.calls.errors[0]).toContain('new prompt');
    expect(errors).toEqual([
        'Illustration failed: No image prompts could be used: quoted text not found ×1.',
    ]);
});

test('a text-only model reply fails the round instead of finishing quietly', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const activityJob = makeFakeActivityJob();
    const { pipeline, errors } = makeHarness({
        message,
        generate: async () => {
            throw new Error('image generation must not run');
        },
        activityJob,
        generateTaskResult: {
            toolCalls: [],
            assistantText: 'I cannot illustrate this.',
            finishReason: 'stop',
        },
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(activityJob.calls.finished).toEqual(['failed']);
    expect(activityJob.calls.errors[0]).toContain('The model replied with text but did not call add_image_prompt.');
    expect(errors).toEqual([
        'Illustration failed: The model replied with text but did not call add_image_prompt.',
    ]);
});

test('the prompt tool offers the LoRA catalog state reported by the image service', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const { pipeline, calls } = makeHarness({
        message,
        generate: async () => '/user/images/new.png',
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(calls.taskArgs).toHaveLength(1);
    const [tool] = calls.taskArgs[0].tools;
    expect(tool.function.name).toBe('add_image_prompt');
    const loras = tool.function.parameters.properties.loras;
    expect(loras.items.properties.name.enum).toEqual(['a.safetensors']);
    expect(loras.items.properties).toHaveProperty('weight');
});

test('the LoRA selection reaches image generation and the stored record', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const { pipeline, calls } = makeHarness({
        message,
        generate: async () => '/user/images/new.png',
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(calls.generateOptions).toEqual([{
        characterName: 'Seraphina',
        signal: expect.anything(),
        loras: [{ name: 'a.safetensors', weight: 0.8 }],
    }]);
    expect(message.extra.illustrations[0].loras).toEqual([{ name: 'a.safetensors', weight: 0.8 }]);
});

test('a failed image keeps the LoRA selection on its record', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const { pipeline } = makeHarness({
        message,
        generate: async () => {
            throw new Error('upstream refused');
        },
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(message.extra.illustrations).toBeUndefined();
    expect(getFailedIllustrationRecords(message)[0]).toMatchObject({
        status: 'failed',
        loras: [{ name: 'a.safetensors', weight: 0.8 }],
    });
});

test('a prompt naming an unavailable LoRA fails the round with the helper message', async () => {
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const activityJob = makeFakeActivityJob();
    const { pipeline, errors } = makeHarness({
        message,
        generate: async () => {
            throw new Error('image generation must not run');
        },
        activityJob,
        generateTaskResult: {
            toolCalls: [{
                name: 'add_image_prompt',
                args: {
                    prompt: 'new prompt',
                    insert_after: 'alpha',
                    insert_before: 'beta',
                    loras: [{ name: 'b.safetensors' }],
                },
            }],
        },
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(activityJob.calls.finished).toEqual(['failed']);
    expect(errors).toEqual([
        'Illustration failed: No image prompts could be used: Tool \'add_image_prompt\': schema validation failed: add_image_prompt.loras[0].name: expected one of ["a.safetensors"], got "b.safetensors" ×1.',
    ]);
});

test('keepsFormalPipelineSideEffects: chat switch aborts before mutating chat or saving', async () => {
    let activeChatId = 'chat-1';
    const message = makeMessage({ mes: 'alpha beta', swipes: ['alpha beta'] });
    const chat = [message];
    let savedCount = 0;
    let updatedBlocks = 0;
    const activityJob = makeFakeActivityJob();
    const pipeline = createIllustrationPipeline({
        context: {
            chat,
            chatId: 'chat-1',
            generateTask: async () => {
                // Switch chat while model request is in flight.
                activeChatId = 'chat-2';
                return {
                    toolCalls: [{
                        name: 'add_image_prompt',
                        args: { prompt: 'new prompt', insert_after: 'alpha', insert_before: 'beta' },
                    }],
                };
            },
        },
        imageService: {
            configure() {},
            getAvailableLoras: async () => ({ names: [], includeWeight: false }),
            generate: async () => {
                throw new Error('must not generate image after chat switch');
            },
        },
        settings: SETTINGS,
        hooks: {
            toast: () => {},
            notifyError: err => { throw new Error(`Unexpected error on abort: ${err}`); },
            t: (strings, ...values) => strings.reduce((out, str, index) => out + str + (values[index] ?? ''), ''),
            saveChat: async () => { savedCount += 1; },
            updateMessageBlock: () => { updatedBlocks += 1; },
            ensureSwipes: () => {},
            getChatId: () => activeChatId,
            getChat: () => chat,
            beginActivityJob: () => activityJob,
        },
    });

    await pipeline.runForMessage({ messageId: 0, source: 'manual' });

    expect(savedCount).toBe(0);
    expect(updatedBlocks).toBe(0);
    expect(message.mes).toBe('alpha beta');
    expect(activityJob.calls.finished).toEqual(['aborted']);
});
