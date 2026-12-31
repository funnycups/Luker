// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import {
    HOST_SECRET_PREFIX,
    SECRET_KEYS,
    buildSecretManagerViewModel,
    buildSecretSummaryEntries,
    collectSecretProfileUsages,
    executeSecretDeleteCommand,
    executeSecretWriteCommand,
    findSecretLabelById,
    formatSecretSummaryLabel,
    formatSecretValueForLabel,
    getActiveSecretLabelFromState,
    getHostSecretKey,
    isHostSecretKey,
    isValidSecretKey,
    shouldReconnectMainApiAfterSecretDeletion,
} from '../public/scripts/lib/secrets-core.js';

describe('secret value masking, JSON redaction, and host-scoped lookup', () => {
    test('masks raw single-line keys, preserves pre-masked values, and hides multiline/JSON payloads', () => {
        expect(formatSecretValueForLabel('sk-live-plaintext-999')).toBe('*******999');
        expect(formatSecretValueForLabel('short-key')).toBe('**********');
        expect(formatSecretValueForLabel('*******xyz')).toBe('*******xyz');
        expect(formatSecretValueForLabel('{\n  "private_key": "SECRET"\n}')).toBe('');
        expect(formatSecretValueForLabel('[{"token":"secret"}]')).toBe('');
        expect(formatSecretValueForLabel('line1\nline2')).toBe('');
        expect(formatSecretValueForLabel('')).toBe('');
    });

    test('redacts raw keys and JSON payloads across summary labels, active labels, datalists, and host-scoped ID lookups', () => {
        const hostKey = getHostSecretKey('https://api.example.com/v1');
        expect(hostKey).toBe(`${HOST_SECRET_PREFIX}https://api.example.com/v1`);
        expect(isHostSecretKey(hostKey)).toBe(true);

        const secretState = {
            [SECRET_KEYS.OPENAI]: [
                { id: 'oai-raw', label: '', value: 'sk-live-plaintext-999', active: true },
                { id: 'oai-json', label: 'SA Key', value: '{\n  "private_key": "SECRET"\n}', active: false },
            ],
            [hostKey]: [
                { id: 'host-1', label: 'Gateway Key', value: 'sk-host-secret-321', active: true },
            ],
        };

        // Host-scoped secret ID lookup works and masks value
        expect(findSecretLabelById(secretState, 'host-1')).toBe('Gateway Key (*******321)');
        expect(findSecretLabelById(secretState, 'oai-json')).toBe('SA Key');
        expect(findSecretLabelById(secretState, 'missing-id')).toBe('');

        // Active secret label never leaks raw key when label is empty
        const activeOpenaiLabel = getActiveSecretLabelFromState(secretState, SECRET_KEYS.OPENAI);
        expect(activeOpenaiLabel).toBe('*******999');
        expect(activeOpenaiLabel).not.toContain('sk-live-plaintext-999');

        // Summary entries powering datalists and slash-command enum providers never expose raw key or JSON payload
        const entries = buildSecretSummaryEntries(secretState, SECRET_KEYS.OPENAI);
        expect(entries).toEqual([
            { id: 'oai-raw', label: '*******999' },
            { id: 'oai-json', label: 'SA Key' },
        ]);
        const renderedText = entries.map(e => e.label).join(' ');
        expect(renderedText).not.toContain('sk-live-plaintext-999');
        expect(renderedText).not.toContain('private_key');

        // Unlabeled JSON secret falls back to safe placeholder
        expect(formatSecretSummaryLabel({ label: '', value: '{"private_key":"SECRET"}' })).toBe('[No label]');
    });
});

