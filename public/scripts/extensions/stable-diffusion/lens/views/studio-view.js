// SPDX-License-Identifier: AGPL-3.0-or-later

import { h, clear, copyText, put } from '../../../../lens-shared/util.js';
import { isPageForeground } from '../../../../lib/system-notification.js';
import { destroyLukerSelectsIn, isLukerSelectActive, syncLukerSelect } from '../../../../lens-shared/select.js';
import { requireStoredPrompt } from '../../../../lib/prompt-values.js';
import {
    button,
    confirmDialog,
    emptyState,
    iconButton,
    sectionTitle,
    selectInput,
    switchControl,
} from '../../../../lens-shared/ui.js';
import {
    executeToolTurn,
    requestToolTurn,
} from '../../../../lib/iter-tool-calling.js';
import { hydrateMessagesForLlm } from '../../../../lib/multimodal-messages.js';
import {
    deleteChatAttachments,
    uploadChatAttachments,
} from '../../../../lib/chat-attachments-store.js';
import {
    createImageAttachmentTray,
    renderMessageAttachments,
} from '../../../../lens-shared/image-attachments.js';
import {
    buildCompactProfileIndex,
    createCharacterProfileStore,
    formatCharacterProfileForAgent,
} from '../../character-archive/store.js';
import { filterReplayReferences, resolveCharacterReferenceMode } from '../../capabilities.js';
import { resolveSdTaskAi } from '../../preset-ref.js';
import { defaultLoadVisualPreviewDataUrl } from '../../exploration/agent.js';
import { makeIllustrationId } from '../../illustration/presets.js';
import { getPresetById, selectPreset } from '../../illustration/settings.js';
import {
    findCharacterImageConflict,
    formatBackendCapabilitiesBlock,
    formatCharacterReferencePolicyBlock,
} from '../../illustration/task.js';
import {
    GENERATE_IMAGE_TOOL,
    READ_CHARACTER_PROFILES_TOOL,
    buildGenerateImageTool,
    resolvePromptCharacterRefs,
    validateGenerateImageArgs,
} from '../../illustration/tools.js';
import { resolveReplayLoras } from '../../lora/tool.js';
import {
    appendStudioAssistantTurn,
    appendStudioUserMessage,
    buildStudioHistoryMessages,
    createStudioSession,
    createStudioSessionStore,
    normalizeStudioSession,
} from '../studio-store.js';
import {
    CHAT_ARCHIVE_KINDS,
    buildArchiveFilenameStem,
    buildChatSessionExport,
    importChatSessionArchive,
    triggerBlobDownload,
} from '../../../../lens-shared/chat-session-archive.js';
import { icon } from '../icons.js';
import { i18n, i18nFormat } from '../i18n.js';

function resolveGalleryOrManagedPath(idOrPath, session) {
    const token = String(idOrPath || '').trim();
    if (!token) return '';
    const byId = (session?.images || []).find(img => img.id === token && img.status === 'ready' && img.imageUrl);
    if (byId) return byId.imageUrl;
    if (token.startsWith('/user/images/') || token.startsWith('/characters/') || token.startsWith('/User Avatars/')) {
        return token;
    }
    return '';
}

function formatConflictMessage(conflict) {
    const raw = String(conflict?.message || '').trim();
    return raw
        ? i18n(raw)
        : i18n('Character reference images are incompatible with the active image backend or workflow.');
}

function getCharacterRefLimitError(references, capabilities) {
    const totalCharRefs = (Array.isArray(references) ? references : []).filter(r => r?.role === 'character').length;
    if (
        capabilities?.supportsCharacterReference
        && capabilities.maxCharacterReferences !== null
        && capabilities.maxCharacterReferences !== undefined
        && totalCharRefs > capabilities.maxCharacterReferences
    ) {
        return `Selected character references resolve to ${totalCharRefs} image(s), exceeding limit of ${capabilities.maxCharacterReferences}.`;
    }
    return '';
}

