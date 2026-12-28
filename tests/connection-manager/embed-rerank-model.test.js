// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import {
    applyInlineProfileChanges,
    applySourceSwitchToProfile,
    deleteEmbedRerankProfileTransaction,
    resolveSecretSelectionForSource,
} from '../../public/scripts/extensions/connection-manager/embed-rerank-model.js';

const SECRET_STATE = {
    api_key_openai: [
        { id: 'sec-openai-1', label: 'OpenAI Key', active: true },
    ],
    api_key_cohere: [
        { id: 'sec-cohere-1', label: 'Cohere Key', active: true },
    ],
    api_key_jina: [
        { id: 'sec-jina-1', label: 'Jina Key', active: true },
    ],
};

describe('embed-rerank source switch secret isolation', () => {
    test('switching embed source from openai to cohere clears old openai secret-id instead of keeping an orphan selection', () => {
        const profile = {
            id: 'embed-1',
            mode: 'embed',
            name: 'My Embed',
            source: 'openai',
            model: 'text-embedding-3-small',
            'secret-id': 'sec-openai-1',
        };

        const initial = applySourceSwitchToProfile({
            mode: 'embed',
            profile,
            previousSourceId: 'openai',
            nextSourceId: 'openai',
            currentModel: profile.model,
            secretState: SECRET_STATE,
            isSourceSwitch: false,
        });
        expect(initial.sourceChanged).toBe(false);
        expect(initial.secretSelection.selectedValue).toBe('sec-openai-1');
        expect(initial.secretSelection.orphanValue).toBeNull();

        const switched = applySourceSwitchToProfile({
            mode: 'embed',
            profile,
            previousSourceId: 'openai',
            nextSourceId: 'cohere',
            currentModel: profile.model,
            secretState: SECRET_STATE,
            isSourceSwitch: true,
        });
        expect(switched.sourceChanged).toBe(true);
        expect(switched.secretSelection.items.map(i => i.id)).not.toContain('sec-openai-1');
        expect(switched.secretSelection.orphanValue).toBeNull();
        expect(switched.secretSelection.selectedValue).toBe('');
        expect(profile['secret-id']).toBeUndefined();

        const saved = applyInlineProfileChanges({
            mode: 'embed',
            profile,
            values: {
                name: profile.name,
                source: 'cohere',
                model: profile.model,
                'secret-id': switched.secretSelection.selectedValue,
            },
            existingProfiles: [profile],
        });
        expect(saved.ok).toBe(true);
        expect(profile.source).toBe('cohere');
        expect(profile['secret-id']).toBeUndefined();
    });

    test('switching rerank source from cohere to jina and then to keyless custom clears stale secret-id references', () => {
        const profile = {
            id: 'rerank-1',
            mode: 'rerank',
            name: 'My Rerank',
            source: 'cohere',
            model: 'rerank-v3.5',
            'secret-id': 'sec-cohere-1',
        };

        const toJina = applySourceSwitchToProfile({
            mode: 'rerank',
            profile,
            previousSourceId: 'cohere',
            nextSourceId: 'jina',
            currentModel: profile.model,
            secretState: SECRET_STATE,
            isSourceSwitch: true,
        });
        expect(toJina.secretSelection.items.map(i => i.id)).not.toContain('sec-cohere-1');
        expect(toJina.secretSelection.selectedValue).toBe('');
        expect(profile['secret-id']).toBeUndefined();

        applyInlineProfileChanges({
            mode: 'rerank',
            profile,
            values: {
                name: profile.name,
                source: 'jina',
                model: profile.model,
                'secret-id': 'sec-jina-1',
            },
            existingProfiles: [profile],
        });
        expect(profile['secret-id']).toBe('sec-jina-1');

        const toCustom = applySourceSwitchToProfile({
            mode: 'rerank',
            profile,
            previousSourceId: 'jina',
            nextSourceId: 'custom',
            currentModel: profile.model,
            secretState: SECRET_STATE,
            isSourceSwitch: true,
        });
        expect(toCustom.secretSelection.hasSecretKey).toBe(false);
        expect(toCustom.secretSelection.selectedValue).toBe('');
        expect(profile['secret-id']).toBeUndefined();

        applyInlineProfileChanges({
            mode: 'rerank',
            profile,
            values: {
                name: profile.name,
                source: 'custom',
                model: profile.model,
                'secret-id': toCustom.secretSelection.selectedValue,
            },
            existingProfiles: [profile],
        });
        expect(profile.source).toBe('custom');
        expect(profile['secret-id']).toBeUndefined();
    });

    test('preserves same-source orphan secret-id on initial open but drops it on source switch', () => {
        const initialSelection = resolveSecretSelectionForSource({
            mode: 'embed',
            sourceId: 'openai',
            currentSecretId: 'sec-deleted-openai',
            secretState: SECRET_STATE,
            allowOrphan: true,
        });
        expect(initialSelection.selectedValue).toBe('sec-deleted-openai');
        expect(initialSelection.orphanValue).toBe('sec-deleted-openai');

        const switchedSelection = resolveSecretSelectionForSource({
            mode: 'embed',
            sourceId: 'cohere',
            currentSecretId: 'sec-deleted-openai',
            secretState: SECRET_STATE,
            allowOrphan: false,
        });
        expect(switchedSelection.selectedValue).toBe('');
        expect(switchedSelection.orphanValue).toBeNull();
    });
});

