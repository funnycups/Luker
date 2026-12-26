import { describe, test, expect } from '@jest/globals';

import { cardPayload, renderCharacter } from '../../src/sync/conflict-diff/character-card.js';
import { parseChat, renderChat } from '../../src/sync/conflict-diff/chat.js';
import { renderPreset } from '../../src/sync/conflict-diff/preset.js';
import { normalizeWorldBook, renderWorldBook } from '../../src/sync/conflict-diff/worldbook.js';
import { renderGeneric } from '../../src/sync/conflict-diff/generic.js';
import { maskSecretsDocument, renderSecrets } from '../../src/sync/conflict-diff/secrets.js';
import { renderText } from '../../src/sync/conflict-diff/text.js';
import { createBuilder } from '../../src/sync/conflict-diff/tree.js';
import { cellPage } from '../../src/sync/conflict-diff/values.js';

const section = (sections, label) => sections.find(item => item.label === label);
const item = (parent, label) => parent.children.find(child => child.label === label);

function buildWith(render, left, right, options) {
    const builder = createBuilder();
    return builder.finalize(render(left, right, builder, options));
}

describe('character card conflict renderer', () => {
    const makeCard = overrides => ({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: 'Seraphina',
            description: 'A quiet keeper.',
            personality: 'Patient',
            scenario: 'A lighthouse.',
            first_mes: 'Welcome.',
            mes_example: '',
            creator_notes: '',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['keeper'],
            creator: 'Desk',
            character_version: '1.0',
            extensions: { depth_prompt: { depth: 4, prompt: 'Stay calm.' } },
            character_book: {
                name: 'Lighthouse lore',
                entries: [
                    { id: 1, comment: 'The lamp', content: 'The lamp burns.', keys: ['lamp'], enabled: true },
                ],
            },
            ...overrides,
        },
    });

    test('reads V2/V1 payloads, separates profile/book/extensions, aligns entries by id, and skips identical cards', () => {
        expect(cardPayload(makeCard())).toMatchObject({ name: 'Seraphina' });
        expect(cardPayload({ name: 'Flat', description: 'old' })).toMatchObject({ name: 'Flat' });
        expect(buildWith(renderCharacter, makeCard(), makeCard()).sections).toEqual([]);

        const left = makeCard();
        const right = makeCard();
        right.data.description = 'A loud keeper.';
        right.data.character_book.entries[0].content = 'The lamp is out.';
        right.data.extensions.depth_prompt.prompt = 'Stay loud.';
        left.data.character_book.entries.push({ id: 2, comment: 'The stairs', content: 'Old stairs.', keys: [] });
        right.data.character_book.entries.push({ id: 2, comment: 'The stairs', content: 'New stairs.', keys: [] });

        const { sections, values } = buildWith(renderCharacter, left, right);
        const profile = section(sections, 'Profile');
        expect(profile.children.map(child => child.label)).toEqual(['Description']);
        expect(values.get(profile.children[0].id)()).toEqual({ mode: 'cells', before: 'A quiet keeper.', after: 'A loud keeper.' });
        expect(profile.children.some(child => child.label === 'Embedded world book')).toBe(false);
        expect(profile.children.some(child => child.label === 'Extensions')).toBe(false);

        const book = section(sections, 'Embedded world book');
        expect(book.children.map(child => child.label).sort()).toEqual(['The lamp', 'The stairs']);
        expect(values.get(item(item(book, 'The lamp'), 'Content').id)())
            .toEqual({ mode: 'cells', before: 'The lamp burns.', after: 'The lamp is out.' });
        expect(item(book, 'The stairs').children[0]).toMatchObject({ label: 'Content', status: 'changed' });

        const extensions = section(sections, 'Extensions');
        expect(values.get(item(item(extensions, 'Depth prompt'), 'Prompt').id)())
            .toEqual({ mode: 'cells', before: 'Stay calm.', after: 'Stay loud.' });
    });
});

