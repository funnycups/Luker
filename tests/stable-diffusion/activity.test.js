import { expect, test } from '@jest/globals';
import {
    formatImageActivityPill,
    formatImageActivitySummary,
} from '../../public/scripts/extensions/stable-diffusion/activity.js';

const t = text => String(text);

test('pill view switches from prompt generation to image generation, then reports failures', () => {
    const now = performance.now();
    const prompting = formatImageActivityPill({ rounds: [
        { status: 'running', sections: [], startedAt: now - 5000 },
    ] }, t);
    expect(prompting).toMatchObject({ visible: true, text: 'Generating prompt', tone: 'running', loading: true });
    expect(prompting.detail).toMatch(/^0:0[45]$/);

    const generating = formatImageActivityPill({ rounds: [
        { status: 'running', sections: [{ id: 'prompt' }], startedAt: now - 1000 },
        { status: 'running', sections: [], startedAt: now - 2000 },
    ] }, t);
    expect(generating.text).toBe('Generating image · 2');

    const failed = formatImageActivityPill({ rounds: [
        { status: 'failed', sections: [], startedAt: now - 1000 },
        { status: 'failed', sections: [], startedAt: now - 1000 },
    ] }, t);
    expect(failed).toMatchObject({ visible: true, text: 'Image generation failed · 2', tone: 'error', loading: false });

    const acknowledgedFailure = formatImageActivityPill({ rounds: [
        { status: 'failed', sections: [], startedAt: now - 1000 },
    ] }, t, { acknowledged: true });
    expect(acknowledgedFailure.visible).toBe(false);

    const retrying = formatImageActivityPill({ rounds: [
        { id: 'round-1', status: 'running', sections: [{ id: 'round-1-prompt' }], startedAt: now - 3000 },
    ] }, t, { retryStates: new Map([['round-1', { attempt: 1, maxRetries: 3 }]]) });
    expect(retrying).toMatchObject({ visible: true, text: 'Retrying · 1/3', tone: 'attention', loading: true });

    expect(formatImageActivityPill({ rounds: [{ status: 'done', sections: [] }] }, t).visible).toBe(false);
});

test('summary counts jobs and failures', () => {
    expect(formatImageActivitySummary({ rounds: [] }, t)).toBe('Tasks: 0');
    expect(formatImageActivitySummary({ rounds: [{ status: 'done' }, { status: 'failed' }] }, t)).toBe('Tasks: 2 · 1 failed');
});