export function createStudioView(app) {
    const el = h('div', { class: 'sdlens-studio', dataset: { sdView: 'studio' } });
    let sessions = [];
    let profiles = [];
    let session = null;
    let currentCapabilities = null;
    let selectedImageId = '';
    let draftInput = '';
    let busy = false;
    let archiving = false;
    const selectedSessionIds = new Set();
    let abortController = null;
    const importFileInput = h('input', {
        type: 'file',
        accept: '.json,.zip,application/json,application/zip',
        hidden: true,
        dataset: { sdRole: 'studio-import-file' },
        onChange: (ev) => {
            const file = ev.target?.files?.[0];
            if (ev.target) ev.target.value = '';
            if (file) void handleImportStudioFile(file);
        },
    });
    let lastSyncedGlobalPresetId = '';
    let snapshotSyncSeq = 0;
    let destroyed = false;

    const composerEl = h('div', { class: 'sdlens-studio-compose' });
    const composerRowEl = h('div', { class: 'sdlens-compose-row' });
    const inputEl = h('textarea', {
        class: 'sdlens-textarea',
        rows: 2,
        placeholder: i18n('Describe the scene or feedback for the next image…'),
        dataset: { sdRole: 'studio-input' },
        onInput: (e) => { draftInput = e.target.value; },
        onKeydown: (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void runTurn(e.target.value);
            }
        },
    });
    const attachmentTray = createImageAttachmentTray({
        composerEl,
        textareaEl: inputEl,
        onError: (msg) => app.toast(msg, { error: true }),
    });
    const sendSlotEl = h('div', { class: 'sdlens-compose-action' });
    put(composerRowEl, attachmentTray.attachButton, attachmentTray.fileInput, inputEl, sendSlotEl);
    put(composerEl, attachmentTray.trayEl, composerRowEl);

    function getCtx() {
        return app.getContext();
    }

    function getIllSettings() {
        return getCtx()?.extensionSettings?.sd?.illustration || null;
    }

    function resolveImageBackend() {
        if (app.imageService) return app.imageService;
        const ctx = getCtx();
        const isApiAvailable = () => (
            ctx?.imageGeneration
            && (typeof ctx.imageGeneration.isAvailable !== 'function' || ctx.imageGeneration.isAvailable())
        );
        return {
            async getAvailableLoras() {
                if (!isApiAvailable()) return { names: [], includeWeight: false };
                const caps = await ctx.imageGeneration.getCapabilities?.();
                return caps?.availableLoras || { names: [], includeWeight: false };
            },
            async getCapabilities() {
                if (!isApiAvailable()) return null;
                return (await ctx.imageGeneration.getCapabilities?.()) || null;
            },
            async generate(prompt, opts) {
                const res = await ctx.imageGeneration.generate({ attribution: 'none', ...opts, prompt });
                return res.imagePath;
            },
        };
    }

    async function runWithStudioActivity(ctx, fn) {
        const run = ctx?.activityGuard?.run;
        if (typeof run !== 'function') {
            return await fn();
        }
        return await run({
            source: 'sd:studio',
            label: i18n('Image Studio'),
            scope: 'global',
        }, fn);
    }

    async function refreshCapabilities() {
        const imageBackend = resolveImageBackend();
        try {
            currentCapabilities = (await imageBackend.getCapabilities?.()) ?? null;
        } catch {
            currentCapabilities = null;
        }
        return currentCapabilities;
    }

    async function refreshLists() {
        const ctx = getCtx();
        if (typeof ctx?.getGlobalState !== 'function') return;
        const sessionStore = createStudioSessionStore(ctx);
        const profileStore = createCharacterProfileStore(ctx);
        [sessions, profiles] = await Promise.all([
            sessionStore.listSessions(),
            profileStore.listProfiles(),
        ]);
        if (selectedSessionIds.size > 0) {
            const liveIds = new Set(sessions.map(s => s.id));
            for (const id of [...selectedSessionIds]) {
                if (!liveIds.has(id)) selectedSessionIds.delete(id);
            }
        }
    }

    function hasBackgroundNotifier() {
        return typeof app.hasBackgroundNotifier === 'function'
            ? Boolean(app.hasBackgroundNotifier())
            : typeof app.notifyBackgroundResult === 'function';
    }

    function isSessionInView(targetSessionId) {
        return Boolean(
            el.isConnected
            && app.isHostOpen?.() !== false
            && targetSessionId
            && session?.id === targetSessionId,
        );
    }

    async function ensureSessionLoaded(opts = {}) {
        const requestedSessionId = String(opts?.sessionId || '').trim();
        await Promise.all([refreshLists(), refreshCapabilities()]);
        if (destroyed) return;
        const ill = getIllSettings();
        const nextGlobalPresetId = String(ill?.currentPresetId || '');
        if (requestedSessionId && !busy && (!session || session.id !== requestedSessionId)) {
            const ctx = getCtx();
            if (typeof ctx?.getGlobalState === 'function') {
                const loaded = await createStudioSessionStore(ctx).getSession(requestedSessionId);
                if (destroyed) return;
                if (loaded) {
                    session = loaded;
                    if (session.presetId && !getPresetById(ill, session.presetId)) {
                        session.presetId = nextGlobalPresetId;
                    }
                    selectedImageId = session.images.at(-1)?.id || '';
                }
            }
        }
        if (!session) {
            if (sessions.length > 0) {
                session = JSON.parse(JSON.stringify(sessions[0]));
                if (session.presetId && !getPresetById(ill, session.presetId)) {
                    session.presetId = nextGlobalPresetId;
                }
            } else {
                session = createStudioSession({ presetId: nextGlobalPresetId });
            }
            selectedImageId = session.images.at(-1)?.id || '';
        } else {
            const hasSessionPreset = Boolean(session.presetId && getPresetById(ill, session.presetId));
            if (!hasSessionPreset || nextGlobalPresetId !== lastSyncedGlobalPresetId) {
                session.presetId = nextGlobalPresetId;
            }
        }
        lastSyncedGlobalPresetId = nextGlobalPresetId;
        paint();
        if (session?.id && isSessionInView(session.id)) {
            app.dismissBackgroundNotification?.(`sd-studio:${session.id}`);
        }
    }

    async function saveCurrentSession(target = session) {
        const ctx = getCtx();
        if (!target || typeof ctx?.updateGlobalState !== 'function') return;
        if (target.messages.length === 0 && target.images.length === 0) {
            return;
        }
        const saved = await createStudioSessionStore(ctx).saveSession(target);
        if (session?.id === target.id) {
            target.updatedAt = saved.updatedAt;
        }
    }

    async function persistCurrentSession(target = session) {
        await saveCurrentSession(target);
        await refreshLists();
    }

    async function startNewSession(overrides = {}) {
        if (busy) return;
        const ill = getIllSettings();
        const nextGlobalPresetId = String(ill?.currentPresetId || '');
        lastSyncedGlobalPresetId = nextGlobalPresetId;
        session = createStudioSession({
            presetId: nextGlobalPresetId,
            ...overrides,
        });
        selectedImageId = '';
        await refreshLists();
        paint();
    }

    function resolvePresetSelectOptions(ill) {
        const opts = (ill?.presets || []).map(p => ({ value: p.id, label: p.name || p.id }));
        return opts.length > 0 ? opts : [{ value: '', label: '—' }];
    }

    function syncPresetSelectInPlace(selectEl, ill, preferredId) {
        const backing = selectEl?.select || selectEl;
        const items = resolvePresetSelectOptions(ill);
        const resolved = items.some(opt => opt.value === preferredId) ? preferredId : items[0].value;
        clear(backing);
        for (const opt of items) {
            backing.appendChild(h('option', { value: opt.value, text: opt.label }));
        }
        backing.value = resolved;
        backing.disabled = busy;
        syncLukerSelect(backing, resolved);
    }

    async function onSnapshot() {
        if (destroyed) return;
        const seq = ++snapshotSyncSeq;
        await Promise.all([refreshLists(), refreshCapabilities()]);
        if (destroyed || seq !== snapshotSyncSeq) return;

        const ill = getIllSettings();
        const nextGlobalPresetId = String(ill?.currentPresetId || '');
        if (session) {
            const hasSessionPreset = Boolean(session.presetId && getPresetById(ill, session.presetId));
            if (!hasSessionPreset || nextGlobalPresetId !== lastSyncedGlobalPresetId) {
                session.presetId = nextGlobalPresetId;
            }
        }
        lastSyncedGlobalPresetId = nextGlobalPresetId;

        if (busy || !session) return;

        if (isLukerSelectActive(el)) {
            const sendBtn = el.querySelector('[data-sd-role="studio-send"]');
            if (sendBtn) sendBtn.disabled = busy;
            return;
        }

        const active = el.ownerDocument?.activeElement || document.activeElement;
        const isFocusedInside = Boolean(active && el.contains(active));
        if (isFocusedInside) {
            if (isLukerSelectActive(el, { includeFocus: true })) {
                const sendBtn = el.querySelector('[data-sd-role="studio-send"]');
                if (sendBtn) sendBtn.disabled = busy;
                return;
            }
            const activeTag = String(active.tagName || '').toUpperCase();
            if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') {
                const presetSelect = el.querySelector('[data-sd-role="studio-preset"]');
                if (presetSelect && active !== presetSelect) {
                    syncPresetSelectInPlace(presetSelect, ill, session.presetId || nextGlobalPresetId);
                }
                const sendBtn = el.querySelector('[data-sd-role="studio-send"]');
                if (sendBtn) {
                    sendBtn.disabled = busy;
                }
                return;
            }
        }

        paint();
    }

    function resolveActivePreset() {
        const ill = getIllSettings();
        if (!ill) return null;
        return getPresetById(ill, session?.presetId || ill.currentPresetId)
            || getPresetById(ill, ill.currentPresetId)
            || ill.presets?.[0]
            || null;
    }

    function buildStudioTools(loraState, capabilities) {
        const genTool = buildGenerateImageTool(loraState.names, {
            includeWeight: loraState.includeWeight,
            capabilities,
            includeStudioFields: true,
        });
        if (capabilities?.characterReferenceEnabled) {
            return [genTool, JSON.parse(JSON.stringify(READ_CHARACTER_PROFILES_TOOL))];
        }
        return [genTool];
    }

    function buildStudioSystemPrompt(preset, { capabilities = null, characterArchiveIndex = undefined } = {}) {
        const baseStudio = requireStoredPrompt(preset.studioPrompt, i18n('Fill in the prompt or reset it to the default.'));
        const parts = [baseStudio];
        if (capabilities) {
            const capsBlock = formatBackendCapabilitiesBlock(capabilities);
            if (capsBlock) parts.push(capsBlock);
            if (capabilities.characterReferenceEnabled) {
                const policyBlock = formatCharacterReferencePolicyBlock(capabilities, { includeExplore: false });
                if (policyBlock) parts.push(policyBlock);
                const archiveText = String(characterArchiveIndex || '').trim() || '(empty)';
                parts.push(`<character_archive>\n${archiveText}\n</character_archive>`);
            }
        }
        return parts.filter(Boolean).join('\n\n');
    }

    async function executeSingleStudioTool(rawCall, { loraState, capabilities, imageBackend, signal }) {
        const ctx = getCtx();
        const name = String(rawCall?.name || '');
        const args = rawCall?.args || {};

        if (name === GENERATE_IMAGE_TOOL.function.name) {
            const validation = validateGenerateImageArgs(args, {
                availableLoras: loraState.names,
                includeWeight: loraState.includeWeight,
                capabilities,
            });
            if (!validation.ok) {
                return { toolResult: { status: 'failed', error: validation.error }, generatedImage: null };
            }
            const val = validation.value;
            const allowSource = !capabilities || Boolean(capabilities.supportsSourceImage);
            const allowCharacter = !capabilities || Boolean(capabilities.supportsCharacterReference);

            if (!allowSource && val.sourceImageId) {
                return {
                    toolResult: {
                        status: 'failed',
                        error: 'Source image editing (img2img) is disabled in the current preset; omit source_image_id.',
                    },
                    generatedImage: null,
                };
            }
            if (!allowCharacter && val.characterImageIds?.length > 0) {
                return {
                    toolResult: {
                        status: 'failed',
                        error: 'Character reference images are disabled in the current preset; omit character_image_ids.',
                    },
                    generatedImage: null,
                };
            }

            const references = [];
            const seenPaths = new Set();
            const pushUniqueRef = (ref) => {
                if (!ref?.imagePath || seenPaths.has(ref.imagePath)) return;
                seenPaths.add(ref.imagePath);
                references.push(ref);
            };

            // Explicit or attached source image (gated on supportsSourceImage)
            const sourceToken = allowSource
                ? (val.sourceImageId || session.attachedReferences.find(r => r.role === 'source')?.imagePath || '')
                : '';
            if (sourceToken) {
                const resolvedSource = resolveGalleryOrManagedPath(sourceToken, session);
                if (!resolvedSource) {
                    return {
                        toolResult: { status: 'failed', error: `Unknown source_image_id "${sourceToken}".` },
                        generatedImage: null,
                    };
                }
                pushUniqueRef({ imagePath: resolvedSource, role: 'source' });
            }

            const hasExplicitOrAttachedCharImgs = Boolean(
                val.characterRefs?.length
                || val.characterImageIds?.length
                || (allowCharacter && session.attachedReferences.some(r => r.role === 'character')),
            );
            const charImgConflict = hasExplicitOrAttachedCharImgs ? findCharacterImageConflict(capabilities) : null;
            if (charImgConflict) {
                return {
                    toolResult: { status: 'failed', error: formatConflictMessage(charImgConflict) },
                    generatedImage: null,
                };
            }

            const effectiveNegativePrompt = val.negativePrompt || '';

            // Character archive refs (v2 character_refs)
            if (Array.isArray(val.characterRefs) && val.characterRefs.length > 0) {
                let profileMap = new Map(profiles.map(p => [p.id, p]));
                if (typeof ctx?.getGlobalState === 'function') {
                    const liveProfiles = await createCharacterProfileStore(ctx).listProfiles();
                    profiles = liveProfiles;
                    profileMap = new Map(liveProfiles.map(p => [p.id, p]));
                }
                const resolvedRefs = resolvePromptCharacterRefs(val.characterRefs, {
                    profileMap,
                    capabilities,
                });
                if (!resolvedRefs.ok) {
                    return {
                        toolResult: { status: 'failed', error: resolvedRefs.error },
                        generatedImage: null,
                    };
                }
                for (const ref of resolvedRefs.references) {
                    pushUniqueRef(ref);
                }
            }

            // Character reference images from gallery or attached references (gated on supportsCharacterReference)
            if (allowCharacter) {
                for (const charToken of val.characterImageIds || []) {
                    const resolvedChar = resolveGalleryOrManagedPath(charToken, session);
                    if (!resolvedChar) {
                        return {
                            toolResult: { status: 'failed', error: `Unknown character_image_id "${charToken}".` },
                            generatedImage: null,
                        };
                    }
                    pushUniqueRef({ imagePath: resolvedChar, role: 'character' });
                }
                for (const att of session.attachedReferences.filter(r => r.role === 'character')) {
                    if (att?.imagePath) {
                        pushUniqueRef({ imagePath: att.imagePath, role: 'character', label: att.label || '' });
                    }
                }
            }

            const capError = getCharacterRefLimitError(references, capabilities);
            if (capError) {
                return {
                    toolResult: {
                        status: 'failed',
                        error: capError,
                    },
                    generatedImage: null,
                };
            }

            const genOpts = {
                attribution: 'none',
                skipActivityLease: true,
                subdir: '_studio',
                loras: val.loras,
                signal,
            };
            if (effectiveNegativePrompt) genOpts.negativePrompt = effectiveNegativePrompt;
            if (val.aspectRatio) genOpts.aspectRatio = val.aspectRatio;
            if (references.length > 0) genOpts.references = references;

            const imgId = makeIllustrationId('img');
            try {
                const imageUrl = await imageBackend.generate(val.prompt, genOpts);
                // Clear one-shot source attachment once used
                if (allowSource) {
                    session.attachedReferences = session.attachedReferences.filter(r => r.role !== 'source');
                }
                const imgRecord = {
                    id: imgId,
                    prompt: val.prompt,
                    negativePrompt: effectiveNegativePrompt,
                    aspectRatio: val.aspectRatio || '',
                    imageUrl,
                    sourceImageId: sourceToken,
                    characterImageIds: allowCharacter ? (val.characterImageIds || []) : [],
                    characterRefs: allowCharacter ? (val.characterRefs || []) : [],
                    loras: val.loras,
                    status: 'ready',
                    error: '',
                    createdAt: Date.now(),
                };
                return {
                    toolResult: { status: 'ready', image_id: imgId, url: imageUrl, prompt: val.prompt },
                    generatedImage: imgRecord,
                };
            } catch (err) {
                const reason = String(err?.message || err);
                const imgRecord = {
                    id: imgId,
                    prompt: val.prompt,
                    negativePrompt: effectiveNegativePrompt,
                    aspectRatio: val.aspectRatio || '',
                    imageUrl: '',
                    sourceImageId: sourceToken,
                    characterImageIds: allowCharacter ? (val.characterImageIds || []) : [],
                    characterRefs: allowCharacter ? (val.characterRefs || []) : [],
                    loras: val.loras,
                    status: 'failed',
                    error: reason,
                    createdAt: Date.now(),
                };
                return {
                    toolResult: { status: 'failed', error: reason, prompt: val.prompt },
                    generatedImage: imgRecord,
                };
            }
        }

        if (name === READ_CHARACTER_PROFILES_TOOL.function.name) {
            if (!capabilities?.characterReferenceEnabled) {
                return {
                    toolResult: { status: 'failed', error: 'Character visual archive is disabled in the current preset.' },
                    generatedImage: null,
                };
            }
            const ids = Array.isArray(args.ids) ? args.ids : [];
            const store = createCharacterProfileStore(ctx);
            const found = await store.getProfilesByIds(ids);
            const agentMode = resolveCharacterReferenceMode(capabilities);
            const formatted = found.length > 0
                ? found.map(p => formatCharacterProfileForAgent(p, { mode: agentMode })).join('\n\n---\n\n')
                : `No character profiles found for ids: ${ids.join(', ')}`;
            return { toolResult: formatted, generatedImage: null };
        }

        return {
            toolResult: { status: 'failed', error: `Unsupported studio tool "${name}".` },
            generatedImage: null,
        };
    }

    async function runTurn(rawText) {
        const text = String(rawText || '').trim();
        const hasPendingImages = attachmentTray.hasItems();
        if ((!text && !hasPendingImages) || busy) return;

        const ctx = getCtx();
        const preset = resolveActivePreset();
        if (!preset) {
            app.toast(i18n('No illustration preset is selected.'), { error: true });
            return;
        }
        try {
            requireStoredPrompt(preset.studioPrompt, i18n('Fill in the prompt or reset it to the default.'));
        } catch (error) {
            app.toast(String(error?.message || error), { error: true });
            return;
        }

        const turnSession = session;
        let checkpointMessageCount = turnSession.messages.length;
        let checkpointImageCount = turnSession.images.length;
        let checkpointTitle = turnSession.title;
        let checkpointUpdatedAt = turnSession.updatedAt;
        let checkpointSelectedImageId = selectedImageId;
        busy = true;
        abortController = new AbortController();
        paint();

        let appendedUserMessage = false;
        let persistedThisTurn = false;
        let uploadedAttachmentPaths = [];
        let generatedCount = 0;
        let failedImageCount = 0;
        let lastImageError = '';
        let lastReplyText = '';
        let runOutcome = null;
        const advancePersistCheckpoint = () => {
            persistedThisTurn = true;
            checkpointMessageCount = turnSession.messages.length;
            checkpointImageCount = turnSession.images.length;
            checkpointTitle = turnSession.title;
            checkpointUpdatedAt = turnSession.updatedAt;
            if (session === turnSession) {
                checkpointSelectedImageId = selectedImageId;
            }
        };
        const refreshListsAfterCommit = async () => {
            try {
                await refreshLists();
            } catch (refreshErr) {
                console.error('[sd/studio-view] Failed to refresh studio lists after saving session:', refreshErr);
                app.toast(`${i18n('Studio request failed')}: ${String(refreshErr?.message || refreshErr)}`, { error: true });
            }
        };
        const persistTurnSessionOrThrow = async () => {
            try {
                await saveCurrentSession(turnSession);
            } catch (persistErr) {
                if (persistErr && typeof persistErr === 'object') {
                    persistErr.__studioPersistFailed = true;
                }
                throw persistErr;
            }
            advancePersistCheckpoint();
            await refreshListsAfterCommit();
        };
        await runWithStudioActivity(ctx, async () => {
            try {
                const imageBackend = resolveImageBackend();
                const [loraState, capabilities] = await Promise.all([
                    imageBackend.getAvailableLoras(),
                    imageBackend.getCapabilities?.() ?? Promise.resolve(null),
                    refreshLists(),
                ]);
                currentCapabilities = capabilities;

                const charImgConflict = findCharacterImageConflict(capabilities);
                if (charImgConflict) {
                    app.toast(`${i18n('Studio request failed')}: ${formatConflictMessage(charImgConflict)}`, { error: true });
                    return;
                }

                let attachments = [];
                if (hasPendingImages) {
                    attachments = await attachmentTray.commit(
                        async (files) => {
                            const uploaded = await uploadChatAttachments(ctx, files, { signal: abortController.signal });
                            uploadedAttachmentPaths = uploaded.map(item => item.path);
                            return uploaded;
                        },
                        { clearAfter: false },
                    );
                }

                let characterArchiveIndex;
                if (capabilities?.characterReferenceEnabled) {
                    characterArchiveIndex = buildCompactProfileIndex(profiles, {
                        includeImages: Boolean(capabilities.supportsCharacterReference),
                    });
                }
                const systemPrompt = buildStudioSystemPrompt(preset, { capabilities, characterArchiveIndex });

                draftInput = '';
                appendStudioUserMessage(turnSession, text, { attachments });
                appendedUserMessage = true;
                if (hasPendingImages) {
                    attachmentTray.clear();
                }
                paint();
                await persistTurnSessionOrThrow();

                const tools = buildStudioTools(loraState, capabilities);
                const allowedNames = tools.map(t => t.function.name);
                const rawTaskMessages = [
                    { role: 'system', content: systemPrompt },
                    ...buildStudioHistoryMessages(turnSession),
                ];
                const imageCache = new Map();
                const taskMessages = await hydrateMessagesForLlm(rawTaskMessages, {
                    context: ctx,
                    includePathAnnotations: true,
                    cache: imageCache,
                    signal: abortController.signal,
                });

                const resolvedAi = resolveSdTaskAi(ctx, preset.llm?.apiPresetName, preset.llm?.llmPresetName);
                while (true) {
                    const response = await requestToolTurn(ctx, { toolCallRetryMax: 1 }, {
                        taskMessages,
                        apiPresetName: resolvedAi.apiPresetName,
                        llmPresetName: resolvedAi.llmPresetName,
                        tools,
                        substituteMacros: true,
                        abortSignal: abortController.signal,
                    });

                    const calls = Array.isArray(response?.toolCalls) ? response.toolCalls : [];
                    const assistantText = String(response?.assistantText || '');

                    if (calls.length === 0) {
                        if (assistantText) lastReplyText = assistantText;
                        if (assistantText || turnSession.messages.at(-1)?.role === 'user') {
                            appendStudioAssistantTurn(turnSession, {
                                text: assistantText,
                                toolCalls: [],
                                toolResults: [],
                                images: [],
                                reasoning: response?.reasoning,
                                signature: response?.signature,
                                reasoningBlocks: response?.reasoningBlocks,
                                reasoningDetails: response?.reasoningDetails,
                                nativeParts: response?.nativeParts,
                                nativeContentBlocks: response?.nativeContentBlocks,
                                responsesOutputItems: response?.responsesOutputItems,
                            });
                        }
                        break;
                    }

                    const roundImages = [];
                    const generatedPathsForPreview = [];
                    const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(response, {
                        tools,
                        allowedNames,
                        abortSignal: abortController.signal,
                        formatValidationError: (msg) => ({ status: 'failed', error: msg }),
                        formatExecutionError: (toolErr) => ({ status: 'failed', error: String(toolErr?.message || toolErr) }),
                        execute: async (call) => {
                            const out = await executeSingleStudioTool(call, {
                                loraState,
                                capabilities,
                                imageBackend,
                                signal: abortController.signal,
                            });
                            if (out.generatedImage) {
                                roundImages.push(out.generatedImage);
                                if (out.generatedImage.status === 'ready' && out.generatedImage.imageUrl && turnSession.visualReview) {
                                    generatedPathsForPreview.push(out.generatedImage.imageUrl);
                                }
                            }
                            return out.toolResult;
                        },
                    });

                    const toolResultsForPersist = outcomes.map(outcome => ({
                        tool_call_id: outcome.id,
                        content: outcome.content,
                    }));

                    appendStudioAssistantTurn(turnSession, {
                        text: assistantText,
                        toolCalls: outcomes.map(outcome => ({
                            id: outcome.id,
                            name: outcome.name,
                            arguments: outcome.call?.args,
                            raw: outcome.call?.raw,
                            signature: outcome.call?.signature,
                            extra_content: outcome.call?.extra_content,
                        })),
                        toolResults: toolResultsForPersist,
                        images: roundImages,
                        reasoning: response?.reasoning,
                        signature: response?.signature,
                        reasoningBlocks: response?.reasoningBlocks,
                        reasoningDetails: response?.reasoningDetails,
                        nativeParts: response?.nativeParts,
                        nativeContentBlocks: response?.nativeContentBlocks,
                        responsesOutputItems: response?.responsesOutputItems,
                    });

                    if (roundImages.length > 0) {
                        const readyImages = roundImages.filter(img => img?.status === 'ready');
                        const failedImages = roundImages.filter(img => img?.status === 'failed');
                        generatedCount += readyImages.length;
                        failedImageCount += failedImages.length;
                        const latestErr = failedImages.at(-1)?.error;
                        if (latestErr) {
                            lastImageError = String(latestErr);
                        }
                        if (assistantText) {
                            lastReplyText = assistantText;
                        } else if (readyImages[0]?.prompt) {
                            lastReplyText = readyImages[0].prompt;
                        }
                        if (session === turnSession) {
                            selectedImageId = roundImages.at(-1).id;
                        }
                    } else if (assistantText) {
                        lastReplyText = assistantText;
                    }

                    taskMessages.push(assistantMessage, ...toolMessages);

                    if (turnSession.visualReview && generatedPathsForPreview.length > 0) {
                        const previewParts = [];
                        for (const imgPath of generatedPathsForPreview) {
                            try {
                                const dataUrl = await defaultLoadVisualPreviewDataUrl(imgPath, ctx);
                                if (dataUrl) {
                                    previewParts.push({ type: 'text', text: `[Visual preview: ${imgPath}]` });
                                    previewParts.push({ type: 'image_url', image_url: { url: dataUrl } });
                                }
                            } catch (err) {
                                previewParts.push({
                                    type: 'text',
                                    text: `[Visual preview unavailable for ${imgPath}: ${String(err?.message || err)}]`,
                                });
                            }
                        }
                        if (previewParts.length > 0) {
                            taskMessages.push({ role: 'user', content: previewParts });
                        }
                    }

                    await persistTurnSessionOrThrow();
                    if (session === turnSession) {
                        paint();
                    }

                    if (!turnSession.visualReview && roundImages.length > 0) {
                        break;
                    }
                }

                await persistTurnSessionOrThrow();
                if (!destroyed && !abortController?.signal?.aborted) {
                    if (generatedCount === 0 && failedImageCount > 0) {
                        runOutcome = {
                            error: true,
                            statusText: i18n('Image Studio request failed'),
                            previewText: lastImageError,
                        };
                    } else {
                        runOutcome = {
                            error: false,
                            statusText: generatedCount > 0
                                ? i18nFormat('Image Studio generated ${0} image(s)', generatedCount)
                                : i18n('Image Studio reply is ready'),
                            previewText: lastReplyText,
                        };
                    }
                }
            } catch (err) {
                const wasAborted = destroyed || Boolean(abortController?.signal?.aborted);
                if (!wasAborted) {
                    const errMsg = String(err?.message || err);
                    const inViewNow = isSessionInView(turnSession.id);
                    const foregroundNow = isPageForeground(el.ownerDocument || globalThis.document);
                    const canNotifyBg = hasBackgroundNotifier();
                    if (!canNotifyBg || inViewNow) {
                        app.toast(`${i18n('Studio request failed')}: ${errMsg}`, { error: true });
                    }
                    if (canNotifyBg && (!inViewNow || !foregroundNow)) {
                        runOutcome = {
                            error: true,
                            statusText: i18n('Image Studio request failed'),
                            previewText: errMsg,
                        };
                    }
                }
                let persistFailed = Boolean(err?.__studioPersistFailed);
                if (appendedUserMessage && !persistFailed) {
                    try {
                        await saveCurrentSession(turnSession);
                        advancePersistCheckpoint();
                    } catch (persistErr) {
                        persistFailed = true;
                        console.error('[sd/studio-view] Failed to persist studio session after turn error:', persistErr);
                        app.toast(`${i18n('Studio request failed')}: ${String(persistErr?.message || persistErr)}`, { error: true });
                    }
                    if (!persistFailed) {
                        await refreshListsAfterCommit();
                    }
                }
                if (appendedUserMessage && (persistFailed || !persistedThisTurn)) {
                    turnSession.messages.length = checkpointMessageCount;
                    turnSession.images.length = checkpointImageCount;
                    turnSession.title = checkpointTitle;
                    turnSession.updatedAt = checkpointUpdatedAt;
                    if (session === turnSession) {
                        selectedImageId = checkpointSelectedImageId;
                        if (!persistedThisTurn) {
                            draftInput = rawText;
                        }
                    }
                }
                if (!persistedThisTurn && uploadedAttachmentPaths.length > 0) {
                    try {
                        const cleanup = await deleteChatAttachments(ctx, uploadedAttachmentPaths);
                        if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                            console.error('[sd/studio-view] Failed to roll back uploaded attachments:', cleanup.failed);
                        }
                    } catch (cleanupErr) {
                        console.error('[sd/studio-view] Failed to roll back uploaded attachments:', cleanupErr);
                    }
                }
            } finally {
                busy = false;
                abortController = null;
                if (!destroyed && session === turnSession) {
                    paint();
                }
                if (!destroyed && runOutcome && turnSession?.id) {
                    const targetId = turnSession.id;
                    app.notifyBackgroundResult?.({
                        id: `sd-studio:${targetId}`,
                        kind: 'studio',
                        title: i18n('Image Studio'),
                        statusText: runOutcome.statusText,
                        previewText: runOutcome.previewText,
                        error: runOutcome.error,
                        inView: isSessionInView(targetId),
                        tag: `luker-workbench-studio-${targetId}`,
                        onOpen: () => app.openStudioSession?.(targetId),
                    });
                }
            }
        });
    }

    async function regenerateGalleryImage(image) {
        if (busy || !image?.prompt || !session) return;
        const targetSession = session;
        const targetSessionId = String(targetSession.id || '');
        const ctx = getCtx();
        busy = true;
        abortController = new AbortController();
        paint();
        let regenOutcome = null;
        await runWithStudioActivity(ctx, async () => {
            try {
                const imageBackend = resolveImageBackend();
                const hasSavedRefs = Boolean(image.sourceImageId)
                    || (Array.isArray(image.characterImageIds) && image.characterImageIds.length > 0)
                    || (Array.isArray(image.characterRefs) && image.characterRefs.length > 0);
                const freshCapabilities = hasSavedRefs
                    ? ((await imageBackend.getCapabilities?.()) ?? null)
                    : currentCapabilities;
                if (hasSavedRefs) {
                    currentCapabilities = freshCapabilities;
                }

                const savedLoras = Array.isArray(image.loras) ? image.loras : [];
                let loras = [];
                if (savedLoras.length > 0) {
                    const loraState = await imageBackend.getAvailableLoras();
                    loras = resolveReplayLoras(savedLoras, loraState.names, (dropped) => {
                        const msg = i18nFormat('Some LoRAs are unavailable and were skipped: ${0}', dropped.join(', '));
                        globalThis.toastr?.warning?.(msg, i18n('Image Generation'));
                        app.toast(msg);
                    }).loras;
                }

                const reconstructedRefs = [];
                const seenPaths = new Set();
                const pushUniqueRef = (ref) => {
                    if (!ref?.imagePath || seenPaths.has(ref.imagePath)) return;
                    seenPaths.add(ref.imagePath);
                    reconstructedRefs.push(ref);
                };

                if (image.sourceImageId) {
                    const resolvedSource = resolveGalleryOrManagedPath(image.sourceImageId, targetSession);
                    if (resolvedSource) {
                        pushUniqueRef({ imagePath: resolvedSource, role: 'source' });
                    }
                }
                for (const charToken of Array.isArray(image.characterImageIds) ? image.characterImageIds : []) {
                    const resolvedChar = resolveGalleryOrManagedPath(charToken, targetSession);
                    if (resolvedChar) {
                        pushUniqueRef({ imagePath: resolvedChar, role: 'character' });
                    }
                }
                if (Array.isArray(image.characterRefs) && image.characterRefs.length > 0) {
                    if (freshCapabilities && !freshCapabilities.supportsCharacterReference) {
                        reconstructedRefs.push({ imagePath: '', role: 'character' });
                    } else {
                        let profileMap = new Map(profiles.map(p => [p.id, p]));
                        if (typeof ctx?.getGlobalState === 'function') {
                            const liveProfiles = await createCharacterProfileStore(ctx).listProfiles();
                            profiles = liveProfiles;
                            profileMap = new Map(liveProfiles.map(p => [p.id, p]));
                        }
                        const resolved = resolvePromptCharacterRefs(image.characterRefs, {
                            profileMap,
                            capabilities: freshCapabilities,
                        });
                        if (!resolved.ok) {
                            throw new Error(resolved.error);
                        }
                        for (const ref of resolved.references) {
                            pushUniqueRef(ref);
                        }
                    }
                }

                const { references: filteredRefs, skipped } = filterReplayReferences(reconstructedRefs, freshCapabilities);
                if (skipped.length > 0) {
                    const msg = i18n('Some saved reference images were skipped because they are disabled in the current preset.');
                    globalThis.toastr?.warning?.(msg, i18n('Image Generation'));
                    app.toast(msg);
                }

                const finalRefs = filteredRefs.filter(r => r.imagePath);
                const capError = getCharacterRefLimitError(finalRefs, freshCapabilities);
                if (capError) {
                    throw new Error(capError);
                }
                if (finalRefs.some(r => r.role === 'character')) {
                    const conflict = findCharacterImageConflict(freshCapabilities);
                    if (conflict) {
                        throw new Error(formatConflictMessage(conflict));
                    }
                }

                const imageUrl = await imageBackend.generate(image.prompt, {
                    attribution: 'none',
                    skipActivityLease: true,
                    subdir: '_studio',
                    negativePrompt: image.negativePrompt || undefined,
                    aspectRatio: image.aspectRatio || undefined,
                    references: finalRefs.length > 0 ? finalRefs : undefined,
                    loras,
                    signal: abortController.signal,
                });
                if (destroyed || abortController?.signal?.aborted) {
                    return;
                }
                const allowSource = !freshCapabilities || Boolean(freshCapabilities.supportsSourceImage);
                const allowCharacter = !freshCapabilities || Boolean(freshCapabilities.supportsCharacterReference);
                const record = {
                    id: makeIllustrationId('img'),
                    messageId: image.messageId || '',
                    prompt: image.prompt,
                    negativePrompt: image.negativePrompt || '',
                    aspectRatio: image.aspectRatio || '',
                    imageUrl,
                    sourceImageId: allowSource ? (image.sourceImageId || '') : '',
                    characterImageIds: allowCharacter ? (image.characterImageIds || []) : [],
                    characterRefs: allowCharacter ? (image.characterRefs || []) : [],
                    loras,
                    status: 'ready',
                    error: '',
                    createdAt: Date.now(),
                };
                targetSession.images.push(record);
                if (session === targetSession) {
                    selectedImageId = record.id;
                }
                await persistCurrentSession(targetSession);
                if (!destroyed && !abortController?.signal?.aborted) {
                    regenOutcome = {
                        error: false,
                        statusText: i18n('Image Studio finished regenerating image'),
                        previewText: image.prompt,
                    };
                }
            } catch (err) {
                const wasAborted = destroyed || Boolean(abortController?.signal?.aborted);
                if (!wasAborted) {
                    const errMsg = String(err?.message || err);
                    const inViewNow = isSessionInView(targetSessionId);
                    const foregroundNow = isPageForeground(el.ownerDocument || globalThis.document);
                    const canNotifyBg = hasBackgroundNotifier();
                    if (!canNotifyBg || inViewNow) {
                        app.toast(errMsg, { error: true });
                    }
                    if (canNotifyBg && (!inViewNow || !foregroundNow)) {
                        regenOutcome = {
                            error: true,
                            statusText: i18n('Image Studio request failed'),
                            previewText: errMsg,
                        };
                    }
                }
            } finally {
                busy = false;
                abortController = null;
                if (!destroyed && session === targetSession) {
                    paint();
                }
                if (!destroyed && regenOutcome && targetSessionId) {
                    app.notifyBackgroundResult?.({
                        id: `sd-studio:${targetSessionId}`,
                        kind: 'studio',
                        title: i18n('Image Studio'),
                        statusText: regenOutcome.statusText,
                        previewText: regenOutcome.previewText,
                        error: regenOutcome.error,
                        inView: isSessionInView(targetSessionId),
                        tag: `luker-workbench-studio-${targetSessionId}`,
                        onOpen: () => app.openStudioSession?.(targetSessionId),
                    });
                }
            }
        });
    }

    async function exportStudioSessions(targetSessions, titleHint = '') {
        if (busy || archiving) return;
        const ctx = getCtx();
        const store = createStudioSessionStore(ctx);
        const list = Array.isArray(targetSessions) ? targetSessions : [];
        if (list.length === 0) return;

        archiving = true;
        paint();
        try {
            if (session && (session.messages.length > 0 || session.images.length > 0)) {
                await saveCurrentSession(session);
            }
            const fullList = [];
            for (const entry of list) {
                const id = String(entry?.id || '').trim();
                const loaded = id ? await store.getSession(id) : null;
                if (loaded) {
                    fullList.push(loaded);
                } else if (entry && (entry.messages?.length || entry.images?.length)) {
                    fullList.push(entry);
                }
            }
            if (fullList.length === 0) {
                app.toast(i18n('No saved Studio sessions to export.'), { warn: true });
                return;
            }
            const baseFilename = buildArchiveFilenameStem('luker-image-studio', titleHint);
            const result = await buildChatSessionExport({
                kind: CHAT_ARCHIVE_KINDS.SD_STUDIO,
                sessions: fullList,
                baseFilename,
                context: ctx,
            });
            triggerBlobDownload(result.blob, result.filename);
            app.toast(i18nFormat('Exported ${0} studio session(s) (${1})', result.sessionCount, result.format.toUpperCase()));
            for (const warn of result.warnings) {
                app.toast(warn, { warn: true });
            }
        } catch (err) {
            app.toast(i18nFormat('Could not export studio sessions: ${0}', err?.message || err), { error: true });
        } finally {
            archiving = false;
            if (!destroyed) paint();
        }
    }

    async function handleImportStudioFile(file) {
        if (!file || busy || archiving) return;
        const ctx = getCtx();
        const store = createStudioSessionStore(ctx);
        const ill = getIllSettings();
        archiving = true;
        paint();
        let importedArchive = null;
        let savedCount = 0;
        try {
            importedArchive = await importChatSessionArchive({
                file,
                expectedKind: CHAT_ARCHIVE_KINDS.SD_STUDIO,
                context: ctx,
            });
            let firstSaved = null;
            for (const rawSess of importedArchive.sessions) {
                const presetId = rawSess.presetId && getPresetById(ill, rawSess.presetId)
                    ? rawSess.presetId
                    : String(ill?.currentPresetId || '');
                const normalized = normalizeStudioSession({
                    ...rawSess,
                    id: makeIllustrationId('studio'),
                    presetId,
                });
                if (!normalized) continue;
                const saved = await store.saveSession(normalized, normalized.updatedAt || Date.now());
                savedCount += 1;
                if (!firstSaved) firstSaved = saved;
            }
            await refreshLists();
            if (firstSaved) {
                session = JSON.parse(JSON.stringify(firstSaved));
                selectedImageId = session.images.at(-1)?.id || '';
            }
            app.toast(i18nFormat('Imported ${0} studio session(s)', savedCount));
            for (const warn of importedArchive.warnings) {
                app.toast(warn, { warn: true });
            }
        } catch (err) {
            if (importedArchive && savedCount === 0) {
                await importedArchive.rollback();
            }
            app.toast(i18nFormat('Could not import studio sessions: ${0}', err?.message || err), { error: true });
        } finally {
            archiving = false;
            if (!destroyed) paint();
        }
    }

    async function deleteStudioSessionsWithConfirm(targetIds, { isClearAll = false } = {}) {
        const ids = [...new Set((Array.isArray(targetIds) ? targetIds : []).map(id => String(id || '').trim()).filter(Boolean))];
        if (!ids.length || busy || archiving) return;
        const host = app.hostApp?.layer || app.root || el;
        const confirmed = await confirmDialog(host, {
            title: isClearAll ? i18n('Clear studio sessions') : i18n('Delete studio sessions'),
            message: isClearAll
                ? i18nFormat('Delete all ${0} saved studio session(s)? This cannot be undone.', ids.length)
                : i18nFormat('Delete ${0} selected studio session(s)? This cannot be undone.', ids.length),
            okLabel: isClearAll ? i18n('Clear all') : i18n('Delete'),
            danger: true,
        });
        if (!confirmed || busy || archiving) return;

        const ill = getIllSettings();
        const idSet = new Set(ids);
        await createStudioSessionStore(getCtx()).deleteSessions(ids);
        for (const id of idSet) {
            selectedSessionIds.delete(id);
            app.dismissBackgroundNotification?.(`sd-studio:${id}`);
        }
        await refreshLists();
        if (session?.id && idSet.has(session.id)) {
            session = sessions[0] ? JSON.parse(JSON.stringify(sessions[0])) : createStudioSession({ presetId: ill?.currentPresetId || '' });
            selectedImageId = session.images.at(-1)?.id || '';
        }
        paint();
        app.toast(i18nFormat('Deleted ${0} studio session(s)', ids.length));
    }

    function renderSessionsPane() {
        const ill = getIllSettings();
        const importBtn = iconButton('upload', i18n('Import studio sessions'), () => {
            if (!busy && !archiving) importFileInput.click();
        }, { className: 'is-sm', renderIcon: icon, disabled: busy || archiving });
        importBtn.dataset.sdRole = 'studio-import';

        const exportAllBtn = iconButton('download', i18n('Export all studio sessions'), () => {
            void exportStudioSessions(sessions);
        }, { className: 'is-sm', renderIcon: icon, disabled: busy || archiving || sessions.length === 0 });
        exportAllBtn.dataset.sdRole = 'studio-export-all';

        const clearAllBtn = iconButton('trash', i18n('Clear studio sessions'), () => {
            void deleteStudioSessionsWithConfirm(sessions.map(s => s.id), { isClearAll: true });
        }, { className: 'is-sm', renderIcon: icon, disabled: busy || archiving || sessions.length === 0 });
        clearAllBtn.dataset.sdRole = 'studio-clear-all';

        const newBtn = button(i18n('New session'), () => { void startNewSession(); }, {
            small: true,
            iconName: 'plus',
            renderIcon: icon,
            disabled: busy || archiving,
            title: i18n('New studio session'),
        });
        newBtn.dataset.sdRole = 'studio-new-session';

        const activeSelectedEntries = sessions.filter(s => selectedSessionIds.has(s.id));
        const allSelected = sessions.length > 0 && activeSelectedEntries.length === sessions.length;
        const bulkBar = activeSelectedEntries.length > 0
            ? h('div', { class: 'sdlens-studio-bulk', dataset: { sdRole: 'studio-bulk-bar' } },
                (() => {
                    const selectAllCb = h('input', {
                        type: 'checkbox',
                        class: 'sdlens-session-check',
                        title: i18n('Select all'),
                        'aria-label': i18n('Select all'),
                        disabled: busy || archiving,
                        dataset: { sdRole: 'studio-select-all' },
                        onClick: (e) => {
                            e.stopPropagation();
                            if (selectAllCb.checked) {
                                for (const s of sessions) selectedSessionIds.add(s.id);
                            } else {
                                selectedSessionIds.clear();
                            }
                            paint();
                        },
                    });
                    selectAllCb.checked = allSelected;
                    return selectAllCb;
                })(),
                h('span', { class: 'sdlens-studio-bulk-count', text: `${i18n('Selected')}: ${activeSelectedEntries.length}` }),
                button(i18n('Export'), () => { void exportStudioSessions(activeSelectedEntries); }, {
                    small: true,
                    ghost: true,
                    renderIcon: icon,
                    disabled: busy || archiving,
                }),
                button(i18n('Delete'), () => { void deleteStudioSessionsWithConfirm(activeSelectedEntries.map(s => s.id)); }, {
                    small: true,
                    danger: true,
                    renderIcon: icon,
                    disabled: busy || archiving,
                }),
                iconButton('x', i18n('Clear selection'), () => {
                    selectedSessionIds.clear();
                    paint();
                }, { className: 'is-sm', renderIcon: icon, disabled: busy || archiving }))
            : null;

        const sessionListContent = sessions.length > 0
            ? sessions.map(entry => {
                const rowCheck = h('input', {
                    type: 'checkbox',
                    class: 'sdlens-session-check',
                    title: entry.title || entry.id,
                    'aria-label': entry.title || entry.id,
                    disabled: busy || archiving,
                    dataset: { studioSessionSelect: entry.id },
                    onClick: (e) => {
                        e.stopPropagation();
                        if (rowCheck.checked) selectedSessionIds.add(entry.id);
                        else selectedSessionIds.delete(entry.id);
                        paint();
                    },
                });
                rowCheck.checked = selectedSessionIds.has(entry.id);

                const exportItemBtn = iconButton('download', i18n('Export session'), (e) => {
                    e.stopPropagation();
                    void exportStudioSessions([entry], entry.title || entry.id);
                }, { className: 'is-sm', renderIcon: icon, disabled: busy || archiving });
                exportItemBtn.dataset.studioSessionExport = 'true';

                const deleteItemBtn = iconButton('trash', i18n('Delete'), async (e) => {
                    e.stopPropagation();
                    if (busy || archiving) return;
                    await createStudioSessionStore(getCtx()).deleteSession(entry.id);
                    selectedSessionIds.delete(entry.id);
                    app.dismissBackgroundNotification?.(`sd-studio:${entry.id}`);
                    await refreshLists();
                    if (session?.id === entry.id) {
                        session = sessions[0] ? JSON.parse(JSON.stringify(sessions[0])) : createStudioSession({ presetId: ill?.currentPresetId || '' });
                        selectedImageId = session.images.at(-1)?.id || '';
                    }
                    paint();
                }, { className: 'is-sm', renderIcon: icon, disabled: busy || archiving });
                deleteItemBtn.dataset.studioSessionDelete = 'true';

                return h('div', {
                    class: `sdlens-session-item ${entry.id === session?.id ? 'is-active' : ''}`.trim(),
                    dataset: { studioSessionId: entry.id },
                    onClick: async (e) => {
                        if (busy || archiving || e.target.closest?.('[data-studio-session-select], [data-studio-session-delete], [data-studio-session-export]')) return;
                        const loaded = await createStudioSessionStore(getCtx()).getSession(entry.id);
                        if (loaded) {
                            session = loaded;
                            selectedImageId = session.images.at(-1)?.id || '';
                            paint();
                            if (isSessionInView(loaded.id)) {
                                app.dismissBackgroundNotification?.(`sd-studio:${loaded.id}`);
                            }
                        }
                    },
                },
                rowCheck,
                h('span', {
                    style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12.5px', flex: '1', minWidth: '0' },
                    text: entry.title || entry.id,
                }),
                h('div', { class: 'sdlens-session-item-acts' }, exportItemBtn, deleteItemBtn));
            })
            : [h('div', {
                class: 'sdlens-studio-list-empty',
                dataset: { sdRole: 'studio-sessions-empty' },
                text: i18n('No saved Studio sessions yet'),
            })];

        return h('aside', { class: 'sdlens-studio-sessions' },
            importFileInput,
            h('div', { class: 'sdlens-studio-sessions-head' },
                h('span', { class: 'sdlens-studio-sessions-title', text: i18n('Studio sessions') }),
                h('div', { class: 'sdlens-studio-sessions-acts' }, importBtn, exportAllBtn, clearAllBtn, newBtn)),
            bulkBar,
            h('div', { class: 'sdlens-studio-list' }, ...sessionListContent));
    }

    function renderCenterPane() {
        const ill = getIllSettings();
        const presetOpts = resolvePresetSelectOptions(ill);
        const presetSelect = selectInput(
            presetOpts,
            session?.presetId || ill?.currentPresetId || '',
            async (nextId) => {
                if (!ill || busy) return;
                try {
                    selectPreset(ill, nextId);
                    getCtx()?.saveSettingsDebounced?.();
                    if (session) session.presetId = nextId;
                    lastSyncedGlobalPresetId = String(nextId || '');
                    await Promise.all([persistCurrentSession(), refreshCapabilities()]);
                    paint();
                } catch (err) {
                    app.toast(String(err?.message || err), { error: true });
                }
            },
            {
                ariaLabel: i18n('Prompt preset'),
                disabled: busy,
                dataset: { sdRole: 'studio-preset' },
            },
        );

        const toolbarItems = [
            h('div', { class: 'sdlens-studio-preset-field' },
                h('span', { class: 'sdlens-studio-preset-label', text: i18n('Prompt preset') }),
                presetSelect),
        ];
        if (session) {
            const visualSwitch = switchControl(i18n('Visual review'), Boolean(session.visualReview), (next) => {
                session.visualReview = next;
                void persistCurrentSession();
            });
            visualSwitch.style.width = 'auto';
            toolbarItems.push(visualSwitch);
        }

        const messageNodes = (session?.messages || []).map((msg, idx) => h('div', {
            class: `sdlens-msg ${msg.role === 'user' ? 'is-user' : 'is-assistant'}`.trim(),
            dataset: { studioMessageId: msg.id },
        },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11.5px', color: 'var(--lw-muted)' } },
            h('strong', { text: msg.role === 'user' ? (getCtx()?.name1 || 'User') : i18n('Studio AI') }),
            iconButton('fork', i18n('Branch from here'), async () => {
                if (busy || !session?.id) return;
                await persistCurrentSession();
                const forked = await createStudioSessionStore(getCtx()).forkSessionAt(session.id, idx + 1);
                session = forked;
                selectedImageId = session.images.at(-1)?.id || '';
                await refreshLists();
                paint();
            }, { className: 'is-sm', renderIcon: icon, disabled: busy })),
        msg.content ? h('div', { style: { whiteSpace: 'pre-wrap' }, text: msg.content }) : null,
        msg.role === 'user' ? renderMessageAttachments(msg.attachments) : null,
        Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0
            ? h('details', null,
                h('summary', { style: { cursor: 'pointer', fontSize: '12px', color: 'var(--lw-muted)' }, text: i18nFormat('${0} tool call(s)', msg.tool_calls.length) }),
                ...msg.tool_calls.map((tc, tcIdx) => h('pre', {
                    class: 'sdlens-pre',
                    text: `${tc.function?.name || tc.name}(${tc.function?.arguments || ''})\n→ ${msg.tool_results?.[tcIdx]?.content || ''}`,
                })))
            : null));

        const messagesContent = messageNodes.length > 0
            ? messageNodes
            : [emptyState(
                'spark',
                i18n('Start a Studio conversation'),
                i18n('Describe an image below to generate it with Studio AI. Images generated in chat appear in chat messages, Show Gallery, or Run Traces instead of here.'),
                null,
                { renderIcon: icon },
            )];

        const allowSourceImage = !currentCapabilities || Boolean(currentCapabilities.supportsSourceImage);
        const attachedSource = allowSourceImage
            ? session?.attachedReferences?.find(r => r.role === 'source')
            : null;
        const attachedBanner = attachedSource
            ? h('div', { class: 'sdlens-studio-source-banner' },
                h('span', { title: attachedSource.imagePath, text: i18nFormat('Editing source image: ${0}', attachedSource.imagePath) }),
                iconButton('x', i18n('Remove'), () => {
                    session.attachedReferences = session.attachedReferences.filter(r => r !== attachedSource);
                    paint();
                }, { className: 'is-sm', renderIcon: icon }))
            : null;

        inputEl.value = draftInput;
        inputEl.disabled = busy;
        attachmentTray.setDisabled(busy);

        const sendOrStopBtn = busy
            ? (() => {
                const b = button(i18n('Stop studio run'), () => abortController?.abort('Stopped by user'), {
                    danger: true,
                    iconName: 'stop',
                    renderIcon: icon,
                });
                b.dataset.sdRole = 'studio-stop';
                return b;
            })()
            : (() => {
                const b = button(i18n('Send to studio AI'), () => { void runTurn(inputEl.value || draftInput); }, {
                    primary: true,
                    iconName: 'send',
                    renderIcon: icon,
                });
                b.dataset.sdRole = 'studio-send';
                return b;
            })();
        clear(sendSlotEl);
        put(sendSlotEl, sendOrStopBtn);

        return h('section', { class: 'sdlens-studio-main' },
            h('div', { class: 'sdlens-studio-toolbar' }, ...toolbarItems),
            h('div', { class: 'sdlens-studio-messages' }, ...messagesContent),
            attachedBanner,
            composerEl);
    }

    function renderGalleryPane() {
        const images = session?.images || [];
        const selected = images.find(img => img.id === selectedImageId) || images.at(-1) || null;

        if (images.length === 0) {
            return h('aside', { class: 'sdlens-studio-gallery' },
                sectionTitle(i18n('Studio gallery')),
                emptyState(
                    'image',
                    i18n('No images in this Studio session yet'),
                    i18n('Only images created inside this Studio session appear here. Chat illustrations stay in the chat, Show Gallery, and Run Traces.'),
                    null,
                    { renderIcon: icon },
                ));
        }

        const previewBlock = selected
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, dataset: { sdRole: 'studio-preview' } },
                selected.status === 'ready' && selected.imageUrl
                    ? h('img', {
                        src: selected.imageUrl,
                        alt: selected.prompt,
                        loading: 'lazy',
                        decoding: 'async',
                        style: { width: '100%', borderRadius: 'var(--lw-r)', border: '1px solid var(--lw-border-strong)' },
                    })
                    : h('div', { class: 'sdlens-pre', text: selected.error || i18n('Failed') }),
                h('pre', { class: 'sdlens-pre', text: selected.prompt }),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                    (() => {
                        const b = button(i18n('Copy'), async () => { await copyText(selected.prompt); }, { small: true });
                        b.dataset.studioAction = 'copy';
                        return b;
                    })(),
                    (() => {
                        const b = button(i18n('Regenerate'), () => { void regenerateGalleryImage(selected); }, { small: true, disabled: busy });
                        b.dataset.studioAction = 'regenerate';
                        return b;
                    })(),
                    selected.status === 'ready' && selected.imageUrl && (!currentCapabilities || currentCapabilities.supportsSourceImage)
                        ? (() => {
                            const b = button(i18n('Edit source'), () => {
                                session.attachedReferences = [
                                    ...session.attachedReferences.filter(r => r.role !== 'source'),
                                    { imagePath: selected.imageUrl, role: 'source' },
                                ];
                                paint();
                            }, { small: true });
                            b.dataset.studioAction = 'edit-source';
                            return b;
                        })()
                        : null))
            : null;

        return h('aside', { class: 'sdlens-studio-gallery' },
            sectionTitle(i18n('Studio gallery')),
            previewBlock,
            h('div', { class: 'sdlens-gallery-grid' },
                images.map(img => h('div', {
                    class: `sdlens-gallery-card ${img.id === (selected?.id || '') ? 'is-selected' : ''}`.trim(),
                    dataset: { studioImageId: img.id },
                    onClick: () => {
                        selectedImageId = img.id;
                        paint();
                    },
                },
                img.status === 'ready' && img.imageUrl
                    ? h('img', { src: img.imageUrl, alt: img.prompt, loading: 'lazy', decoding: 'async' })
                    : h('div', { style: { padding: '8px', fontSize: '11px', color: 'var(--lw-danger)' }, text: img.error || i18n('Failed') })))));
    }

    function paint() {
        destroyLukerSelectsIn(el);
        clear(el);
        put(el, renderSessionsPane(), renderCenterPane(), renderGalleryPane());
    }

    return {
        el,
        show(opts = {}) {
            void ensureSessionLoaded(opts);
        },
        onSnapshot() {
            return onSnapshot();
        },
        destroy() {
            destroyed = true;
            snapshotSyncSeq++;
            destroyLukerSelectsIn(el);
            attachmentTray.destroy();
            abortController?.abort('Studio closed');
        },
    };
}
