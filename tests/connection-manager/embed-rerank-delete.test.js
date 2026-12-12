// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, jest, test } from '@jest/globals';

let saveSettingsResult = { ok: true };
let saveSettingsError = null;
let confirmResult = true;
const emittedEvents = [];

const extension_settings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
    },
};

jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
    },
    eventSource: {
        emit: jest.fn(async (evt, ...args) => {
            emittedEvents.push([evt, ...args]);
        }),
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    saveSettings: jest.fn(async () => {
        if (saveSettingsError) {
            throw saveSettingsError;
        }
        return saveSettingsResult;
    }),
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings,
}));

jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: {},
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: {
        show: {
            confirm: jest.fn(async () => confirmResult),
        },
    },
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    uuidv4: () => 'uuid-stub',
    getUniqueName: (name) => name,
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    secret_state: {},
}));

const { Popup } = await import('../../public/scripts/popup.js');
const { deleteEmbeddingProfile, deleteRerankProfile } = await import('../../public/scripts/extensions/connection-manager/embed-rerank.js');

describe('embed-rerank deleteProfile skipConfirm and rollback', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        saveSettingsResult = { ok: true };
        saveSettingsError = null;
        confirmResult = true;
        emittedEvents.length = 0;
        extension_settings.connectionManager.profiles = [
            { id: 'e1', mode: 'embed', name: 'Embed One', source: 'openai' },
            { id: 'r1', mode: 'rerank', name: 'Rerank One', source: 'cohere' },
        ];
    });

    test('rolls back embed and rerank deletions when saveSettings returns { ok: false } or throws', async () => {
        saveSettingsResult = { ok: false };
        expect(await deleteEmbeddingProfile('e1', { skipConfirm: true })).toBe(false);
        expect(Popup.show.confirm).not.toHaveBeenCalled();
        expect(extension_settings.connectionManager.profiles.map((p) => p.id)).toEqual(['e1', 'r1']);
        expect(emittedEvents).toEqual([]);

        saveSettingsError = new Error('save rejected');
        expect(await deleteRerankProfile('r1', { skipConfirm: true })).toBe(false);
        expect(Popup.show.confirm).not.toHaveBeenCalled();
        expect(extension_settings.connectionManager.profiles.map((p) => p.id)).toEqual(['e1', 'r1']);
        expect(emittedEvents).toEqual([]);
    });

    test('deletes with skipConfirm: true and emits CONNECTION_PROFILE_DELETED on { ok: true }', async () => {
        expect(await deleteEmbeddingProfile('e1', { skipConfirm: true })).toBe(true);
        expect(Popup.show.confirm).not.toHaveBeenCalled();
        expect(extension_settings.connectionManager.profiles.map((p) => p.id)).toEqual(['r1']);
        expect(emittedEvents).toEqual([['connection_profile_deleted', expect.objectContaining({ id: 'e1' })]]);
    });

    test('prompts confirmation when skipConfirm is omitted or false', async () => {
        confirmResult = false;
        expect(await deleteRerankProfile('r1')).toBe(false);
        expect(Popup.show.confirm).toHaveBeenCalledTimes(1);
        expect(extension_settings.connectionManager.profiles.map((p) => p.id)).toEqual(['e1', 'r1']);
    });
});
