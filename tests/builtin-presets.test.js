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
});
