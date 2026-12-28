// SPDX-License-Identifier: AGPL-3.0-or-later

import { formatDuration } from '../../../lens-shared/util.js';
import { computeImageCapabilities } from '../capabilities.js';
import { resolveSdConnectionBinding } from '../connection-binding.js';
import { getPresetById } from '../illustration/settings.js';
import { inspectReferenceSlots } from '../reference/workflow.js';
import { formatCompactSizingBadge } from '../size-policy.js';
import { i18n, i18nFormat } from './i18n.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';

function resolveLatestSdRun(ctx) {
    const rec = ctx?.runPanel?.getRunRecorder?.();
    if (!rec) return null;
    const live = (rec.currents?.() || []).filter(r => r?.source === 'sd');
    const past = (rec.history?.() || []).filter(r => r?.source === 'sd');
    return live[0] || past[0] || null;
}

function detectBrokenConnectionProfile(ctx, sdSettings) {
    if (!sdSettings || typeof sdSettings !== 'object') return '';
    const activeGenPresetId = String(sdSettings.generationPresets?.currentId || '');
    const activeGenPreset = (sdSettings.generationPresets?.presets || []).find(p => p.id === activeGenPresetId);
    const boundName = String(
        activeGenPreset?.config?.connection_profile
        ?? sdSettings.connection_profile
        ?? '',
    ).trim();
    if (!boundName) return '';
    const list = ctx?.connectionProfiles?.list?.();
    if (!Array.isArray(list)) return '';
    const exists = list.some(p => String(p?.name || '').trim() === boundName);
    return exists ? '' : boundName;
}

function sanitizeRunForAsk(run) {
    if (!run) return null;
    const duration = Number.isFinite(run.endedAt) && Number.isFinite(run.startedAt)
        ? Math.max(0, run.endedAt - run.startedAt)
        : 0;
    return {
        runKey: run.runKey || `sd:${run.runId}`,
        runId: run.runId,
        status: run.status,
        durationMs: Math.round(duration),
        error: String(run.error || ''),
        rounds: (run.rounds || []).map(rd => ({
            id: rd.id,
            label: rd.label,
            status: rd.status,
            sections: (rd.sections || []).map(sec => ({
                kind: sec.kind,
                title: sec.title,
                status: sec.status,
                body: String(sec.body || ''),
            })),
        })),
    };
}

function resolveEffectiveGoogleApi(ctx, sdSettings) {
    try {
        const binding = resolveSdConnectionBinding(sdSettings, ctx);
        return binding.googleApi || sdSettings?.google_api || 'makersuite';
    } catch {
        return sdSettings?.google_api || 'makersuite';
    }
}

async function resolveSanitizedCapabilities(ctx, sdSettings) {
    const effectiveGoogleApi = resolveEffectiveGoogleApi(ctx, sdSettings);
    const sanitizedStyleRefs = Array.isArray(sdSettings?.style_references)
        ? sdSettings.style_references
            .filter(entry => String(entry?.imagePath || '').trim())
            .map(entry => ({
                imagePath: String(entry.imagePath || ''),
                strength: entry.strength,
            }))
        : [];
    // Explicitly pick only non-secret settings so zero auth or private URL fields enter capabilities.
    const sanitizedSettings = {
        source: sdSettings?.source,
        model: sdSettings?.model,
        google_api: effectiveGoogleApi,
        comfy_type: sdSettings?.comfy_type,
        character_reference_enabled: sdSettings?.character_reference_enabled,
        character_reference_mode: sdSettings?.character_reference_mode,
        style_references_enabled: sdSettings?.style_references_enabled,
        img2img_enabled: sdSettings?.img2img_enabled,
        style_references: sanitizedStyleRefs,
    };

    const runtimeInfo = {
        comfyReferenceSlotCount: 0,
        comfyWorkflowError: '',
        availableLoras: undefined,
        effectiveGoogleApi,
    };

    const imgApi = (
        ctx?.imageGeneration
        && (typeof ctx.imageGeneration.isAvailable !== 'function' || ctx.imageGeneration.isAvailable())
    )
        ? ctx.imageGeneration
        : ctx?.getExtensionApi?.('sd');

    if (typeof imgApi?.getCapabilities === 'function') {
        try {
            const liveCaps = await imgApi.getCapabilities();
            if (liveCaps && typeof liveCaps === 'object') {
                runtimeInfo.comfyReferenceSlotCount = Number(liveCaps.protocol?.comfyReferenceSlotCount || 0);
                runtimeInfo.comfyWorkflowError = liveCaps.protocol?.comfyWorkflowError
                    ? String(liveCaps.protocol.comfyWorkflowError)
                    : '';
                if (liveCaps.availableLoras) {
                    runtimeInfo.availableLoras = liveCaps.availableLoras;
                }
                return computeImageCapabilities(sanitizedSettings, runtimeInfo);
            }
        } catch {
            // Live service unavailable; fall through to direct workflow inspection below if needed.
        }
    }

    const source = String(sdSettings?.source || '').trim();
    const comfyType = String(sdSettings?.comfy_type || 'standard').trim() || 'standard';
    const wfName = String(sdSettings?.comfy_workflow || '').trim();
    if (source === 'comfy' && comfyType === 'standard' && wfName && typeof fetch === 'function') {
        try {
            const wfResp = await fetch('/api/sd/comfy/workflow', {
                method: 'POST',
                headers: ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
                body: JSON.stringify({ file_name: wfName }),
            });
            if (wfResp.ok) {
                const rawWf = await wfResp.json();
                try {
                    runtimeInfo.comfyReferenceSlotCount = inspectReferenceSlots(rawWf).slotCount;
                } catch (wfErr) {
                    runtimeInfo.comfyWorkflowError = String(wfErr?.message || wfErr);
                }
            }
        } catch {
            // Unreachable or unmocked workflow endpoint in lightweight snapshot calls; keep slot count 0.
        }
    }

    return computeImageCapabilities(sanitizedSettings, runtimeInfo);
}

