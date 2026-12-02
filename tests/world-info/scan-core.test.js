import { describe, test, expect } from '@jest/globals';
import {
    parseRegexFromString,
    WorldInfoBufferCore,
    WorldInfoTimedEffectsCore,
} from '../../public/scripts/lib/world-info-scan-core.js';

const SCAN_STATE = {
    NONE: 0,
    INITIAL: 1,
    RECURSION: 2,
    MIN_ACTIVATIONS: 3,
};

const LOGIC = {
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
};

function makeBuffer(messages, globalScanData = {}, overrides = {}) {
    return new WorldInfoBufferCore(messages, globalScanData, {
        maxScanDepth: overrides.maxScanDepth ?? 1000,
        getGlobalDepth: overrides.getGlobalDepth ?? (() => 4),
        getCaseSensitive: overrides.getCaseSensitive ?? (() => false),
        getMatchWholeWords: overrides.getMatchWholeWords ?? (() => true),
        scanStateMinActivations: SCAN_STATE.MIN_ACTIVATIONS,
        logicAndAny: LOGIC.AND_ANY,
        logicAndAll: LOGIC.AND_ALL,
    });
}

describe('parseRegexFromString', () => {
    test('rejects plain strings and invalid regex delimiters', () => {
        expect(parseRegexFromString('plain keyword')).toBeNull();
        expect(parseRegexFromString('')).toBeNull();
        expect(parseRegexFromString('/unclosed')).toBeNull();
        expect(parseRegexFromString('/a/b/i')).toBeNull();
        expect(parseRegexFromString('/[invalid/i')).toBeNull();
        expect(parseRegexFromString('/foo/z')).toBeNull();
    });

    test('parses valid regex patterns with flags and escaped slashes', () => {
        const re = parseRegexFromString('/hello\\s+world/gi');
        expect(re).toBeInstanceOf(RegExp);
        expect(re.flags).toBe('gi');
        expect(re.test('Hello   World')).toBe(true);

        const slashRe = parseRegexFromString('/a\\/b/i');
        expect(slashRe).toBeInstanceOf(RegExp);
        expect(slashRe.test('A/B')).toBe(true);
    });
});

describe('WorldInfoBufferCore', () => {
    test('caches scan buffer per (depth, global flags, recurse state) and invalidates on mutations', () => {
        const buf = makeBuffer(['msg0', 'msg1', 'msg2', 'msg3'], {
            personaDescription: 'Hero Persona',
            scenario: 'Dark Forest',
        }, { getGlobalDepth: () => 2 });

        const baseEntry = {};
        const personaEntry = { matchPersonaDescription: true };
        const scenarioEntry = { matchScenario: true };

        const s1 = buf.get(baseEntry, SCAN_STATE.INITIAL);
        const s2 = buf.get({}, SCAN_STATE.INITIAL);
        expect(s1).toBe(s2);
        expect(s1).toBe('\x01msg0\n\x01msg1');

        expect(buf.get(personaEntry, SCAN_STATE.INITIAL)).toBe('\x01msg0\n\x01msg1\n\x01Hero Persona');
        expect(buf.get(scenarioEntry, SCAN_STATE.INITIAL)).toBe('\x01msg0\n\x01msg1\n\x01Dark Forest');

        // addRecurse invalidates cache for INITIAL/RECURSION but MIN_ACTIVATIONS omits recurseBuffer
        buf.addRecurse('recursive lore');
        expect(buf.get(baseEntry, SCAN_STATE.RECURSION)).toBe('\x01msg0\n\x01msg1\n\x01recursive lore');
        expect(buf.get(baseEntry, SCAN_STATE.MIN_ACTIVATIONS)).toBe('\x01msg0\n\x01msg1');

        // addInject invalidates cache for all states
        buf.addInject('injected note');
        expect(buf.get(baseEntry, SCAN_STATE.MIN_ACTIVATIONS)).toBe('\x01msg0\n\x01msg1\n\x01injected note');
        expect(buf.get(baseEntry, SCAN_STATE.RECURSION)).toBe('\x01msg0\n\x01msg1\n\x01injected note\n\x01recursive lore');

        // advanceScan increments depth and invalidates cache
        buf.advanceScan();
        expect(buf.getDepth()).toBe(3);
        expect(buf.get(baseEntry, SCAN_STATE.MIN_ACTIVATIONS)).toBe('\x01msg0\n\x01msg1\n\x01msg2\n\x01injected note');
    });

    test('matchKeys resets lastIndex on cached /g and /y regexes across repeated matches', () => {
        const buf = makeBuffer(['Alpha Academy welcomes Hero']);
        const haystack = buf.get({}, SCAN_STATE.INITIAL);

        // /g flag would alternate true/false if lastIndex were not reset
        expect(buf.matchKeys(haystack, '/Academy/g', {})).toBe(true);
        expect(buf.matchKeys(haystack, '/Academy/g', {})).toBe(true);
        expect(buf.matchKeys(haystack, '/Academy/g', {})).toBe(true);

        // /y sticky flag starts at index 0
        expect(buf.matchKeys('Alpha Beta', '/Alpha/y', {})).toBe(true);
        expect(buf.matchKeys('Alpha Beta', '/Alpha/y', {})).toBe(true);
    });

    test('matchKeys respects caseSensitive and matchWholeWords settings and multi-word keys', () => {
        const buf = makeBuffer(['The DragonKnight visited Star Academy today.']);
        const haystack = buf.get({}, SCAN_STATE.INITIAL);

        // Global default: caseSensitive=false, matchWholeWords=true
        expect(buf.matchKeys(haystack, 'dragon', {})).toBe(false);
        expect(buf.matchKeys(haystack, 'dragon', { matchWholeWords: false })).toBe(true);
        expect(buf.matchKeys(haystack, 'dragonknight', {})).toBe(true);
        expect(buf.matchKeys(haystack, 'dragonknight', { caseSensitive: true })).toBe(false);
        expect(buf.matchKeys(haystack, 'DragonKnight', { caseSensitive: true })).toBe(true);

        // Multi-word key uses substring matching even with matchWholeWords=true
        expect(buf.matchKeys(haystack, 'star academy', { matchWholeWords: true })).toBe(true);
    });

    test('getMatchSourceHints and getScore match expected behavior', () => {
        const buf = makeBuffer(['First message about Magic', 'Second message'], {
            scenario: 'Magic Castle',
        });
        buf.addInject('Injected Relic');
        buf.addRecurse('Recursive Magic');

        const entry = {
            matchScenario: true,
            key: ['Magic', 'Relic'],
            keysecondary: ['Castle', 'Missing'],
            selectiveLogic: LOGIC.AND_ANY,
        };

        const hints = buf.getMatchSourceHints(entry, 'Magic', SCAN_STATE.RECURSION);
        expect(hints).toEqual([
            { source: 'chat_depth', depth: 1 },
            { source: 'scenario' },
            { source: 'wi_recursion', index: 1 },
        ]);

        const minHints = buf.getMatchSourceHints(entry, 'Magic', SCAN_STATE.MIN_ACTIVATIONS);
        expect(minHints).toEqual([
            { source: 'chat_depth', depth: 1 },
            { source: 'scenario' },
        ]);

        expect(buf.getScore(entry, SCAN_STATE.RECURSION)).toBe(3);
        expect(buf.getScore({ ...entry, selectiveLogic: LOGIC.AND_ALL }, SCAN_STATE.RECURSION)).toBe(2);
    });
});

