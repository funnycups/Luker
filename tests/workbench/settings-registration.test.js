// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { createWorkbenchApi, WORKBENCH_API_VERSION } from '../../public/scripts/extensions/workbench/api.js';
import { getWorkbenchApi } from '../../public/scripts/lens-shared/workbench-api.js';
import { readPluginSetting } from '../../public/scripts/extensions/workbench/model/plugin-settings.js';
import { createSampleDef } from './_sample-def.js';

describe('registerSettings failure paths return null and never throw', () => {
    let api;
    let warn;
    beforeEach(() => {
        api = createWorkbenchApi(createWorkbenchRegistry());
        warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => jest.restoreAllMocks());

    test('a valid declaration returns a handle', () => {
        const { def } = createSampleDef();
        const handle = api.registerSettings(def);
        expect(handle).toMatchObject({ id: 'sample_ext' });
        expect(typeof handle.unregister).toBe('function');
        expect(typeof handle.refresh).toBe('function');
        expect(typeof handle.open).toBe('function');
        expect(api.getSettingsDef('sample_ext')).toBe(def);
        handle.unregister();
        expect(api.getSettingsDef('sample_ext')).toBeNull();
    });

    test.each([
        ['undefined', undefined],
        ['null', null],
        ['a string', 'memory'],
        ['an array', []],
    ])('%s is rejected', (_name, value) => {
        expect(api.registerSettings(value)).toBeNull();
    });

    test('a missing, newer or non-integer apiVersion is rejected', () => {
        const mutate = (apiVersion) => ({ ...createSampleDef().def, apiVersion });
        expect(api.registerSettings(mutate(undefined))).toBeNull();
        expect(api.registerSettings(mutate(api.settingsApiVersion + 1))).toBeNull();
        expect(api.registerSettings(mutate(1.5))).toBeNull();
        expect(api.registerSettings(mutate(0))).toBeNull();
        expect(warn).toHaveBeenCalled();
    });

    test('an invalid id is rejected', () => {
        expect(api.registerSettings({ ...createSampleDef().def, id: '' })).toBeNull();
        expect(api.registerSettings({ ...createSampleDef().def, id: 'has space' })).toBeNull();
        expect(api.registerSettings({ ...createSampleDef().def, id: undefined })).toBeNull();
    });

    test('a missing or incomplete store is rejected', () => {
        const base = createSampleDef().def;
        expect(api.registerSettings({ ...base, store: undefined })).toBeNull();
        expect(api.registerSettings({ ...base, store: { get: () => 1 } })).toBeNull();
        expect(api.registerSettings({ ...base, store: { get: () => 1, set: () => {}, subscribe: 'nope' } })).toBeNull();
    });

    test('malformed groups and fields are rejected', () => {
        const base = createSampleDef().def;
        const withFields = (fields) => ({ ...base, groups: [{ id: 'g', title: 'G', fields }] });
        expect(api.registerSettings({ ...base, groups: undefined })).toBeNull();
        expect(api.registerSettings(withFields([{ key: 'a', type: 'colour-wheel', label: 'A' }]))).toBeNull();
        expect(api.registerSettings(withFields([{ key: 'a', type: 'toggle', label: 'A' }, { key: 'a', type: 'toggle', label: 'B' }]))).toBeNull();
        expect(api.registerSettings(withFields([{ key: '__proto__.x', type: 'toggle', label: 'A' }]))).toBeNull();
        expect(api.registerSettings(withFields([{ key: 'a', type: 'segment', label: 'A' }]))).toBeNull();
    });

    test('invalid quickTiers or hooks are rejected', () => {
        const base = createSampleDef().def;
        expect(api.registerSettings({ ...base, quickTiers: { tiers: [], detect: () => '' } })).toBeNull();
        expect(api.registerSettings({ ...base, hooks: { backup: { sections: [] } } })).toBeNull();
        expect(api.registerSettings({ ...base, hooks: 'x' })).toBeNull();
    });

    test('a different declaration object with an already registered id is rejected', () => {
        const first = createSampleDef().def;
        const handle = api.registerSettings(first);
        expect(handle).not.toBeNull();
        expect(api.registerSettings(createSampleDef().def)).toBeNull();
        expect(api.getSettingsDef('sample_ext')).toBe(first);
        expect(api.registerSettings(first)).not.toBeNull();
    });

    test('a stale handle cannot unregister a newer registration', () => {
        const def = createSampleDef().def;
        const stale = api.registerSettings(def);
        const fresh = api.registerSettings(def);
        stale.unregister();
        expect(api.getSettingsDef('sample_ext')).toBe(def);
        fresh.unregister();
        expect(api.getSettingsDef('sample_ext')).toBeNull();
    });

    test('a declaration whose getters throw does not make registerSettings throw', () => {
        const def = createSampleDef().def;
        Object.defineProperty(def, 'groups', { get() { throw new Error('boom'); }, enumerable: true });
        expect(() => api.registerSettings(def)).not.toThrow();
        expect(api.registerSettings(def)).toBeNull();
    });
});

describe('getWorkbenchApi and readPluginSetting contracts', () => {
    test('getWorkbenchApi is null when the API is missing, disabled or too old and surfaces errors from getExtensionApi', () => {
        expect(getWorkbenchApi({ getExtensionApi: () => undefined })).toBeNull();
        expect(getWorkbenchApi({ getExtensionApi: () => null })).toBeNull();
        expect(getWorkbenchApi({})).toBeNull();
        expect(() => getWorkbenchApi({ getExtensionApi: () => { throw new Error('no'); } })).toThrow('no');
        expect(getWorkbenchApi({ getExtensionApi: () => ({ apiVersion: 0 }) })).toBeNull();
        expect(getWorkbenchApi({ getExtensionApi: () => ({ apiVersion: WORKBENCH_API_VERSION }) })).toEqual({ apiVersion: WORKBENCH_API_VERSION });
    });

    test('readPluginSetting propagates errors thrown by a registered store getter', () => {
        const registry = createWorkbenchRegistry();
        const api = createWorkbenchApi(registry);
        const def = createSampleDef().def;
        def.store = {
            get: () => { throw new Error('broken store'); },
            set: () => {},
            subscribe: () => () => {},
        };
        expect(api.registerSettings(def)).not.toBeNull();
        expect(() => readPluginSetting('sample_ext', 'updateEvery', registry)).toThrow('broken store');
    });
});