describe('chat conflict renderer', () => {
    const message = (sendDate, name, mes, extra = {}) => ({
        name, is_user: false, is_system: false, send_date: sendDate, mes,
        extra: {}, swipes: [mes], swipe_id: 0, ...extra,
    });
    const jsonl = values => values.map(value => JSON.stringify(value)).join('\n');

    test('parses metadata/messages, aligns by send_date, detects multiline, and falls back on unparseable chat', () => {
        const parsed = parseChat(jsonl([
            { user_name: 'U', character_name: 'Seraphina', chat_metadata: { note: 'a' } },
            message('1', 'Seraphina', 'Hello'),
        ]));
        expect(parsed.metadata).toMatchObject({ user_name: 'U' });
        expect(parsed.messages).toHaveLength(1);
        expect(parseChat('not json')).toBeNull();
        expect(renderChat('{"mes":"ok"}', 'not json', createBuilder())).toBeNull();

        const identical = jsonl([message('1', 'Seraphina', 'Hello')]);
        expect(buildWith(renderChat, identical, identical).sections).toEqual([]);

        const left = jsonl([
            { user_name: 'U', character_name: 'Seraphina', chat_metadata: { note: 'a' } },
            message('1', 'Seraphina', 'First line\nSecond line'),
            message('2', 'Seraphina', 'Middle'),
            message('3', 'U', 'Last'),
        ]);
        const right = jsonl([
            { user_name: 'U', character_name: 'Seraphina', chat_metadata: { note: 'b' } },
            message('1', 'Seraphina', 'First line\nSecond line'),
            message('1.5', 'Seraphina', 'Inserted'),
            message('2', 'Seraphina', 'Middle changed'),
            message('3', 'U', 'Last'),
        ]);
        const { sections, values } = buildWith(renderChat, left, right);
        expect(item(item(section(sections, 'Chat metadata'), 'Metadata'), 'Note')).toBeTruthy();
        const messages = section(sections, 'Messages');
        expect(messages.children.map(child => child.label).sort()).toEqual([
            'Seraphina: Inserted',
            'Seraphina: Middle changed',
        ]);
        const middleMes = item(item(messages, 'Seraphina: Middle changed'), 'Message');
        expect(middleMes).toMatchObject({ type: 'field', value: { kind: 'scalar' } });
        expect(values.get(middleMes.id)()).toEqual({ mode: 'cells', before: 'Middle', after: 'Middle changed' });
        const inserted = item(messages, 'Seraphina: Inserted');
        expect(inserted).toMatchObject({ status: 'added' });
        expect(values.get(item(inserted, 'Message').id)()).toMatchObject({ mode: 'cells', after: 'Inserted' });

        const multi = buildWith(renderChat, jsonl([message('1', 'Seraphina', 'one\ntwo')]), jsonl([message('1', 'Seraphina', 'one\nthree')]));
        expect(item(section(multi.sections, 'Messages').children[0], 'Message')).toMatchObject({ value: { kind: 'text' } });
    });
});

describe('preset conflict renderer', () => {
    const prompt = (identifier, name, content = 'content', enabled = true) => ({
        identifier, name, content, role: 'system', enabled,
    });
    const makePreset = (overrides = {}) => ({
        temperature: 0.8,
        frequency_penalty: 0,
        presence_penalty: 0,
        prompts: [
            prompt('main', 'Main', 'Line one\nLine two'),
            prompt('jailbreak', 'Jailbreak'),
            prompt('nsfw', 'NSFW'),
            ...Array.from({ length: 7 }, (_, index) => prompt(`extra${index}`, `Extra ${index}`)),
        ],
        prompt_order: [{
            character_id: 100001,
            order: [
                { identifier: 'main', enabled: true },
                { identifier: 'jailbreak', enabled: true },
                { identifier: 'nsfw', enabled: true },
            ],
        }],
        extensions: {
            regex_scripts: [
                { id: 'r1', scriptName: 'Script A', findRegex: 'a', replaceString: 'b', disabled: false },
                { id: 'r2', scriptName: 'Script B', findRegex: 'c', replaceString: 'd', disabled: false },
            ],
        },
        ...overrides,
    });

    test('groups parameters, prompts, order, regex scripts, added prompts, and character-scoped orders', () => {
        expect(buildWith(renderPreset, makePreset(), makePreset()).sections).toEqual([]);

        const left = makePreset();
        const right = makePreset();
        right.temperature = 1.2;
        right.frequency_penalty = 0.5;
        right.prompts[0].content = 'Line one\nChanged line';
        right.prompts[1].name = 'Jailbreak v2';
        right.prompts[2].enabled = false;
        right.prompts.push({ identifier: 'new', name: 'New prompt', content: 'New\nBody', role: 'system', enabled: true });
        right.prompt_order[0].order = [
            { identifier: 'jailbreak', enabled: true },
            { identifier: 'main', enabled: true },
            { identifier: 'nsfw', enabled: false },
        ];
        right.prompt_order.push({ character_id: 42, order: [{ identifier: 'main', enabled: false }] });
        right.extensions.regex_scripts[0].replaceString = 'B';

        const { sections, values } = buildWith(renderPreset, left, right);
        const parameters = section(sections, 'Parameters');
        expect(parameters.children.map(child => child.label).sort()).toEqual(['Frequency penalty', 'Temperature']);
        expect(parameters.children.every(child => child.translateLabel)).toBe(true);

        const prompts = section(sections, 'Prompts');
        expect(prompts.children.map(child => child.label).sort()).toEqual(['Jailbreak v2', 'Main', 'NSFW', 'New prompt']);
        expect(prompts.children.every(child => child.translateLabel === false)).toBe(true);
        const mainContent = item(item(prompts, 'Main'), 'Content');
        expect(mainContent).toMatchObject({ type: 'field', status: 'changed', value: { kind: 'text' }, translateLabel: true });
        expect(values.get(mainContent.id)()).toMatchObject({ mode: 'lines' });

        const addedPrompt = item(prompts, 'New prompt');
        expect(addedPrompt).toMatchObject({ status: 'added' });
        const addedContent = item(addedPrompt, 'Content');
        expect(addedContent).toMatchObject({ status: 'added', value: { kind: 'scalar' } });
        expect(values.get(addedContent.id)()).toMatchObject({ mode: 'cells', after: 'New\nBody' });

        const order = section(sections, 'Prompt order');
        const defaultOrder = item(order, 'Default order');
        expect(item(defaultOrder, 'Main')).toMatchObject({ status: 'moved', meta: { move: { from: 1, to: 2 } } });
        expect(values.get(item(item(defaultOrder, 'NSFW'), 'Enabled').id)()).toEqual({ mode: 'cells', before: 'true', after: 'false' });

        const charGroup = order.children.find(child => child.meta?.characterId === '42');
        expect(charGroup).toMatchObject({ label: 'Order for character', meta: { characterId: '42' } });
        expect(item(charGroup, 'Main')).toMatchObject({ status: 'added' });

        const scriptReplace = item(item(section(sections, 'Regex scripts'), 'Script A'), 'Replace string');
        expect(values.get(scriptReplace.id)()).toEqual({ mode: 'cells', before: 'b', after: 'B' });
    });
});

