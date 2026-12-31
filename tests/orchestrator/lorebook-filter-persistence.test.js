// tests/orchestrator/lorebook-filter-persistence.test.js
//
// Verify `lorebookFilter` round-trips through all four mode sanitizers.
// The four sanitizers (loop/spec/agenda/director) each transitively import
// browser-only modules; the fixture below is copied from
// custom-tool-portable-roundtrip.test.js which resolves the same imports.

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import yaml from 'yaml';
import { installBrowserModuleContext } from '../util/browser-module-context.js';

let browserEnv;
let sanitizeLoopProfile;
let sanitizeSpec;
let sanitizeAgendaWorkingProfile;
let sanitizeDirectorProfile;

beforeAll(async () => {
    browserEnv = installBrowserModuleContext({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        extensionSettings: { orchestrator: {} },
        lib: { yaml },
    });
    ({ sanitizeLoopProfile } = await import('../../public/scripts/extensions/orchestrator/persistence.js'));
    ({ sanitizeSpec } = await import('../../public/scripts/extensions/orchestrator/spec-schema.js'));
    ({ sanitizeAgendaWorkingProfile } = await import('../../public/scripts/extensions/orchestrator/agenda-profile.js'));
    ({ sanitizeDirectorProfile } = await import('../../public/scripts/extensions/orchestrator/director-defaults.js'));
});

afterAll(() => {
    browserEnv?.restore();
});

const SAMPLE = { bookPattern: '^private$\n^secret_.*$', entryPattern: '^internal_' };

describe('lorebookFilter round-trips through all four sanitizers', () => {
    test('loop', () => {
        const out = sanitizeLoopProfile({ lorebookFilter: SAMPLE });
        expect(out.lorebookFilter).toEqual(SAMPLE);
    });
    test('spec', () => {
        const out = sanitizeSpec({ lorebookFilter: SAMPLE, stages: [] });
        expect(out.lorebookFilter).toEqual(SAMPLE);
    });
    test('agenda', () => {
        const out = sanitizeAgendaWorkingProfile({ lorebookFilter: SAMPLE });
        expect(out.lorebookFilter).toEqual(SAMPLE);
    });
    test('director', () => {
        const out = sanitizeDirectorProfile({ lorebookFilter: SAMPLE });
        expect(out.lorebookFilter).toEqual(SAMPLE);
    });
});

describe('missing lorebookFilter → empty defaults', () => {
    test.each([
        ['loop', () => sanitizeLoopProfile({})],
        ['spec', () => sanitizeSpec({ stages: [] })],
        ['agenda', () => sanitizeAgendaWorkingProfile({})],
        ['director', () => sanitizeDirectorProfile({})],
    ])('%s', (_label, sanitize) => {
        const out = sanitize();
        expect(out.lorebookFilter).toEqual({ bookPattern: '', entryPattern: '' });
    });
});

describe('non-object lorebookFilter → sanitized to empty', () => {
    test.each([
        ['loop', () => sanitizeLoopProfile({ lorebookFilter: 'bad' })],
        ['spec', () => sanitizeSpec({ lorebookFilter: 'bad', stages: [] })],
        ['agenda', () => sanitizeAgendaWorkingProfile({ lorebookFilter: 'bad' })],
        ['director', () => sanitizeDirectorProfile({ lorebookFilter: 'bad' })],
    ])('%s', (_label, sanitize) => {
        const out = sanitize();
        expect(out.lorebookFilter).toEqual({ bookPattern: '', entryPattern: '' });
    });
});
