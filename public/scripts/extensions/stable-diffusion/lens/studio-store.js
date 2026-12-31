// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildPersistentToolHistoryMessages, createPersistentToolTurnMessage } from '../../../lib/iter-tool-calling.js';
import {
    buildAttachmentSummaryLabel,
    collectAttachmentPathsFromRecords,
    normalizeImageAttachments,
} from '../../../lib/multimodal-messages.js';
import {
    copyChatAttachments,
    deleteChatAttachments,
    isAiAttachmentPath,
    rewriteAttachmentsWithCopyMap,
} from '../../../lib/chat-attachments-store.js';
import { makeIllustrationId } from '../illustration/presets.js';

export const STUDIO_SESSIONS_NAMESPACE = 'sd_studio_sessions';
export const STUDIO_TITLE_LENGTH = 60; // bounds sidebar session row title to 60 chars so long prompts do not overflow rail layout

export function sessionTitleFromText(text) {
    return String(text ?? '').trim().slice(0, STUDIO_TITLE_LENGTH);
}

function normalizeCharacterRefs(raw) {
    if (!Array.isArray(raw)) {
        return [];
    }
    return raw
        .filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map(entry => {
            const profileId = String(entry.profileId ?? entry.profile_id ?? '').trim();
            if (!profileId) {
                return null;
            }
            const rawPaths = entry.imagePaths ?? entry.image_paths;
            if (Array.isArray(rawPaths)) {
                const imagePaths = rawPaths.map(p => String(p ?? '').trim()).filter(Boolean);
                return imagePaths.length > 0 ? { profileId, imagePaths } : { profileId };
            }
            return { profileId };
        })
        .filter(Boolean);
}

export function createStudioSession({
    presetId = '',
    visualReview = false,
    now = Date.now(),
    title = '',
} = {}) {
    return {
        id: makeIllustrationId('studio'),
        title: String(title || ''),
        presetId: String(presetId || ''),
        visualReview: Boolean(visualReview),
        attachedReferences: [],
        createdAt: now,
        updatedAt: now,
        messages: [],
        images: [],
    };
}

export function normalizeStudioSession(raw, now = Date.now()) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const id = String(raw.id || '').trim() || makeIllustrationId('studio');
    const messages = Array.isArray(raw.messages) ? JSON.parse(JSON.stringify(raw.messages)) : [];
    const images = (Array.isArray(raw.images) ? raw.images : []).map(img => {
        const characterRefs = normalizeCharacterRefs(img?.characterRefs);
        return {
            id: String(img?.id || makeIllustrationId('img')),
            messageId: String(img?.messageId || ''),
            prompt: String(img?.prompt || ''),
            negativePrompt: String(img?.negativePrompt || ''),
            aspectRatio: String(img?.aspectRatio || ''),
            imageUrl: String(img?.imageUrl || ''),
            sourceImageId: String(img?.sourceImageId || ''),
            characterImageIds: Array.isArray(img?.characterImageIds) ? img.characterImageIds.map(String) : [],
            ...(characterRefs.length > 0 ? { characterRefs } : {}),
            loras: Array.isArray(img?.loras) ? JSON.parse(JSON.stringify(img.loras)) : [],
            status: img?.status === 'failed' ? 'failed' : 'ready',
            error: String(img?.error || ''),
            createdAt: Number.isFinite(Number(img?.createdAt)) ? Number(img.createdAt) : now,
        };
    });

    return {
        id,
        title: String(raw.title || ''),
        presetId: String(raw.presetId || ''),
        visualReview: Boolean(raw.visualReview),
        attachedReferences: Array.isArray(raw.attachedReferences) ? JSON.parse(JSON.stringify(raw.attachedReferences)) : [],
        createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
        messages,
        images,
    };
}

export function appendStudioUserMessage(session, text, nowOrOpts = Date.now()) {
    const opts = (nowOrOpts && typeof nowOrOpts === 'object') ? nowOrOpts : { now: nowOrOpts };
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const content = String(text ?? '').trim();
    const attachments = normalizeImageAttachments(opts.attachments);
    const message = {
        id: makeIllustrationId('msg'),
        role: 'user',
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
        at: now,
        tool_calls: [],
        tool_results: [],
    };
    session.messages.push(message);
    if (!session.title) {
        session.title = sessionTitleFromText(buildAttachmentSummaryLabel(content, attachments, '[Image]'));
    }
    session.updatedAt = now;
    return message;
}

