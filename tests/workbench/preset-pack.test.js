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
    applyPresetPackToContext,
    listCustomPresetPacks,
    saveCustomPresetPack,
    deleteCustomPresetPack,
    buildPresetPackFilename,
    serializePresetPack,
} from '../../public/scripts/lib/preset-pack.js';
import {
    renderCustomPackSection,
    openExportPresetModal,
    openImportPresetModal,
} from '../../public/scripts/lens-shared/preset-pack-modal.js';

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
        expect(buildPresetPackFilename(bundle)).toBe('luker-整包-悬疑长篇整包.json');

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