describe('world book conflict renderer', () => {
    const entry = (uid, displayIndex, comment, content, extra = {}) => ({
        uid, displayIndex, comment, content, key: [`keyword ${uid}`], keysecondary: [], disable: false, ...extra,
    });
    const book = entries => ({ entries });

    test('normalizes maps/arrays, labels entries, tracks reorders vs renumbering, and renders added/removed', () => {
        const fromObject = normalizeWorldBook({ entries: { a: entry(1, 30, 'Third', ''), b: entry(2, 10, 'First', ''), c: entry(3, 20, 'Second', '') } });
        const fromArray = normalizeWorldBook(book([entry(1, 30, 'Third', ''), entry(2, 10, 'First', ''), entry(3, 20, 'Second', '')]));
        expect(fromObject.entries.map(e => e.uid)).toEqual([2, 3, 1]);
        expect(fromArray.entries.map(e => e.uid)).toEqual([2, 3, 1]);

        const left = book([entry(1, 10, 'Alpha', 'A'), entry(2, 20, 'Beta', 'B'), entry(3, 30, 'Gamma', 'C')]);
        const edited = book([entry(1, 10, 'Alpha', 'A changed'), entry(2, 20, 'Beta', 'B'), entry(3, 30, 'Gamma', 'C')]);
        const { sections: editSec, values: editVals } = buildWith(renderWorldBook, left, edited);
        const alpha = item(section(editSec, 'Entries'), 'Alpha');
        expect(alpha).toMatchObject({ type: 'item', status: 'changed', translateLabel: false });
        expect(editVals.get(item(alpha, 'Content').id)()).toEqual({ mode: 'cells', before: 'A', after: 'A changed' });
        expect(alpha.children.map(child => child.label)).not.toContain('UID');
        expect(alpha.children.map(child => child.label)).not.toContain('Display index');

        const fallbackSec = buildWith(
            renderWorldBook,
            book([entry(1, 10, '', 'First line\nSecond line')]),
            book([entry(1, 10, '', 'First line changed\nSecond line')]),
        ).sections;
        expect(section(fallbackSec, 'Entries').children[0].label).toBe('First line changed');

        const renumbered = book([entry(1, 110, 'Alpha', 'A'), entry(2, 120, 'Beta', 'B'), entry(3, 130, 'Gamma', 'C')]);
        expect(buildWith(renderWorldBook, left, renumbered).sections).toEqual([]);

        const swapped = book([entry(1, 20, 'Alpha', 'A'), entry(2, 10, 'Beta', 'B'), entry(3, 30, 'Gamma', 'C')]);
        const moved = section(buildWith(renderWorldBook, left, swapped).sections, 'Entries').children.find(child => child.meta?.move);
        expect(moved.meta.move).toEqual({ from: 1, to: 2 });

        const addRem = buildWith(
            renderWorldBook,
            book([entry(1, 10, 'Alpha', 'A'), entry(2, 20, 'Beta', 'B')]),
            book([entry(1, 10, 'Alpha', 'A'), entry(3, 30, 'Gamma', 'C')]),
        );
        const entries = section(addRem.sections, 'Entries');
        expect(entries.children.map(child => [child.label, child.status]).sort()).toEqual([['Beta', 'removed'], ['Gamma', 'added']]);
        expect(addRem.values.get(item(item(entries, 'Gamma'), 'Content').id)()).toMatchObject({ mode: 'cells', after: 'C' });
    });
});

