/**
 * @jest-environment jsdom
 */
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    PRESET_PACK_FORMAT,
    PRESET_PACK_SCHEMA_VERSION,
    PRESET_PACK_LIMITS,
    validatePresetPack,
    buildPresetPackFromContext,
    buildPresetPackFromContextAsync,
    applyPresetPackToContext,
    summarizePresetPack,
    listCustomPresetPacks,
    saveCustomPresetPack,
    deleteCustomPresetPack,
    buildPresetPackFilename,
    presetPackKindLabel,
    serializePresetPack,
} from '../../public/scripts/extensions/workbench/presets/preset-pack.js';
import {
    renderCustomPackSection,
    openExportPresetModal,
    openImportPresetModal,
} from '../../public/scripts/extensions/workbench/presets/preset-pack-modal.js';
import { defaultRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { registerStandardPlugins, servePluginApis, unregisterStandardPlugins } from './_plugin-defs.js';
import { createConnectionManagerApi, serveConnectionManager } from './_cm-api.js';

// Which settings a pack carries is declared by each plugin (hooks.presetPack): register the real declarations.
let standardPlugins = null;
beforeEach(async () => {
    standardPlugins = await registerStandardPlugins(defaultRegistry);
});
afterEach(() => {
    unregisterStandardPlugins(standardPlugins);
    standardPlugins = null;
});

function makeHostCtx() {
    const events = [];
    const ctx = {
        extensionSettings: {
            memory_graph: {
                enabled: true,
                autoExtractionEnabled: true,
                autoCompressionEnabled: true,
                recallEnabled: true,
                updateEvery: 1,
                extractBatchTurns: 1,
                extractContextTurns: 2,
                extractExcludeRecentTurns: 0,
                llmVisibleRecentMessages: 5,
                extractMode: 'oneshot',
                recallMethod: 'llm',
                extractApiPresetName: 'my-secret-deepseek-conn',
                embeddingProfileId: 'emb-private-01',
                rerankProfileId: 'rerank-private-01',
                nodeTypeSchema: [
                    { id: 'event', label: '事件', columns: [{ name: 'title', label: '标题' }] },
                    { id: 'clue', label: '线索', columns: [{ name: 'title', label: '线索名' }] },
                ],
            },
            memory_lens: {
                tagFilter: {
                    enabled: true,
                    active: 'default',
                    presets: [{ id: 'default', name: '默认', black: 'think, thinking, statusbar', white: '' }],
                    mirrorPrompt: true,
                },
            },
            orchestrator: {
                enabled: true,
                executionMode: 'director',
                singleAgentModeEnabled: false,
                llmNodeApiPresetName: 'my-private-orch-api',
                activePresetIds: { director: 'default-full' },
                presetLibraries: {
                    director: {
                        'default-full': {
                            id: 'default-full',
                            name: 'Default (记忆图 + 搜索)',
                            directorPrompt: '你是一位严密的悬疑导演。',
                            api_key: 'sk-should-never-export',
                            connection: 'private-conn-name',
                        },
                    },
                },
            },
            search_tools: {
                enabled: true,
                preRequestEnabled: false,
                provider: 'tavily',
                agentApiPresetName: 'my-search-conn',
                apiKey: 'tvly-secret-should-strip',
            },
            sd: {
                illustration: { enabled: false, autoGenerate: false },
                style: 'anime-watercolor',
            },
            workbench: {},
        },
        chatCompletionSettings: { function_calling: true },
        saveSettingsDebounced: jest.fn(),
        eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
        eventSource: { emit: (name) => events.push(name) },
        workbench: {
            notify: jest.fn(),
            saveSettingsChecked: jest.fn(async () => {}),
        },
        translate: (s) => s,
    };
    // Memory Graph keeps its shared lorebook in sync when it is switched on
    const worldBooks = {};
    ctx.loadWorldInfo = async (name) => (worldBooks[name] ? JSON.parse(JSON.stringify(worldBooks[name])) : null);
    ctx.saveWorldInfo = async (name, data) => { worldBooks[name] = JSON.parse(JSON.stringify(data)); };
    serveConnectionManager(servePluginApis(ctx));
    // plugins read the live context through Luker.getContext(), as in the app
    globalThis.Luker = { getContext: () => ctx };
    return { ctx, events };
}

describe('preset-pack strict v1 protocol & zero-secret enforcement', () => {
    test('rejects invalid format, unsupported schemaVersion, prototype pollution, oversized input, and broken template markers', () => {
        expect(validatePresetPack('').ok).toBe(false);
        expect(validatePresetPack('{bad json').ok).toBe(false);
        expect(validatePresetPack('x'.repeat(PRESET_PACK_LIMITS.maxFileBytes + 10)).ok).toBe(false);

        const wrongFormat = validatePresetPack({ format: 'other', schemaVersion: 1, kind: 'memory', meta: { name: 'a' }, payload: { enabled: true } });
        expect(wrongFormat.ok).toBe(false);
        expect(wrongFormat.errors[0].code).toBe('invalid_format');

        const wrongVer = validatePresetPack({ format: PRESET_PACK_FORMAT, schemaVersion: 99, kind: 'memory', meta: { name: 'a' }, payload: { enabled: true } });
        expect(wrongVer.ok).toBe(false);
        expect(wrongVer.errors[0].code).toBe('unsupported_version');

        const protoJson = JSON.stringify({
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'memory',
            meta: { name: 'ok' },
            payload: { enabled: true },
        }).replace('"enabled":true', '"__proto__":{"polluted":true},"enabled":true');
        const protoRes = validatePresetPack(protoJson);
        expect(protoRes.ok).toBe(false);
        expect(protoRes.errors[0].code).toBe('prototype_pollution');

        const badPrompt = validatePresetPack({
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'memory',
            meta: { name: '模板缺失' },
            payload: { prompts: { extractTemplate: '没有占位符的模板' } },
        });
        expect(badPrompt.ok).toBe(false);
        expect(badPrompt.errors[0].code).toBe('missing_template_markers');
    });

    test('exports full bundle and standalone packs with all API keys / connection names physically stripped', () => {
        const { ctx } = makeHostCtx();
        const bundle = buildPresetPackFromContext(ctx, {
            kind: 'bundle',
            meta: { name: '悬疑长篇整包', author: '测试作者', description: '带导演和记忆图', tags: ['悬疑', '长篇'] },
            includeModules: ['memory', 'orchestrator', 'search'],
        });

        const text = serializePresetPack(bundle);
        expect(bundle.format).toBe(PRESET_PACK_FORMAT);
        expect(bundle.schemaVersion).toBe(1);
        expect(bundle.kind).toBe('bundle');
        // the kind prefix follows the UI language
        expect(buildPresetPackFilename(bundle)).toBe(`luker-${presetPackKindLabel('bundle').replace(/\s+/g, '-')}-悬疑长篇整包.json`);

        // 零密钥 / 零本地连接名红线
        expect(text).not.toContain('sk-should-never-export');
        expect(text).not.toContain('tvly-secret-should-strip');
        expect(text).not.toContain('my-secret-deepseek-conn');
        expect(text).not.toContain('emb-private-01');
        expect(text).not.toContain('my-private-orch-api');
        expect(text).not.toContain('private-conn-name');
        // 合法内容完整保留
        expect(bundle.payload.modules.memory.cadence.updateEvery).toBe(1);
        expect(bundle.payload.modules.memory.schema).toHaveLength(2);
        expect(bundle.payload.modules.memory.tagFilter.black).toContain('statusbar');
        expect(bundle.payload.modules.orchestrator.executionMode).toBe('director');
        expect(bundle.payload.modules.orchestrator.presetEntry.directorPrompt).toContain('悬疑导演');
    });

    test('handles cross-entry smart extraction (bundle -> memory) and rejects mismatched standalone kinds', () => {
        const { ctx } = makeHostCtx();
        const bundle = buildPresetPackFromContext(ctx, {
            kind: 'bundle',
            meta: { name: '整套包' },
            includeModules: ['memory', 'orchestrator'],
        });

        // 总体包拖进记忆图入口 -> 自动拆出记忆图包
        const extracted = validatePresetPack(serializePresetPack(bundle), { expectedKind: 'memory' });
        expect(extracted.ok).toBe(true);
        expect(extracted.extractedFromBundle).toBe(true);
        expect(extracted.pack.kind).toBe('memory');
        expect(extracted.pack.payload.cadence.updateEvery).toBe(1);

        // 纯编排包拖进记忆图入口 -> 清晰拒绝
        const orchOnly = buildPresetPackFromContext(ctx, { kind: 'orchestrator', meta: { name: '纯导演' } });
        const mismatched = validatePresetPack(orchOnly, { expectedKind: 'memory' });
        expect(mismatched.ok).toBe(false);
        expect(mismatched.errors[0].code).toBe('kind_mismatch');

        // 单模块记忆图包拖进首页总体入口 -> 自动放行并标记 routedFromSingleKind
        const memOnly = buildPresetPackFromContext(ctx, { kind: 'memory', meta: { name: '独立记忆图' } });
        const routed = validatePresetPack(memOnly, { expectedKind: 'bundle' });
        expect(routed.ok).toBe(true);
        expect(routed.routedFromSingleKind).toBe(true);
        expect(routed.pack.kind).toBe('memory');
    });

    test('applying a preset pack updates target module settings without overwriting existing API connections or built-in orchestrator defaults', async () => {
        const { ctx: sourceCtx } = makeHostCtx();
        const bundle = buildPresetPackFromContext(sourceCtx, {
            kind: 'bundle',
            meta: { name: '社区分享整包', author: '老王' },
            includeModules: ['memory', 'orchestrator'],
        });

        const { ctx: targetCtx, events } = makeHostCtx();
        targetCtx.extensionSettings.memory_graph.updateEvery = 3;
        targetCtx.extensionSettings.memory_graph.extractApiPresetName = 'user-own-api';
        targetCtx.extensionSettings.orchestrator.executionMode = 'loop';

        await applyPresetPackToContext(targetCtx, bundle);

        // API 连接纹丝不动
        expect(targetCtx.extensionSettings.memory_graph.extractApiPresetName).toBe('user-own-api');
        // 记忆图节奏已更新
        expect(targetCtx.extensionSettings.memory_graph.updateEvery).toBe(1);
        // 编排已切到 director 并写入独立 pack-* 槽位，不覆盖原有 default-full
        expect(targetCtx.extensionSettings.orchestrator.executionMode).toBe('director');
        const activeId = targetCtx.extensionSettings.orchestrator.activePresetIds.director;
        expect(activeId.startsWith('pack-')).toBe(true);
        expect(targetCtx.extensionSettings.orchestrator.presetLibraries.director['default-full']).toBeTruthy();
        expect(events).toContain('settings_updated');
        expect(events).toContain('luker.orchestrator.config-changed');
    });

    test('bundle export automatically hydrates & includes referenced Luker feature presets (never main chat preset), and import installs with select:false and conflict-free renaming', async () => {
        const { ctx: sourceCtx } = makeHostCtx();
        sourceCtx.extensionSettings.connectionManager = { auxiliaryPreset: 'Aux Global Clean' };
        sourceCtx.extensionSettings.memory_graph.extractPresetName = 'Mem Extract Custom';
        sourceCtx.extensionSettings.orchestrator.llmNodePresetName = 'Director Custom';
        sourceCtx.extensionSettings.search_tools.agentPresetName = 'luker:builtin:plugin-only';
        sourceCtx.extensionSettings.workbench.ai = { default: { connection: 'SecretConn', preset: 'Aux Global Clean' } };

        const sourcePresets = {
            'Main Story Private': { temperature: 1.2, prompts: [{ identifier: 'main', content: 'PRIVATE STORY STYLE' }] },
            'Aux Global Clean': { temperature: 0.4, openai_model: 'gpt-4o', proxy_password: 'sk-leak-1', prompts: [{ identifier: 'main', content: 'clean aux' }] },
            'Mem Extract Custom': { temperature: 0.2, custom_url: 'https://private.relay/v1', prompts: [{ identifier: 'main', content: 'extract prompt' }] },
            'Director Custom': { temperature: 0.7, prompts: [{ identifier: 'main', content: 'director prompt' }] },
        };
        sourceCtx.getPresetManager = () => ({
            getSelectedPresetName: () => 'Main Story Private',
            getAllPresets: () => Object.keys(sourcePresets),
            // 模拟 Luker 2.9+ 按需水合：同步只有 _summary 占位，ensurePresetHydrated 才返回完整本体
            getStoredPreset: () => ({ _summary: true }),
            ensurePresetHydrated: jest.fn(async (name) => JSON.parse(JSON.stringify(sourcePresets[name] || null))),
        });

        const bundle = await buildPresetPackFromContextAsync(sourceCtx, {
            kind: 'bundle',
            meta: { name: '带功能预设整包' },
            includeModules: ['memory', 'orchestrator', 'search'],
        });
        const text = serializePresetPack(bundle);

        // 1. 主聊天预设、内置预设本体、连接名和密钥绝对不会进包
        expect(text).not.toContain('Main Story Private');
        expect(text).not.toContain('PRIVATE STORY STYLE');
        expect(text).not.toContain('sk-leak-1');
        expect(text).not.toContain('private.relay');
        expect(text).not.toContain('SecretConn');
        // 2. 引用的 3 个自定义功能预设全部完整随包导出，内置引用名原样保留
        expect(Object.keys(bundle.featurePresets || {}).sort()).toEqual([
            'Aux Global Clean',
            'Director Custom',
            'Mem Extract Custom',
        ]);
        expect(bundle.payload.auxiliaryPreset).toBe('Aux Global Clean');
        expect(bundle.payload.workbenchPreset).toBe('Aux Global Clean');
        expect(bundle.payload.modules.memory.presetBindings).toEqual({ extract: 'Mem Extract Custom' });
        expect(bundle.payload.modules.orchestrator.presetBindings).toEqual({ llmNode: 'Director Custom' });
        expect(bundle.payload.modules.search.presetBindings).toEqual({ agent: 'luker:builtin:plugin-only' });

        // 摘要包含功能预设提示
        const summary = summarizePresetPack(bundle);
        expect(summary.items.some(it => it.kind === 'feature-presets' && it.text.includes('3 个功能预设'))).toBe(true);

        // 跨入口拆包到 memory 时，仅附带 memory 用到的 Mem Extract Custom
        const extractedMem = validatePresetPack(text, { expectedKind: 'memory' });
        expect(extractedMem.ok).toBe(true);
        expect(Object.keys(extractedMem.pack.featurePresets || {})).toEqual(['Mem Extract Custom']);

        // 3. 导入到目标机器：目标机器已有同内容 Aux Global Clean（应复用）和不同内容 Director Custom（应自动改名避让）
        const { ctx: targetCtx } = makeHostCtx();
        const targetPresets = {
            'Target Main Story': { temperature: 1.0, prompts: [{ identifier: 'main', content: 'target main' }] },
            'Aux Global Clean': { name: 'Aux Global Clean', temperature: 0.4, prompts: [{ identifier: 'main', content: 'clean aux' }] },
            'Director Custom': { name: 'Director Custom', temperature: 0.9, prompts: [{ identifier: 'main', content: 'USER OWN DIRECTOR' }] },
        };
        let activeMainPreset = 'Target Main Story';
        const savePreset = jest.fn(async (name, body, opts) => {
            targetPresets[name] = JSON.parse(JSON.stringify(body));
            if (opts?.select !== false) activeMainPreset = name;
        });
        targetCtx.getPresetManager = () => ({
            getSelectedPresetName: () => activeMainPreset,
            getAllPresets: () => Object.keys(targetPresets),
            getStoredPreset: (name) => (targetPresets[name] ? JSON.parse(JSON.stringify(targetPresets[name])) : null),
            ensurePresetHydrated: async (name) => (targetPresets[name] ? JSON.parse(JSON.stringify(targetPresets[name])) : null),
            savePreset,
        });
        const cmApi = createConnectionManagerApi(targetCtx);
        const setAuxiliaryConfig = jest.spyOn(cmApi, 'setAuxiliaryConfig');
        targetCtx.getExtensionApi = (name) => (name === 'connection-manager' ? cmApi : null);

        await applyPresetPackToContext(targetCtx, bundle);

        // 严格 select: false，目标机主聊天预设丝毫未变
        expect(activeMainPreset).toBe('Target Main Story');
        for (const call of savePreset.mock.calls) {
            expect(call[2]).toEqual({ select: false });
        }
        // 新预设直接入库、同内容复用不重复保存、不同内容撞名自动改名为 "(imported)" 不覆盖原预设
        expect(targetPresets['Mem Extract Custom']).toBeTruthy();
        expect(targetPresets['Director Custom'].prompts[0].content).toBe('USER OWN DIRECTOR');
        expect(targetPresets['Director Custom (imported)'].prompts[0].content).toBe('director prompt');
        // 各模块预设绑定已自动挂好并重映射到避让后的新名
        expect(targetCtx.extensionSettings.memory_graph.extractPresetName).toBe('Mem Extract Custom');
        expect(targetCtx.extensionSettings.orchestrator.llmNodePresetName).toBe('Director Custom (imported)');
        expect(targetCtx.extensionSettings.search_tools.agentPresetName).toBe('luker:builtin:plugin-only');
        expect(targetCtx.extensionSettings.connectionManager.auxiliaryPreset).toBe('Aux Global Clean');
        expect(targetCtx.extensionSettings.workbench.ai.default.preset).toBe('Aux Global Clean');
        expect(setAuxiliaryConfig).toHaveBeenCalledWith({ presetName: 'Aux Global Clean' });
    });
});

describe('preset-pack shared UI modals and community card section', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        globalThis.URL.createObjectURL = jest.fn(() => 'blob:mock');
        globalThis.URL.revokeObjectURL = jest.fn();
    });

    afterEach(() => {
        document.body.innerHTML = '';
        delete globalThis.Luker;
    });

    test('renders community section, supports paste-import with preview & apply, theme sync, and 2-step delete', async () => {
        const { ctx } = makeHostCtx();
        globalThis.Luker = { getContext: () => ctx };

        const host = document.createElement('div');
        host.className = 'wbench';
        host.setAttribute('data-theme', 'light');
        document.body.appendChild(host);

        const sampleMemPack = buildPresetPackFromContext(ctx, {
            kind: 'memory',
            meta: { name: '推理精细记忆图', author: '作者A', description: '每轮紧跟细节', tags: ['推理'] },
        });
        const onApplied = jest.fn();
        const onChanged = jest.fn();
        const toast = jest.fn();

        const sec = renderCustomPackSection({ ctx, kind: 'memory', toast, onApplied, onChanged });
        host.appendChild(sec);
        expect(sec.querySelector('.lw-pp-empty')).toBeTruthy();

        // 打开导入弹窗，验证 .lw-surface 与 light 主题同步
        openImportPresetModal({ ctx, expectedKind: 'memory', toast, onApplied, onSaved: onChanged });
        const dlg = document.querySelector('dialog[data-pp-modal="import"]');
        expect(dlg).toBeTruthy();
        expect(dlg.classList.contains('lw-surface')).toBe(true);
        expect(dlg.getAttribute('data-theme')).toBe('light');

        // 粘贴 JSON 并校验预览
        const area = dlg.querySelector('textarea');
        area.value = serializePresetPack(sampleMemPack);
        dlg.querySelector('[data-pp-action="parse-paste"]').click();
        expect(dlg.querySelector('.lw-pp-shield')).toBeTruthy();
        expect(dlg.querySelector('.lw-pp-preview-card')?.textContent).toContain('推理精细记忆图');
        expect(dlg.querySelector('[data-pp-action="import-and-apply"]').disabled).toBe(false);

        // 点「导入并立即应用」
        dlg.querySelector('[data-pp-action="import-and-apply"]').click();
        await new Promise(r => setTimeout(r, 0));
        expect(onApplied).toHaveBeenCalledTimes(1);
        expect(listCustomPresetPacks(ctx, 'memory')).toHaveLength(1);

        // 重新渲染社区预设区：卡片出现且高亮当前生效，测试两步删除
        host.innerHTML = '';
        const sec2 = renderCustomPackSection({ ctx, kind: 'memory', toast, onApplied, onChanged });
        host.appendChild(sec2);
        const card = sec2.querySelector('.lw-pp-card');
        expect(card).toBeTruthy();
        expect(card.classList.contains('is-active')).toBe(true);
        expect(card.textContent).toContain('作者A');

        const delBtn = card.querySelector('[data-pp-delete]');
        delBtn.click(); // 第一步进入确认态
        expect(listCustomPresetPacks(ctx, 'memory')).toHaveLength(1);
        delBtn.click(); // 第二步真正删除
        expect(listCustomPresetPacks(ctx, 'memory')).toHaveLength(0);

        // 导出弹窗正常打开且能勾选/取消模块
        const closeExport = openExportPresetModal({ ctx, kind: 'bundle', toast });
        const exportDlg = document.querySelector('dialog[data-pp-modal="export"]');
        expect(exportDlg).toBeTruthy();
        expect(exportDlg.querySelectorAll('[data-pp-export-mod]').length).toBe(4);
        closeExport();
        expect(saveCustomPresetPack(ctx, sampleMemPack).meta.name).toBe('推理精细记忆图');
        expect(deleteCustomPresetPack(ctx, sampleMemPack.meta.id)).toBe(true);
    });
});