describe('embed-rerank inline edits and strict-secret-id derivation', () => {
    test('preserves and derives strict-secret-id for keyless custom-URL cloud profiles and clears it when credentials are added', () => {
        const profile = {
            id: 'embed-keyless-custom-url',
            mode: 'embed',
            name: 'Local OpenAI Compat',
            source: 'openai',
            model: 'bge-m3',
            'api-url': 'http://127.0.0.1:8080/v1',
            'strict-secret-id': true,
        };

        // Editing model alone must preserve strict-secret-id
        const modelEdit = applyInlineProfileChanges({
            mode: 'embed',
            profile,
            values: {
                name: profile.name,
                source: profile.source,
                model: 'bge-large',
                'api-url': profile['api-url'],
                'proxy-password': '',
                'secret-id': '',
            },
            existingProfiles: [profile],
        });
        expect(modelEdit.ok).toBe(true);
        expect(profile.model).toBe('bge-large');
        expect(profile['strict-secret-id']).toBe(true);

        // Adding proxy-password clears strict-secret-id
        applyInlineProfileChanges({
            mode: 'embed',
            profile,
            values: {
                name: profile.name,
                source: profile.source,
                model: profile.model,
                'api-url': profile['api-url'],
                'proxy-password': 'sk-local',
                'secret-id': '',
            },
            existingProfiles: [profile],
        });
        expect(profile['proxy-password']).toBe('sk-local');
        expect(profile['strict-secret-id']).toBeUndefined();

        // Clearing proxy-password re-derives strict-secret-id
        applyInlineProfileChanges({
            mode: 'embed',
            profile,
            values: {
                name: profile.name,
                source: profile.source,
                model: profile.model,
                'api-url': profile['api-url'],
                'proxy-password': '',
                'secret-id': '',
            },
            existingProfiles: [profile],
        });
        expect(profile['proxy-password']).toBeUndefined();
        expect(profile['strict-secret-id']).toBe(true);

        // Binding secret-id clears strict-secret-id
        applyInlineProfileChanges({
            mode: 'embed',
            profile,
            values: {
                name: profile.name,
                source: profile.source,
                model: profile.model,
                'api-url': profile['api-url'],
                'proxy-password': '',
                'secret-id': 'sec-openai-1',
            },
            existingProfiles: [profile],
        });
        expect(profile['secret-id']).toBe('sec-openai-1');
        expect(profile['strict-secret-id']).toBeUndefined();
    });

    test('rejects empty or duplicate profile names without mutating the target profile', () => {
        const profile = { id: 'e1', mode: 'embed', name: 'Primary', source: 'openai', model: 'm1' };
        const other = { id: 'e2', mode: 'embed', name: 'Existing', source: 'cohere', model: 'm2' };

        expect(applyInlineProfileChanges({
            mode: 'embed',
            profile,
            values: { name: '   ', source: 'openai', model: 'changed' },
            existingProfiles: [profile, other],
        })).toEqual({ ok: false, reason: 'empty_name' });
        expect(profile.name).toBe('Primary');
        expect(profile.model).toBe('m1');

        expect(applyInlineProfileChanges({
            mode: 'embed',
            profile,
            values: { name: 'Existing', source: 'openai', model: 'changed' },
            existingProfiles: [profile, other],
        })).toEqual({ ok: false, reason: 'duplicate_name' });
        expect(profile.name).toBe('Primary');
        expect(profile.model).toBe('m1');
    });
});

