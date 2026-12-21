/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import { createHistoryPage } from '../../public/scripts/extensions/workbench/pages/history.js';
import {
    deepStripSecrets,
    restoreObjectInPlace,
} from '../../public/scripts/lens-shared/model/settings-backup.js';
import { stripExecutableCustomTools } from '../../public/scripts/lens-shared/model/pack-utils.js';
import {
    BACKUP_FILE_FORMAT,
    BACKUP_SCHEMA_VERSION,
    BACKUP_STATE_NAMESPACE,
    applyBackupPayload,
    buildBackupPayload,
    createConfigBackupManager,
    validateBackupEnvelope,
} from '../../public/scripts/extensions/workbench/model/config-backups.js';

function createBackupHarness({
    saveSettingsResult = { ok: true, status: 'saved' },
    failSecondExtensionImport = false,
} = {}) {
    const stateStore = new Map();
    const stateCtrl = { failNextRead: null, failNextWrite: null };

    const memoryLive = {
        enabled: true,
        recallMethod: 'rag',
        extractPresetName: 'Mem Prompt',
        extractApiPresetName: 'Local Mem Conn',
        apiKey: 'sk-local-mem-secret',
        chatOverrides: { c1: { foo: 1 } },
    };
    const orchLive = {
        enabled: true,
        executionMode: 'director',
        llmNodePresetName: 'Orch Prompt',
        customTools: [{ name: 'localTool', body: 'return 1;' }],
    };
    const searchLive = {
        enabled: true,
        provider: 'searxng',
        providers: { searxng: { baseUrl: 'http://127.0.0.1:8080', safeSearch: 'strict' } },
        agentApiPresetName: 'Local Search Conn',
    };
    const sdLive = {
        enabled: true,
        autoGenerate: false,
        auto_url: 'http://127.0.0.1:7860',
        auto_auth: 'user:secret',
    };

    const presetStore = new Map([
        ['Main Chat', { temperature: 1.0 }],
        ['Mem Prompt', { temperature: 0.2, prompts: [{ identifier: 'm', content: 'mem' }] }],
        ['Orch Prompt', { temperature: 0.3, prompts: [{ identifier: 'o', content: 'orch' }] }],
    ]);
    let selectedMain = 'Main Chat';
    const auxState = { auxiliaryProfile: 'Local Aux Conn', auxiliaryPreset: 'Aux Preset' };
    const chatCompletionSettings = { function_calling: true };

    const ctx = {
        chatCompletionSettings,
        extensionSettings: {
            workbench: {
                uiMode: 'advanced',
                ai: { default: { connection: 'Local WB Conn', preset: 'WB Preset' } },
            },
            memory_graph: memoryLive,
            orchestrator: orchLive,
            search_tools: searchLive,
            sd: sdLive,
        },
        saveSettings: jest.fn(async () => (
            typeof saveSettingsResult === 'function' ? saveSettingsResult() : saveSettingsResult
        )),
        saveSettingsDebounced: jest.fn(),
        async getGlobalState(namespace) {
            if (stateCtrl.failNextRead) {
                const err = stateCtrl.failNextRead;
                stateCtrl.failNextRead = null;
                return { ok: false, reason: err.reason || 'STORAGE_ERROR', hint: err.hint || 'read failed' };
            }
            return { ok: true, state: stateStore.has(namespace) ? structuredClone(stateStore.get(namespace)) : {} };
        },
        async updateGlobalState(namespace, updater) {
            if (stateCtrl.failNextWrite) {
                const err = stateCtrl.failNextWrite;
                stateCtrl.failNextWrite = null;
                return { ok: false, reason: err.reason || 'STORAGE_ERROR', hint: err.hint || 'write failed' };
            }
            const cur = stateStore.has(namespace) ? structuredClone(stateStore.get(namespace)) : {};
            const next = await updater(cur);
            stateStore.set(namespace, structuredClone(next));
            return { ok: true, state: structuredClone(next) };
        },
        ensurePresetHydrated: jest.fn(async (_api, name) => presetStore.get(name) || null),
        presets: {
            resolveGlobalOnly(name) {
                const target = String(name || '').trim().toLowerCase();
                for (const key of presetStore.keys()) {
                    if (key.toLowerCase() === target) return { collection: 'openai', name: key, origin: { kind: 'global' } };
                }
                return null;
            },
            getStored(ref) {
                const name = typeof ref === 'string' ? ref : ref?.name;
                if (!name || !presetStore.has(name)) return null;
                return { ref: { collection: 'openai', name, origin: { kind: 'global' } }, body: structuredClone(presetStore.get(name)) };
            },
            async save(target, body, options = {}) {
                const name = String(target?.name || '').trim();
                presetStore.set(name, structuredClone(body));
                if (options.select === true) selectedMain = name;
                return { ok: true, ref: { collection: 'openai', name, origin: { kind: 'global' } }, body: structuredClone(body) };
            },
        },
        getPresetManager(apiId) {
            if (apiId !== 'openai') return null;
            return {
                getSelectedPresetName: () => selectedMain,
                async deletePreset(name) {
                    presetStore.delete(name);
                    return true;
                },
            };
        },
        getExtensionApi(name) {
            if (name === 'connection-manager') {
                return {
                    getState: () => ({ ...auxState, selectedProfileId: 'p1', profiles: [], embedProfiles: [], rerankProfiles: [] }),
                    setAuxiliaryConfig: jest.fn(async (patch) => {
                        if (Object.hasOwn(patch, 'presetName')) auxState.auxiliaryPreset = String(patch.presetName || '');
                        return { ok: true };
                    }),
                };
            }
            return null;
        },
    };

    const registry = createWorkbenchRegistry({ getContext: () => ctx });

    function registerExt(id, section, liveObj, { order, refKey = null, failOnImport = false } = {}) {
        registry.registerSettings({
            apiVersion: 1,
            id,
            title: id,
            order,
            store: {
                get: (k) => liveObj[k],
                set: (k, v) => { liveObj[k] = v; },
                subscribe: () => () => {},
            },
            groups: [{ id: 'g', title: 'G', fields: [] }],
            hooks: {
                backup: {
                    sections: [section],
                    export: (_s, { stripped = [] } = {}) => {
                        const noTools = stripExecutableCustomTools(liveObj, section, stripped);
                        return { [section]: deepStripSecrets(noTools, section, stripped, { stripLocalBindings: true, stripCustomTools: true }) };
                    },
                    normalize: (raw, { stripped = [] } = {}) => {
                        const sec = raw?.[section] || raw;
                        const noTools = stripExecutableCustomTools(sec, section, stripped);
                        return { [section]: deepStripSecrets(noTools, section, stripped, { stripLocalBindings: true, stripCustomTools: true }) };
                    },
                    import: async (_s, norm) => {
                        if (failOnImport) throw new Error(`${id} import exploded`);
                        restoreObjectInPlace(liveObj, norm?.[section] || norm, { preserveSecrets: true, preserveLocalBindings: true });
                    },
                    presetRefs: (sec) => (refKey && sec?.[section]?.[refKey] ? [sec[section][refKey]] : []),
                    remapPresetRefs: (sec, remap) => {
                        const clone = structuredClone(sec);
                        if (refKey && clone?.[section]?.[refKey] && remap[clone[section][refKey]]) {
                            clone[section][refKey] = remap[clone[section][refKey]];
                        }
                        return clone;
                    },
                    summary: (sec) => `${id}:${sec?.[section]?.enabled ? 'on' : 'off'}`,
                },
            },
        });
    }

    registerExt('memory-graph', 'memory_graph', memoryLive, { order: 10, refKey: 'extractPresetName' });
    registerExt('orchestrator', 'orchestrator', orchLive, { order: 20, refKey: 'llmNodePresetName', failOnImport: failSecondExtensionImport });
    registerExt('search-tools', 'search_tools', searchLive, { order: 30 });
    registerExt('stable-diffusion', 'sd', sdLive, { order: 40 });

    const manager = createConfigBackupManager({ getContext: () => ctx, registry });

    return {
        ctx,
        registry,
        manager,
        stateStore,
        stateCtrl,
        presetStore,
        auxState,
        memoryLive,
        orchLive,
        searchLive,
        sdLive,
        chatCompletionSettings,
        getSelectedMain: () => selectedMain,
    };
}

