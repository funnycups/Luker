import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    listBuiltinPresetMetas,
    getBuiltinPresetMeta,
    isBuiltinPresetRef,
    isAnyBuiltinPresetRefSyntax,
    parseBuiltinPresetId,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
    ensureBuiltinPresetLoaded,
    ensureAllBuiltinPresetsLoaded,
    getBuiltinPresetSync,
    loadBuiltinPreset,
    copyBuiltinPresetToLibrary,
    clearBuiltinPresetCache,
} from '../public/scripts/lib/builtin-presets.js';

describe('builtin-presets registry', () => {
    beforeEach(() => clearBuiltinPresetCache());

    test('resolves empty, sentinel, builtin refs, and literal user names without shadowing', () => {
        expect(resolvePluginPresetRef('')).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(resolvePluginPresetRef('  ', { defaultBuiltin: BUILTIN_PRESET_IDS.agentDirector }))
            .toBe(BUILTIN_PRESET_REFS.agentDirector);
        expect(resolvePluginPresetRef(null, { defaultBuiltin: BUILTIN_PRESET_REFS.agentDirector }))
            .toBe(BUILTIN_PRESET_REFS.agentDirector);
        expect(resolvePluginPresetRef(CURRENT_PRESET_SENTINEL)).toBe('');
        expect(resolvePluginPresetRef(BUILTIN_PRESET_REFS.pluginOnly)).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(resolvePluginPresetRef(BUILTIN_PRESET_REFS.agentDirector)).toBe(BUILTIN_PRESET_REFS.agentDirector);
        expect(resolvePluginPresetRef('plugin-only')).toBe('plugin-only');
        expect(resolvePluginPresetRef('agent-director')).toBe('agent-director');
        expect(resolvePluginPresetRef('my-custom')).toBe('my-custom');
        expect(() => resolvePluginPresetRef('luker:builtin:unknown')).toThrow(/Unknown built-in preset/);
    });

    test('exposes immutable metadata for plugin-only and agent-director', () => {
        const metas = listBuiltinPresetMetas();
        expect(Object.isFrozen(metas)).toBe(true);
        expect(Object.isFrozen(metas[0])).toBe(true);
        expect(metas.map(m => m.ref)).toEqual([
            BUILTIN_PRESET_REFS.pluginOnly,
            BUILTIN_PRESET_REFS.agentDirector,
        ]);
        expect(getBuiltinPresetMeta(BUILTIN_PRESET_REFS.agentDirector)?.url).toBe('/presets/agent-director.json');
        expect(getBuiltinPresetMeta(BUILTIN_PRESET_IDS.pluginOnly)?.defaultDeriveMode).toBe('jailbreak-only');
        expect(getBuiltinPresetMeta(BUILTIN_PRESET_IDS.agentDirector)?.defaultDeriveMode).toBe('orchestrator-optimize');
        expect(getBuiltinPresetMeta('luker:builtin:unknown')).toBeNull();
        expect(isBuiltinPresetRef(BUILTIN_PRESET_REFS.pluginOnly)).toBe(true);
        expect(isBuiltinPresetRef('plugin-only')).toBe(false);
        expect(isBuiltinPresetRef('luker:builtin:unknown')).toBe(false);
        expect(isAnyBuiltinPresetRefSyntax('luker:builtin:unknown')).toBe(true);
        expect(isAnyBuiltinPresetRefSyntax('plugin-only')).toBe(false);
        expect(parseBuiltinPresetId(BUILTIN_PRESET_REFS.pluginOnly)).toBe('plugin-only');
        expect(parseBuiltinPresetId(BUILTIN_PRESET_IDS.agentDirector)).toBe('agent-director');
        expect(parseBuiltinPresetId('luker:builtin:unknown')).toBe('');
        expect(isCurrentPresetSentinel(CURRENT_PRESET_SENTINEL)).toBe(true);
        expect(isCurrentPresetSentinel('')).toBe(false);
    });

    test('deduplicates concurrent loads, strips connection fields, returns isolated clones, and caches for sync reads', async () => {
        const fetchImpl = jest.fn(async () => ({
            ok: true,
            json: async () => ({
                temperature: 1,
                stream_openai: false,
                openai_model: 'gpt-4o',
                reverse_proxy: 'https://example.com',
                prompts: [{ identifier: 'main', content: 'hi' }],
            }),
        }));
        const [a, b] = await Promise.all([
            ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl }),
            loadBuiltinPreset(BUILTIN_PRESET_IDS.pluginOnly, { fetchImpl }),
        ]);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(fetchImpl).toHaveBeenCalledWith('/presets/plugin-only.json', expect.any(Object));
        expect(a.openai_model).toBeUndefined();
        expect(a.reverse_proxy).toBeUndefined();
        a.temperature = 99;
        expect(b.temperature).toBe(1);
        expect(getBuiltinPresetSync(BUILTIN_PRESET_REFS.pluginOnly).temperature).toBe(1);
        expect(() => getBuiltinPresetSync('luker:builtin:unknown')).toThrow(/Unknown built-in preset/);
        expect(getBuiltinPresetSync('not-a-builtin')).toBeNull();
    });

    test('preloads all built-ins via ensureAllBuiltinPresetsLoaded', async () => {
        const fetchImpl = jest.fn(async (url) => ({
            ok: true,
            json: async () => ({
                temperature: url.includes('agent-director') ? 0.8 : 1,
                prompts: [],
            }),
        }));

        await ensureAllBuiltinPresetsLoaded({ fetchImpl });

        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(getBuiltinPresetSync(BUILTIN_PRESET_REFS.pluginOnly)?.temperature).toBe(1);
        expect(getBuiltinPresetSync(BUILTIN_PRESET_REFS.agentDirector)?.temperature).toBe(0.8);
    });

    test('fails loudly on HTTP/parse/shape error and does not poison cache for subsequent retries', async () => {
        const fetchImpl = jest.fn()
            .mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Internal Server Error' })
            .mockResolvedValueOnce({ ok: true, json: async () => ['not-an-object'] })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ temperature: 0.7, prompts: [] }) });

        await expect(ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl }))
            .rejects.toThrow(/plugin-only.*500/i);
        expect(getBuiltinPresetSync(BUILTIN_PRESET_REFS.pluginOnly)).toBeNull();

        await expect(ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl }))
            .rejects.toThrow(/plugin-only.*invalid/i);
        expect(getBuiltinPresetSync(BUILTIN_PRESET_REFS.pluginOnly)).toBeNull();

        const recovered = await ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl });
        expect(recovered.temperature).toBe(0.7);
        expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    test('copies a built-in preset into user library with select: false and honors overwrite confirmation', async () => {
        const manager = {
            getAllPresets: jest.fn(() => ['Default', 'plugin-only']),
            savePreset: jest.fn(async () => {}),
        };
        const context = { getPresetManager: () => manager };
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ temperature: 1 }) }));

        const declined = await copyBuiltinPresetToLibrary(BUILTIN_PRESET_REFS.pluginOnly, 'plugin-only', {
            context,
            fetchImpl,
            confirmOverwrite: async () => false,
        });
        expect(declined).toEqual({ saved: false, name: 'plugin-only' });
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(manager.savePreset).not.toHaveBeenCalled();

        const saved = await copyBuiltinPresetToLibrary(BUILTIN_PRESET_REFS.pluginOnly, 'plugin-only-copy', {
            context,
            fetchImpl,
        });
        expect(saved).toEqual({ saved: true, name: 'plugin-only-copy' });
        expect(manager.savePreset).toHaveBeenCalledWith(
            'plugin-only-copy',
            expect.objectContaining({ temperature: 1, name: 'plugin-only-copy' }),
            { select: false },
        );

        await expect(copyBuiltinPresetToLibrary(BUILTIN_PRESET_REFS.pluginOnly, '   ', { context, fetchImpl }))
            .rejects.toThrow(/empty/i);
        await expect(copyBuiltinPresetToLibrary('luker:builtin:unknown', 'copy', { context, fetchImpl }))
            .rejects.toThrow(/Unknown built-in preset/);
    });

    test('copyBuiltinPresetToLibrary rejects reserved protocol names upfront, matches existing names case-insensitively, and treats findPreset index 0 as existing', async () => {
        const manager = {
            getAllPresets: jest.fn(() => ['Plugin-Only']),
            findPreset: jest.fn(() => undefined),
            savePreset: jest.fn(async () => {}),
        };
        const context = { getPresetManager: () => manager };
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ temperature: 1 }) }));

        for (const reserved of [BUILTIN_PRESET_REFS.pluginOnly, 'luker:builtin:custom', CURRENT_PRESET_SENTINEL]) {
            await expect(copyBuiltinPresetToLibrary(BUILTIN_PRESET_REFS.pluginOnly, reserved, { context, fetchImpl }))
                .rejects.toThrow(/reserved/i);
        }
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(manager.savePreset).not.toHaveBeenCalled();

        const caseConfirm = jest.fn(async () => false);
        const caseDeclined = await copyBuiltinPresetToLibrary(BUILTIN_PRESET_REFS.pluginOnly, 'plugin-only', {
            context,
            fetchImpl,
            confirmOverwrite: caseConfirm,
        });
        expect(caseConfirm).toHaveBeenCalledWith('plugin-only');
        expect(caseDeclined).toEqual({ saved: false, name: 'plugin-only' });

        manager.getAllPresets.mockReturnValue([]);
        manager.findPreset.mockReturnValue(0);
        const zeroConfirm = jest.fn(async () => false);
        const zeroDeclined = await copyBuiltinPresetToLibrary(BUILTIN_PRESET_REFS.pluginOnly, 'ZeroIndexPreset', {
            context,
            fetchImpl,
            confirmOverwrite: zeroConfirm,
        });
        expect(zeroConfirm).toHaveBeenCalledWith('ZeroIndexPreset');
        expect(zeroDeclined).toEqual({ saved: false, name: 'ZeroIndexPreset' });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    test('isolates caller AbortSignals on shared in-flight loads and aborts underlying fetch only when all subscribers abort', async () => {
        const fetchSignals = [];
        const fetchResolvers = [];
        const fetchImpl = jest.fn((_url, init = {}) => {
            fetchSignals.push(init.signal);
            return new Promise((resolve, reject) => {
                init.signal?.addEventListener('abort', () => {
                    const err = new Error('Underlying fetch aborted');
                    err.name = 'AbortError';
                    reject(err);
                }, { once: true });
                fetchResolvers.push({ resolve, reject });
            });
        });

        // Case 1: Caller 1 aborts while Caller 2 is still waiting -> Caller 1 rejects immediately, Caller 2 succeeds
        const c1 = new AbortController();
        const c2 = new AbortController();
        const p1 = ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl, signal: c1.signal });
        const p2 = ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl, signal: c2.signal });

        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(fetchSignals[0]?.aborted).toBe(false);

        c1.abort();
        await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchSignals[0]?.aborted).toBe(false);

        fetchResolvers[0].resolve({
            ok: true,
            json: async () => ({ temperature: 0.65, prompts: [] }),
        });
        await expect(p2).resolves.toMatchObject({ temperature: 0.65 });

        // Case 2: Single subscriber aborts -> underlying fetch is aborted and a subsequent call starts a fresh fetch
        clearBuiltinPresetCache();
        const c3 = new AbortController();
        const p3 = ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.agentDirector, { fetchImpl, signal: c3.signal });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(fetchSignals[1]?.aborted).toBe(false);

        c3.abort();
        await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchSignals[1]?.aborted).toBe(true);

        const p4 = ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.agentDirector, { fetchImpl });
        expect(fetchImpl).toHaveBeenCalledTimes(3);
        fetchResolvers[2].resolve({
            ok: true,
            json: async () => ({ temperature: 0.9, prompts: [] }),
        });
        await expect(p4).resolves.toMatchObject({ temperature: 0.9 });
    });
});