describe('deleteEmbedRerankProfileTransaction rollback state machine', () => {
    test('rolls back embed and rerank deletions to their original index when saveSettings returns { ok: false } or throws', async () => {
        const profiles = [
            { id: 'e1', mode: 'embed', name: 'Embed One', source: 'openai' },
            { id: 'r1', mode: 'rerank', name: 'Rerank One', source: 'cohere' },
        ];
        const confirmDelete = jest.fn(async () => true);
        const onDeleted = jest.fn(async () => {});

        const failedSave = await deleteEmbedRerankProfileTransaction({
            getProfiles: () => profiles,
            mode: 'embed',
            profileId: 'e1',
            skipConfirm: true,
            confirmDelete,
            saveSettings: async () => ({ ok: false }),
            onDeleted,
        });
        expect(failedSave).toBe(false);
        expect(confirmDelete).not.toHaveBeenCalled();
        expect(profiles.map(p => p.id)).toEqual(['e1', 'r1']);
        expect(onDeleted).not.toHaveBeenCalled();

        const rejectedSave = await deleteEmbedRerankProfileTransaction({
            getProfiles: () => profiles,
            mode: 'rerank',
            profileId: 'r1',
            skipConfirm: true,
            confirmDelete,
            saveSettings: async () => {
                throw new Error('save rejected');
            },
            onDeleted,
        });
        expect(rejectedSave).toBe(false);
        expect(confirmDelete).not.toHaveBeenCalled();
        expect(profiles.map(p => p.id)).toEqual(['e1', 'r1']);
        expect(onDeleted).not.toHaveBeenCalled();
    });

    test('deletes with skipConfirm: true and invokes onDeleted after { ok: true }', async () => {
        const profiles = [
            { id: 'e1', mode: 'embed', name: 'Embed One', source: 'openai' },
            { id: 'r1', mode: 'rerank', name: 'Rerank One', source: 'cohere' },
        ];
        const confirmDelete = jest.fn(async () => true);
        const deleted = [];

        const ok = await deleteEmbedRerankProfileTransaction({
            getProfiles: () => profiles,
            mode: 'embed',
            profileId: 'e1',
            skipConfirm: true,
            confirmDelete,
            saveSettings: async () => ({ ok: true }),
            onDeleted: async (profile) => {
                deleted.push(profile);
            },
        });
        expect(ok).toBe(true);
        expect(confirmDelete).not.toHaveBeenCalled();
        expect(profiles.map(p => p.id)).toEqual(['r1']);
        expect(deleted).toEqual([expect.objectContaining({ id: 'e1' })]);
    });

    test('prompts confirmation when skipConfirm is omitted or false and aborts on cancel or concurrent removal', async () => {
        const profiles = [
            { id: 'e1', mode: 'embed', name: 'Embed One', source: 'openai' },
            { id: 'r1', mode: 'rerank', name: 'Rerank One', source: 'cohere' },
        ];
        const confirmCancel = jest.fn(async () => false);
        const saveSettings = jest.fn(async () => ({ ok: true }));
        const onDeleted = jest.fn(async () => {});

        expect(await deleteEmbedRerankProfileTransaction({
            getProfiles: () => profiles,
            mode: 'rerank',
            profileId: 'r1',
            confirmDelete: confirmCancel,
            saveSettings,
            onDeleted,
        })).toBe(false);
        expect(confirmCancel).toHaveBeenCalledTimes(1);
        expect(saveSettings).not.toHaveBeenCalled();
        expect(profiles.map(p => p.id)).toEqual(['e1', 'r1']);

        // Wrong mode or missing ID returns false without prompting
        expect(await deleteEmbedRerankProfileTransaction({
            getProfiles: () => profiles,
            mode: 'embed',
            profileId: 'r1',
            confirmDelete: confirmCancel,
            saveSettings,
            onDeleted,
        })).toBe(false);
        expect(confirmCancel).toHaveBeenCalledTimes(1);

        // Concurrent removal during confirmation prompt aborts safely without saving
        const confirmWithConcurrentDelete = jest.fn(async () => {
            profiles.pop();
            return true;
        });
        expect(await deleteEmbedRerankProfileTransaction({
            getProfiles: () => profiles,
            mode: 'rerank',
            profileId: 'r1',
            confirmDelete: confirmWithConcurrentDelete,
            saveSettings,
            onDeleted,
        })).toBe(false);
        expect(saveSettings).not.toHaveBeenCalled();
        expect(onDeleted).not.toHaveBeenCalled();
    });
});
