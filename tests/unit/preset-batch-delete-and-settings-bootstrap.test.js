// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import { Request as NodeFetchRequest, Response as NodeFetchResponse } from 'node-fetch';

import { deletePresetsBatch } from '../../public/scripts/presets/batch-delete-client.js';
import {
    SETTINGS_GET_ENDPOINT,
    TEMPLATE_API_IDS,
    isSettingsGetRequest,
    normalizeSettingsSaveOptions,
} from '../../public/scripts/settings/bootstrap-hydration.js';

if (typeof globalThis.Request === 'undefined') {
    globalThis.Request = NodeFetchRequest;
}
if (typeof globalThis.Response === 'undefined') {
    globalThis.Response = NodeFetchResponse;
}

describe('deletePresetsBatch', () => {
    test('flushes pending settings strictly before issuing POST /api/presets/delete-batch with idempotency header', async () => {
        const callOrder = [];
        const flushPendingSettingsSave = jest.fn(async () => {
            callOrder.push('flush');
        });
        const reconcileServerSettingsDelta = jest.fn(() => {
            callOrder.push('reconcile');
        });
        const invalidatePresetResourceReads = jest.fn(() => {
            callOrder.push('invalidateReads');
        });
        const invalidatePresetListResourceReads = jest.fn(() => {
            callOrder.push('invalidateList');
        });
        const invalidatePresetStateCache = jest.fn(async () => {
            callOrder.push('invalidateState');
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
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl,
            idempotencyKey: 'batch-del-key-1',
        });

        expect(callOrder).toEqual(['flush', 'fetch', 'reconcile', 'invalidateReads', 'invalidateList', 'invalidateState']);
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
        expect(invalidatePresetResourceReads).toHaveBeenCalledWith('openai', ['Alpha']);
        expect(invalidatePresetListResourceReads).toHaveBeenCalledWith('openai');
        expect(invalidatePresetStateCache).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'Alpha' } });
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
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();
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
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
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
        expect(invalidatePresetResourceReads).toHaveBeenCalledWith('openai', ['Beta']);
        expect(invalidatePresetListResourceReads).toHaveBeenCalledWith('openai');
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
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
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();

        const readOnlyPayload503 = { error: 'storage_read_only', message: 'read only' };
        const res503 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: false,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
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
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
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
        expect(invalidatePresetResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetListResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
    });

    test('handles non-JSON 500 error responses without throwing SyntaxError', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();

        const outcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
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
        expect(invalidatePresetResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetListResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
    });

    test('treats malformed or ok:false 2xx responses as failures without reconciling or invalidating', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();

        const nonJson200 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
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
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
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
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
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
        expect(invalidatePresetResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetListResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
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
            invalidatePresetResourceReads: jest.fn(),
            invalidatePresetListResourceReads: jest.fn(),
            invalidatePresetStateCache: jest.fn(),
            fetchImpl,
        })).rejects.toThrow('flush failed');

        expect(fetchImpl).not.toHaveBeenCalled();
    });

    test('prompts and retries invalid_resource failed items with undoable: false when confirmed, and preserves failed when declined', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();
        const requests = [];
        const fetchImpl = jest.fn(async (_url, init) => {
            const body = JSON.parse(init.body);
            requests.push({ body, idempotencyKey: init.headers['X-Idempotency-Key'] });
            if (body.undoable === true) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        apiId: 'openai',
                        undoToken: 'trash-preset-1',
                        expiresAt: 1700000000000,
                        deleted: ['GoodPreset'],
                        failed: [{ name: 'BrokenPreset', code: 'invalid_resource', error: 'Invalid JSON' }],
                        settingsDelta: { operations: [{ op: 'replace', path: '/a', value: 1 }] },
                    }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    apiId: 'openai',
                    undoToken: null,
                    expiresAt: null,
                    deleted: ['BrokenPreset'],
                    failed: [],
                    settingsDelta: { operations: [{ op: 'replace', path: '/b', value: 2 }] },
                }),
            };
        });

        const confirmYes = jest.fn(async () => true);
        const confirmedOutcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['GoodPreset', 'BrokenPreset'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl,
            confirmPermanentDelete: confirmYes,
        });

        expect(confirmYes).toHaveBeenCalledWith(['BrokenPreset']);
        expect(requests).toHaveLength(2);
        expect(requests[0].body).toEqual({ apiId: 'openai', names: ['GoodPreset', 'BrokenPreset'], undoable: true });
        expect(requests[1].body).toEqual({ apiId: 'openai', names: ['BrokenPreset'], undoable: false });
        expect(requests[1].idempotencyKey).not.toBe(requests[0].idempotencyKey);
        expect(confirmedOutcome.ok).toBe(true);
        expect(confirmedOutcome.deleted).toEqual(['GoodPreset', 'BrokenPreset']);
        expect(confirmedOutcome.failed).toEqual([]);
        expect(confirmedOutcome.undoToken).toBe('trash-preset-1');
        expect(reconcileServerSettingsDelta).toHaveBeenCalledTimes(2);
        expect(invalidatePresetResourceReads).toHaveBeenNthCalledWith(1, 'openai', ['GoodPreset']);
        expect(invalidatePresetResourceReads).toHaveBeenNthCalledWith(2, 'openai', ['BrokenPreset']);
        expect(invalidatePresetListResourceReads).toHaveBeenCalledTimes(2);
        expect(invalidatePresetStateCache).toHaveBeenNthCalledWith(1, { target: { apiId: 'openai', name: 'GoodPreset' } });
        expect(invalidatePresetStateCache).toHaveBeenNthCalledWith(2, { target: { apiId: 'openai', name: 'BrokenPreset' } });

        const confirmNo = jest.fn(async () => false);
        requests.length = 0;
        invalidatePresetStateCache.mockClear();
        const declinedOutcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['GoodPreset', 'BrokenPreset'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl,
            confirmPermanentDelete: confirmNo,
        });
        expect(confirmNo).toHaveBeenCalledWith(['BrokenPreset']);
        expect(requests).toHaveLength(1);
        expect(declinedOutcome.deleted).toEqual(['GoodPreset']);
        expect(declinedOutcome.failed).toEqual([{ name: 'BrokenPreset', code: 'invalid_resource', error: 'Invalid JSON' }]);
        expect(invalidatePresetStateCache).toHaveBeenCalledTimes(1);
        expect(invalidatePresetStateCache).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'GoodPreset' } });
    });
});

