// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Transactional execution, live preflight re-validation, reverse-order
// atomic rollback, and JSON-serializable cross-reload undo for Ask proposals.

import { i18n, i18nFormat } from '../i18n.js';
import { resolveText } from '../../../lens-shared/settings-schema/core.js';
import {
    applySimplePresetBundle,
    formatModuleChangeLines,
    orderedChangesForUndo,
} from '../simple-presets.js';
import {
    CORE_MODULE_ID,
    applyCapture,
    applyModule,
    captureModules,
    diffCaptures,
    getModule,
    listAiSlots,
    moduleNeedsFunctionCalling,
    revertChanges,
    setFunctionCalling,
    writeAiSlot,
} from './modules.js';
import {
    CHAT_SETTING_SPECS,
    cloneJson,
    collectPromptOrderMatches,
    describeProposal,
    findWorldEntry,
    getActiveCharacterTarget,
    isPlainObject,
    loadHydratedPresetBody,
    normalizePromptIdentifier,
    readRegexScopeScriptsAsync,
    resolveCtx,
    resolveRegistry,
    validateProposalRecord,
} from './ask-proposals.js';

export const ASK_ACTIONS_UNDO_KIND = 'ask-actions-v1';

async function persistSettings(ctx) {
    if (typeof ctx?.saveSettings === 'function') {
        const outcome = await ctx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || i18n('Failed to save the settings')));
        }
        return outcome;
    }
    ctx?.saveSettingsDebounced?.();
    return undefined;
}

function parseModuleIdFromPath(path) {
    const idx = String(path || '').indexOf(':');
    return idx > 0 ? String(path).slice(0, idx) : '';
}

function restorePriority(moduleId) {
    if (moduleId === 'orchestrator') return 0;
    if (moduleId === 'memory-graph') return 1;
    if (moduleId === CORE_MODULE_ID) return 3;
    return 2;
}

async function rollbackCapturedModules(ctx, beforeCapture, captureIds, registry) {
    let changed = [];
    try {
        const liveNow = captureModules(ctx, { modules: captureIds, registry, core: true });
        changed = diffCaptures(beforeCapture, liveNow);
    } catch (err) {
        console.error('[workbench/ask-executors] Failed to diff rollback snapshot:', err);
        changed = Object.entries(beforeCapture || {}).map(([path, state]) => ({
            path,
            before: state,
            after: state,
        }));
    }
    if (changed.length === 0) {
        registry?.notify?.();
        return;
    }

    const byModule = new Map();
    for (const change of changed) {
        const modId = parseModuleIdFromPath(change?.path);
        if (!modId) continue;
        if (!byModule.has(modId)) byModule.set(modId, {});
        byModule.get(modId)[change.path] = change.before;
    }
    const ordered = [...byModule.entries()].sort(([a], [b]) => restorePriority(a) - restorePriority(b));
    for (const [modId, entries] of ordered) {
        try {
            await applyCapture(ctx, entries, registry);
        } catch (err) {
            console.error(`[workbench/ask-executors] Module rollback failed for "${modId}":`, err);
        }
    }
    await persistSettings(ctx).catch((err) => {
        console.error('[workbench/ask-executors] Failed to persist module rollback:', err);
    });
    registry?.notify?.();
}