describe('/secret-write and /secret-delete protocol logic', () => {
    test('/secret-write allows writing the first secret for an empty key, accepts host keys, and rejects unknown or unsafe keys', async () => {
        const writes = [];
        const writeSecret = jest.fn(async (key, value, label, options) => {
            writes.push({ key, value, label, options });
            return 'written-first-id';
        });

        // 1. Writing into an empty provider bucket succeeds without requiring pre-existing entries
        const firstOutcome = await executeSecretWriteCommand({
            args: { key: SECRET_KEYS.OPENAI, label: 'First Key', quiet: 'true' },
            value: 'sk-first-123456',
            resolveSecretKey: () => null,
            getDefaultLabel: () => 'Default Label',
            writeSecret,
        });
        expect(firstOutcome).toEqual({
            ok: true,
            id: 'written-first-id',
            quiet: true,
            key: SECRET_KEYS.OPENAI,
        });
        expect(writes[0]).toEqual({
            key: SECRET_KEYS.OPENAI,
            value: 'sk-first-123456',
            label: 'First Key',
            options: { allowEmpty: false },
        });

        // 2. Host-scoped secret keys are accepted
        const hostKey = getHostSecretKey('api.example.com');
        const hostOutcome = await executeSecretWriteCommand({
            args: { key: hostKey, label: 'Host Key', quiet: 'true' },
            value: 'sk-host-789',
            resolveSecretKey: () => null,
            getDefaultLabel: () => 'Default Label',
            writeSecret,
        });
        expect(hostOutcome).toEqual({
            ok: true,
            id: 'written-first-id',
            quiet: true,
            key: hostKey,
        });

        // 3. Unknown, prototype-pollution, path-traversal, and empty-host keys are rejected without calling writeSecret
        const writeCountBeforeInvalid = writeSecret.mock.calls.length;
        for (const badKey of ['unknown_secret_key', '_migrated', '__proto__', 'constructor', 'prototype', '../evil', 'api_key_host_']) {
            expect(isValidSecretKey(badKey)).toBe(false);
            const badOutcome = await executeSecretWriteCommand({
                args: { key: badKey, quiet: 'true' },
                value: 'sk-bad',
                resolveSecretKey: () => null,
                getDefaultLabel: () => 'Default Label',
                writeSecret,
            });
            expect(badOutcome).toEqual({
                ok: false,
                id: '',
                quiet: true,
                reason: 'invalid_key',
                key: badKey,
            });
        }
        expect(writeSecret).toHaveBeenCalledTimes(writeCountBeforeInvalid);

        // 4. Empty value is rejected unless empty=true
        const emptyRejected = await executeSecretWriteCommand({
            args: { key: SECRET_KEYS.OPENAI, quiet: 'true' },
            value: '   ',
            resolveSecretKey: () => null,
            getDefaultLabel: () => 'Default Label',
            writeSecret,
        });
        expect(emptyRejected.ok).toBe(false);
        expect(emptyRejected.reason).toBe('missing_value');
        expect(writeSecret).toHaveBeenCalledTimes(writeCountBeforeInvalid);
    });

    test('/secret-delete deletes resolved custom credentials and rejects unknown explicit IDs', async () => {
        const secretState = {
            [SECRET_KEYS.CUSTOM]: [
                { id: 'cust-1', label: 'Primary Custom', value: '*******111', active: true },
            ],
            [SECRET_KEYS.OPENAI]: [
                { id: 'oai-ref-1', label: 'Shared OpenAI', value: '*******222', active: false },
            ],
        };
        const deleteSecret = jest.fn(async () => {});

        // Rejects unknown explicit ID without calling deleteSecret
        const missingOutcome = await executeSecretDeleteCommand({
            args: { quiet: 'true' },
            value: 'nonexistent-id',
            secretState,
            resolveSecretKey: () => SECRET_KEYS.CUSTOM,
            customBinding: { mode: 'direct', id: 'cust-1' },
            deleteSecret,
        });
        expect(missingOutcome).toEqual({
            ok: false,
            id: '',
            quiet: true,
            reason: 'secret_not_found',
            key: SECRET_KEYS.CUSTOM,
            requestedId: 'nonexistent-id',
        });
        expect(deleteSecret).not.toHaveBeenCalled();

        // Deletes explicit custom secret ID directly instead of mutating custom bindings
        const deletedDirect = await executeSecretDeleteCommand({
            args: { quiet: 'true' },
            value: 'cust-1',
            secretState,
            resolveSecretKey: () => SECRET_KEYS.CUSTOM,
            customBinding: { mode: 'direct', id: 'cust-1' },
            deleteSecret,
        });
        expect(deletedDirect).toEqual({
            ok: true,
            id: 'cust-1',
            quiet: true,
            key: SECRET_KEYS.CUSTOM,
        });
        expect(deleteSecret).toHaveBeenCalledWith(SECRET_KEYS.CUSTOM, 'cust-1');

        // Resolves reference-mode custom binding key and ID when no explicit args are supplied
        deleteSecret.mockClear();
        const deletedRef = await executeSecretDeleteCommand({
            args: { quiet: 'true' },
            value: '',
            secretState,
            resolveSecretKey: () => SECRET_KEYS.CUSTOM,
            customBinding: { mode: 'reference', key: SECRET_KEYS.OPENAI, id: 'oai-ref-1' },
            deleteSecret,
        });
        expect(deletedRef).toEqual({
            ok: true,
            id: 'oai-ref-1',
            quiet: true,
            key: SECRET_KEYS.OPENAI,
        });
        expect(deleteSecret).toHaveBeenCalledWith(SECRET_KEYS.OPENAI, 'oai-ref-1');
    });
});