describe('settings bootstrap-hydration helpers', () => {
    test('isSettingsGetRequest matches only same-origin POST /api/settings/get', () => {
        expect(SETTINGS_GET_ENDPOINT).toBe('/api/settings/get');
        expect(TEMPLATE_API_IDS).toEqual(['context', 'instruct', 'sysprompt', 'reasoning']);

        const origin = 'http://localhost:8000';
        expect(isSettingsGetRequest('/api/settings/get', { method: 'POST' }, origin)).toBe(true);
        expect(isSettingsGetRequest('http://localhost:8000/api/settings/get?x=1', { method: 'post' }, origin)).toBe(true);
        expect(isSettingsGetRequest(new Request('http://localhost:8000/api/settings/get', { method: 'POST' }), undefined, origin)).toBe(true);

        expect(isSettingsGetRequest('/api/settings/get', { method: 'GET' }, origin)).toBe(false);
        expect(isSettingsGetRequest('/api/settings/get', undefined, origin)).toBe(false);
        expect(isSettingsGetRequest('/api/settings/save', { method: 'POST' }, origin)).toBe(false);
        expect(isSettingsGetRequest('https://other.example/api/settings/get', { method: 'POST' }, origin)).toBe(false);
        expect(isSettingsGetRequest('http://[::1', { method: 'POST' }, origin)).toBe(false);
        expect(isSettingsGetRequest('/api/settings/get', { method: 'POST' }, '')).toBe(false);
    });

    test('normalizeSettingsSaveOptions handles defaults, sync opt-out, and forced async diff', () => {
        const onSaved = () => {};
        expect(normalizeSettingsSaveOptions(null)).toEqual({
            onSaved: undefined,
            asyncDiff: true,
            directSave: false,
        });
        expect(normalizeSettingsSaveOptions({ onSaved, diffMode: 'sync', directSave: true })).toEqual({
            onSaved,
            asyncDiff: false,
            directSave: true,
        });
        expect(normalizeSettingsSaveOptions({ asyncDiff: false })).toEqual({
            onSaved: undefined,
            asyncDiff: false,
            directSave: false,
        });
        expect(normalizeSettingsSaveOptions({ diffMode: 'sync', asyncDiff: false }, { forceAsyncDiff: true })).toEqual({
            onSaved: undefined,
            asyncDiff: true,
            directSave: false,
        });
    });
});