function applyChatSettingDomAndRuntime(ctx, key, value, { removeKey = false } = {}) {
    const spec = CHAT_SETTING_SPECS[key];
    if (!spec || !isPlainObject(ctx?.chatCompletionSettings)) {
        throw new Error(`Chat setting "${key}" is unavailable.`);
    }

    if (removeKey) {
        delete ctx.chatCompletionSettings[spec.runtimeKey];
        return;
    }

    ctx.chatCompletionSettings[spec.runtimeKey] = value;
    if (typeof document === 'undefined') return;

    if (key === 'function_calling') {
        setFunctionCalling(ctx, Boolean(value));
        return;
    }
    if (key === 'stream_openai') {
        const el = document.getElementById('stream_toggle');
        if (el && el.type === 'checkbox') {
            const next = Boolean(value);
            if (el.checked !== next) {
                el.checked = next;
                el.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
        return;
    }
    if (key === 'show_thoughts') {
        const el = document.getElementById('openai_show_thoughts');
        if (el && el.type === 'checkbox') {
            const next = Boolean(value);
            if (el.checked !== next) {
                el.checked = next;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
        return;
    }
    // Never dispatch `input` events on `<input type="range">` controls: browsers
    // clamp range values to [min, max] and `openai.js` `input` listeners write
    // the clamped value right back into `oai_settings`.
    if (key === 'temperature') {
        const rangeEl = document.getElementById('temp_openai');
        if (rangeEl) rangeEl.value = String(value);
        const counterEl = document.getElementById('temp_counter_openai');
        if (counterEl && Number.isFinite(Number(value))) {
            counterEl.value = Number(value).toFixed(2);
        }
        return;
    }
    if (key === 'openai_max_tokens') {
        const el = document.getElementById('openai_max_tokens');
        if (el) el.value = String(value);
        return;
    }
    if (key === 'openai_max_context') {
        const rangeEl = document.getElementById('openai_max_context');
        if (rangeEl) rangeEl.value = String(value);
        const counterEl = document.getElementById('openai_max_context_counter');
        if (counterEl) counterEl.value = String(value);
    }
}

function writeWorkbenchAiDefaultInPlace(ctx, { hasProfile, connection, hasPreset, preset }) {
    if (!ctx || typeof ctx !== 'object') {
        throw new Error('Luker context is unavailable.');
    }
    ctx.extensionSettings ||= {};
    const ext = ctx.extensionSettings;
    const hadWb = Object.hasOwn(ext, 'workbench') && isPlainObject(ext.workbench);
    const base = hadWb
        ? cloneJson(ext.workbench)
        : (isPlainObject(ext.luker_workbench) ? cloneJson(ext.luker_workbench) : {});
    base.ai = isPlainObject(base.ai) ? base.ai : {};
    base.ai.default = isPlainObject(base.ai.default) ? base.ai.default : {};
    const prevConnection = String(base.ai.default.connection || '').trim();
    const prevPreset = String(base.ai.default.preset || '').trim();
    const prevHadWb = hadWb;
    const prevRawWb = hadWb ? cloneJson(ext.workbench) : undefined;

    if (hasProfile) base.ai.default.connection = String(connection ?? '').trim();
    if (hasPreset) base.ai.default.preset = String(preset ?? '').trim();
    ext.workbench = base;

    return {
        prevHadWb,
        prevRawWb,
        prevConnection,
        prevPreset,
        restoreInMemory() {
            if (prevHadWb) {
                ext.workbench = prevRawWb;
            } else {
                delete ext.workbench;
            }
        },
    };
}

function locateRegexScriptIndex(scripts, { scriptId = '', scriptName = '', index = -1 }) {
    if (!Array.isArray(scripts)) return -1;
    if (scriptId) {
        const idMatches = [];
        scripts.forEach((s, i) => {
            if (s && String(s.id || '').trim() === scriptId) idMatches.push(i);
        });
        if (idMatches.length === 1) return idMatches[0];
        if (idMatches.length > 1 && index >= 0 && index < scripts.length && String(scripts[index]?.id || '').trim() === scriptId) {
            return index;
        }
        return -1;
    }
    if (scriptName) {
        if (index >= 0 && index < scripts.length && String(scripts[index]?.scriptName || '').trim() === scriptName) {
            return index;
        }
        const nameMatches = [];
        scripts.forEach((s, i) => {
            if (s && String(s.scriptName || '').trim() === scriptName) nameMatches.push(i);
        });
        if (nameMatches.length === 1) return nameMatches[0];
    }
    return -1;
}

function resolveCharacterIndexByTarget(ctx, avatar = '') {
    const active = getActiveCharacterTarget(ctx);
    if (active && (!avatar || active.avatar === avatar)) {
        return active.characterId;
    }
    if (avatar && Array.isArray(ctx?.characters)) {
        const idx = ctx.characters.findIndex(c => c && String(c.avatar || '').trim() === avatar);
        if (idx >= 0) return idx;
    }
    return -1;
}

async function writeRegexScopeScripts(ctx, scope, nextScripts, { avatar = '', presetRef = null } = {}) {
    if (scope === 'global') {
        if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') {
            throw new Error('Extension settings are unavailable.');
        }
        const hadKey = Object.hasOwn(ctx.extensionSettings, 'regex');
        const prev = cloneJson(ctx.extensionSettings.regex);
        ctx.extensionSettings.regex = nextScripts;
        try {
            await persistSettings(ctx);
        } catch (err) {
            if (hadKey) ctx.extensionSettings.regex = prev;
            else delete ctx.extensionSettings.regex;
            throw err;
        }
        return;
    }

    if (scope === 'character') {
        const charIdx = resolveCharacterIndexByTarget(ctx, avatar);
        if (charIdx < 0) {
            throw new Error('Target character card is unavailable.');
        }
        if (typeof ctx?.writeExtensionField === 'function') {
            const saved = await ctx.writeExtensionField(charIdx, 'regex_scripts', nextScripts);
            if (saved === false) {
                throw new Error('Failed to save character-scoped regex scripts.');
            }
            return;
        }
        const types = ctx?.regex?.SCRIPT_TYPES || { SCOPED: 1 };
        if (typeof ctx?.regex?.saveScriptsByType === 'function') {
            await ctx.regex.saveScriptsByType(nextScripts, types.SCOPED);
            return;
        }
        throw new Error('Character regex script writer is unavailable.');
    }

    if (scope === 'preset') {
        const live = ctx?.presets?.getLive?.('openai');
        const targetRef = presetRef && presetRef.name ? cloneJson(presetRef) : cloneJson(live?.ref);
        const baseBody = await loadHydratedPresetBody(ctx, targetRef);
        if (!targetRef?.name || !isPlainObject(baseBody) || typeof ctx?.presets?.save !== 'function') {
            throw new Error('Target OpenAI preset is unavailable.');
        }
        baseBody.extensions = isPlainObject(baseBody.extensions) ? baseBody.extensions : {};
        baseBody.extensions.regex_scripts = nextScripts;
        const res = await ctx.presets.save(targetRef, baseBody);
        if (res?.ok !== true) {
            throw new Error('Failed to save preset regex scripts.');
        }
        return;
    }

    throw new Error(`Unsupported regex scope "${scope}".`);
}

function formatLineFromPreview(preview) {
    if (!preview) return '';
    return preview.before
        ? i18nFormat('${0}: ${1} → ${2}', preview.title, preview.before, preview.after)
        : i18nFormat('${0}: ${1}', preview.title, preview.after);
}

// ---------------------------------------------------------------------------
// Domain executor & undo registry
// ---------------------------------------------------------------------------

const DOMAIN_EXECUTORS = {
    bundle: {
        async execute(proposal, { ctx, registry }) {
            const res = await applySimplePresetBundle(proposal.params.bundle_id, ctx, registry);
            const appliedLines = res.changes.length ? formatModuleChangeLines(res.changes, registry) : [];
            return {
                appliedLines,
                undoRecord: res.changes.length
                    ? { kind: 'modules', changes: cloneJson(res.changes) }
                    : null,
            };
        },
    },

    feature_setting: {
        async execute(proposal, { ctx, registry, preview }) {
            const { feature, tier, option, option_value, action, action_value } = proposal.params;
            const def = getModule(feature, registry);
            if (!def?.quickTiers) {
                throw new Error(`Quick-tier module "${feature}" is unavailable.`);
            }

            const captureSet = new Set([feature]);
            if (feature === 'orchestrator' || feature === 'memory-graph') {
                if (getModule('orchestrator', registry)) captureSet.add('orchestrator');
                if (getModule('memory-graph', registry)) captureSet.add('memory-graph');
            }
            if (tier !== undefined) {
                const tierObj = def.quickTiers.tiers?.find(t => t.id === tier);
                for (const reqId of Array.isArray(tierObj?.requires) ? tierObj.requires : []) {
                    if (getModule(reqId, registry)) captureSet.add(reqId);
                }
            }
            const captureIds = [...captureSet, CORE_MODULE_ID];
            const before = captureModules(ctx, { modules: captureIds, registry, core: true });

            try {
                if (tier !== undefined || option !== undefined) {
                    const ok = await applyModule(feature, {
                        ...(tier !== undefined ? { tier } : {}),
                        ...(option !== undefined ? { facets: { [option]: option_value } } : {}),
                        ctx,
                    }, registry);
                    if (!ok) {
                        throw new Error(i18nFormat('Could not change "${0}"', resolveText(def.quickTiers?.label || def.title)));
                    }
                }
                if (action !== undefined) {
                    const act = (def.quickTiers.actions || []).find(a => a.id === action);
                    if (!act || typeof act.run !== 'function') {
                        throw new Error(`Quick action "${action}" on "${feature}" is unavailable.`);
                    }
                    await act.run(def.store, action_value ?? '');
                    if (moduleNeedsFunctionCalling(def)) {
                        setFunctionCalling(ctx, true);
                    }
                }
                await persistSettings(ctx);
                registry?.notify?.();
            } catch (err) {
                await rollbackCapturedModules(ctx, before, captureIds, registry);
                throw err;
            }

            const after = captureModules(ctx, { modules: captureIds, registry, core: true });
            const changes = diffCaptures(before, after);
            const appliedLines = changes.length
                ? formatModuleChangeLines(changes, registry)
                : (action !== undefined ? [formatLineFromPreview(preview)] : []);

            return {
                appliedLines,
                undoRecord: changes.length
                    ? { kind: 'modules', changes: cloneJson(changes) }
                    : null,
            };
        },
    },

    chat_setting: {
        async execute(proposal, { ctx, registry, preview }) {
            const { key, value } = proposal.params;
            const spec = CHAT_SETTING_SPECS[key];
            if (!spec || !isPlainObject(ctx?.chatCompletionSettings)) {
                throw new Error(`Chat completion setting "${key}" is unavailable.`);
            }
            const oai = ctx.chatCompletionSettings;
            const hadKey = Object.hasOwn(oai, spec.runtimeKey);
            const prevValue = cloneJson(oai[spec.runtimeKey]);

            applyChatSettingDomAndRuntime(ctx, key, value);
            try {
                await persistSettings(ctx);
            } catch (err) {
                applyChatSettingDomAndRuntime(ctx, key, prevValue, { removeKey: !hadKey });
                throw err;
            }
            registry?.notify?.();

            return {
                appliedLines: [formatLineFromPreview(preview)],
                undoRecord: {
                    kind: 'chat_setting',
                    key,
                    hadKey,
                    prevValue,
                },
            };
        },
    },

    model_assignment: {
        async execute(proposal, { ctx, registry, preview }) {
            const { target, has_profile, profile_value, has_preset, preset_name } = proposal.params;

            if (target === 'auxiliary') {
                const cmApi = ctx?.getExtensionApi?.('connection-manager');
                if (typeof cmApi?.setAuxiliaryConfig !== 'function' || typeof cmApi?.getState !== 'function') {
                    throw new Error('Connection Manager is unavailable.');
                }
                const before = cmApi.getState() || {};
                const prevProfile = String(before.auxiliaryProfile ?? '');
                const prevPreset = String(before.auxiliaryPreset ?? '');

                const payload = {};
                if (has_profile) payload.profileName = String(profile_value ?? '');
                if (has_preset) payload.presetName = String(preset_name ?? '');

                const res = await cmApi.setAuxiliaryConfig(payload);
                if (!res?.ok) {
                    throw new Error(String(res?.error || 'Failed to update global auxiliary config.'));
                }
                registry?.notify?.();
                return {
                    appliedLines: [formatLineFromPreview(preview)],
                    undoRecord: {
                        kind: 'model_assignment',
                        target: 'auxiliary',
                        hasProfile: Boolean(has_profile),
                        hasPreset: Boolean(has_preset),
                        prevProfile,
                        prevPreset,
                    },
                };
            }

            if (target === 'workbench_default') {
                const wb = writeWorkbenchAiDefaultInPlace(ctx, {
                    hasProfile: Boolean(has_profile),
                    connection: profile_value,
                    hasPreset: Boolean(has_preset),
                    preset: preset_name,
                });
                try {
                    await persistSettings(ctx);
                } catch (err) {
                    wb.restoreInMemory();
                    throw err;
                }
                registry?.notify?.();
                return {
                    appliedLines: [formatLineFromPreview(preview)],
                    undoRecord: {
                        kind: 'model_assignment',
                        target: 'workbench_default',
                        hasProfile: Boolean(has_profile),
                        hasPreset: Boolean(has_preset),
                        prevConnection: wb.prevConnection,
                        prevPreset: wb.prevPreset,
                    },
                };
            }

            const slot = listAiSlots(registry).find(s => s.id === target);
            if (!slot) {
                throw new Error(`AI slot "${target}" was not found.`);
            }
            const prevConnection = slot.connection ? String(slot.connection.value || '') : '';
            const prevPreset = slot.preset ? String(slot.preset.value || '') : '';

            try {
                if (has_profile) {
                    const ok = await writeAiSlot(target, 'connection', profile_value, registry);
                    if (!ok) throw new Error(`Failed to write connection on slot "${target}".`);
                }
                if (has_preset) {
                    const ok = await writeAiSlot(target, 'preset', preset_name, registry);
                    if (!ok) throw new Error(`Failed to write preset on slot "${target}".`);
                }
                await persistSettings(ctx);
            } catch (err) {
                if (has_profile) {
                    await writeAiSlot(target, 'connection', prevConnection, registry).catch((rollbackErr) => {
                        console.error(`[workbench/ask] Failed to roll back connection slot "${target}":`, rollbackErr);
                    });
                }
                if (has_preset) {
                    await writeAiSlot(target, 'preset', prevPreset, registry).catch((rollbackErr) => {
                        console.error(`[workbench/ask] Failed to roll back preset slot "${target}":`, rollbackErr);
                    });
                }
                throw err;
            }
            registry?.notify?.();

            return {
                appliedLines: [formatLineFromPreview(preview)],
                undoRecord: {
                    kind: 'model_assignment',
                    target,
                    hasProfile: Boolean(has_profile),
                    hasPreset: Boolean(has_preset),
                    prevConnection,
                    prevPreset,
                },
            };
        },
    },

    toggle_item: {
        async execute(proposal, { ctx, registry, preview }) {
            const p = proposal.params;

            if (p.domain === 'regex') {
                const info = await readRegexScopeScriptsAsync(ctx, p.scope);
                if (!info.exists) {
                    throw new Error(`Regex scope "${p.scope}" is unavailable.`);
                }
                const targetIdx = locateRegexScriptIndex(info.scripts, {
                    scriptId: p.script_id,
                    scriptName: p.script_name,
                    index: p.index,
                });
                if (targetIdx < 0) {
                    throw new Error(`Regex script "${p.script_name || p.script_id}" was not found.`);
                }
                const nextScripts = cloneJson(info.scripts);
                const prevDisabled = Boolean(nextScripts[targetIdx].disabled);
                nextScripts[targetIdx].disabled = !p.enabled;

                const targetAvatar = info.target?.avatar || p.avatar || '';
                const targetPresetRef = info.presetRef || p.preset_ref || null;
                await writeRegexScopeScripts(ctx, p.scope, nextScripts, {
                    avatar: targetAvatar,
                    presetRef: targetPresetRef,
                });
                registry?.notify?.();

                return {
                    appliedLines: [formatLineFromPreview(preview)],
                    undoRecord: {
                        kind: 'regex',
                        scope: p.scope,
                        scriptId: String(nextScripts[targetIdx].id || p.script_id || '').trim(),
                        scriptName: String(nextScripts[targetIdx].scriptName || '').trim() || String(p.script_name || '').trim(),
                        index: targetIdx,
                        prevDisabled,
                        ...(targetAvatar ? { avatar: targetAvatar } : {}),
                        ...(targetPresetRef ? { presetRef: cloneJson(targetPresetRef) } : {}),
                    },
                };
            }

            if (p.domain === 'world_entry') {
                if (typeof ctx?.loadWorldInfo !== 'function' || typeof ctx?.saveWorldInfo !== 'function') {
                    throw new Error('World info storage is unavailable.');
                }
                const rawBook = await ctx.loadWorldInfo(p.book);
                if (!isPlainObject(rawBook) || !isPlainObject(rawBook.entries)) {
                    throw new Error(`World book "${p.book}" is unreadable.`);
                }
                const nextBook = cloneJson(rawBook);
                const hit = findWorldEntry(nextBook.entries, p.uid);
                if (!hit) {
                    throw new Error(`World entry uid=${p.uid} was not found in "${p.book}".`);
                }

                const prevDisable = Boolean(hit.entry.disable);
                const hadDisableKey = Object.hasOwn(hit.entry, 'disable');
                const existingKeys = Array.isArray(hit.entry.key) ? hit.entry.key.map(String) : [];
                const addedKeys = [];
                for (const k of Array.isArray(p.add_keys) ? p.add_keys : []) {
                    if (!existingKeys.includes(k) && !addedKeys.includes(k)) {
                        addedKeys.push(k);
                    }
                }
                if (addedKeys.length > 0) {
                    hit.entry.key = [...existingKeys, ...addedKeys];
                }
                hit.entry.disable = !p.enabled;

                const saveRes = await ctx.saveWorldInfo(p.book, nextBook, true);
                if (saveRes === false || saveRes?.ok === false) {
                    throw new Error(`Failed to save world book "${p.book}".`);
                }
                registry?.notify?.();

                return {
                    appliedLines: [formatLineFromPreview(preview)],
                    undoRecord: {
                        kind: 'world_entry',
                        book: p.book,
                        uid: p.uid,
                        prevDisable,
                        hadDisableKey,
                        addedKeys,
                    },
                };
            }

            if (p.domain === 'preset_entry') {
                if (typeof ctx?.presets?.save !== 'function') {
                    throw new Error('Preset save API is unavailable.');
                }
                const nextBody = await loadHydratedPresetBody(ctx, p.preset_ref);
                if (!nextBody) {
                    throw new Error(`Preset "${p.preset_ref?.name || ''}" is no longer available.`);
                }
                const matches = collectPromptOrderMatches(nextBody, p.identifier);
                if (matches.length === 0) {
                    throw new Error(`Preset entry "${p.identifier}" is no longer in prompt_order.`);
                }
                const priorStates = matches.map((m) => {
                    const item = nextBody.prompt_order[m.groupIndex].order[m.itemIndex];
                    nextBody.prompt_order[m.groupIndex].order[m.itemIndex] = { ...item, enabled: Boolean(p.enabled) };
                    return {
                        groupIndex: m.groupIndex,
                        characterId: m.characterId,
                        itemIndex: m.itemIndex,
                        hadEnabled: m.hadEnabled,
                        prevEnabled: m.enabled,
                    };
                });

                const res = await ctx.presets.save(cloneJson(p.preset_ref), nextBody);
                if (res?.ok !== true) {
                    throw new Error(`Failed to save preset "${p.preset_ref?.name || ''}".`);
                }
                registry?.notify?.();

                return {
                    appliedLines: [formatLineFromPreview(preview)],
                    undoRecord: {
                        kind: 'preset_entry',
                        presetRef: cloneJson(p.preset_ref),
                        identifier: p.identifier,
                        priorStates,
                    },
                };
            }

            throw new Error(`Unsupported toggle_item domain "${p.domain}".`);
        },
    },
};

const UNDO_HANDLERS = {
    async modules(record, { ctx, registry }) {
        const changes = Array.isArray(record?.changes) ? record.changes : [];
        if (changes.length === 0) return;
        const ordered = orderedChangesForUndo(changes);
        await revertChanges(ctx, ordered, { force: true, registry });
        await persistSettings(ctx);
        registry?.notify?.();
    },

    async chat_setting(record, { ctx, registry }) {
        applyChatSettingDomAndRuntime(ctx, record.key, record.prevValue, { removeKey: !record.hadKey });
        await persistSettings(ctx);
        registry?.notify?.();
    },

    async model_assignment(record, { ctx, registry }) {
        if (record.target === 'auxiliary') {
            const cmApi = ctx?.getExtensionApi?.('connection-manager');
            if (typeof cmApi?.setAuxiliaryConfig !== 'function') {
                throw new Error('Connection Manager is unavailable for undo.');
            }
            const payload = {};
            if (record.hasProfile) payload.profileName = String(record.prevProfile ?? '');
            if (record.hasPreset) payload.presetName = String(record.prevPreset ?? '');
            const res = await cmApi.setAuxiliaryConfig(payload);
            if (!res?.ok) {
                throw new Error(String(res?.error || 'Failed to undo global auxiliary config.'));
            }
            registry?.notify?.();
            return;
        }

        if (record.target === 'workbench_default') {
            writeWorkbenchAiDefaultInPlace(ctx, {
                hasProfile: Boolean(record.hasProfile),
                connection: record.prevConnection,
                hasPreset: Boolean(record.hasPreset),
                preset: record.prevPreset,
            });
            await persistSettings(ctx);
            registry?.notify?.();
            return;
        }

        if (record.hasProfile) {
            const ok = await writeAiSlot(record.target, 'connection', record.prevConnection ?? '', registry);
            if (!ok) throw new Error(`Failed to restore connection on slot "${record.target}".`);
        }
        if (record.hasPreset) {
            const ok = await writeAiSlot(record.target, 'preset', record.prevPreset ?? '', registry);
            if (!ok) throw new Error(`Failed to restore preset on slot "${record.target}".`);
        }
        await persistSettings(ctx);
        registry?.notify?.();
    },

    async regex(record, { ctx, registry }) {
        const info = await readRegexScopeScriptsAsync(ctx, record.scope, {
            avatar: record.avatar || '',
            presetRef: record.presetRef || null,
        });
        if (!info.exists) {
            throw new Error(`Regex scope "${record.scope}" is unavailable for undo.`);
        }
        const targetIdx = locateRegexScriptIndex(info.scripts, {
            scriptId: record.scriptId,
            scriptName: record.scriptName,
            index: record.index,
        });
        if (targetIdx < 0) {
            throw new Error(`Regex script "${record.scriptName || record.scriptId}" was not found for undo.`);
        }
        const nextScripts = cloneJson(info.scripts);
        nextScripts[targetIdx].disabled = Boolean(record.prevDisabled);
        await writeRegexScopeScripts(ctx, record.scope, nextScripts, {
            avatar: record.avatar || '',
            presetRef: record.presetRef || null,
        });
        registry?.notify?.();
    },

    async world_entry(record, { ctx, registry }) {
        if (typeof ctx?.loadWorldInfo !== 'function' || typeof ctx?.saveWorldInfo !== 'function') {
            throw new Error('World info storage is unavailable for undo.');
        }
        const rawBook = await ctx.loadWorldInfo(record.book);
        if (!isPlainObject(rawBook) || !isPlainObject(rawBook.entries)) {
            throw new Error(`World book "${record.book}" is unreadable for undo.`);
        }
        const nextBook = cloneJson(rawBook);
        const hit = findWorldEntry(nextBook.entries, record.uid);
        if (!hit) {
            throw new Error(`World entry uid=${record.uid} was not found in "${record.book}" for undo.`);
        }
        if (record.hadDisableKey) {
            hit.entry.disable = Boolean(record.prevDisable);
        } else {
            delete hit.entry.disable;
        }
        const added = Array.isArray(record.addedKeys) ? record.addedKeys : [];
        if (added.length > 0 && Array.isArray(hit.entry.key)) {
            const removeSet = new Set(added);
            hit.entry.key = hit.entry.key.filter(k => !removeSet.has(String(k)));
        }
        const saveRes = await ctx.saveWorldInfo(record.book, nextBook, true);
        if (saveRes === false || saveRes?.ok === false) {
            throw new Error(`Failed to save world book "${record.book}" during undo.`);
        }
        registry?.notify?.();
    },

    async preset_entry(record, { ctx, registry }) {
        if (typeof ctx?.presets?.save !== 'function') {
            throw new Error('Preset save API is unavailable for undo.');
        }
        const nextBody = await loadHydratedPresetBody(ctx, record.presetRef);
        if (!nextBody || !Array.isArray(nextBody.prompt_order)) {
            throw new Error(`Preset "${record.presetRef?.name || ''}" is unavailable for undo.`);
        }
        let restoredAny = false;
        for (const st of Array.isArray(record.priorStates) ? record.priorStates : []) {
            const indexedGroup = nextBody.prompt_order[st.groupIndex];
            const group = (indexedGroup && (indexedGroup.character_id ?? null) === (st.characterId ?? null))
                ? indexedGroup
                : nextBody.prompt_order.find(g => g && (g.character_id ?? null) === (st.characterId ?? null));
            if (!group || !Array.isArray(group.order)) continue;

            const indexedItem = group.order[st.itemIndex];
            const itemIdx = (indexedItem && normalizePromptIdentifier(indexedItem.identifier) === record.identifier)
                ? st.itemIndex
                : group.order.findIndex(item => item && normalizePromptIdentifier(item.identifier) === record.identifier);
            if (itemIdx < 0) continue;

            const nextItem = { ...group.order[itemIdx] };
            if (st.hadEnabled) nextItem.enabled = Boolean(st.prevEnabled);
            else delete nextItem.enabled;
            group.order[itemIdx] = nextItem;
            restoredAny = true;
        }
        if (!restoredAny) {
            throw new Error(`Preset entry "${record.identifier}" could not be found in prompt_order for undo.`);
        }

        const res = await ctx.presets.save(cloneJson(record.presetRef), nextBody);
        if (res?.ok !== true) {
            throw new Error(`Failed to save preset "${record.presetRef?.name || ''}" during undo.`);
        }
        registry?.notify?.();
    },
};

/**
 * Re-validates every selected proposal against live state prior to execution.
 * @param {Array<object>} proposals
 * @param {{ ctx?: object|null, registry?: object|null }} [options]
 * @returns {Promise<{ ok: boolean, errors: Array<{ index: number, code: string, error: string }> }>}
 */
export async function preflightValidateProposals(proposals, { ctx = null, registry = null } = {}) {
    if (!Array.isArray(proposals) || proposals.length === 0) {
        return {
            ok: false,
            errors: [{ index: -1, code: 'invalid_args', error: 'At least one proposal is required.' }],
        };
    }

    const resolvedCtx = resolveCtx(ctx);
    const resolvedReg = resolveRegistry(registry);
    const errors = [];

    for (let index = 0; index < proposals.length; index += 1) {
        const res = await validateProposalRecord(proposals[index], {
            ctx: resolvedCtx,
            registry: resolvedReg,
        });
        if (!res.ok) {
            errors.push({
                index,
                code: String(res.code || 'invalid_proposal'),
                error: String(res.error || 'Proposal preflight validation failed.'),
            });
        }
    }

    return { ok: errors.length === 0, errors };
}

/**
 * Executes a batch of approved proposals sequentially with live preflight checks,
 * reverse-order isolated rollback on any failure, and JSON-serializable undo output.
 * @param {Array<object>} proposals
 * @param {{ ctx?: object|null, registry?: object|null }} [options]
 * @returns {Promise<{ ok: true, appliedLines: string[], undoKind: 'ask-actions-v1', undoData: { version: 1, records: Array<object> } }>}
 */
export async function executeAskProposals(proposals, { ctx = null, registry = null } = {}) {
    const resolvedCtx = resolveCtx(ctx);
    const resolvedReg = resolveRegistry(registry);

    const preflight = await preflightValidateProposals(proposals, {
        ctx: resolvedCtx,
        registry: resolvedReg,
    });
    if (!preflight.ok) {
        const first = preflight.errors[0];
        const err = new Error(first?.error || 'Proposal preflight validation failed.');
        err.code = first?.code || 'preflight_failed';
        err.errors = preflight.errors;
        throw err;
    }

    const appliedLines = [];
    const undoRecords = [];

    try {
        for (const proposal of proposals) {
            const executor = DOMAIN_EXECUTORS[proposal.domain];
            if (!executor) {
                throw new Error(`Unsupported proposal domain "${String(proposal?.domain || '')}".`);
            }
            const preview = describeProposal(proposal, {
                ctx: resolvedCtx,
                registry: resolvedReg,
            });
            const outcome = await executor.execute(proposal, {
                ctx: resolvedCtx,
                registry: resolvedReg,
                preview,
            });
            if (Array.isArray(outcome.appliedLines)) {
                appliedLines.push(...outcome.appliedLines.filter(Boolean));
            }
            if (outcome.undoRecord) {
                undoRecords.push(outcome.undoRecord);
            }
        }
    } catch (primaryErr) {
        for (let i = undoRecords.length - 1; i >= 0; i -= 1) {
            const rec = undoRecords[i];
            const handler = UNDO_HANDLERS[rec?.kind];
            if (!handler) continue;
            try {
                await handler(rec, { ctx: resolvedCtx, registry: resolvedReg });
            } catch (rollbackErr) {
                console.error(`[workbench/ask-executors] Rollback step ${i} (${rec.kind}) failed:`, rollbackErr);
            }
        }
        throw primaryErr;
    }

    return {
        ok: true,
        appliedLines,
        undoKind: ASK_ACTIONS_UNDO_KIND,
        undoData: cloneJson({
            version: 1,
            records: undoRecords,
        }),
    };
}

/**
 * Restores a persisted `ask-actions-v1` undo record in reverse execution order.
 * Safe across page reloads after `JSON.parse(JSON.stringify(undoData))`.
 * @param {object} undoData
 * @param {{ ctx?: object|null, registry?: object|null }} [options]
 * @returns {Promise<void>}
 */
export async function undoAskProposals(undoData, { ctx = null, registry = null } = {}) {
    if (!isPlainObject(undoData) || !Array.isArray(undoData.records)) {
        throw new Error('Invalid ask-actions undo payload.');
    }
    const resolvedCtx = resolveCtx(ctx);
    const resolvedReg = resolveRegistry(registry);

    for (let i = undoData.records.length - 1; i >= 0; i -= 1) {
        const record = undoData.records[i];
        const handler = UNDO_HANDLERS[record?.kind];
        if (!handler) {
            throw new Error(`Unknown undo record kind "${String(record?.kind || '')}".`);
        }
        await handler(record, { ctx: resolvedCtx, registry: resolvedReg });
    }
}
