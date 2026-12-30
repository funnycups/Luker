// Rebuilding Orchestra Lens snapshots must refresh the active preset ids
// without discarding unsaved drafts in either Orchestra Lens (`createDrafts`)
// or `editor-state.js`.

import { describe, test, expect, beforeAll, beforeEach } from '@jest/globals';

const extensionSettings = { orchestrator: {} };

globalThis.Luker = {
    getContext: () => ({
        extensionSettings,
        translate: (s) => String(s ?? ''),
        getCurrentLocale: () => 'en',
        addLocaleData: () => {},
        skills: { list: async () => [] },
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
            unset: Symbol('unset'),
        },
        lib: { yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) } },
    }),
};

let editorState;
let createDrafts;
let addStage;
let getActivePreset;

beforeAll(async () => {
    editorState = await import('../../public/scripts/extensions/orchestrator/editor-state.js');
    ({ createDrafts } = await import('../../public/scripts/extensions/orchestrator/lens/model/drafts.js'));
    ({ addStage } = await import('../../public/scripts/extensions/orchestrator/lens/model/edit.js'));
    ({ getActivePreset } = await import('../../public/scripts/extensions/orchestrator/preset-library.js'));
});

const specPreset = (name, presetId) => ({
    name,
    spec: { stages: [{ id: 'main', mode: 'serial', nodes: [{ id: presetId, preset: presetId }] }] },
    presets: { [presetId]: { systemPrompt: `${name} prompt`, userPromptTemplate: '' } },
});

function makeContext(cardExt) {
    const characters = cardExt
        ? [{ avatar: 'card.png', name: 'Card', data: { extensions: { orchestrator: cardExt } } }]
        : [];
    return { characters, characterId: cardExt ? 0 : undefined };
}

function makeLensDraftHarness(context) {
    const settings = extensionSettings.orchestrator;
    const drafts = createDrafts();
    let currentTarget = null;
    let currentProfile = null;

    const syncSnapshotFromSettings = () => {
        const hasCard = Boolean(context.characters?.[0]?.data?.extensions?.orchestrator?.activePresetIds?.spec);
        const scope = hasCard ? 'character' : 'global';
        const avatar = hasCard ? 'card.png' : '';
        const presetId = hasCard
            ? context.characters[0].data.extensions.orchestrator.activePresetIds.spec
            : settings.activePresetIds.spec;
        currentTarget = { mode: 'spec', scope, presetId, avatar, chatKey: 'char:card.png:c1' };
        currentProfile = getActivePreset(settings, 'spec', { scope, context, avatar }).state;
        drafts.setBase(currentTarget, currentProfile);
        editorState.syncActivePresetIdsFromSettings(context);
    };
    syncSnapshotFromSettings();

    return { drafts, syncSnapshotFromSettings };
}

beforeEach(() => {
    extensionSettings.orchestrator = {
        presetLibraries: {
            spec: { alpha: specPreset('Alpha', 'scout'), beta: specPreset('Beta', 'critic') },
            agenda: {},
            loop: {},
            director: {},
        },
        activePresetIds: { spec: 'alpha', agenda: '', loop: '', director: '' },
    };
});

describe('Orchestra Lens draft preservation across active preset changes', () => {
    test('keeps an edited global draft across structural edits', () => {
        const context = makeContext(null);
        editorState.initializeUiState(context);
        const hostDraft = editorState.uiState.globalEditor;
        hostDraft.presets.scout.systemPrompt = 'unsaved prompt edit';

        const { drafts } = makeLensDraftHarness(context);
        drafts.set('scout', 'system', 'unsaved lens edit');
        drafts.setProfile(addStage(drafts.profile()));

        expect(editorState.uiState.globalEditor).toBe(hostDraft);
        expect(hostDraft.presets.scout.systemPrompt).toBe('unsaved prompt edit');
        expect(drafts.get('scout', 'system')).toBe('unsaved lens edit');
        expect(drafts.profile().spec.stages).toHaveLength(2);
    });

    test('reflects a stored global active preset change without discarding unsaved drafts', () => {
        const context = makeContext(null);
        editorState.initializeUiState(context);
        const hostDraft = editorState.uiState.globalEditor;
        hostDraft.presets.scout.systemPrompt = 'unsaved prompt edit';

        const { drafts, syncSnapshotFromSettings } = makeLensDraftHarness(context);
        drafts.set('scout', 'system', 'unsaved lens edit');

        extensionSettings.orchestrator.activePresetIds.spec = 'beta';
        syncSnapshotFromSettings();

        expect(editorState.uiState.globalActivePresetIds.spec).toBe('beta');
        expect(editorState.uiState.globalEditor).toBe(hostDraft);
        expect(hostDraft.presets.scout.systemPrompt).toBe('unsaved prompt edit');
        expect(drafts.count()).toBe(0);
        expect(drafts.foreignCount()).toBe(1);
        expect(drafts.totalCount()).toBe(1);

        extensionSettings.orchestrator.activePresetIds.spec = 'alpha';
        syncSnapshotFromSettings();
        expect(drafts.count()).toBe(1);
        expect(drafts.get('scout', 'system')).toBe('unsaved lens edit');
    });

    test('reflects a stored character active preset change without discarding card drafts', () => {
        const cardExt = {
            presetLibraries: { spec: { own1: specPreset('Own 1', 'scout'), own2: specPreset('Own 2', 'critic') } },
            activePresetIds: { spec: 'own1' },
        };
        const context = makeContext(cardExt);
        editorState.initializeUiState(context);
        const cardDraft = editorState.uiState.characterEditor;
        cardDraft.presets.scout.systemPrompt = 'unsaved card edit';

        const { drafts, syncSnapshotFromSettings } = makeLensDraftHarness(context);
        drafts.set('scout', 'system', 'unsaved lens card edit');

        cardExt.activePresetIds.spec = 'own2';
        syncSnapshotFromSettings();

        expect(editorState.uiState.characterActivePresetIds.spec).toBe('own2');
        expect(editorState.uiState.characterEditor).toBe(cardDraft);
        expect(cardDraft.presets.scout.systemPrompt).toBe('unsaved card edit');
        expect(drafts.count()).toBe(0);
        expect(drafts.foreignCount()).toBe(1);
        expect(drafts.totalCount()).toBe(1);

        cardExt.activePresetIds.spec = 'own1';
        syncSnapshotFromSettings();
        expect(drafts.count()).toBe(1);
        expect(drafts.get('scout', 'system')).toBe('unsaved lens card edit');
    });
});
