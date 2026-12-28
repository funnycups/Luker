// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import {
    HOST_SECRET_PREFIX,
    SECRET_KEYS,
    buildSecretSummaryEntries,
    executeSecretDeleteCommand,
    executeSecretWriteCommand,
    findSecretLabelById,
    formatSecretSummaryLabel,
    formatSecretValueForLabel,
    getActiveSecretLabelFromState,
    getHostSecretKey,
    isHostSecretKey,
    isValidSecretKey,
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