describe('fallback conflict renderers (secrets, generic JSON, text)', () => {
    test('secrets renderer masks values and never leaks plaintext into view or resolver', () => {
        const masked = maskSecretsDocument({
            api_key_openai: 'sk-openai-secret',
            api_key_custom: [{ id: 'one', value: 'sk-custom-secret', label: 'Desk key', active: true }],
        });
        expect(masked.api_key_openai).toBe('********cret');
        expect(masked.api_key_custom[0]).toMatchObject({ id: 'one', label: 'Desk key', active: true, value: '********cret' });

        const left = { api_key_custom: [{ id: 'one', value: 'sk-left-secret', label: 'left label', active: true }] };
        const right = { api_key_custom: [{ id: 'one', value: 'sk-right-secret', label: 'right label', active: false }] };
        const { sections, values } = buildWith(renderSecrets, left, right);
        expect(JSON.stringify(sections)).not.toContain('sk-left-secret');
        expect(JSON.stringify(sections)).not.toContain('sk-right-secret');
        const entry = item(section(sections, 'Keys'), 'Api key custom').children[0];
        expect(entry.label).toBe('right label');
        const resolved = values.get(item(entry, 'Value').id)();
        expect(JSON.stringify(resolved)).not.toContain('sk-left-secret');
        expect(JSON.stringify(resolved)).not.toContain('sk-right-secret');
        expect(resolved).toMatchObject({ before: '********cret', after: '********cret' });
    });

    test('generic JSON renderer handles object roots and array-of-objects roots', () => {
        const objSec = buildWith(renderGeneric, { a: 1, b: { c: 2 } }, { a: 2, b: { c: 3 } }).sections;
        expect(objSec.map(entry => entry.label).sort()).toEqual(['A', 'B']);
        expect(section(objSec, 'A').children[0]).toMatchObject({ label: 'Value', status: 'changed' });
        expect(section(objSec, 'B').children[0]).toMatchObject({ label: 'C', status: 'changed' });

        const arrSec = buildWith(
            renderGeneric,
            [{ id: 'a', value: 1 }, { id: 'b', value: 2 }],
            [{ id: 'a', value: 1 }, { id: 'b', value: 3 }],
        ).sections;
        expect(arrSec).toHaveLength(1);
        expect(arrSec[0].label).toBe('Changes');
        expect(arrSec[0].children[0].label).toBe('b');
        expect(arrSec[0].children[0].children[0]).toMatchObject({ label: 'Value', status: 'changed' });
    });

    test('text renderer produces hunks for multi-line files and paged cells for long single-line files', () => {
        const before = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
        const after = before.slice();
        after[1] = 'changed two';
        after[15] = 'changed sixteen';
        const multi = buildWith(renderText, before.join('\n'), after.join('\n'));
        const changes = section(multi.sections, 'Changes');
        expect(changes.children).toHaveLength(2);
        expect(changes.children[0]).toMatchObject({ label: 'Lines', value: { kind: 'lines' }, meta: { lines: { from: 1, to: 5 } } });
        const resolvedHunk = multi.values.get(changes.children[0].id)();
        expect(resolvedHunk.mode).toBe('lines');
        expect(resolvedHunk.rows.some(row => row.text === 'line 2' && row.kind === 'removed')).toBe(true);
        expect(resolvedHunk.rows.some(row => row.text === 'changed two' && row.kind === 'added')).toBe(true);

        const single = buildWith(renderText, 'a'.repeat(10_000), 'b'.repeat(10_000));
        const content = section(single.sections, 'Changes').children[0];
        expect(content).toMatchObject({ label: 'Content', value: { kind: 'scalar' } });
        const resolvedCells = single.values.get(content.id)();
        expect(resolvedCells.mode).toBe('cells');
        expect(cellPage(resolvedCells.before, 0).text).toHaveLength(4000);
        expect(cellPage(resolvedCells.after, 0).text).toHaveLength(4000);
    });
});
