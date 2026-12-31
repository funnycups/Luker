/**
 * State machine for the regex slow-script (ReDoS) reporter.
 *
 * Contract:
 *   - A single execution at or above the hard threshold auto-pauses the script
 *     and surfaces the prompt once.
 *   - A script that carries the persisted `allowSlow` flag is never auto-paused
 *     and never re-prompts, even after `resetRegexScriptState` drops the session
 *     cache.
 *   - Choosing "Allow anyway" unpauses the script and invokes the persist
 *     callback so the regex extension can store the decision on the script itself
 *     and re-render the chat.
 */

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    REDOS_PROMPT_ACTIONS,
    REGEX_HARD_THRESHOLD_MS,
    createRedosReporter,
} from '../../public/scripts/extensions/regex/redos-reporter-core.js';

const HARD = REGEX_HARD_THRESHOLD_MS;

async function flushAsync() {
    for (let i = 0; i < 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

describe('regex slow-script reporter', () => {
    let nextPromptAction;
    let showSlowScriptPrompt;
    let allowEvents;
    let openEvents;
    let reporter;

    beforeEach(() => {
        nextPromptAction = REDOS_PROMPT_ACTIONS.ALLOW;
        allowEvents = [];
        openEvents = [];
        showSlowScriptPrompt = jest.fn(async () => nextPromptAction);
        reporter = createRedosReporter({
            showSlowScriptPrompt,
            onAllowSlowScript: (detail) => allowEvents.push(detail),
            onOpenScript: (detail) => openEvents.push(detail),
        });
    });

    afterEach(() => {
        reporter.resetAllRegexScriptState();
    });

    test('pauses a slow script and shows the prompt once', async () => {
        nextPromptAction = REDOS_PROMPT_ACTIONS.DISMISS;
        const script = { id: 'slow-once', scriptName: 'Slow once', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        expect(reporter.isRegexScriptPaused('slow-once')).toBe(true);
        await flushAsync();
        expect(showSlowScriptPrompt).toHaveBeenCalledTimes(1);
    });

    test('does not pause a script that carries the persisted allowSlow flag', async () => {
        const script = { id: 'allowed-flag', scriptName: 'Allowed', findRegex: '/a+/', allowSlow: true };
        reporter.recordRegexExecution(script, HARD + 100);
        expect(reporter.isRegexScriptPaused('allowed-flag')).toBe(false);
        await flushAsync();
        expect(showSlowScriptPrompt).not.toHaveBeenCalled();
    });

    test('choosing "Allow anyway" unpauses and emits the persist notification', async () => {
        const script = { id: 'allow-click', scriptName: 'Allow click', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        expect(reporter.isRegexScriptPaused('allow-click')).toBe(true);
        await flushAsync();
        expect(reporter.isRegexScriptPaused('allow-click')).toBe(false);
        expect(allowEvents).toEqual([{ id: 'allow-click' }]);
        expect(openEvents).toEqual([]);
    });

    test('a script allowed in-session is not paused or re-prompted', async () => {
        const script = { id: 'allow-repeat', scriptName: 'Allow repeat', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        await flushAsync();
        expect(showSlowScriptPrompt).toHaveBeenCalledTimes(1);
        reporter.recordRegexExecution(script, HARD + 100);
        await flushAsync();
        expect(reporter.isRegexScriptPaused('allow-repeat')).toBe(false);
        expect(showSlowScriptPrompt).toHaveBeenCalledTimes(1);
    });

    test('resetRegexScriptState drops the session cache but the persisted flag still suppresses re-pause', async () => {
        const script = { id: 'reset-flag', scriptName: 'Reset flag', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        await flushAsync();
        reporter.resetRegexScriptState('reset-flag');
        const persisted = { id: 'reset-flag', scriptName: 'Reset flag', findRegex: '/a+/', allowSlow: true };
        reporter.recordRegexExecution(persisted, HARD + 100);
        expect(reporter.isRegexScriptPaused('reset-flag')).toBe(false);
        await flushAsync();
        expect(showSlowScriptPrompt).toHaveBeenCalledTimes(1);
    });

    test('resetAllRegexScriptState releases paused scripts and drops their stats', async () => {
        const script = { id: 'reset-all', scriptName: 'Reset all', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        expect(reporter.isRegexScriptPaused('reset-all')).toBe(true);
        expect(reporter.getRegexScriptStats('reset-all')).toBeTruthy();

        reporter.resetAllRegexScriptState();

        expect(reporter.isRegexScriptPaused('reset-all')).toBe(false);
        expect(reporter.getRegexScriptStats('reset-all')).toBeUndefined();
    });

    test('retains full untruncated trigger sample only when elapsed meets REGEX_HARD_THRESHOLD_MS', () => {
        const script = { id: 'sample-capture', scriptName: 'Sample', findRegex: '/[\\s\\S]*x/' };
        reporter.recordRegexExecution(script, HARD - 10, 'below threshold sample should not be retained');
        expect(reporter.getRegexScriptStats('sample-capture')?.lastSample).toBe('');

        const longInput = 'HEAD_MARKER_' + 'a'.repeat(5000) + '_TAIL_MARKER';
        reporter.recordRegexExecution(script, HARD + 10, longInput);
        const saved = reporter.getRegexScriptStats('sample-capture')?.lastSample || '';
        expect(saved).toBe(longInput);
    });

    test('getAllRegexScriptStats returns cloned summary entries without raw lastSample text', () => {
        const script = { id: 'stats-1', scriptName: 'Heavy', findRegex: '/(a+)+/', allowSlow: true };
        reporter.recordRegexExecution(script, HARD + 12, 'very long raw chat text');
        const all = reporter.getAllRegexScriptStats();
        expect(all).toEqual([
            {
                id: 'stats-1',
                name: 'Heavy',
                hits: 1,
                totalMs: HARD + 12,
                peakMs: HARD + 12,
                pattern: '/(a+)+/',
            },
        ]);
        expect('lastSample' in all[0]).toBe(false);
        all[0].hits = 999;
        expect(reporter.getRegexScriptStats('stats-1')?.hits).toBe(1);
    });
});
