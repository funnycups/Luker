import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
    REGEX_PLACEMENTS,
    REGEX_SCOPE_PRESETS,
    evaluateRegexScope,
} from '../.vitepress/theme/regex-scope-logic.mjs';

function makeState(overrides = {}) {
    return {
        placements: [],
        pluginRequest: false,
        pluginReply: false,
        markdownOnly: false,
        promptOnly: false,
        ...overrides,
    };
}

describe('evaluateRegexScope', () => {
    test('zero checkboxes checked: inactive across all 5 lanes with no_target warning', () => {
        const result = evaluateRegexScope(makeState());
        assert.equal(result.active, false);
        for (const lane of Object.values(result.lanes)) {
            assert.equal(lane.mode, 'inactive');
            assert.deepEqual(lane.placements, []);
        }
        assert.deepEqual(result.warnings, ['no_target']);
        assert.deepEqual(result.notes, []);
    });

    test('ephemerality checked without any message type: inactive with no_target warning', () => {
        const result = evaluateRegexScope(makeState({ markdownOnly: true }));
        assert.equal(result.active, false);
        assert.equal(result.lanes.chatDisplay.mode, 'inactive');
        assert.deepEqual(result.warnings, ['no_target']);
    });

    test('saved chat permanent mode: direct on chatFile, indirect on display/mainPrompt/pluginRequest, inactive on pluginReply', () => {
        const result = evaluateRegexScope(makeState({ placements: ['aiOutput'] }));
        assert.equal(result.active, true);
        assert.deepEqual(result.lanes.chatFile, { mode: 'direct', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.chatDisplay, { mode: 'indirect', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.mainPrompt, { mode: 'indirect', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.pluginRequest, { mode: 'indirect', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.pluginReply, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.warnings, []);
        assert.ok(result.notes.includes('permanent_chat_rewrite'));
    });

    test('saved chat permanent mode with reasoning only: indirect on display & mainPrompt, inactive on pluginRequest', () => {
        const result = evaluateRegexScope(makeState({ placements: ['reasoning'] }));
        assert.equal(result.active, true);
        assert.deepEqual(result.lanes.chatFile, { mode: 'direct', placements: ['reasoning'] });
        assert.deepEqual(result.lanes.chatDisplay, { mode: 'indirect', placements: ['reasoning'] });
        assert.deepEqual(result.lanes.mainPrompt, { mode: 'indirect', placements: ['reasoning'] });
        assert.deepEqual(result.lanes.pluginRequest, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.lanes.pluginReply, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.warnings, []);
    });

    test('display-only mode: direct only on chatDisplay, chatFile stays untouched', () => {
        const result = evaluateRegexScope(makeState({
            placements: ['aiOutput'],
            markdownOnly: true,
        }));
        assert.equal(result.active, true);
        assert.deepEqual(result.lanes.chatFile, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.lanes.chatDisplay, { mode: 'direct', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.mainPrompt, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.lanes.pluginRequest, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.lanes.pluginReply, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.warnings, []);
        assert.deepEqual(result.notes, []);
    });

    test('promptOnly + pluginRequest: direct on both mainPrompt and pluginRequest, chatFile inactive', () => {
        const result = evaluateRegexScope(makeState({
            placements: ['aiOutput'],
            promptOnly: true,
            pluginRequest: true,
        }));
        assert.equal(result.active, true);
        assert.deepEqual(result.lanes.chatFile, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.lanes.chatDisplay, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.lanes.mainPrompt, { mode: 'direct', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.pluginRequest, { mode: 'direct', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.pluginReply, { mode: 'inactive', placements: [] });
        assert.deepEqual(result.warnings, []);
        assert.deepEqual(result.notes, []);
    });

    test('Review Focus #5a: pluginRequest without any message type is inactive and emits warning', () => {
        const result = evaluateRegexScope(makeState({
            placements: [],
            pluginRequest: true,
        }));
        assert.equal(result.active, false);
        assert.equal(result.lanes.pluginRequest.mode, 'inactive');
        assert.equal(result.lanes.chatFile.mode, 'inactive');
        assert.ok(result.warnings.includes('plugin_request_needs_placement'));
        assert.ok(!result.warnings.includes('no_target'));
    });

    test('Review Focus #5b: pluginReply alone is valid without message types and emits no warning', () => {
        const result = evaluateRegexScope(makeState({
            placements: [],
            pluginReply: true,
        }));
        assert.equal(result.active, true);
        assert.equal(result.lanes.chatFile.mode, 'inactive');
        assert.equal(result.lanes.chatDisplay.mode, 'inactive');
        assert.equal(result.lanes.mainPrompt.mode, 'inactive');
        assert.equal(result.lanes.pluginRequest.mode, 'inactive');
        assert.deepEqual(result.lanes.pluginReply, { mode: 'direct', placements: [] });
        assert.deepEqual(result.warnings, []);
        assert.deepEqual(result.notes, []);
    });

    test('pluginReply alone with placements selected warns that message types are ignored', () => {
        const result = evaluateRegexScope(makeState({
            placements: ['aiOutput'],
            pluginReply: true,
        }));
        assert.equal(result.active, true);
        assert.equal(result.lanes.pluginReply.mode, 'direct');
        assert.equal(result.lanes.chatFile.mode, 'inactive');
        assert.ok(result.warnings.includes('plugin_reply_ignores_placements'));
    });

    test('pluginReply + pluginRequest without placements: pluginReply runs, pluginRequest warns', () => {
        const result = evaluateRegexScope(makeState({
            placements: [],
            pluginRequest: true,
            pluginReply: true,
        }));
        assert.equal(result.active, true);
        assert.equal(result.lanes.pluginReply.mode, 'direct');
        assert.equal(result.lanes.pluginRequest.mode, 'inactive');
        assert.ok(result.warnings.includes('plugin_request_needs_placement'));
    });

    test('pluginReply + ephemerality without placements: pluginReply runs, warns about empty placements', () => {
        const result = evaluateRegexScope(makeState({
            placements: [],
            markdownOnly: true,
            pluginReply: true,
        }));
        assert.equal(result.active, true);
        assert.equal(result.lanes.pluginReply.mode, 'direct');
        assert.equal(result.lanes.chatDisplay.mode, 'inactive');
        assert.ok(result.warnings.includes('ephemerality_needs_placement'));
    });

    test('Review Focus #5c: worldInfo without promptOnly or pluginRequest warns and stays inactive', () => {
        for (const extra of [
            { markdownOnly: true },
            {},
        ]) {
            const result = evaluateRegexScope(makeState({
                placements: ['worldInfo'],
                ...extra,
            }));
            assert.equal(result.active, false);
            assert.equal(result.lanes.chatFile.mode, 'inactive');
            assert.equal(result.lanes.chatDisplay.mode, 'inactive');
            assert.equal(result.lanes.mainPrompt.mode, 'inactive');
            assert.equal(result.lanes.pluginRequest.mode, 'inactive');
            assert.ok(result.warnings.includes('world_info_needs_prompt_or_plugin_request'));
        }
    });

    test('worldInfo is valid with promptOnly or pluginRequest', () => {
        const promptOnlyRes = evaluateRegexScope(makeState({
            placements: ['worldInfo'],
            promptOnly: true,
        }));
        assert.equal(promptOnlyRes.active, true);
        assert.deepEqual(promptOnlyRes.lanes.mainPrompt, { mode: 'direct', placements: ['worldInfo'] });
        assert.deepEqual(promptOnlyRes.warnings, []);

        const pluginReqRes = evaluateRegexScope(makeState({
            placements: ['worldInfo'],
            pluginRequest: true,
        }));
        assert.equal(pluginReqRes.active, true);
        assert.deepEqual(pluginReqRes.lanes.pluginRequest, { mode: 'direct', placements: ['worldInfo'] });
        assert.deepEqual(pluginReqRes.warnings, []);
    });

    test('display + prompt both checked emits display_and_prompt_both_checked note', () => {
        const result = evaluateRegexScope(makeState({
            placements: ['aiOutput'],
            markdownOnly: true,
            promptOnly: true,
        }));
        assert.equal(result.active, true);
        assert.equal(result.lanes.chatFile.mode, 'inactive');
        assert.deepEqual(result.lanes.chatDisplay, { mode: 'direct', placements: ['aiOutput'] });
        assert.deepEqual(result.lanes.mainPrompt, { mode: 'direct', placements: ['aiOutput'] });
        assert.deepEqual(result.warnings, []);
        assert.ok(result.notes.includes('display_and_prompt_both_checked'));
    });

    test('slashCommand only with promptOnly or pluginRequest warns; valid with markdownOnly or saved chat', () => {
        const badPrompt = evaluateRegexScope(makeState({
            placements: ['slashCommand'],
            promptOnly: true,
        }));
        assert.equal(badPrompt.active, false);
        assert.equal(badPrompt.lanes.mainPrompt.mode, 'inactive');
        assert.ok(badPrompt.warnings.includes('slash_command_not_in_prompt_or_plugin_request'));

        const badPlugin = evaluateRegexScope(makeState({
            placements: ['slashCommand'],
            pluginRequest: true,
        }));
        assert.equal(badPlugin.active, false);
        assert.equal(badPlugin.lanes.pluginRequest.mode, 'inactive');
        assert.ok(badPlugin.warnings.includes('slash_command_not_in_prompt_or_plugin_request'));

        const goodDisplay = evaluateRegexScope(makeState({
            placements: ['slashCommand'],
            markdownOnly: true,
        }));
        assert.equal(goodDisplay.active, true);
        assert.deepEqual(goodDisplay.lanes.chatDisplay, { mode: 'direct', placements: ['slashCommand'] });
        assert.deepEqual(goodDisplay.warnings, []);
    });

    test('reasoning with only pluginRequest warns; valid with promptOnly or markdownOnly', () => {
        const badPlugin = evaluateRegexScope(makeState({
            placements: ['reasoning'],
            pluginRequest: true,
        }));
        assert.equal(badPlugin.active, false);
        assert.equal(badPlugin.lanes.pluginRequest.mode, 'inactive');
        assert.ok(badPlugin.warnings.includes('reasoning_not_in_plugin_request'));

        const goodPrompt = evaluateRegexScope(makeState({
            placements: ['reasoning'],
            promptOnly: true,
        }));
        assert.equal(goodPrompt.active, true);
        assert.deepEqual(goodPrompt.lanes.mainPrompt, { mode: 'direct', placements: ['reasoning'] });
        assert.deepEqual(goodPrompt.warnings, []);
    });

    test('ephemerality does not disable pluginRequest or pluginReply', () => {
        const result = evaluateRegexScope(makeState({
            placements: ['userInput', 'aiOutput'],
            markdownOnly: true,
            promptOnly: true,
            pluginRequest: true,
            pluginReply: true,
        }));
        assert.equal(result.active, true);
        assert.equal(result.lanes.chatFile.mode, 'inactive');
        assert.deepEqual(result.lanes.chatDisplay, { mode: 'direct', placements: ['userInput', 'aiOutput'] });
        assert.deepEqual(result.lanes.mainPrompt, { mode: 'direct', placements: ['userInput', 'aiOutput'] });
        assert.deepEqual(result.lanes.pluginRequest, { mode: 'direct', placements: ['userInput', 'aiOutput'] });
        assert.deepEqual(result.lanes.pluginReply, { mode: 'direct', placements: [] });
        assert.deepEqual(result.warnings, []);
    });

    test('normalizes placement ordering and ignores unknown values', () => {
        const result = evaluateRegexScope({
            placements: ['reasoning', 'aiOutput', 'aiOutput', 'unknown'],
            promptOnly: true,
        });
        assert.deepEqual(result.lanes.mainPrompt.placements, ['aiOutput', 'reasoning']);
        assert.equal(REGEX_PLACEMENTS.length, 5);
    });
});

describe('REGEX_SCOPE_PRESETS', () => {
    test('defines the 4 canonical practical scenarios with expected evaluations', () => {
        assert.equal(REGEX_SCOPE_PRESETS.length, 4);
        const byId = Object.fromEntries(REGEX_SCOPE_PRESETS.map((preset) => [preset.id, preset]));

        const stripPlugins = evaluateRegexScope(byId.strip_status_for_plugins.state);
        assert.equal(stripPlugins.lanes.chatFile.mode, 'inactive');
        assert.equal(stripPlugins.lanes.mainPrompt.mode, 'direct');
        assert.equal(stripPlugins.lanes.pluginRequest.mode, 'direct');
        assert.deepEqual(stripPlugins.warnings, []);

        const displayOnly = evaluateRegexScope(byId.display_only.state);
        assert.equal(displayOnly.lanes.chatFile.mode, 'inactive');
        assert.equal(displayOnly.lanes.chatDisplay.mode, 'direct');
        assert.equal(displayOnly.lanes.mainPrompt.mode, 'inactive');
        assert.deepEqual(displayOnly.warnings, []);

        const cleanFile = evaluateRegexScope(byId.clean_chat_file.state);
        assert.equal(cleanFile.lanes.chatFile.mode, 'direct');
        assert.equal(cleanFile.lanes.chatDisplay.mode, 'indirect');
        assert.equal(cleanFile.lanes.mainPrompt.mode, 'indirect');
        assert.equal(cleanFile.lanes.pluginRequest.mode, 'indirect');
        assert.deepEqual(cleanFile.warnings, []);

        const filterReply = evaluateRegexScope(byId.filter_plugin_reply.state);
        assert.equal(filterReply.lanes.chatFile.mode, 'inactive');
        assert.equal(filterReply.lanes.pluginReply.mode, 'direct');
        assert.deepEqual(filterReply.warnings, []);
    });
});