function normalizeToolCalls(toolCalls, toolResults) {
    return (Array.isArray(toolCalls) ? toolCalls : []).map((call, index) => {
        const args = call?.arguments ?? call?.function?.arguments ?? {};
        const signature = typeof call?.signature === 'string' && call.signature.length > 0
            ? call.signature
            : (typeof call?.raw?.signature === 'string' && call.raw.signature.length > 0
                ? call.raw.signature
                : (typeof call?.raw?.thoughtSignature === 'string' && call.raw.thoughtSignature.length > 0 ? call.raw.thoughtSignature : null));
        const extraContent = call?.extra_content && typeof call.extra_content === 'object'
            ? structuredClone(call.extra_content)
            : (call?.raw?.extra_content && typeof call.raw.extra_content === 'object' ? structuredClone(call.raw.extra_content) : null);
        return {
            id: String(call?.id || call?.tool_call_id || toolResults?.[index]?.tool_call_id || ''),
            type: 'function',
            function: {
                name: String(call?.name || call?.function?.name || ''),
                arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
            },
            ...(signature ? { signature } : {}),
            ...(extraContent ? { extra_content: extraContent } : {}),
        };
    }).filter(call => call.function.name);
}

export function appendStudioAssistantTurn(session, {
    text = '',
    toolCalls = [],
    toolResults = [],
    images = [],
    reasoning = '',
    signature = null,
    reasoningBlocks = null,
    reasoningDetails = null,
    nativeParts = null,
    nativeContentBlocks = null,
    responsesOutputItems = null,
    now = Date.now(),
} = {}) {
    const normalizedResults = (Array.isArray(toolResults) ? toolResults : []).map(result => ({
        tool_call_id: String(result?.tool_call_id || ''),
        content: String(result?.content ?? ''),
    }));
    const message = createPersistentToolTurnMessage({
        messageId: makeIllustrationId('msg'),
        assistantText: text,
        toolCalls: normalizeToolCalls(toolCalls, normalizedResults),
        toolResults: normalizedResults,
        reasoning,
        signature,
        reasoningBlocks,
        reasoningDetails,
        nativeParts,
        nativeContentBlocks,
        responsesOutputItems,
        at: now,
    });
    session.messages.push(message);
    for (const image of Array.isArray(images) ? images : []) {
        const characterRefs = normalizeCharacterRefs(image?.characterRefs);
        session.images.push({
            id: String(image?.id || makeIllustrationId('img')),
            messageId: message.id,
            prompt: String(image?.prompt || ''),
            negativePrompt: String(image?.negativePrompt || ''),
            aspectRatio: String(image?.aspectRatio || ''),
            imageUrl: String(image?.imageUrl || ''),
            sourceImageId: String(image?.sourceImageId || ''),
            characterImageIds: Array.isArray(image?.characterImageIds) ? image.characterImageIds.map(String) : [],
            ...(characterRefs.length > 0 ? { characterRefs } : {}),
            loras: Array.isArray(image?.loras) ? JSON.parse(JSON.stringify(image.loras)) : [],
            status: image?.status === 'failed' ? 'failed' : 'ready',
            error: String(image?.error || ''),
            createdAt: Number(image?.createdAt ?? now),
        });
    }
    session.updatedAt = now;
    return message;
}

export function buildStudioHistoryMessages(session) {
    const history = [];
    for (const message of Array.isArray(session?.messages) ? session.messages : []) {
        const role = String(message?.role || '').trim().toLowerCase();
        if (role === 'user') {
            const attachments = normalizeImageAttachments(message.attachments);
            history.push({
                role: 'user',
                content: String(message.content ?? ''),
                ...(attachments.length > 0 ? { attachments } : {}),
            });
            continue;
        }
        if (role === 'system') {
            history.push({ role: 'system', content: String(message.content ?? '') });
            continue;
        }
        if (role !== 'assistant') {
            continue;
        }
        const toolHistory = buildPersistentToolHistoryMessages([message]);
        if (toolHistory.length === 0) {
            history.push({
                role: 'assistant',
                content: String(message.content ?? ''),
                ...(typeof message.reasoning === 'string' && message.reasoning.length > 0 ? { reasoning: message.reasoning } : {}),
                ...(typeof message.signature === 'string' && message.signature.length > 0 ? { signature: message.signature } : {}),
                ...(Array.isArray(message.reasoning_blocks) && message.reasoning_blocks.length > 0 ? { reasoning_blocks: message.reasoning_blocks } : {}),
                ...(Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0 ? { reasoning_details: message.reasoning_details } : {}),
                ...(Array.isArray(message.native_parts) && message.native_parts.length > 0 ? { native_parts: message.native_parts } : {}),
                ...(Array.isArray(message.native_content_blocks) && message.native_content_blocks.length > 0 ? { native_content_blocks: message.native_content_blocks } : {}),
                ...(Array.isArray(message.responses_output_items) && message.responses_output_items.length > 0 ? { responses_output_items: message.responses_output_items } : {}),
            });
            continue;
        }
        history.push(...toolHistory);
    }
    return history;
}