describe('WorldInfoTimedEffectsCore', () => {
    test('handles sticky activation, expiration into immediate cooldown, and delay effects', () => {
        const chatMetadata = {};
        const entrySticky = { world: 'w1', uid: 1, hash: 101, sticky: 2, cooldown: 3 };
        const entryDelayed = { world: 'w1', uid: 2, hash: 202, delay: 5 };
        const entries = [entrySticky, entryDelayed];

        // Turn 1 (2 messages): activate sticky and verify delay is active
        const te1 = new WorldInfoTimedEffectsCore(['m1', 'm2'], entries, false, () => chatMetadata);
        te1.checkTimedEffects();
        expect(te1.isEffectActive('sticky', entrySticky)).toBe(false);
        expect(te1.isEffectActive('delay', entryDelayed)).toBe(true);
        expect(te1.isEffectActive('invalid', entrySticky)).toBe(false);
        te1.setTimedEffects([entrySticky]);

        // Turn 2 (3 messages): both sticky (start=2, end=4) and initial cooldown (start=2, end=5) are active
        const te2 = new WorldInfoTimedEffectsCore(['m1', 'm2', 'm3'], entries, false, () => chatMetadata);
        te2.checkTimedEffects();
        expect(te2.isEffectActive('sticky', entrySticky)).toBe(true);
        expect(te2.isEffectActive('cooldown', entrySticky)).toBe(true);

        // Turn 3 (4 messages): sticky expires (>= end=4) and refreshes cooldown with protected=true
        const te3 = new WorldInfoTimedEffectsCore(['m1', 'm2', 'm3', 'm4'], entries, false, () => chatMetadata);
        te3.checkTimedEffects();
        expect(te3.isEffectActive('sticky', entrySticky)).toBe(false);
        expect(te3.isEffectActive('cooldown', entrySticky)).toBe(true);
        expect(chatMetadata.timedWorldInfo.sticky['w1.1']).toBeUndefined();
        expect(chatMetadata.timedWorldInfo.cooldown['w1.1']).toMatchObject({ start: 4, end: 7, protected: true });

        // Turn 7 (7 messages): refreshed cooldown expires (>= end=7)
        const te4 = new WorldInfoTimedEffectsCore(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'], entries, false, () => chatMetadata);
        te4.checkTimedEffects();
        expect(te4.isEffectActive('cooldown', entrySticky)).toBe(false);
        expect(chatMetadata.timedWorldInfo.cooldown['w1.1']).toBeUndefined();

        // cleanUp clears all active effect buffers
        te3.cleanUp();
        expect(te3.isEffectActive('cooldown', entrySticky)).toBe(false);
        expect(te3.isEffectActive('delay', entryDelayed)).toBe(false);
    });

    test('dry run still applies delay without mutating sticky or cooldown metadata', () => {
        const chatMetadata = {
            timedWorldInfo: {
                sticky: { 'w1.1': { hash: 101, start: 1, end: 2, protected: false } },
                cooldown: {},
            },
        };
        const entry = { world: 'w1', uid: 1, hash: 101, sticky: 1, delay: 5 };
        const te = new WorldInfoTimedEffectsCore(['m1', 'm2', 'm3'], [entry], true, () => chatMetadata);
        te.checkTimedEffects();
        expect(te.isEffectActive('delay', entry)).toBe(true);
        expect(te.isEffectActive('sticky', entry)).toBe(false);
        // Expired sticky untouched during dry run
        expect(chatMetadata.timedWorldInfo.sticky['w1.1']).toBeDefined();
    });
});