describe('Config Snapshot Backups & Transactional In-Place Restore (config-backups.js)', () => {
    test('1. stores snapshots in ID-keyed server global state (workbench_config_backups) with zero localStorage/settings.json writes, zero 32-item cap, and explicit errors', async () => {
        const h = createBackupHarness();

        // Create 35 manual snapshots — none may be silently pruned by an arbitrary 32-snapshot cap
        for (let i = 1; i <= 35; i++) {
            await h.manager.createManual(`Checkpoint ${i}`);
        }
        const list = await h.manager.list();
        expect(list).toHaveLength(35);
        expect(list[0].note).toBe('Checkpoint 35');
        expect(list[34].note).toBe('Checkpoint 1');

        const rawDoc = h.stateStore.get(BACKUP_STATE_NAMESPACE);
        expect(rawDoc.version).toBe(1);
        expect(Array.isArray(rawDoc.order)).toBe(true);
        expect(rawDoc.order).toHaveLength(35);
        expect(Object.keys(rawDoc.items)).toHaveLength(35);
        expect(h.ctx.extensionSettings.workbench.backups).toBeUndefined();

        const targetId = list[0].id;
        expect(await h.manager.remove(targetId)).toBe(true);
        expect((await h.manager.list())).toHaveLength(34);

        // Explicit errors (no silent drop / fallback)
        h.stateCtrl.failNextRead = { reason: 'IO_ERR', hint: 'cannot read backups' };
        await expect(h.manager.list()).rejects.toThrow(/cannot read backups|IO_ERR/);

        h.stateCtrl.failNextWrite = { reason: 'DISK_FULL', hint: 'cannot save backup' };
        await expect(h.manager.createManual('Must Fail')).rejects.toThrow(/cannot save backup|DISK_FULL/);
    });

    test('2. deduplicates automatic snapshots by fingerprint while always creating manual checkpoints', async () => {
        const h = createBackupHarness();
        const first = await h.manager.createAuto('auto-pack', 'Before pack');
        expect(first.created).toBe(true);
        expect(first.snapshot.trigger).toBe('auto-pack');

        // Unchanged state -> auto snapshot deduplicates
        const second = await h.manager.createAuto('auto-bundle', 'No change');
        expect(second.created).toBe(false);
        expect(second.snapshot.id).toBe(first.snapshot.id);
        expect(await h.manager.list()).toHaveLength(1);

        // Manual snapshot always creates a labeled checkpoint even when unchanged
        const manual = await h.manager.createManual('Explicit Checkpoint');
        expect(manual.trigger).toBe('manual');
        expect(manual.id).not.toBe(first.snapshot.id);
        expect(await h.manager.list()).toHaveLength(2);

        // Mutating settings -> auto snapshot creates a new entry
        h.memoryLive.recallMethod = 'llm';
        const third = await h.manager.createAuto('auto-ask', 'Before ask');
        expect(third.created).toBe(true);
        expect(third.snapshot.fingerprint).not.toBe(first.snapshot.fingerprint);
        expect(await h.manager.list()).toHaveLength(3);
    });

    test('3. in-place restore keeps live object references, preserves local secrets/endpoints/bindings, creates auto-pre-restore, ignores empty bindings, and rolls back atomically on failure', async () => {
        const h = createBackupHarness();
        const memRef = h.memoryLive;
        const orchRef = h.orchLive;
        const searchRef = h.searchLive;
        const sdRef = h.sdLive;

        const saved = await h.manager.createManual('Clean Baseline');

        // Mutate live state + verify local secrets/endpoints remain untouched after restore
        h.memoryLive.enabled = false;
        h.memoryLive.recallMethod = 'llm';
        h.orchLive.executionMode = 'loop';
        h.searchLive.provider = 'ddg';
        h.sdLive.enabled = false;
        h.chatCompletionSettings.function_calling = false;
        h.auxState.auxiliaryPreset = 'Changed Aux';
        h.ctx.extensionSettings.workbench.ai.default.preset = 'Changed WB';

        const restored = await h.manager.restore(saved.id);
        expect(restored.ok).toBe(true);

        // Same live object references preserved
        expect(h.ctx.extensionSettings.memory_graph).toBe(memRef);
        expect(h.ctx.extensionSettings.orchestrator).toBe(orchRef);
        expect(h.ctx.extensionSettings.search_tools).toBe(searchRef);
        expect(h.ctx.extensionSettings.sd).toBe(sdRef);

        // Portable settings restored
        expect(h.memoryLive.enabled).toBe(true);
        expect(h.memoryLive.recallMethod).toBe('rag');
        expect(h.orchLive.executionMode).toBe('director');
        expect(h.searchLive.provider).toBe('searxng');
        expect(h.sdLive.enabled).toBe(true);
        expect(h.chatCompletionSettings.function_calling).toBe(true);
        expect(h.auxState.auxiliaryPreset).toBe('Aux Preset');
        expect(h.ctx.extensionSettings.workbench.ai.default.preset).toBe('WB Preset');

        // Local secrets, endpoints, and connection bindings preserved untouched
        expect(h.memoryLive.apiKey).toBe('sk-local-mem-secret');
        expect(h.memoryLive.extractApiPresetName).toBe('Local Mem Conn');
        expect(h.searchLive.providers.searxng.baseUrl).toBe('http://127.0.0.1:8080');
        expect(h.searchLive.agentApiPresetName).toBe('Local Search Conn');
        expect(h.sdLive.auto_url).toBe('http://127.0.0.1:7860');
        expect(h.sdLive.auto_auth).toBe('user:secret');

        // An auto-pre-restore protection snapshot was recorded before restore
        const afterList = await h.manager.list();
        expect(afterList.some(s => s.trigger === 'auto-pre-restore')).toBe(true);

        // Empty bindings / absent optional workbench/auxiliary/core fields MUST NOT wipe existing bindings
        h.auxState.auxiliaryPreset = 'Keep Me Aux';
        h.ctx.extensionSettings.workbench.ai.default.preset = 'Keep Me WB';
        await applyBackupPayload(h.ctx, {
            version: 1,
            extensions: { 'memory-graph': { memory_graph: { enabled: false, recallMethod: 'llm' } } },
            bindings: {},
        }, { registry: h.registry });
        expect(h.memoryLive.enabled).toBe(false);
        expect(h.auxState.auxiliaryPreset).toBe('Keep Me Aux');
        expect(h.ctx.extensionSettings.workbench.ai.default.preset).toBe('Keep Me WB');

        // Mid-restore failure rolls back already-restored extensions, core, and newly installed presets atomically
        const failing = createBackupHarness({ failSecondExtensionImport: true });
        failing.memoryLive.enabled = false;
        failing.chatCompletionSettings.function_calling = false;
        const incomingBackup = {
            version: 1,
            extensions: {
                'memory-graph': { memory_graph: { enabled: true, recallMethod: 'rag', extractPresetName: 'Rollback Test Preset' } },
                orchestrator: { orchestrator: { enabled: true, executionMode: 'director' } },
            },
            core: { function_calling: true },
            featurePresets: {
                'Rollback Test Preset': { temperature: 0.4, prompts: [{ identifier: 'r', content: 'rb' }] },
            },
        };
        await expect(applyBackupPayload(failing.ctx, incomingBackup, { registry: failing.registry }))
            .rejects.toThrow('orchestrator import exploded');
        expect(failing.memoryLive.enabled).toBe(false);
        expect(failing.chatCompletionSettings.function_calling).toBe(false);
        expect(failing.presetStore.has('Rollback Test Preset')).toBe(false);
    });

    test('4. safe JSON export and import strip secrets/customTools/chatOverrides and reject prototype pollution or excessive depth', async () => {
        const h = createBackupHarness();
        const built = await buildBackupPayload(h.ctx, { registry: h.registry });
        const serializedBuilt = JSON.stringify(built.payload);
        expect(serializedBuilt).not.toContain('sk-local-mem-secret');
        expect(serializedBuilt).not.toContain('Local Mem Conn');
        expect(serializedBuilt).not.toContain('http://127.0.0.1:8080');
        expect(serializedBuilt).not.toContain('http://127.0.0.1:7860');
        expect(serializedBuilt).not.toContain('user:secret');
        expect(serializedBuilt).not.toContain('localTool');
        expect(serializedBuilt).not.toContain('chatOverrides');

        const snap = await h.manager.createManual('Exportable');
        const json = await h.manager.exportJson(snap.id);
        const parsed = JSON.parse(json);
        expect(parsed.format).toBe(BACKUP_FILE_FORMAT);
        expect(parsed.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
        expect(json).not.toContain('sk-local-mem-secret');
        expect(json).not.toContain('localTool');

        // Prototype pollution rejected
        expect(validateBackupEnvelope('{"format":"luker-workbench-backup","schemaVersion":1,"payload":{"__proto__":{"x":1}}}', { registry: h.registry }).ok).toBe(false);

        // Deep nesting > 32 rejected
        let deep = { leaf: 1 };
        for (let i = 0; i < 40; i++) deep = { child: deep };
        expect(validateBackupEnvelope({ format: BACKUP_FILE_FORMAT, schemaVersion: 1, payload: { version: 1, extensions: { x: deep } } }, { registry: h.registry }).ok).toBe(false);

        // Import JSON with embedded secret & customTools strips them with warnings and stores snapshot
        parsed.payload.extensions.orchestrator.orchestrator.customTools = [{ name: 'bad', body: 'evil()' }];
        parsed.payload.extensions['memory-graph'].memory_graph.apiKey = 'sk-injected';
        const imported = await h.manager.importJson(JSON.stringify(parsed));
        expect(imported.snapshot.trigger).toBe('imported');
        expect(JSON.stringify(imported.snapshot)).not.toContain('sk-injected');
        expect(JSON.stringify(imported.snapshot)).not.toContain('evil()');
        expect(imported.warnings.length).toBeGreaterThan(0);
    });

    test('5. pages/history.js renders Config snapshot backups above Change history with manual save, restore, two-click delete, and visible storage error', async () => {
        document.body.innerHTML = '<div id="hist-host"></div>';
        const host = document.getElementById('hist-host');
        const h = createBackupHarness();
        const runExclusiveWrite = jest.fn(async (fn) => ({ busy: false, value: await fn() }));
        const toasts = [];
        const reload = jest.fn();

        const app = {
            layer: host,
            registry: h.registry,
            backups: h.manager,
            runExclusiveWrite,
            toast: (msg, opts) => toasts.push({ msg, opts }),
            reload,
            uiMode: () => 'advanced',
            iterateTargets: () => [],
            history: {
                list: () => [],
                canUndo: () => false,
                subscribe: () => () => {},
                getStorageError: () => null,
            },
        };

        const page = createHistoryPage(app);
        host.appendChild(page.el);
        page.show();
        await new Promise(r => setTimeout(r, 30));

        try {
            // Config snapshot backups section is rendered above Change history
            const backupsSec = host.querySelector('[data-wb-backups-section]');
            const historyTitle = host.querySelector('.wb-hist-head');
            expect(backupsSec).not.toBeNull();
            expect(historyTitle).not.toBeNull();
            expect(backupsSec.compareDocumentPosition(historyTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

            // Create manual snapshot via UI
            const noteInput = host.querySelector('[data-wb-backup-note]');
            noteInput.value = 'Before experimenting';
            host.querySelector('[data-wb-backup-create]').click();
            await new Promise(r => setTimeout(r, 30));

            const cards = host.querySelectorAll('[data-wb-backup-card]');
            expect(cards).toHaveLength(1);
            expect(cards[0].textContent).toContain('Before experimenting');

            // Mutate setting, then click Restore -> verify runExclusiveWrite & restored state
            h.memoryLive.enabled = false;
            const snapId = cards[0].dataset.wbBackupCard;
            host.querySelector(`[data-wb-backup-restore="${snapId}"]`).click();
            await new Promise(r => setTimeout(r, 30));
            // Confirm dialog appears — click confirm button
            const confirmBtn = document.querySelector('.lw-dialog .is-primary');
            expect(confirmBtn).not.toBeNull();
            confirmBtn.click();
            await new Promise(r => setTimeout(r, 40));
            expect(runExclusiveWrite).toHaveBeenCalled();
            expect(h.memoryLive.enabled).toBe(true);

            // Two-click delete confirmation
            const delBtn = host.querySelector(`[data-wb-backup-delete="${snapId}"]`);
            delBtn.click(); // first click arms confirmation
            await new Promise(r => setTimeout(r, 15));
            expect((await h.manager.list()).some(s => s.id === snapId)).toBe(true);
            host.querySelector(`[data-wb-backup-delete="${snapId}"]`).click(); // second click deletes
            await new Promise(r => setTimeout(r, 30));
            expect((await h.manager.list()).some(s => s.id === snapId)).toBe(false);

            // Storage read error renders visible error banner without crashing
            h.stateCtrl.failNextRead = { reason: 'STATE_DOWN', hint: 'global state unreachable' };
            page.show();
            await new Promise(r => setTimeout(r, 30));
            expect(host.querySelector('[data-wb-backups-error]')?.textContent).toContain('global state unreachable');
        } finally {
            page.destroy();
            document.body.innerHTML = '';
        }
    });

    test('6. mountWorkbench auto-backups before Simple scenario bundle apply, surfaces warning toast on storage failure, and opens Preset Packs modal from page entries', async () => {
        document.body.innerHTML = '';
        const h = createBackupHarness();
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => h.ctx };

        // Register a simple-tier-capable memory module so Simple Home bundle apply mutates state
        const memDef = h.registry.getSettingsDef('memory-graph');
        memDef.quickTiers = {
            label: 'Memory Graph',
            tiers: [
                { id: 'off', label: 'Off' },
                { id: 'balanced', label: 'Balanced' },
            ],
            detect: () => (h.memoryLive.enabled ? 'balanced' : 'off'),
            apply: (_s, tierId) => { h.memoryLive.enabled = tierId !== 'off'; },
            capture: () => ({ enabled: h.memoryLive.enabled }),
            restore: (_s, snap) => { h.memoryLive.enabled = Boolean(snap.enabled); },
        };
        h.memoryLive.enabled = false;
        h.ctx.extensionSettings.workbench.uiMode = 'simple';

        const fakeSource = {
            getContext: () => h.ctx,
            readSettings: () => h.ctx.extensionSettings.workbench,
            writeSettings: (next) => { h.ctx.extensionSettings.workbench = next; },
            readSnapshot: async () => ({ chat: null, preset: null, card: null, world: null, budget: null, providers: {} }),
            subscribe: () => () => {},
            historyStorage: () => null,
            listQuickFeatures: () => [],
            describeModules: () => ({}),
            readSimpleControls: () => ({ functionCalling: false, auxiliaryProfile: '', auxiliaryPreset: '' }),
            setFunctionCalling: () => true,
            hasEnabledRunPanelProducer: () => false,
            moduleAlerts: () => [],
        };

        const wb = mountWorkbench({
            registry: h.registry,
            source: fakeSource,
            container: document.body,
        });
        try {
            await wb.open({ page: 'simple' });
            await new Promise(r => setTimeout(r, 30));

            // Pressing Escape while getGlobalState is STILL pending closes the modal immediately without collapsing Workbench,
            // and rapid double-open never stacks duplicate modals
            let releasePendingState;
            const origGetState = h.ctx.getGlobalState;
            h.ctx.getGlobalState = async (ns) => {
                if (ns === 'workbench_preset_packs') {
                    await new Promise((resolve) => { releasePendingState = resolve; });
                }
                return origGetState(ns);
            };
            const openBtn = document.querySelector('[data-wb-open-preset-packs]');
            expect(openBtn).not.toBeNull();
            openBtn.click();
            openBtn.click();
            expect(document.querySelectorAll('[data-wb-preset-pack-modal]')).toHaveLength(1);
            const modalEl = document.querySelector('[data-wb-preset-pack-modal]');
            const focusTarget = modalEl.querySelector('button');
            focusTarget?.focus();
            focusTarget?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(document.querySelector('[data-wb-preset-pack-modal]')).toBeNull();
            expect(wb.isCollapsed()).toBe(false);
            releasePendingState?.();
            await new Promise(r => setTimeout(r, 20));
            expect(document.querySelector('[data-wb-preset-pack-modal]')).toBeNull();
            h.ctx.getGlobalState = origGetState;

            // Clicking a scenario bundle automatically creates an auto-bundle snapshot before applying
            const applyBtn = document.querySelector('[data-apply-bundle="long-story-memory"]');
            expect(applyBtn).not.toBeNull();
            applyBtn.click();
            await new Promise(r => setTimeout(r, 50));

            const snaps = await wb.backups.list();
            expect(snaps.some(s => s.trigger === 'auto-bundle')).toBe(true);

            // If backup storage fails on another bundle apply, a visible warning toast is shown
            h.stateCtrl.failNextWrite = { reason: 'DISK_FULL', hint: 'backup disk full' };
            h.memoryLive.enabled = true;
            const applyBtn2 = document.querySelector('[data-apply-bundle="pure-chat"]');
            expect(applyBtn2).not.toBeNull();
            applyBtn2.click();
            await new Promise(r => setTimeout(r, 50));
            expect(document.querySelector('.wb-toast')).not.toBeNull();
        } finally {
            wb.close();
            globalThis.Luker = prevLuker;
            document.body.innerHTML = '';
        }
    });

    test('7. backup snapshots capture and restore workbench.uiMode, notify uiMode listeners / live shell, and roll back atomically on failure', async () => {
        document.body.innerHTML = '';
        const h = createBackupHarness();
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => h.ctx };

        // Start in simple mode and capture snapshot
        await h.registry.setUiMode('simple', h.ctx);
        expect(h.ctx.extensionSettings.workbench.uiMode).toBe('simple');
        const simpleSnap = await h.manager.createManual('Simple UI Checkpoint');
        expect(simpleSnap.payload.workbench.uiMode).toBe('simple');

        // Mount live Workbench and switch to advanced mode
        const wb = mountWorkbench({
            registry: h.registry,
            source: {
                getContext: () => h.ctx,
                readSettings: () => h.ctx.extensionSettings.workbench,
                writeSettings: (next) => { h.ctx.extensionSettings.workbench = next; },
                readSnapshot: async () => ({ chat: null, preset: null, card: null, world: null, budget: null, providers: {} }),
                subscribe: () => () => {},
                historyStorage: () => null,
                listQuickFeatures: () => [],
                describeModules: () => ({}),
                readSimpleControls: () => ({ functionCalling: false, auxiliaryProfile: '', auxiliaryPreset: '' }),
                setFunctionCalling: () => true,
                hasEnabledRunPanelProducer: () => false,
                moduleAlerts: () => [],
            },
            container: document.body,
        });
        const uiModeEvents = [];
        const offUiMode = h.registry.onUiModeChange((next, prev) => uiModeEvents.push({ next, prev }));

        try {
            await h.registry.setUiMode('advanced', h.ctx);
            await new Promise(r => setTimeout(r, 20));
            expect(document.querySelector('.wbench')?.getAttribute('data-ui-mode')).toBe('advanced');
            uiModeEvents.length = 0;

            // Restore snapshot -> workbench.uiMode reverts to 'simple' and live UI switches back
            await h.manager.restore(simpleSnap.id);
            await new Promise(r => setTimeout(r, 20));
            expect(h.ctx.extensionSettings.workbench.uiMode).toBe('simple');
            expect(h.registry.getUiMode(h.ctx)).toBe('simple');
            expect(uiModeEvents).toContainEqual({ next: 'simple', prev: 'advanced' });
            expect(document.querySelector('.wbench')?.getAttribute('data-ui-mode')).toBe('simple');

            // Failure during restore rolls back uiMode (including deleting uiMode when previously absent)
            const failing = createBackupHarness({ failSecondExtensionImport: true });
            delete failing.ctx.extensionSettings.workbench.uiMode;
            const failUiEvents = [];
            const offFailUi = failing.registry.onUiModeChange((next, prev) => failUiEvents.push({ next, prev }));
            try {
                await expect(applyBackupPayload(failing.ctx, {
                    version: 1,
                    workbench: { uiMode: 'simple' },
                    extensions: {
                        'memory-graph': { memory_graph: { enabled: true } },
                        orchestrator: { orchestrator: { enabled: true } },
                    },
                }, { registry: failing.registry })).rejects.toThrow('orchestrator import exploded');
                expect(Object.hasOwn(failing.ctx.extensionSettings.workbench, 'uiMode')).toBe(false);
                expect(failing.registry.getUiMode(failing.ctx)).toBe('advanced');

                // Failure at saveSettings stage AFTER uiMode was mutated also rolls back uiMode + listeners
                const saveFailHarness = createBackupHarness();
                saveFailHarness.ctx.extensionSettings.workbench.uiMode = 'advanced';
                let saveCall = 0;
                saveFailHarness.ctx.saveSettings = jest.fn(async () => {
                    saveCall += 1;
                    // First saveSettingsChecked passes; second saveSettings (inside registry.setUiMode) fails so rollback triggers
                    if (saveCall >= 2) {
                        return { ok: false, status: 'failed', error: 'saveSettings failed' };
                    }
                    return { ok: true, status: 'saved' };
                });
                const rbEvents = [];
                saveFailHarness.registry.onUiModeChange((next, prev) => rbEvents.push({ next, prev }));
                await expect(applyBackupPayload(saveFailHarness.ctx, {
                    version: 1,
                    workbench: { uiMode: 'simple' },
                    extensions: { 'memory-graph': { memory_graph: { enabled: false } } },
                }, { registry: saveFailHarness.registry })).rejects.toThrow(/Failed to save|saveSettings failed/i);
                expect(saveFailHarness.ctx.extensionSettings.workbench.uiMode).toBe('advanced');
                expect(saveFailHarness.registry.getUiMode(saveFailHarness.ctx)).toBe('advanced');
                expect(rbEvents.at(-1)?.next).toBe('advanced');
            } finally {
                offFailUi();
            }
        } finally {
            offUiMode();
            wb.close();
            globalThis.Luker = prevLuker;
            document.body.innerHTML = '';
        }
    });

    test('8. exports, bundles, remaps, restores, clears, rolls back, and migrates legacy card/CEA presets into active workbench.aiTargetPresets', async () => {
        const h = createBackupHarness();
        h.presetStore.set('Target Ask Preset', { temperature: 0.1, prompts: [{ identifier: 'ta', content: 'target-ask' }] });
        h.presetStore.set('Target Studio Preset', { temperature: 0.2, prompts: [{ identifier: 'ts', content: 'target-studio' }] });
        h.ctx.extensionSettings.workbench.ai = {
            default: { connection: 'Local Default Conn', preset: 'WB Preset' },
            ask: { connection: 'Local Ask Conn', preset: 'Target Ask Preset' },
            'card-app-studio': { connection: 'Local Studio Conn', preset: 'Target Studio Preset' },
            // Retired slots must not be exported
            memory: { connection: 'Retired Mem Conn', preset: 'Retired Mem Preset' },
            orch: { connection: 'Retired Orch Conn', preset: 'Retired Orch Preset' },
        };

        const built = await buildBackupPayload(h.ctx, { includeFeaturePresets: true, registry: h.registry });
        expect(built.payload.workbench.aiTargetPresets).toEqual({
            ask: 'Target Ask Preset',
            'card-app-studio': 'Target Studio Preset',
        });
        expect(built.payload.featurePresets['Target Ask Preset']).toBeDefined();
        expect(built.payload.featurePresets['Target Studio Preset']).toBeDefined();
        expect(built.payload.featurePresets['Retired Mem Preset']).toBeUndefined();

        // Older v1 backup without workbench.aiTargetPresets leaves existing target presets intact
        await applyBackupPayload(h.ctx, {
            version: 1,
            workbench: { uiMode: 'advanced' },
            extensions: {},
        }, { registry: h.registry });
        expect(h.ctx.extensionSettings.workbench.ai.ask.preset).toBe('Target Ask Preset');
        expect(h.ctx.extensionSettings.workbench.ai['card-app-studio'].preset).toBe('Target Studio Preset');

        // Restoring into a conflicting preset environment remaps installed preset names,
        // preserves local connection bindings, and clears target presets absent from the snapshot
        h.presetStore.set('Target Ask Preset', { temperature: 0.99, prompts: [{ identifier: 'conflict', content: 'different' }] });
        h.ctx.extensionSettings.workbench.ai.ask.connection = 'My New Ask Conn';
        h.ctx.extensionSettings.workbench.ai.sd = { connection: 'My SD Conn', preset: 'Extra SD Preset' };

        const restoreRes = await applyBackupPayload(h.ctx, built.payload, { registry: h.registry });
        expect(restoreRes.ok).toBe(true);
        const remappedAsk = h.ctx.extensionSettings.workbench.ai.ask.preset;
        expect(remappedAsk).not.toBe('Target Ask Preset');
        expect(h.presetStore.has(remappedAsk)).toBe(true);
        expect(h.ctx.extensionSettings.workbench.ai.ask.connection).toBe('My New Ask Conn');
        expect(h.ctx.extensionSettings.workbench.ai['card-app-studio'].preset).toBe('Target Studio Preset');
        expect(h.ctx.extensionSettings.workbench.ai['card-app-studio'].connection).toBe('Local Studio Conn');
        expect(h.ctx.extensionSettings.workbench.ai.sd).toEqual({ connection: 'My SD Conn', preset: '' });

        // Legacy backup migration: retired keys are dropped; aiTargetPresets.card takes precedence over legacy CEA extension
        const legacyCardValidated = validateBackupEnvelope({
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            payload: {
                version: 1,
                workbench: {
                    aiTargetPresets: {
                        card: 'LegacyCardPreset',
                        memory: 'RetiredMemPreset',
                        orch: 'RetiredOrchPreset',
                        preset: 'RetiredPresetSlot',
                        world: 'RetiredWorldSlot',
                        sd: 'RetiredSdSlot',
                    },
                },
                extensions: {
                    'character-editor-assistant': {
                        character_editor_assistant: { requestLlmPresetName: 'OlderCeaPreset' },
                    },
                },
            },
        }, { registry: h.registry });
        expect(legacyCardValidated.ok).toBe(true);
        expect(legacyCardValidated.snapshot.payload.workbench.aiTargetPresets).toEqual({
            'card-app-studio': 'LegacyCardPreset',
        });

        // Legacy backup with only extensions.character_editor_assistant migrates requestLlmPresetName to card-app-studio
        const legacyCeaOnlyValidated = validateBackupEnvelope({
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            payload: {
                version: 1,
                workbench: { uiMode: 'advanced' },
                extensions: {
                    character_editor_assistant: { requestLlmPresetName: 'LegacyCeaOnlyPreset' },
                },
            },
        }, { registry: h.registry });
        expect(legacyCeaOnlyValidated.ok).toBe(true);
        expect(legacyCeaOnlyValidated.snapshot.payload.workbench.aiTargetPresets).toEqual({
            'card-app-studio': 'LegacyCeaOnlyPreset',
        });

        // Explicitly empty aiTargetPresets clears existing target presets while preserving connections
        const emptyTargetSnap = await buildBackupPayload({
            ...h.ctx,
            extensionSettings: {
                ...h.ctx.extensionSettings,
                workbench: {
                    uiMode: 'advanced',
                    ai: { default: { connection: 'Conn', preset: '' } },
                },
            },
        }, { includeFeaturePresets: false, registry: h.registry });
        expect(emptyTargetSnap.payload.workbench.aiTargetPresets).toEqual({});
        await applyBackupPayload(h.ctx, emptyTargetSnap.payload, { registry: h.registry });
        expect(h.ctx.extensionSettings.workbench.ai.ask).toEqual({ connection: 'My New Ask Conn', preset: '' });
        expect(h.ctx.extensionSettings.workbench.ai['card-app-studio']).toEqual({ connection: 'Local Studio Conn', preset: '' });

        // Rollback on failure restores previous target presets, deletes newly created target entries,
        // and preserves connections
        const failing = createBackupHarness({ failSecondExtensionImport: false });
        failing.ctx.extensionSettings.workbench.ai = {
            default: { connection: 'DefaultConn', preset: 'WB Preset' },
            ask: { connection: 'KeepAskConn', preset: 'OldAsk' },
            'card-app-studio': { connection: 'KeepStudioConn' },
        };
        failing.ctx.saveSettings = jest.fn(async () => ({ ok: false, status: 'failed', error: 'disk error' }));

        await expect(applyBackupPayload(failing.ctx, {
            version: 1,
            workbench: {
                aiTargetPresets: {
                    ask: 'NewAskPreset',
                    'card-app-studio': 'NewStudioPreset',
                },
            },
            extensions: {},
        }, { registry: failing.registry })).rejects.toThrow(/disk error|Failed to save/i);

        expect(failing.ctx.extensionSettings.workbench.ai.ask).toEqual({ connection: 'KeepAskConn', preset: 'OldAsk' });
        expect(failing.ctx.extensionSettings.workbench.ai['card-app-studio']).toEqual({ connection: 'KeepStudioConn' });
        expect(Object.hasOwn(failing.ctx.extensionSettings.workbench.ai['card-app-studio'], 'preset')).toBe(false);

        // When extensionSettings.workbench did not exist before restore, failure removes created workbench/ai/target
        const emptyWb = createBackupHarness();
        delete emptyWb.ctx.extensionSettings.workbench;
        emptyWb.ctx.saveSettings = jest.fn(async () => ({ ok: false, status: 'failed', error: 'disk error' }));
        await expect(applyBackupPayload(emptyWb.ctx, {
            version: 1,
            workbench: { aiTargetPresets: { 'card-app-studio': 'NewStudioPreset' } },
            extensions: {},
        }, { registry: emptyWb.registry })).rejects.toThrow(/disk error|Failed to save/i);
        expect(Object.hasOwn(emptyWb.ctx.extensionSettings, 'workbench')).toBe(false);
    });
});
