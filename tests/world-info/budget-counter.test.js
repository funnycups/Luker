import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect } from '@jest/globals';
import { Tiktoken } from 'js-tiktoken/lite';
import cl100kBase from 'js-tiktoken/ranks/cl100k_base';
import { Tokenizer } from '@agnai/web-tokenizers';
import { IncrementalBudgetCounter } from '../../public/scripts/lib/world-info-budget.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

async function findNaiveOverflowIndex(chunks, budget, baseTokens, countTokens) {
    let acc = '';
    for (let i = 0; i < chunks.length; i++) {
        acc += chunks[i];
        if ((baseTokens + (await countTokens(acc))) >= budget) {
            return i;
        }
    }
    return -1;
}

describe('IncrementalBudgetCounter', () => {
    const sampleChunks = [
        '\n',
        'Alpha Academy rulebook: students arrive at dawn.\n',
        '\nLeading newline paragraph about magic circles and mana reserves.\n',
        '炎孕学院设定：每位角色都拥有独立的属性面板与状态栏。\n',
        'Second English block with numbers 12345 and symbols [a/b/c].\n',
        '\n\nDouble newline separator entry with CJK 魔法学院图书馆。\n',
        'Another long description discussing combat tactics, healing potions, and guild quests in detail.\n',
        'Final lore entry describing ancient ruins beneath the central courtyard.\n',
    ];

    test('matches naive cumulative cutoff exactly under real tiktoken cl100k_base framing (+5) with linear tokenization cost', async () => {
        const enc = new Tiktoken(cl100kBase);
        const countOpenAI = async (str) => (str.length === 0 ? 0 : enc.encode(str).length + 5);
        const getOverhead = async () => 5;

        // Repeat sampleChunks to create 40 entries
        const chunks = Array.from({ length: 40 }, (_, i) => sampleChunks[i % sampleChunks.length]);

        for (const budget of [20, 120, 350, 700]) {
            const naiveIndex = await findNaiveOverflowIndex(chunks, budget, 0, countOpenAI);

            let callCount = 0;
            const instrumentedCount = async (str) => {
                callCount++;
                return countOpenAI(str);
            };

            const counter = new IncrementalBudgetCounter({
                budget,
                baseTokens: 0,
                countTokens: instrumentedCount,
                getFramingOverhead: getOverhead,
            });

            let actualIndex = -1;
            for (let i = 0; i < chunks.length; i++) {
                const overflowed = await counter.addChunk(chunks[i], { checkBudget: true });
                if (overflowed) {
                    actualIndex = i;
                    break;
                }
            }

            expect(actualIndex).toBe(naiveIndex);
            // Total calls remain O(k): one per processed chunk plus exact boundary syncs near budget
            const processed = actualIndex === -1 ? chunks.length : actualIndex + 1;
            expect(callCount).toBeLessThanOrEqual(processed + 5);
        }

        // When well under budget, every chunk is tokenized once with zero full-string re-tokenization
        let tokenizedChars = 0;
        let underBudgetCalls = 0;
        const underBudgetCounter = new IncrementalBudgetCounter({
            budget: 10000,
            baseTokens: 0,
            countTokens: async (str) => {
                underBudgetCalls++;
                tokenizedChars += str.length;
                return countOpenAI(str);
            },
            getFramingOverhead: getOverhead,
        });
        for (const chunk of chunks) {
            expect(await underBudgetCounter.addChunk(chunk, { checkBudget: true })).toBe(false);
        }
        const totalChunkChars = chunks.reduce((s, c) => s + c.length, 0);
        expect(tokenizedChars).toBe(totalChunkChars);
        expect(underBudgetCalls).toBe(chunks.length);
    });

    test('matches naive cumulative cutoff exactly under real Claude web-tokenizer framing', async () => {
        const claudeJson = fs.readFileSync(path.join(REPO_ROOT, 'src/tokenizers/claude.json'));
        const tok = await Tokenizer.fromJSON(new Uint8Array(claudeJson));
        const countClaude = async (str) => (str.length === 0 ? 0 : tok.encode('\n\nHuman: ' + str).length - 1);
        const getOverhead = async () => tok.encode('\n\nHuman: ').length - 1;

        const chunks = Array.from({ length: 32 }, (_, i) => sampleChunks[i % sampleChunks.length]);

        for (const budget of [25, 150, 420, 10000]) {
            const naiveIndex = await findNaiveOverflowIndex(chunks, budget, 10, countClaude);

            const counter = new IncrementalBudgetCounter({
                budget,
                baseTokens: 10,
                countTokens: countClaude,
                getFramingOverhead: getOverhead,
            });

            let actualIndex = -1;
            for (let i = 0; i < chunks.length; i++) {
                const overflowed = await counter.addChunk(chunks[i], { checkBudget: true });
                if (overflowed) {
                    actualIndex = i;
                    break;
                }
            }

            expect(actualIndex).toBe(naiveIndex);
        }
    });

    test('handles negative framing overhead (SentencePiece style) accurately', async () => {
        // Simulate sentencepiece wrapper: count(s) = rawTokens(s) - 1, overhead = -1
        const rawTokens = (s) => s.split(/\s+/).filter(Boolean).length;
        const countSp = async (str) => (str.length === 0 ? 0 : rawTokens(str) - 1);
        const getOverhead = async () => -1;

        const chunks = ['one two three\n', 'four five\n', 'six seven eight\n', 'nine ten\n'];
        const budget = 8; // 3 + 2 + 3 - 1 = 7 < 8; + 2 = 9 >= 8 -> overflows at index 3
        const naiveIndex = await findNaiveOverflowIndex(chunks, budget, 0, countSp);

        const counter = new IncrementalBudgetCounter({
            budget,
            baseTokens: 0,
            countTokens: countSp,
            getFramingOverhead: getOverhead,
        });

        let actualIndex = -1;
        for (let i = 0; i < chunks.length; i++) {
            if (await counter.addChunk(chunks[i], { checkBudget: true })) {
                actualIndex = i;
                break;
            }
        }
        expect(actualIndex).toBe(naiveIndex);
        expect(actualIndex).toBe(3);
    });

    test('tracks ignoreBudget entries for subsequent budgeted entries and skips counting when no budgeted entries remain', async () => {
        let calls = 0;
        const countTokens = async (str) => {
            calls++;
            return str.length; // 1 token per char, overhead 0
        };

        const counter = new IncrementalBudgetCounter({
            budget: 15,
            baseTokens: 0,
            countTokens,
            getFramingOverhead: async () => 0,
        });

        // ignoreBudget entry before a budgeted entry is tracked (10 chars)
        expect(await counter.addChunk('012345678\n', { checkBudget: false, trackForLaterBudget: true })).toBe(false);
        expect(calls).toBe(1);

        // Budgeted entry pushes total to 16 >= 15 -> overflows
        expect(await counter.addChunk('abcde\n', { checkBudget: true, trackForLaterBudget: false })).toBe(true);
        const callsAtOverflow = calls;

        // Subsequent ignoreBudget entry after overflow performs zero token counts
        expect(await counter.addChunk('ignored after overflow\n', { checkBudget: false, trackForLaterBudget: false })).toBe(false);
        expect(calls).toBe(callsAtOverflow);
    });

    test('handles zero-token leading entry without breaking incremental state', async () => {
        const countTokens = async (str) => str.replace(/\n/g, '').length;
        const counter = new IncrementalBudgetCounter({
            budget: 10,
            baseTokens: 0,
            countTokens,
            getFramingOverhead: async () => 0,
        });

        expect(await counter.addChunk('\n', { checkBudget: true })).toBe(false);
        expect(await counter.addChunk('12345\n', { checkBudget: true })).toBe(false);
        expect(await counter.addChunk('67890\n', { checkBudget: true })).toBe(true);
    });
});