export async function buildSdSnapshot(ctx) {
    const sdSettings = ctx?.extensionSettings?.sd;
    if (!sdSettings || typeof sdSettings !== 'object') return null;

    const ill = sdSettings.illustration || {};
    const activeIllPreset = getPresetById(ill, ill.currentPresetId) || ill.presets?.[0] || null;
    let characterCount = 0;
    let characterArchiveError = null;
    if (typeof ctx?.getGlobalState === 'function') {
        try {
            const { createCharacterProfileStore } = await import('../character-archive/store.js');
            const profiles = await createCharacterProfileStore(ctx).listProfiles();
            characterCount = profiles.length;
        } catch (err) {
            console.error('[sd/lens] Failed to read character profile archive:', err);
            characterCount = null;
            characterArchiveError = String(err?.message || err);
        }
    }

    const latestRun = resolveLatestSdRun(ctx);
    const sanitizedRun = sanitizeRunForAsk(latestRun);
    const brokenConnectionProfile = detectBrokenConnectionProfile(ctx, sdSettings);
    const effectiveGoogleApi = resolveEffectiveGoogleApi(ctx, sdSettings);
    const caps = await resolveSanitizedCapabilities(ctx, sdSettings);
    const sizingBadge = formatCompactSizingBadge(sdSettings, { translate: i18n, effectiveGoogleApi });

    return {
        installed: true,
        source: String(sdSettings.source || ''),
        model: String(sdSettings.model || ''),
        ...(characterArchiveError ? { characterArchiveError } : {}),
        comfyWorkflow: sdSettings.source === 'comfy' ? String(sdSettings.comfy_workflow || '') : '',
        sizingSummary: sizingBadge.sizingLabel,
        sizingBadge: sizingBadge.text,
        illustrationEnabled: Boolean(ill.enabled),
        autoGenerate: Boolean(ill.autoGenerate),
        activePresetName: String(activeIllPreset?.name || ''),
        characterCount,
        brokenConnectionProfile,
        characterReferenceEnabled: caps.characterReferenceEnabled,
        characterReferenceMode: caps.characterReferenceMode,
        styleReferencesEnabled: caps.supportsStyleReference,
        img2imgEnabled: caps.supportsSourceImage,
        referenceWarnings: Array.isArray(caps.warnings) ? caps.warnings : [],
        lastRun: sanitizedRun,
    };
}

export function createSdAskProvider(getContext = () => globalThis.Luker?.getContext?.()) {
    return {
        id: 'sd',
        get label() { return i18n('Image Generation'); },
        tone: 'sd',
        icon: 'image',
        get overviewKey() { return i18n('Image Generation'); },
        order: 30,
        getSnapshot: (ctx) => buildSdSnapshot(ctx || getContext()),
        async getOverview(ctx) {
            const snap = await buildSdSnapshot(ctx || getContext());
            if (!snap) return i18n('Not present');
            return {
                [i18n('Backend')]: [snap.source, snap.model, snap.comfyWorkflow].filter(Boolean).join(' · ') || '—',
                [i18n('Sizing')]: snap.sizingSummary || '—',
                [i18n('Character Archive')]: snap.characterCount,
                [i18n('AI Illustration')]: snap.illustrationEnabled ? i18n('Enabled') : i18n('Disabled'),
            };
        },
        getSideInfo(pSnap) {
            return {
                label: i18n('Image Generation'),
                countText: pSnap ? i18nFormat('${0} profile(s)', pSnap.characterCount) : '—',
                status: !pSnap ? 'warn' : (pSnap.brokenConnectionProfile ? 'bad' : 'ok'),
            };
        },
        renderHomeCard(pSnap, { status, askBtn, wsBtn, workspace }) {
            return {
                tone: 'sd',
                iconName: 'image',
                name: i18n('Image Generation'),
                by: pSnap
                    ? ([pSnap.source, pSnap.activePresetName].filter(Boolean).join(' · ') || i18n('Image Generation'))
                    : i18n('Image Generation'),
                pill: status('sd', Boolean(pSnap?.illustrationEnabled)),
                stats: pSnap ? [
                    [i18n('Character Archive'), String(pSnap.characterCount)],
                    pSnap.lastRun ? [i18n('Last run'), formatDuration(pSnap.lastRun.durationMs)] : null,
                ].filter(Boolean) : [],
                acts: [
                    pSnap ? askBtn('sd') : null,
                    workspace ? wsBtn(workspace) : null,
                ],
            };
        },
    };
}

