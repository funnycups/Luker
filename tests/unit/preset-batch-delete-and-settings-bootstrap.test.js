// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';

import { deletePresetsBatch } from '../../public/scripts/presets/batch-delete-client.js';

describe('deletePresetsBatch', () => {
    test('flushes pending settings strictly before issuing POST /api/presets/delete-batch with idempotency header', async () => {
        const callOrder = [];
        const flushPendingSettingsSave = jest.fn(async () => {
            callOrder.push('flush');
        });
        const reconcileServerSettingsDelta = jest.fn(() => {
            callOrder.push('reconcile');
        });
        const invalidateResourceReadsByPrefix = jest.fn(() => {
            callOrder.push('invalidate');
        });
        const serverPayload = {
            ok: true,
            apiId: 'openai',
            undoToken: 'trash-1',
            expiresAt: 1700000000000,
            deleted: ['Alpha'],
            failed: [],
            settingsDelta: {
                operations: [
                    { op: 'replace', path: '/oai_settings/preset_settings_openai', value: 'Beta' },
                ],
            },
        };
        const fetchImpl = jest.fn(async () => {
            callOrder.push('fetch');
            return {
                ok: true,
                status: 200,
                json: async () => serverPayload,
            };
        });

        const outcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
            flushPendingSettingsSave,
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl,
            idempotencyKey: 'batch-del-key-1',
        });

        expect(callOrder).toEqual(['flush', 'fetch', 'reconcile', 'invalidate']);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/presets/delete-batch');
        expect(init.method).toBe('POST');
        expect(init.headers).toEqual({
            'Content-Type': 'application/json',
            'X-CSRF-Token': 'tok',
            'X-Idempotency-Key': 'batch-del-key-1',
        });
        expect(JSON.parse(init.body)).toEqual({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
        });
        expect(reconcileServerSettingsDelta).toHaveBeenCalledWith(serverPayload.settingsDelta.operations);
        expect(invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/presets/');
        expect(outcome).toEqual({
            ok: true,
            status: 200,
            isReadOnly: false,
            deleted: ['Alpha'],
            failed: [],
            undoToken: 'trash-1',
            expiresAt: 1700000000000,
            result: serverPayload,
        });
    });

    test('defaults undoable to true and generates X-Idempotency-Key when idempotencyKey is omitted', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidateResourceReadsByPrefix = jest.fn();
        const fetchImpl = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                apiId: 'openai',
            }),
        }));

        const outcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Beta'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl,
        });

        const [, init] = fetchImpl.mock.calls[0];
        expect(typeof init.headers['X-Idempotency-Key']).toBe('string');
        expect(init.headers['X-Idempotency-Key'].length).toBeGreaterThan(0);
        expect(JSON.parse(init.body)).toEqual({
            apiId: 'openai',
            names: ['Beta'],
            undoable: true,
        });
        expect(reconcileServerSettingsDelta).toHaveBeenCalledWith([]);
        expect(invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/presets/');
        expect(outcome).toEqual({
            ok: true,
            status: 200,
            isReadOnly: false,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: { ok: true, apiId: 'openai' },
        });
    });

    test('marks 503 and storage_read_only responses as isReadOnly without reconciling or invalidating', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidateResourceReadsByPrefix = jest.fn();

        const readOnlyPayload503 = { error: 'storage_read_only', message: 'read only' };
        const res503 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: false,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl: async () => ({
                ok: false,
                status: 503,
                json: async () => readOnlyPayload503,
            }),
        });

        expect(res503).toEqual({
            ok: false,
            status: 503,
            isReadOnly: true,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: readOnlyPayload503,
        });

        const readOnlyPayloadBody = { error: 'storage_read_only' };
        const resBodyFlag = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl: async () => ({
                ok: false,
                status: 500,
                json: async () => readOnlyPayloadBody,
            }),
        });

        expect(resBodyFlag).toEqual({
            ok: false,
            status: 500,
            isReadOnly: true,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: readOnlyPayloadBody,
        });

        expect(reconcileServerSettingsDelta).not.toHaveBeenCalled();
        expect(invalidateResourceReadsByPrefix).not.toHaveBeenCalled();
    });

    test('handles non-JSON 500 error responses without throwing SyntaxError', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidateResourceReadsByPrefix = jest.fn();

        const outcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl: async () => ({
                ok: false,
                status: 500,
                json: async () => {
                    throw new SyntaxError('Unexpected token < in JSON');
                },
            }),
        });

        expect(outcome).toEqual({
            ok: false,
            status: 500,
            isReadOnly: false,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: null,
        });
        expect(reconcileServerSettingsDelta).not.toHaveBeenCalled();
        expect(invalidateResourceReadsByPrefix).not.toHaveBeenCalled();
    });

    test('treats malformed or ok:false 2xx responses as failures without reconciling or invalidating', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidateResourceReadsByPrefix = jest.fn();

        const nonJson200 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => {
                    throw new SyntaxError('Unexpected end of JSON input');
                },
            }),
        });
        expect(nonJson200).toEqual({
            ok: false,
            status: 200,
            isReadOnly: false,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: null,
        });

        const array200 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ['Alpha'],
            }),
        });
        expect(array200.ok).toBe(false);
        expect(array200.status).toBe(200);
        expect(array200.isReadOnly).toBe(false);

        const explicitFail200 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ ok: false, error: 'storage_read_only' }),
            }),
        });
        expect(explicitFail200).toEqual({
            ok: false,
            status: 200,
            isReadOnly: true,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: { ok: false, error: 'storage_read_only' },
        });

        expect(reconcileServerSettingsDelta).not.toHaveBeenCalled();
        expect(invalidateResourceReadsByPrefix).not.toHaveBeenCalled();
    });

    test('propagates flushPendingSettingsSave errors without issuing fetch', async () => {
        const fetchImpl = jest.fn();

        await expect(deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {
                throw new Error('flush failed');
            },
            reconcileServerSettingsDelta: jest.fn(),
            invalidateResourceReadsByPrefix: jest.fn(),
            fetchImpl,
        })).rejects.toThrow('flush failed');

        expect(fetchImpl).not.toHaveBeenCalled();
    });
});