describe('Secret Key Manager view model, profile usage tracking, and reconnect decisions', () => {
    const sampleState = {
        [SECRET_KEYS.OPENAI]: [
            { id: 'oai-active', label: 'OpenAI Main', value: 'sk-openai-main-111', active: true },
            { id: 'oai-profile', label: 'OpenAI Aux', value: 'sk-openai-aux-222', active: false },
            { id: 'oai-orphan', label: 'Old Duplicate', value: 'sk-openai-old-333', active: false },
        ],
        [SECRET_KEYS.CUSTOM]: [
            { id: 'cust-1', label: 'Relay One', value: 'sk-custom-relay-444', active: true },
            { id: 'cust-unused', label: '', value: 'sk-custom-unused-555', active: false },
        ],
        [SECRET_KEYS.ELEVENLABS]: [
            { id: 'xi-1', label: 'Voice Key', value: 'xi-secret-voice-666', active: true },
        ],
    };

    const sampleProfiles = [
        { id: 'p1', name: 'GPT-5 Aux', mode: 'cc', api: 'openai', 'secret-id': 'oai-profile' },
        {
            id: 'p2',
            name: 'Managed Relay',
            mode: 'cc',
            api: 'custom',
            'custom-connection': {
                credential: { mode: 'reference', key: SECRET_KEYS.OPENAI, id: 'oai-profile' },
            },
        },
        { id: 'p3', name: 'Embed OpenAI', mode: 'embed', source: 'openai', 'secret-id': 'oai-active' },
    ];

    test('collectSecretProfileUsages deduplicates profile references across secret-id and custom-connection', () => {
        const { usageBySecretId, customBound } = collectSecretProfileUsages(
            sampleProfiles,
            { mode: 'reference', key: SECRET_KEYS.OPENAI, id: 'oai-profile' },
        );
        expect(usageBySecretId.get('oai-profile')).toEqual(['GPT-5 Aux', 'Managed Relay']);
        expect(usageBySecretId.get('oai-active')).toEqual(['Embed OpenAI']);
        expect(usageBySecretId.has('oai-orphan')).toBe(false);
        expect(customBound).toEqual({ key: SECRET_KEYS.OPENAI, id: 'oai-profile' });
    });

    test('buildSecretManagerViewModel computes current/all scopes, search filter, unused items, and managed Custom selection', () => {
        const friendly = {
            [SECRET_KEYS.OPENAI]: 'OpenAI',
            [SECRET_KEYS.CUSTOM]: 'Custom (OpenAI-compatible)',
            [SECRET_KEYS.ELEVENLABS]: 'ElevenLabs TTS',
        };
        const resolveName = (k) => friendly[k] || k;

        // Current provider scope on OpenAI identifies only truly unused keys
        const currentVm = buildSecretManagerViewModel({
            secretState: sampleState,
            scopeKey: SECRET_KEYS.OPENAI,
            viewScope: 'current',
            profiles: sampleProfiles,
            resolveProviderName: resolveName,
        });
        expect(currentVm.effectiveViewScope).toBe('current');
        expect(currentVm.totalAllCount).toBe(6);
        expect(currentVm.nonEmptyBucketCount).toBe(3);
        expect(currentVm.currentScopeCount).toBe(3);
        expect(currentVm.groups).toHaveLength(1);
        expect(currentVm.unusedVisibleItems.map(i => i.id)).toEqual(['oai-orphan']);
        expect(currentVm.visibleItems.find(i => i.id === 'oai-active')?.isSelected).toBe(true);
        expect(currentVm.visibleItems.find(i => i.id === 'oai-profile')?.usedByProfiles).toEqual(['GPT-5 Aux', 'Managed Relay']);

        // Managed Custom connection highlights customBound credential instead of raw bucket active flag
        const managedCustomVm = buildSecretManagerViewModel({
            secretState: sampleState,
            scopeKey: SECRET_KEYS.CUSTOM,
            viewScope: 'all',
            profiles: sampleProfiles,
            isManagedCustomActive: true,
            customActiveCredential: { mode: 'reference', key: SECRET_KEYS.OPENAI, id: 'oai-profile' },
            customCredentialKeys: [SECRET_KEYS.OPENAI, SECRET_KEYS.CUSTOM],
            resolveProviderName: resolveName,
        });
        // Scope key bucket comes first in 'all' view
        expect(managedCustomVm.groups[0].key).toBe(SECRET_KEYS.CUSTOM);
        const cust1 = managedCustomVm.visibleItems.find(i => i.id === 'cust-1');
        const oaiBound = managedCustomVm.visibleItems.find(i => i.id === 'oai-profile');
        const xi1 = managedCustomVm.visibleItems.find(i => i.id === 'xi-1');
        expect(cust1?.isSelected).toBe(false);
        expect(cust1?.selectAction).toBe('bind-custom');
        expect(oaiBound?.isSelected).toBe(true);
        expect(oaiBound?.isCustomBound).toBe(true);
        // Non-chat-completion bucket in 'all' view still rotates its own bucket
        expect(xi1?.selectAction).toBe('rotate');

        // Search filters across profile names, labels, masked suffixes, and provider names
        const filteredVm = buildSecretManagerViewModel({
            secretState: sampleState,
            scopeKey: null,
            viewScope: 'all',
            searchQuery: 'managed relay',
            profiles: sampleProfiles,
            resolveProviderName: resolveName,
        });
        expect(filteredVm.visibleItems.map(i => i.id)).toEqual(['oai-profile']);
    });

    test('shouldReconnectMainApiAfterSecretDeletion avoids spurious reconnects when deleting inactive or unrelated keys', () => {
        // Deleting an unused key in the active bucket leaves active ID unchanged -> no reconnect
        expect(shouldReconnectMainApiAfterSecretDeletion({
            deletedItems: [{ key: SECRET_KEYS.OPENAI, id: 'oai-orphan' }],
            mainApiKey: SECRET_KEYS.OPENAI,
            previousActiveId: 'oai-active',
            nextActiveId: 'oai-active',
            customBound: null,
        })).toEqual({
            shouldReconnectMainApi: false,
            deletedActiveCustomBinding: false,
        });

        // Deleting the active key in the current main API bucket -> reconnect once
        expect(shouldReconnectMainApiAfterSecretDeletion({
            deletedItems: [{ key: SECRET_KEYS.OPENAI, id: 'oai-active' }],
            mainApiKey: SECRET_KEYS.OPENAI,
            previousActiveId: 'oai-active',
            nextActiveId: 'oai-profile',
            customBound: null,
        })).toEqual({
            shouldReconnectMainApi: true,
            deletedActiveCustomBinding: false,
        });

        // Deleting the key currently bound to managed Custom connection -> flags custom unbind + reconnect
        expect(shouldReconnectMainApiAfterSecretDeletion({
            deletedItems: [{ key: SECRET_KEYS.OPENAI, id: 'oai-profile' }],
            mainApiKey: SECRET_KEYS.OPENAI,
            previousActiveId: 'oai-active',
            nextActiveId: 'oai-active',
            customBound: { key: SECRET_KEYS.OPENAI, id: 'oai-profile' },
        })).toEqual({
            shouldReconnectMainApi: true,
            deletedActiveCustomBinding: true,
        });
    });
});