async function readSessionsMap(context) {
    if (typeof context?.getGlobalState !== 'function') {
        throw new Error('GlobalState API (context.getGlobalState) is unavailable.');
    }
    const res = await context.getGlobalState(STUDIO_SESSIONS_NAMESPACE);
    if (!res?.ok) {
        throw new Error(`Failed to read studio sessions (${STUDIO_SESSIONS_NAMESPACE}): ${res?.hint || res?.reason || 'unknown error'}`);
    }
    const rawMap = res.state?.sessions;
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
        return {};
    }
    const normalized = {};
    for (const [key, entry] of Object.entries(rawMap)) {
        const clean = normalizeStudioSession({ ...entry, id: entry?.id || key });
        if (clean) {
            normalized[clean.id] = clean;
        }
    }
    return normalized;
}

export function createStudioSessionStore(context) {
    return {
        async migrateLegacySettingsSessionsOnce(illustrationSettings, saveSettings) {
            if (!illustrationSettings || typeof illustrationSettings !== 'object') {
                return false;
            }
            if (!Object.hasOwn(illustrationSettings, 'studioSessions')) {
                return false;
            }
            const rawLegacy = illustrationSettings.studioSessions;
            const entries = (rawLegacy && typeof rawLegacy === 'object' && !Array.isArray(rawLegacy))
                ? Object.entries(rawLegacy)
                : [];

            if (entries.length > 0) {
                const res = await context.updateGlobalState(STUDIO_SESSIONS_NAMESPACE, (current) => {
                    const existing = (current?.sessions && typeof current.sessions === 'object' && !Array.isArray(current.sessions))
                        ? { ...current.sessions }
                        : {};
                    for (const [id, rawSession] of entries) {
                        const clean = normalizeStudioSession({ ...rawSession, id: rawSession?.id || id });
                        if (clean && !existing[clean.id]) {
                            existing[clean.id] = clean;
                        }
                    }
                    return {
                        ...current,
                        version: 1,
                        sessions: existing,
                    };
                }, { asyncDiff: false });

                if (!res?.ok) {
                    throw new Error(`Failed to migrate legacy studioSessions to GlobalState: ${res?.hint || res?.reason || 'unknown error'}`);
                }
            }

            delete illustrationSettings.studioSessions;
            await saveSettings?.();
            return entries.length > 0;
        },

        async listSessions() {
            const map = await readSessionsMap(context);
            return Object.values(map).sort((a, b) => (b.updatedAt - a.updatedAt) || String(a.id).localeCompare(String(b.id)));
        },

        async getSession(id) {
            const target = String(id || '').trim();
            if (!target) {
                return null;
            }
            const map = await readSessionsMap(context);
            return map[target] || null;
        },

        async saveSession(session, now = Date.now()) {
            const clean = normalizeStudioSession({ ...session, updatedAt: session?.updatedAt ?? now }, now);
            if (!clean) {
                throw new Error('Invalid studio session payload.');
            }
            const res = await context.updateGlobalState(STUDIO_SESSIONS_NAMESPACE, (current) => {
                const existing = (current?.sessions && typeof current.sessions === 'object' && !Array.isArray(current.sessions))
                    ? { ...current.sessions }
                    : {};
                existing[clean.id] = clean;
                return {
                    ...current,
                    version: 1,
                    sessions: existing,
                };
            }, { asyncDiff: false });

            if (!res?.ok) {
                throw new Error(`Failed to save studio session: ${res?.hint || res?.reason || 'unknown error'}`);
            }
            return clean;
        },

        async forkSessionAt(id, messageCount, now = Date.now()) {
            const source = await this.getSession(id);
            if (!source) {
                throw new Error(`Studio session "${id}" not found.`);
            }
            const count = Math.max(0, Math.min(source.messages.length, Math.floor(Number(messageCount) || 0)));
            const rawKeptMessages = source.messages.slice(0, count).map(m => JSON.parse(JSON.stringify(m)));
            const keptMessageIds = new Set(rawKeptMessages.map(m => m.id));
            const rawKeptImages = source.images
                .filter(img => !img.messageId || keptMessageIds.has(img.messageId))
                .map(img => JSON.parse(JSON.stringify(img)));

            const sourcePaths = collectAttachmentPathsFromRecords(rawKeptMessages, { filter: isAiAttachmentPath });
            let copyMap = new Map();
            if (sourcePaths.length > 0 && typeof globalThis.fetch === 'function') {
                copyMap = await copyChatAttachments(context, sourcePaths);
            }

            const keptMessages = rawKeptMessages.map(m => {
                if (m.role !== 'user' || !Array.isArray(m.attachments) || !m.attachments.length) return m;
                return { ...m, attachments: rewriteAttachmentsWithCopyMap(m.attachments, copyMap) };
            });
            const keptImages = rawKeptImages.map(img => {
                if (copyMap.size === 0) return img;
                const next = { ...img };
                if (next.sourceImageId && copyMap.has(next.sourceImageId)) {
                    next.sourceImageId = copyMap.get(next.sourceImageId);
                }
                if (Array.isArray(next.characterImageIds) && next.characterImageIds.length > 0) {
                    next.characterImageIds = next.characterImageIds.map(tok => copyMap.get(tok) || tok);
                }
                return next;
            });

            const forked = normalizeStudioSession({
                ...source,
                id: makeIllustrationId('studio'),
                title: source.title ? `${source.title} (fork)` : '',
                createdAt: now,
                updatedAt: now,
                messages: keptMessages,
                images: keptImages,
            }, now);

            try {
                return await this.saveSession(forked, now);
            } catch (err) {
                if (copyMap.size > 0 && typeof globalThis.fetch === 'function') {
                    try {
                        const cleanup = await deleteChatAttachments(context, [...copyMap.values()]);
                        if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                            console.error('[sd/studio-store] Failed to roll back copied attachments:', cleanup.failed);
                        }
                    } catch (cleanupErr) {
                        console.error('[sd/studio-store] Failed to roll back copied attachments:', cleanupErr);
                    }
                }
                throw err;
            }
        },

        async deleteSession(id) {
            const target = String(id || '').trim();
            if (!target) {
                return false;
            }
            const removed = await this.deleteSessions([target]);
            return removed.length > 0;
        },

        async deleteSessions(ids) {
            const targets = [...new Set((Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean))];
            if (targets.length === 0) {
                return [];
            }
            let removedIds = [];
            let attachmentPaths = [];
            const res = await context.updateGlobalState(STUDIO_SESSIONS_NAMESPACE, (current) => {
                const existing = (current?.sessions && typeof current.sessions === 'object' && !Array.isArray(current.sessions))
                    ? { ...current.sessions }
                    : {};
                const attemptRemoved = [];
                const attemptPaths = new Set();
                for (const id of targets) {
                    if (!Object.hasOwn(existing, id)) continue;
                    for (const p of collectAttachmentPathsFromRecords(existing[id]?.messages, { filter: isAiAttachmentPath })) {
                        attemptPaths.add(p);
                    }
                    delete existing[id];
                    attemptRemoved.push(id);
                }
                removedIds = attemptRemoved;
                attachmentPaths = [...attemptPaths];
                if (attemptRemoved.length === 0) {
                    return null;
                }
                return {
                    ...current,
                    version: 1,
                    sessions: existing,
                };
            }, { asyncDiff: false });

            if (!res?.ok) {
                throw new Error(`Failed to delete studio sessions: ${res?.hint || res?.reason || 'unknown error'}`);
            }
            if (removedIds.length > 0 && attachmentPaths.length > 0 && typeof globalThis.fetch === 'function') {
                try {
                    const cleanup = await deleteChatAttachments(context, attachmentPaths);
                    if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                        console.error('[sd/studio-store] Failed to clean up session attachments:', cleanup.failed);
                    }
                } catch (err) {
                    console.error('[sd/studio-store] Failed to clean up session attachments:', err);
                }
            }
            return removedIds;
        },
    };
}