export function createSdSuggestRuleProvider(getContext = () => globalThis.Luker?.getContext?.()) {
    return {
        id: 'sd',
        tone: 'sd',
        rules: [
            {
                id: 'sd.missing-connection-profile',
                tone: 'sd',
                get name() { return i18n('Image Generation'); },
                get when() { return i18n('When the connection profile selected in Image Generation is deleted, requests fail until rebound'); },
                defaultOn: true,
                check(snap) {
                    const sd = snap?.sd || snap?.providers?.sd;
                    if (!sd?.brokenConnectionProfile) return null;
                    return {
                        text: i18nFormat('Bound connection profile "${0}" on image generation no longer exists', sd.brokenConnectionProfile),
                        why: i18n('When the connection profile selected in Image Generation is deleted, requests fail until rebound'),
                        source: i18n('Image Generation'),
                        sig: `missing:${sd.brokenConnectionProfile}`,
                        actions: [{
                            kind: 'ask',
                            label: i18n('Diagnose with AI'),
                            question: i18nFormat(
                                'Image generation is bound to deleted connection profile "${0}". Inspect /settings/extensions/sd.json and /settings/connections.json and explain which connection profile to select.',
                                sd.brokenConnectionProfile,
                            ),
                        }],
                    };
                },
            },
            {
                id: 'sd.reference-config-conflict',
                tone: 'sd',
                get name() { return i18n('Reference configuration conflict'); },
                get when() { return i18n('Checks whether active reference or img2img switches conflict with the current image backend or workflow'); },
                defaultOn: true,
                check(snap) {
                    const sd = snap?.sd || snap?.providers?.sd;
                    const warnings = Array.isArray(sd?.referenceWarnings) ? sd.referenceWarnings : [];
                    if (warnings.length === 0) return null;
                    const reasons = warnings
                        .map(w => i18n(String(w?.message || w?.code || '').trim()))
                        .filter(Boolean);
                    const sig = warnings.map(w => String(w?.code || '')).sort().join('|') || String(warnings.length);
                    return {
                        text: i18n('Reference settings conflict with the current image backend or workflow'),
                        why: reasons.join('\n'),
                        source: i18n('Image Generation'),
                        sig: `ref-conflict:${sig}`,
                        actions: [{
                            kind: 'ask',
                            label: i18n('Diagnose with AI'),
                            question: i18nFormat(
                                'Active image generation reference settings report configuration conflict(s): ${0}. Inspect /settings/extensions/sd.json and explain how to resolve them.',
                                warnings.map(w => w?.code || '').filter(Boolean).join(', '),
                            ),
                        }],
                    };
                },
            },
            {
                id: 'sd.last-run-failed',
                tone: 'sd',
                get name() { return i18n('Latest image generation run failed'); },
                get when() { return i18n('Checks whether the most recent sd run ended in error'); },
                defaultOn: true,
                check(snap) {
                    const sd = snap?.sd || snap?.providers?.sd;
                    const run = sd?.lastRun;
                    if (!run || (run.status !== 'error' && run.status !== 'failed')) return null;
                    return {
                        text: i18n('Latest image generation run failed'),
                        why: run.error || run.status,
                        source: i18n('Image Generation'),
                        sig: `failed:${run.runKey}`,
                        actions: [
                            {
                                label: i18n('Run Traces'),
                                run: () => {
                                    const wb = getWorkbenchApi(getContext());
                                    if (typeof wb?.open !== 'function') return;
                                    void wb.open({
                                        ws: 'sd',
                                        subview: 'run',
                                        runKey: run.runKey,
                                        ...(wb.getUiMode?.() === 'simple' ? { chrome: 'focused' } : {}),
                                    });
                                },
                            },
                            {
                                kind: 'ask',
                                label: i18n('Diagnose with AI'),
                                question: i18nFormat(
                                    'Diagnose failed image generation run ${0} (${1}) and suggest fixes.',
                                    run.runKey,
                                    run.error || run.status,
                                ),
                            },
                        ],
                    };
                },
            },
        ],
    };
}
