/**
 * CardApp Studio - AI-powered vibe coding editor for CardApp development.
 *
 * Layout: Left panel (AI chat) | Center (real chat/CardApp) | Right panel (code editor)
 */

const __ctx = Luker.getContext();
const getRequestHeaders = __ctx.getRequestHeaders;
const saveSettingsDebounced = __ctx.saveSettingsDebounced;
const DOMPurify = __ctx.lib.DOMPurify;
const DiffMatchPatch = __ctx.lib.DiffMatchPatch;
const showdown = __ctx.lib.showdown;
const getContext = Luker.getContext;
const getExtensionApi = __ctx.getExtensionApi;
const getCharacterState = __ctx.getCharacterState;
const updateCharacterState = __ctx.updateCharacterState;
import { sendAIMessage, applyPatch, TOOL_NAMES } from './ai-chat.js';
import { createCardAppPatchFileOp } from './cardapp-patch-op.js';
import { createCardAppRenameFileOp } from './cardapp-rename-op.js';
import { fetchFileList, fetchFileContent, saveFileContent } from './file-api.js';
import { parseCardAppFilePath } from './file-path.js';
import { escapeHtml } from '../../../lib/html-escape.js';
import { createCodeEditor } from '../../../lib/code-editor.js';
import { isAbortError } from '../../../lib/abort-utils.js';
import { isAnyNativePopupOpen } from '../../../lib/popup-dialog.js';
import { confirmDialog } from '../../../lens-shared/ui.js';
import { i18n as t, i18nFormat as tFormat } from '../i18n.js';
import { ensureCardAppSettings } from '../defaults.js';
import { resolveTaskAiForRole } from '../../../lens-shared/model/task-ai-assignment.js';
import {
    createImageAttachmentTray,
    renderMessageAttachments,
} from '../../../lens-shared/image-attachments.js';
import {
    buildAttachmentSummaryLabel,
    collectAttachmentPathsFromRecords,
} from '../../../lib/multimodal-messages.js';
import {
    deleteChatAttachments,
    isAiAttachmentPath,
    uploadChatAttachments,
} from '../../../lib/chat-attachments-store.js';
import {
    CHAT_ARCHIVE_KINDS,
    buildArchiveFilenameStem,
    buildChatSessionExport,
    importChatSessionArchive,
    triggerBlobDownload,
} from '../../../lens-shared/chat-session-archive.js';

// Markdown converter for AI messages
const mdConverter = new showdown.Converter({
    tables: true,
    strikethrough: true,
    ghCodeBlocks: true,
    tasklists: true,
    simpleLineBreaks: true,
    openLinksInNewWindow: true,
});

const MODULE_NAME = 'card-app/studio';

function registerCardAppStudioOps() {
    const reg = getContext()?.edits?.registerOp;
    if (typeof reg === 'function') {
        reg('cardapp_patch_file', createCardAppPatchFileOp({ applyPatch }));
        reg('cardapp_rename_file', createCardAppRenameFileOp());
    }
}
registerCardAppStudioOps();

/** Reload CardApp via the core extension API. */
async function reloadCardApp() {
    const api = getExtensionApi('card-app');
    if (api?.reloadCardApp) await api.reloadCardApp();
}

/** Idempotently allow this character's CardApp in memory when authored locally. */
function allowCardApp(charId) {
    const api = getExtensionApi('card-app');
    if (typeof api?.allowCardApp !== 'function') return;
    try {
        api.allowCardApp(charId);
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to update CardApp allowance for ${charId}:`, err);
    }
}

/**
 * Map a state-error envelope reason to a localized toastr message describing
 * why a CardApp Studio session-write failed. Covers all 9 closed-enum reasons
 * from `state-errors.js` (VALIDATION_ARGS, VALIDATION_TARGET, VALIDATION_COMMIT,
 * INSTANCE_DESTROYED, CONFLICT, HTTP_ERROR, TRANSPORT_ERROR, REPLAY_BROKEN,
 * LOG_WRITE_FAILED). Unknown reason falls back to a generic message.
 *
 * Used only by `saveAllSessions` non-silent paths (user-initiated saves like
 * New session / Delete session / Clear chat). Autosave keeps the toast quiet
 * via `{silent: true}` because it fires on every AI turn — the warning still
 * goes to console for dev visibility.
 *
 * @param {string} reason — envelope reason
 * @param {string} [_hint] — envelope hint (reserved for future log enrichment)
 * @returns {string} Localized toast message
 */
function formatSaveSessionsError(reason, _hint) {
    switch (reason) {
        case 'VALIDATION_ARGS':
            return t('Failed to save CardApp Studio session (invalid request).');
        case 'VALIDATION_TARGET':
            return t('Failed to save CardApp Studio session (no active character).');
        case 'VALIDATION_COMMIT':
            return t('Failed to save CardApp Studio session (invalid commit).');
        case 'INSTANCE_DESTROYED':
            return t('CardApp Studio storage destroyed, reload the page.');
        case 'CONFLICT':
            return t('Failed to save CardApp Studio session (storage conflict, try again).');
        case 'HTTP_ERROR':
            return t('Failed to save CardApp Studio session (server error).');
        case 'TRANSPORT_ERROR':
            return t('Failed to save CardApp Studio session (network error).');
        case 'REPLAY_BROKEN':
            return t('Failed to save CardApp Studio session (storage corrupted, reload chat).');
        case 'LOG_WRITE_FAILED':
            return t('Failed to save CardApp Studio session (disk write failed).');
        default:
            return t('Failed to save CardApp Studio session.');
    }
}
const STUDIO_PANEL_LEFT_ID = 'card-app-studio-left';
const STUDIO_PANEL_RIGHT_ID = 'card-app-studio-right';
const STUDIO_MOBILE_TABS_ID = 'card-app-studio-mobile-tabs';

function isAutoApplyEnabled() {
    return Boolean(ensureCardAppSettings(getContext())?.autoApprove);
}

function setAutoApplyEnabled(enabled) {
    const ctx = getContext();
    const settings = ensureCardAppSettings(ctx);
    settings.autoApprove = Boolean(enabled);
    (ctx?.saveSettingsDebounced || saveSettingsDebounced)?.();
}

let isStudioOpen = false;
let currentCharId = null;
let currentCharacter = null;
let currentAvatar = null;
let currentFile = null;
let fileList = [];

// CodeMirror 6 state
let cmEditor = null;
let cmMountAbort = null;

// AI chat state
let conversationMessages = [];
let isSending = false;
let activeAbortController = null;
let currentSessionId = null;
let attachmentTray = null;
const selectedStudioSessionIds = new Set();

// Mobile tab state — purely UI; CSS @media handles whether the tab bar is shown.
let mobileActiveTab = 'left';

let boundChatChangedSource = null;
let boundChatChangedEvent = null;
let chatSwitchGeneration = 0;

import {
    STUDIO_SESSION_NAMESPACE as SESSION_NAMESPACE,
    STUDIO_SESSION_VERSION as SESSION_VERSION,
    sessionBodyNamespace,
} from '../studio-session-ns.js';

// ==================== Session Persistence (Character State V2) ====================

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInlineSession(session) {
    return isPlainObject(session) && 'messages' in session;
}

function toSessionSummary(session) {
    const updatedAt = Number(session?.updatedAt) || 0;
    const createdAt = Number(session?.createdAt) || updatedAt;
    return {
        id: String(session?.id || ''),
        summary: String(session?.summary || t('New session')),
        createdAt,
        updatedAt,
    };
}

function resolveCharacterStateApi() {
    const ctx = getContext() || __ctx;
    return {
        read: (avatar, ns) => (ctx?.getCharacterState || getCharacterState)(avatar, ns),
        update: (avatar, ns, updater) => (ctx?.updateCharacterState || updateCharacterState)(avatar, ns, updater),
        del: (avatar, ns) => (
            typeof ctx?.deleteCharacterState === 'function'
                ? ctx.deleteCharacterState(avatar, ns)
                : (ctx?.updateCharacterState || updateCharacterState)(avatar, ns, () => null)
        ),
    };
}

function makeSaveError(result) {
    const err = new Error(formatSaveSessionsError(result?.reason, result?.hint));
    err.reason = result?.reason;
    err.hint = result?.hint;
    return err;
}

function resolveStudioCharacter(context, charId, pinnedAvatar = '') {
    const chars = Array.isArray(context?.characters) ? context.characters : [];
    const normalizedAvatar = String(pinnedAvatar || '').trim();
    if (normalizedAvatar) {
        return chars.find(card => String(card?.avatar || '').trim() === normalizedAvatar) || null;
    }
    const normalizedCharId = String(charId || '').trim();
    if (normalizedCharId && typeof context?.getCharaFilename === 'function') {
        const matched = chars.find(card => card?.avatar && context.getCharaFilename(null, { manualAvatarKey: card.avatar }) === normalizedCharId);
        if (matched) return matched;
    }
    if (normalizedCharId) {
        const byBare = chars.find(card => String(card?.avatar || '').replace(/\.png$/i, '') === normalizedCharId);
        if (byBare) return byBare;
    }
    return chars[context?.characterId] || null;
}

function syncCurrentCharacter(context = getContext()) {
    const chars = Array.isArray(context?.characters) ? context.characters : [];
    if (currentCharacter) {
        const idx = chars.indexOf(currentCharacter);
        if (idx >= 0) {
            currentCharacter = chars[idx];
            if (!currentAvatar) currentAvatar = String(currentCharacter?.avatar || '').trim();
            return currentCharacter;
        }
    }
    const avatar = String(currentAvatar || currentCharacter?.avatar || '').trim();
    if (avatar) {
        const refreshed = resolveStudioCharacter(context, currentCharId, avatar);
        if (refreshed) {
            currentCharacter = refreshed;
            currentAvatar = String(refreshed.avatar || '').trim();
            return currentCharacter;
        }
        return currentCharacter;
    }
    const resolved = resolveStudioCharacter(context, currentCharId);
    if (resolved) {
        currentCharacter = resolved;
        currentAvatar = String(resolved.avatar || '').trim();
    }
    return currentCharacter;
}

/**
 * Get the current character's avatar string for character state storage.
 * @returns {string} The avatar URL (e.g. 'xxx.png')
 */
function getCurrentAvatar() {
    if (currentAvatar) return currentAvatar;
    const character = syncCurrentCharacter(getContext());
    return String(character?.avatar || '').trim();
}

function collectMessageAttachmentPaths(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    return collectAttachmentPathsFromRecords(messages, { filter: isAiAttachmentPath });
}

async function cleanupRemovedAttachments(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return;
    if (typeof globalThis.fetch !== 'function') return;
    try {
        const cleanup = await deleteChatAttachments(getContext(), paths);
        if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
            console.error(`[${MODULE_NAME}] Partial failure cleaning up session attachments:`, cleanup.failed);
        }
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to clean up session attachments:`, err);
    }
}

function parseSessionIndexData(data) {
    if (!data || (isPlainObject(data) && Object.keys(data).length === 0)) return [];
    if ((data.version === 1 || data.version === SESSION_VERSION) && Array.isArray(data.sessions)) {
        return data.sessions;
    }
    throw new Error('CardApp Studio session storage has an unrecognized format');
}

/**
 * Splits legacy v1 inline sessions into per-session body namespaces before
 * shrinking the index to v2 metadata summaries.
 */
async function migrateInlineSessions(avatar, rawState) {
    const api = resolveCharacterStateApi();
    const list = parseSessionIndexData(rawState);
    const inline = list.filter(s => s?.id && isInlineSession(s));

    for (const session of inline) {
        const bodyNs = sessionBodyNamespace(session.id);
        const now = Number(session.updatedAt) || Date.now();
        const full = {
            id: String(session.id),
            summary: String(session.summary || t('New session')),
            createdAt: Number(session.createdAt) || now,
            updatedAt: now,
            messages: Array.isArray(session.messages) ? session.messages : [],
        };
        const bodyRes = await api.update(avatar, bodyNs, (existing) => {
            if (isPlainObject(existing) && existing.id === session.id && Array.isArray(existing.messages)) {
                return null;
            }
            return full;
        });
        if (!bodyRes?.ok) {
            throw makeSaveError(bodyRes);
        }
    }

    const idxRes = await api.update(avatar, SESSION_NAMESPACE, (current) => {
        if (!current) {
            return {
                version: SESSION_VERSION,
                sessions: list.map(toSessionSummary),
            };
        }
        const currentList = parseSessionIndexData(current);
        if (!currentList.some(isInlineSession) && current.version === SESSION_VERSION) {
            return null;
        }
        return {
            version: SESSION_VERSION,
            sessions: currentList.map(toSessionSummary),
        };
    });
    if (!idxRes?.ok) {
        throw makeSaveError(idxRes);
    }
    return idxRes.state?.sessions ?? list.map(toSessionSummary);
}

/**
 * Load lightweight session metadata summaries from the V2 index, lazily
 * migrating V1 inline arrays when encountered.
 * @param {string} [targetAvatar]
 * @returns {Promise<Array<{id: string, summary: string, createdAt: number, updatedAt: number}>>}
 */
async function loadAllSessions(targetAvatar = getCurrentAvatar()) {
    const avatar = String(targetAvatar || '').trim();
    if (!avatar) return [];
    const api = resolveCharacterStateApi();
    const result = await api.read(avatar, SESSION_NAMESPACE);
    if (!result?.ok) {
        const detail = [result?.reason, result?.hint].filter(Boolean).join(' ').trim();
        throw new Error(detail || 'Failed to read CardApp Studio sessions');
    }
    const data = result.state;
    if (!data) return [];

    const sessions = parseSessionIndexData(data);
    if (data.version === 1 || sessions.some(isInlineSession)) {
        try {
            const migrated = await migrateInlineSessions(avatar, data);
            return migrated.map(toSessionSummary);
        } catch (err) {
            console.warn(`[${MODULE_NAME}] Lazy V1->V2 session migration deferred:`, err);
            return sessions.map(toSessionSummary);
        }
    }
    return sessions.map(toSessionSummary);
}

/**
 * Load a single session's message body on demand by ID.
 * @param {string} sessionId
 * @param {string} [targetAvatar]
 * @returns {Promise<Array>} Messages array
 */
async function loadSession(sessionId, targetAvatar = getCurrentAvatar()) {
    const avatar = String(targetAvatar || '').trim();
    if (!avatar || !sessionId) return [];
    const api = resolveCharacterStateApi();
    const bodyNs = sessionBodyNamespace(sessionId);
    const bodyRes = await api.read(avatar, bodyNs);
    if (!bodyRes?.ok) {
        const detail = [bodyRes?.reason, bodyRes?.hint].filter(Boolean).join(' ').trim();
        throw new Error(detail || 'Failed to read CardApp Studio session');
    }
    if (isPlainObject(bodyRes.state) && bodyRes.state.id === sessionId && Array.isArray(bodyRes.state.messages)) {
        return bodyRes.state.messages;
    }

    // Fallback for unmigrated V1 inline session entries.
    const idxRes = await api.read(avatar, SESSION_NAMESPACE);
    if (!idxRes?.ok) {
        const detail = [idxRes?.reason, idxRes?.hint].filter(Boolean).join(' ').trim();
        throw new Error(detail || 'Failed to read CardApp Studio sessions');
    }
    if (!idxRes.state) return [];
    const list = parseSessionIndexData(idxRes.state);
    const found = list.find(s => s?.id === sessionId);
    if (found && isInlineSession(found)) {
        try {
            await migrateInlineSessions(avatar, idxRes.state);
        } catch (err) {
            console.warn(`[${MODULE_NAME}] Lazy V1->V2 session migration deferred:`, err);
        }
        return Array.isArray(found.messages) ? found.messages : [];
    }
    return [];
}

/**
 * Save only the active session body and update its lightweight V2 index entry.
 * @param {string} sessionId
 * @param {Array} messages
 * @param {string} [summary]
 * @param {string} [targetAvatar]
 */
async function saveCurrentSession(sessionId, messages, summary = null, targetAvatar = getCurrentAvatar()) {
    const avatar = String(targetAvatar || '').trim();
    if (!avatar) {
        const err = new Error(formatSaveSessionsError('VALIDATION_TARGET'));
        err.reason = 'VALIDATION_TARGET';
        throw err;
    }
    const api = resolveCharacterStateApi();

    // Ensure any legacy V1 inline sessions are split to body namespaces before rewriting the index.
    const idxRead = await api.read(avatar, SESSION_NAMESPACE);
    if (!idxRead?.ok) {
        throw makeSaveError(idxRead);
    }
    if (idxRead.state) {
        const rawList = parseSessionIndexData(idxRead.state);
        if (idxRead.state.version === 1 || rawList.some(isInlineSession)) {
            await migrateInlineSessions(avatar, idxRead.state);
        }
    }

    const safeMessages = Array.isArray(messages) ? messages : [];
    const bodyNs = sessionBodyNamespace(sessionId);
    const now = Date.now();
    let previousPaths = [];
    let nextBodyRecord = null;

    const bodyRes = await api.update(avatar, bodyNs, (existing) => {
        const hasExisting = isPlainObject(existing) && existing.id === sessionId;
        previousPaths = hasExisting ? collectMessageAttachmentPaths(existing.messages) : [];
        const createdAt = hasExisting && Number(existing.createdAt) ? Number(existing.createdAt) : now;
        const resolvedSummary = summary || (hasExisting && existing.summary ? String(existing.summary) : t('New session'));
        nextBodyRecord = {
            id: sessionId,
            summary: resolvedSummary,
            createdAt,
            updatedAt: now,
            messages: safeMessages,
        };
        return nextBodyRecord;
    });
    if (!bodyRes?.ok) {
        console.error(`[${MODULE_NAME}] saveCurrentSession body failed: ${bodyRes?.reason} ${bodyRes?.hint || ''}`);
        throw makeSaveError(bodyRes);
    }

    const entrySummary = toSessionSummary(nextBodyRecord);
    const idxRes = await api.update(avatar, SESSION_NAMESPACE, (current) => {
        const list = current ? parseSessionIndexData(current).map(toSessionSummary) : [];
        const existingIndex = list.findIndex(s => s.id === sessionId);
        if (existingIndex >= 0) {
            const merged = {
                ...entrySummary,
                summary: summary || list[existingIndex].summary || entrySummary.summary,
                createdAt: list[existingIndex].createdAt || entrySummary.createdAt,
            };
            list[existingIndex] = merged;
        } else {
            list.push(entrySummary);
        }
        return {
            version: SESSION_VERSION,
            sessions: list,
        };
    });
    if (!idxRes?.ok) {
        console.error(`[${MODULE_NAME}] saveCurrentSession index failed: ${idxRes?.reason} ${idxRes?.hint || ''}`);
        throw makeSaveError(idxRes);
    }

    if (previousPaths.length > 0) {
        const afterSet = new Set(collectMessageAttachmentPaths(safeMessages));
        const dropped = previousPaths.filter(p => !afterSet.has(p));
        await cleanupRemovedAttachments(dropped);
    }
}

/**
 * Delete one or more sessions' V2 index entries and per-session body namespaces.
 * @param {string[]} sessionIds
 * @param {string[]} [extraDroppedPaths]
 * @param {string} [targetAvatar]
 */
async function deleteSessions(sessionIds, extraDroppedPaths = [], targetAvatar = getCurrentAvatar()) {
    const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map(id => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return;
    const avatar = String(targetAvatar || '').trim();
    if (!avatar) {
        const err = new Error(formatSaveSessionsError('VALIDATION_TARGET'));
        err.reason = 'VALIDATION_TARGET';
        throw err;
    }
    const api = resolveCharacterStateApi();

    const idxRead = await api.read(avatar, SESSION_NAMESPACE);
    if (!idxRead?.ok) {
        throw makeSaveError(idxRead);
    }
    if (idxRead.state) {
        const rawList = parseSessionIndexData(idxRead.state);
        if (idxRead.state.version === 1 || rawList.some(isInlineSession)) {
            await migrateInlineSessions(avatar, idxRead.state);
        }
    }

    const idSet = new Set(ids);
    const bodyNamespaces = ids.map(id => ({ id, bodyNs: sessionBodyNamespace(id) }));
    const bodyPaths = [];
    for (const { bodyNs } of bodyNamespaces) {
        const bodyRead = await api.read(avatar, bodyNs);
        if (bodyRead?.ok && isPlainObject(bodyRead.state) && Array.isArray(bodyRead.state.messages)) {
            bodyPaths.push(...collectMessageAttachmentPaths(bodyRead.state.messages));
        }
    }

    const idxRes = await api.update(avatar, SESSION_NAMESPACE, (current) => {
        const list = current ? parseSessionIndexData(current).map(toSessionSummary) : [];
        const filtered = list.filter(s => !idSet.has(s.id));
        return {
            version: SESSION_VERSION,
            sessions: filtered,
        };
    });
    if (!idxRes?.ok) {
        console.error(`[${MODULE_NAME}] deleteSessions index failed: ${idxRes?.reason} ${idxRes?.hint || ''}`);
        throw makeSaveError(idxRes);
    }

    for (const { bodyNs } of bodyNamespaces) {
        const delRes = await api.del(avatar, bodyNs);
        if (!delRes?.ok) {
            console.error(`[${MODULE_NAME}] deleteSessions body failed: ${delRes?.reason} ${delRes?.hint || ''}`);
            throw makeSaveError(delRes);
        }
    }

    const extra = Array.isArray(extraDroppedPaths)
        ? extraDroppedPaths.filter(isAiAttachmentPath)
        : [];
    const allDropped = [...new Set([...bodyPaths, ...extra])];
    await cleanupRemovedAttachments(allDropped);
}

/**
 * Delete a single session's V2 index entry and per-session body namespace.
 * @param {string} sessionId
 * @param {string[]} [extraDroppedPaths]
 * @param {string} [targetAvatar]
 */
async function deleteSession(sessionId, extraDroppedPaths = [], targetAvatar = getCurrentAvatar()) {
    await deleteSessions([sessionId], extraDroppedPaths, targetAvatar);
}

/**
 * Generate a session summary from the first user message.
 * @param {Array} messages
 * @returns {string}
 */
function generateSessionSummary(messages) {
    const firstUserMsg = messages.find(m => m.role === 'user');
    if (!firstUserMsg) return t('New session');
    const text = buildAttachmentSummaryLabel(firstUserMsg.content, firstUserMsg.attachments, t('[Image]'));
    if (!text) return t('New session');
    return text.length > 50 ? text.substring(0, 47) + '...' : text;
}

/**
 * Generate a unique session ID.
 * @returns {string}
 */
function generateSessionId() {
    return `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

// ==================== Skeleton Init ====================

async function ensureSkeletonFiles(charId) {
    const files = await fetchFileList(charId);
    if (files.length === 0) {
        await saveFileContent(charId, 'index.js', '/**\n * CardApp entry point.\n * @param {object} ctx - The CardApp context object\n */\nexport function init(ctx) {\n ctx.container.innerHTML = \'<div style="padding:20px;">Hello from CardApp!</div>\';\n}\n');
        await saveFileContent(charId, 'style.css', '/* CardApp styles */\n');
        console.log(`[${MODULE_NAME}] Created skeleton files for ${charId}`);
    }
}

// ==================== CodeMirror 6 ====================

/**
 * Create a completion source for CardApp ctx API.
 * @returns {function} Completion source function
 */
function createCtxCompletionSource() {
    const ctxCompletions = [
        { label: 'ctx.sendMessage', type: 'method', info: 'Send a message (triggers AI response)', detail: '(text: string, options?: object) => void' },
        { label: 'ctx.executeSlashCommand', type: 'method', info: 'Execute a slash command', detail: '(command: string) => void' },
        { label: 'ctx.getHistory', type: 'method', info: 'Get chat history array', detail: '(limit?: number, offset?: number) => Array' },
        { label: 'ctx.getCharacterData', type: 'method', info: 'Get character data object', detail: '() => object' },
        { label: 'ctx.getVariable', type: 'method', info: 'Get a chat variable', detail: '(name: string) => any' },
        { label: 'ctx.setVariable', type: 'method', info: 'Set a chat variable (persisted)', detail: '(name: string, value: any) => void' },
        { label: 'ctx.stopGeneration', type: 'method', info: 'Stop current message generation', detail: '() => void' },
        { label: 'ctx.continueGeneration', type: 'method', info: 'Continue generating current message', detail: '() => void' },
        { label: 'ctx.swipe', type: 'method', info: 'Swipe to get alternative response', detail: '() => void' },
        { label: 'ctx.regenerate', type: 'method', info: 'Regenerate last AI message', detail: '() => void' },
        { label: 'ctx.setInterval', type: 'method', info: 'Auto-cleanup interval (safer than window.setInterval)', detail: '(fn: function, ms: number) => number' },
        { label: 'ctx.setTimeout', type: 'method', info: 'Auto-cleanup timeout (safer than window.setTimeout)', detail: '(fn: function, ms: number) => number' },
        { label: 'ctx.addEventListener', type: 'method', info: 'Auto-cleanup event listener', detail: '(target: EventTarget, event: string, handler: function, options?: object) => void' },
        { label: 'ctx.onDispose', type: 'method', info: 'Register cleanup callback when CardApp unmounts', detail: '(callback: function) => void' },
        { label: 'ctx.getChatList', type: 'method', info: 'List all chats for this character', detail: '() => Array' },
        { label: 'ctx.switchChat', type: 'method', info: 'Switch to a different chat', detail: '(id: string) => void' },
        { label: 'ctx.newChat', type: 'method', info: 'Create and switch to a new chat', detail: '() => void' },
        { label: 'ctx.closeChat', type: 'method', info: 'Close current chat', detail: '() => void' },
        { label: 'ctx.renderText', type: 'method', info: 'Render markdown/formatting to HTML', detail: '(text: string) => string' },
        { label: 'ctx.editMessage', type: 'method', info: 'Edit a message by ID', detail: '(id: number, text: string) => void' },
        { label: 'ctx.deleteMessage', type: 'method', info: 'Delete a message by ID', detail: '(id: number) => void' },
        { label: 'ctx.deleteLastMessage', type: 'method', info: 'Delete the last message', detail: '() => void' },
        { label: 'ctx.container', type: 'property', info: 'The CardApp container DOM element', detail: 'HTMLElement' },
        { label: 'ctx.charId', type: 'property', info: 'Current character ID', detail: 'string' },
        { label: 'ctx.eventSource', type: 'property', info: 'Luker event bus', detail: 'EventEmitter' },
        { label: 'ctx.lukerContext', type: 'property', info: 'Escape hatch: full Luker extension API (200+ properties). Use when ctx doesn\'t expose what you need.', detail: 'SillyTavernContext' },
        { label: 'ctx.registerRenderer', type: 'method', info: 'Register custom message renderer', detail: '({ renderMessage, removeMessage }) => void' },
        { label: 'ctx.getChatState', type: 'method', info: 'async — Read chat-bound state namespace. Returns { ok, state } envelope.', detail: '(namespace: string, options?: object) => Promise<{ok: true, state: object|null} | {ok: false, state: null, reason: string, hint: string}>' },
        { label: 'ctx.updateChatState', type: 'method', info: 'async — Reducer-style write of chat-bound state. Returns { ok, state, updated } envelope.', detail: '(namespace: string, updater: (current: object) => object|null, options?: object) => Promise<{ok: true, state: object|null, updated: boolean} | {ok: false, reason: string, hint: string}>' },
        { label: 'ctx.patchChatState', type: 'method', info: 'async — Apply JSON-patch ops to chat-bound state. Returns { ok } envelope.', detail: '(namespace: string, operations: object[], options?: object) => Promise<{ok: true} | {ok: false, reason: string, hint: string}>' },
        { label: 'ctx.deleteChatState', type: 'method', info: 'async — Drop a chat-bound state namespace. Returns { ok } envelope.', detail: '(namespace: string, options?: object) => Promise<{ok: true} | {ok: false, reason: string, hint: string}>' },
        { label: 'ctx.getCharacterState', type: 'method', info: 'async — Read character-bound state (avatar auto-resolved). Returns { ok, state } envelope.', detail: '(namespace: string) => Promise<{ok: true, state: any} | {ok: false, state: null, reason: string, hint: string}>' },
        { label: 'ctx.updateCharacterState', type: 'method', info: 'async — Reducer-style write of character-bound state. Returns { ok, state, updated, created? } envelope.', detail: '(namespace: string, updater: (current: object) => object|null, options?: object) => Promise<{ok: true, state: object|null, updated: boolean, created?: boolean} | {ok: false, reason: string, hint: string}>' },
        { label: 'ctx.setCharacterState', type: 'method', info: 'async — Whole-object write of character-bound state (avatar auto-resolved). Pass null to delete. Prefer updateCharacterState for non-trivial payloads. Returns { ok, state } envelope.', detail: '(namespace: string, data: any) => Promise<{ok: true, state: any} | {ok: false, reason: string, hint: string}>' },
        { label: 'ctx.deleteCharacterState', type: 'method', info: 'async — Drop a character-bound state namespace. Returns { ok } envelope.', detail: '(namespace: string) => Promise<{ok: true} | {ok: false, reason: string, hint: string}>' },
    ];

    return function ctxCompletion(context) {
        const word = context.matchBefore(/ctx\.\w*/);
        if (!word) return null;
        if (word.from === word.to && !context.explicit) return null;

        return {
            from: word.from,
            options: ctxCompletions,
        };
    };
}

/**
 * Create a CM6 editor instance in the given container via Luker's shared platform wrapper.
 * @param {HTMLElement} container
 * @param {string} content
 * @param {string} filePath
 */
async function createCMEditor(container, content = '', filePath = '') {
    destroyCMEditor();
    const controller = new AbortController();
    cmMountAbort = controller;
    const handle = await createCodeEditor(container, {
        value: content,
        filePath,
        tabSize: 2,
        theme: 'auto',
        signal: controller.signal,
        extraExtensions: (cm) => [
            cm.EditorState.languageData.of(() => [{ autocomplete: createCtxCompletionSource() }]),
        ],
    });
    if (!handle || controller.signal.aborted) {
        handle?.destroy();
        return;
    }
    cmEditor = handle;
}

/**
 * Set the content of the CM6 editor.
 * @param {string} content
 * @param {string} [filePath]
 */
function setCMContent(content, filePath = '') {
    if (!cmEditor) return;
    cmEditor.setValue(content, { resetHistory: true });
    cmEditor.setLanguage({ filePath });
}

/**
 * Get the current content from the CM6 editor.
 * @returns {string}
 */
function getCMContent() {
    if (!cmEditor) return '';
    return cmEditor.getValue();
}

/**
 * Destroy the CM6 editor instance.
 */
function destroyCMEditor() {
    cmMountAbort?.abort();
    cmMountAbort = null;
    if (cmEditor) {
        cmEditor.destroy();
        cmEditor = null;
    }
}

// ==================== UI ====================

function getFileIcon(filePath) {
    const ext = filePath.split('.').pop()?.toLowerCase();
    const icons = {
        js: 'fa-brands fa-js',
        css: 'fa-brands fa-css3-alt',
        html: 'fa-brands fa-html5',
        json: 'fa-solid fa-brackets-curly',
        md: 'fa-solid fa-file-lines',
        png: 'fa-solid fa-image',
        jpg: 'fa-solid fa-image',
        svg: 'fa-solid fa-image',
    };
    return icons[ext] || 'fa-solid fa-file';
}

function buildLeftPanelHtml() {
    return `
<div id="${STUDIO_PANEL_LEFT_ID}" class="card-app-studio-panel left">
 <div class="card-app-studio-panel-header">
    <span class="card-app-studio-title">🤖 ${escapeHtml(t('AI Assistant'))}</span>
    <button class="card-app-studio-btn small" data-studio-action="sessions-toggle" title="${escapeHtml(t('Sessions'))}">📋</button>
    <button class="card-app-studio-btn small" data-studio-action="clear-chat" title="${escapeHtml(t('Clear chat'))}">🗑</button>
    <button class="card-app-studio-close-btn" data-studio-action="close" title="${escapeHtml(t('Close Studio'))}">✕</button>
 </div>
 <div class="card-app-studio-sessions-panel" data-studio-sessions style="display: none;">
    <div class="card-app-studio-sessions-header">
        <span>${escapeHtml(t('Sessions'))}</span>
        <div class="card-app-studio-sessions-header-actions">
            <input type="file" accept=".json,.zip,application/json,application/zip" data-studio-import-input style="display: none;">
            <button class="card-app-studio-btn small" data-studio-action="import-sessions" title="${escapeHtml(t('Import chat history'))}">⬆</button>
            <button class="card-app-studio-btn small" data-studio-action="export-all-sessions" title="${escapeHtml(t('Export all sessions'))}">⬇</button>
            <button class="card-app-studio-btn small" data-studio-action="clear-all-sessions" title="${escapeHtml(t('Clear all sessions'))}">🗑</button>
            <button class="card-app-studio-btn small" data-studio-action="new-session">+ ${escapeHtml(t('New'))}</button>
        </div>
    </div>
    <div class="card-app-studio-sessions-bulk" data-studio-sessions-bulk style="display: none;"></div>
    <div class="card-app-studio-sessions-list" data-studio-sessions-list></div>
 </div>
 <div class="card-app-studio-chat" data-studio-chat></div>
 <div class="card-app-studio-composer">
    <textarea class="card-app-studio-input" data-studio-input placeholder="${escapeHtml(t('Describe what you want to build...'))}" rows="3"></textarea>
 <div class="card-app-studio-composer-buttons">
    <label class="card-app-studio-auto-apply" title="${escapeHtml(t('Skip the manual approve step for file changes. Writes apply immediately.'))}">
        <span class="card-app-studio-toggle">
            <input type="checkbox" data-studio-toggle="auto-apply" />
            <span class="card-app-studio-toggle-slider"></span>
        </span>
        <span>${escapeHtml(t('Auto-apply'))}</span>
    </label>
    <div class="card-app-studio-composer-actions">
        <button class="card-app-studio-btn primary" data-studio-action="send">${escapeHtml(t('Send'))}</button>
        <button class="card-app-studio-btn" data-studio-action="stop" disabled>${escapeHtml(t('Stop'))}</button>
    </div>
 </div>
 </div>
</div>`;
}

function buildRightPanelHtml() {
    return `
<div id="${STUDIO_PANEL_RIGHT_ID}" class="card-app-studio-panel right">
 <div class="card-app-studio-panel-header">
    <span class="card-app-studio-title">📝 ${escapeHtml(t('Code Editor'))}</span>
 <div class="card-app-studio-header-actions">
        <button class="card-app-studio-btn small" data-studio-action="save" title="${escapeHtml(t('Save'))} (Ctrl+S)">💾 ${escapeHtml(t('Save'))}</button>
        <button class="card-app-studio-btn small" data-studio-action="reload" title="${escapeHtml(t('Reload'))}">↻ ${escapeHtml(t('Reload'))}</button>
 </div>
 </div>
 <div class="card-app-studio-editor-area">
 <div class="card-app-studio-file-tabs" data-studio-tabs></div>
 <div class="card-app-studio-code" data-studio-code></div>
 </div>
 <div class="card-app-studio-file-tree">
 <div class="card-app-studio-file-tree-header">
        <span>📁 ${escapeHtml(t('Files'))}</span>
 <button class="card-app-studio-btn small" data-studio-action="new-file" title="${escapeHtml(t('New file'))}">+</button>
 </div>
 <div class="card-app-studio-file-list" data-studio-file-list></div>
 </div>
 <div class="card-app-studio-history">
 <div class="card-app-studio-file-tree-header">
        <span>📜 ${escapeHtml(t('Commit history'))}</span>
 <button class="card-app-studio-btn small" data-studio-action="refresh-history" title="${escapeHtml(t('Refresh'))}">↻</button>
 </div>
 <div class="card-app-studio-history-list" data-studio-history></div>
 </div>
</div>`;
}

function buildMobileTabsHtml() {
    return `
<div id="${STUDIO_MOBILE_TABS_ID}" class="card-app-studio-mobile-tabs" role="tablist">
    <button type="button" data-studio-action="mobile-tab-left" class="active" role="tab" aria-selected="true">
        <span class="mobile-tab-icon">🤖</span><span>${escapeHtml(t('AI'))}</span>
    </button>
    <button type="button" data-studio-action="mobile-tab-right" role="tab" aria-selected="false">
        <span class="mobile-tab-icon">📝</span><span>${escapeHtml(t('Code'))}</span>
    </button>
    <button type="button" data-studio-action="mobile-tab-preview" role="tab" aria-selected="false">
        <span class="mobile-tab-icon">📱</span><span>${escapeHtml(t('Preview'))}</span>
    </button>
    <button type="button" data-studio-action="close" class="mobile-tab-close" title="${escapeHtml(t('Close Studio'))}" aria-label="${escapeHtml(t('Close Studio'))}">✕</button>
</div>`;
}

/**
 * Switch the visible mobile panel. Three states:
 *   left   — AI chat panel
 *   right  — code editor panel
 *   preview — both studio panels hidden, host chat shows through
 * On desktop the body class has no visual effect (CSS rules sit inside @media),
 * so calling this is harmless regardless of viewport.
 * @param {'left'|'right'|'preview'} which
 */
function setMobileActiveTab(which) {
    mobileActiveTab = ['left', 'right', 'preview'].includes(which) ? which : 'left';
    document.body.classList.toggle('card-app-studio-mobile-tab-right', mobileActiveTab === 'right');
    document.body.classList.toggle('card-app-studio-mobile-tab-preview', mobileActiveTab === 'preview');
    const tabsEl = document.getElementById(STUDIO_MOBILE_TABS_ID);
    if (tabsEl) {
        tabsEl.querySelectorAll('button[data-studio-action^="mobile-tab-"]').forEach(btn => {
            const isActive = btn.dataset.studioAction === `mobile-tab-${mobileActiveTab}`;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });
    }
    // CodeMirror needs a measure refresh after going from hidden → visible.
    if (mobileActiveTab === 'right' && cmEditor && typeof cmEditor.requestMeasure === 'function') {
        requestAnimationFrame(() => cmEditor.requestMeasure());
    }
}

function renderFileList(container) {
    const files = fileList.filter(f => f.type === 'file');
    container.innerHTML = files.length === 0
        ? `<div class="card-app-studio-empty">${escapeHtml(t('No files yet'))}</div>`
        : files.map(f => `
 <div class="card-app-studio-file-item${currentFile === f.path ? ' active' : ''}" data-studio-file="${escapeHtml(f.path)}">
 <i class="${getFileIcon(f.path)}"></i>
 <span class="card-app-studio-file-name">${escapeHtml(f.path)}</span>
 <span class="card-app-studio-file-size">${f.size > 1024 ? (f.size / 1024).toFixed(1) + 'KB' : f.size + 'B'}</span>
 </div>
 `).join('');
}

async function fetchHistory(charId) {
    const response = await fetch(`/api/card-app/${encodeURIComponent(charId)}/history`, {
        headers: getRequestHeaders(),
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`);
    }
    const data = await response.json();
    return data.commits || [];
}

async function rollbackToCommit(charId, hash) {
    const response = await fetch(`/api/card-app/${encodeURIComponent(charId)}/rollback`, {
        method: 'POST',
        headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash }),
    });
    if (!response.ok) throw new Error(`Rollback failed: ${response.status}`);
    return await response.json();
}

async function renderHistory() {
    const historyEl = document.querySelector('[data-studio-history]');
    if (!historyEl || !currentCharId) return;

    historyEl.innerHTML = `<div class="card-app-studio-empty">${escapeHtml(t('Loading...'))}</div>`;

    try {
        const commits = await fetchHistory(currentCharId);
        if (commits.length === 0) {
            historyEl.innerHTML = `<div class="card-app-studio-empty">${escapeHtml(t('No history yet'))}</div>`;
            return;
        }
        historyEl.innerHTML = commits.map(c => {
            const timeAgo = formatTimeAgo(c.date);
            return `
            <div class="card-app-studio-history-item" data-studio-commit="${escapeHtml(c.fullHash)}">
                <div class="card-app-studio-history-info">
                    <span class="card-app-studio-history-hash">${escapeHtml(c.hash)}</span>
                    <span class="card-app-studio-history-msg">${escapeHtml(c.message)}</span>
                </div>
                <div class="card-app-studio-history-meta">
                    <span class="card-app-studio-history-time">${escapeHtml(timeAgo)}</span>
                    <button class="card-app-studio-btn small" data-studio-action="rollback" data-studio-hash="${escapeHtml(c.fullHash)}">↩</button>
                </div>
            </div>`;
        }).join('');
    } catch (err) {
        historyEl.innerHTML = `<div class="card-app-studio-empty">${escapeHtml(tFormat('Error: ${0}', err.message))}</div>`;
    }
}

function formatTimeAgo(dateStr) {
    const date = new Date(dateStr);
    const now = new Date();
    const diffMs = now - date;
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return t('just now');
    if (diffMin < 60) return tFormat('${0}m ago', diffMin);
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return tFormat('${0}h ago', diffHr);
    const diffDay = Math.floor(diffHr / 24);
    return tFormat('${0}d ago', diffDay);
}

async function confirmStudioAction(message) {
    const ctx = getContext();
    const Popup = ctx?.Popup;
    if (typeof Popup?.show?.confirm === 'function') {
        const affirmative = ctx?.POPUP_RESULT?.AFFIRMATIVE ?? 1;
        return (await Popup.show.confirm(message, '')) === affirmative;
    }
    return Boolean(await confirmDialog({
        title: message,
        danger: true,
    }));
}

async function handleRollback(hash) {
    if (!currentCharId || !hash) return;
    if (!(await confirmStudioAction(t('Rollback to this version? This cannot be undone.')))) return;

    try {
        await rollbackToCommit(currentCharId, hash);
        toastr.success(t('Rolled back successfully'));

        // Refresh everything
        fileList = await fetchFileList(currentCharId);
        const fileListEl = document.querySelector('[data-studio-file-list]');
        if (fileListEl) renderFileList(fileListEl);
        if (currentFile) await openFile(currentFile);
        await renderHistory();
        await reloadCardApp();
    } catch (err) {
        toastr.error(tFormat('Rollback failed: ${0}', err.message));
    }
}

async function openFile(filePath) {
    if (!currentCharId) return;

    try {
        const content = await fetchFileContent(currentCharId, filePath);
        setCMContent(content, filePath);
        currentFile = filePath;

        // Update file list highlight
        const fileListEl = document.querySelector('[data-studio-file-list]');
        if (fileListEl) renderFileList(fileListEl);

        // Update tab display
        const tabsEl = document.querySelector('[data-studio-tabs]');
        if (tabsEl) {
            tabsEl.innerHTML = `<div class="card-app-studio-tab active">${escapeHtml(filePath)}</div>`;
        }
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to open file:`, err);
        setCMContent(`// Error loading ${filePath}: ${err.message}`, filePath);
    }
}

async function handleSaveCurrentFile() {
    if (!currentFile || !currentCharId) return;

    try {
        await saveFileContent(currentCharId, currentFile, getCMContent());
        allowCardApp(currentCharId);
        toastr.success(tFormat('Saved ${0}', currentFile));
        await reloadCardApp();
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to save file:`, err);
        toastr.error(tFormat('Failed to save: ${0}', err.message));
    }
}

async function handleNewFile() {
    const name = prompt(t('New file name (e.g. utils.js):'));
    if (!name || !currentCharId) return;

    const safeName = name.trim();
    if (!safeName) return;

    try {
        await saveFileContent(currentCharId, safeName, '');
        fileList = await fetchFileList(currentCharId);
        const fileListEl = document.querySelector('[data-studio-file-list]');
        if (fileListEl) renderFileList(fileListEl);
        await openFile(safeName);
        toastr.success(tFormat('Created ${0}', safeName));
    } catch (err) {
        toastr.error(tFormat('Failed to create file: ${0}', err.message));
    }
}

// ==================== Studio Lifecycle ====================

async function loadLatestSessionForCurrentCharacter() {
    let sessions = [];
    try {
        sessions = await loadAllSessions();
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to load sessions:`, err);
        if (typeof toastr !== 'undefined') {
            toastr.error(tFormat('Load failed: ${0}', err?.message || String(err)));
        }
    }
    if (sessions.length > 0) {
        sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        currentSessionId = sessions[0].id;
        try {
            conversationMessages = await loadSession(currentSessionId);
        } catch (err) {
            console.error(`[${MODULE_NAME}] Failed to load session body:`, err);
            if (typeof toastr !== 'undefined') {
                toastr.error(tFormat('Load failed: ${0}', err?.message || String(err)));
            }
            conversationMessages = [];
        }
    } else {
        currentSessionId = generateSessionId();
        conversationMessages = [];
    }

    const chatEl = document.querySelector('[data-studio-chat]');
    if (chatEl) {
        chatEl.innerHTML = '';
        for (const msg of conversationMessages) {
            if (msg.role === 'user') {
                renderChatMessage('user', msg.content, null, msg.attachments);
            } else if (msg.role === 'assistant' && msg.content) {
                renderChatMessage('assistant', msg.content);
            } else if (msg.role === 'system' && msg.content) {
                renderChatMessage('system', msg.content);
            }
        }
    }
}

function resolveCharIdFromCharacter(context, character) {
    const avatar = String(character?.avatar || '').trim();
    if (avatar) {
        if (typeof context?.getCharaFilename === 'function') {
            const computed = String(context.getCharaFilename(null, { manualAvatarKey: avatar }) || '').trim();
            if (computed) return computed;
        }
        return avatar.replace(/\.png$/i, '');
    }
    return String(context?.getExtensionApi?.('card-app')?.getCharId?.() || '').trim();
}

async function handleStudioChatChanged() {
    if (!isStudioOpen) return;
    const context = getContext() || __ctx;
    if (context?.groupId || context?.characterId === undefined || context?.characterId === null) {
        await closeCardAppStudio();
        return;
    }
    const nextCharacter = context?.characters?.[context.characterId] || null;
    const nextAvatar = String(nextCharacter?.avatar || '').trim();
    if (!nextCharacter || !nextAvatar) {
        await closeCardAppStudio();
        return;
    }
    if (nextAvatar === currentAvatar) {
        syncCurrentCharacter(context);
        return;
    }

    const switchGen = ++chatSwitchGeneration;

    // Abort any in-flight AI request for the previous character
    if (activeAbortController) {
        activeAbortController.abort();
        activeAbortController = null;
    }
    isSending = false;
    syncComposerState();
    attachmentTray?.clear?.();

    // Persist outgoing character's current session before switching target state
    const outgoingAvatar = currentAvatar;
    const outgoingSessionId = currentSessionId;
    const outgoingMessages = conversationMessages;
    if (outgoingAvatar && outgoingSessionId && outgoingMessages.length > 0) {
        const summary = generateSessionSummary(outgoingMessages);
        try {
            await saveCurrentSession(outgoingSessionId, outgoingMessages, summary, outgoingAvatar);
        } catch (err) {
            console.error(`[${MODULE_NAME}] Failed to save session before character switch:`, err);
            toastr?.error?.(formatSaveSessionsError(err?.reason, err?.hint));
        }
    }

    if (!isStudioOpen || switchGen !== chatSwitchGeneration) return;

    const nextCharId = resolveCharIdFromCharacter(context, nextCharacter);
    if (!nextCharId) {
        await closeCardAppStudio();
        return;
    }

    currentCharId = nextCharId;
    currentCharacter = nextCharacter;
    currentAvatar = nextAvatar;
    currentFile = null;
    fileList = [];
    conversationMessages = [];
    currentSessionId = null;
    selectedStudioSessionIds.clear();

    await ensureSkeletonFiles(nextCharId);
    if (!isStudioOpen || switchGen !== chatSwitchGeneration) return;
    fileList = await fetchFileList(nextCharId);
    if (!isStudioOpen || switchGen !== chatSwitchGeneration) return;

    const fileListEl = document.querySelector('[data-studio-file-list]');
    if (fileListEl) renderFileList(fileListEl);
    const tabsEl = document.querySelector('[data-studio-tabs]');
    if (tabsEl) tabsEl.innerHTML = '';
    setCMContent('', '');

    const firstFile = fileList.find(f => f.type === 'file');
    if (firstFile) {
        await openFile(firstFile.path);
        if (!isStudioOpen || switchGen !== chatSwitchGeneration) return;
    }

    await loadLatestSessionForCurrentCharacter();
    if (!isStudioOpen || switchGen !== chatSwitchGeneration) return;

    const sessionsPanel = document.querySelector('[data-studio-sessions]');
    if (sessionsPanel && sessionsPanel.style.display !== 'none') {
        await renderSessionList();
    }
    await renderHistory();
}

export async function openCardAppStudio(charId) {
    if (isStudioOpen) {
        toastr.warning(t('CardApp Studio is already open.'));
        return;
    }

    currentCharId = charId;
    // Cache the character matching charId for character state storage and tool binding
    const context = getContext();
    context?.getExtensionApi?.('workbench')?.collapse?.();
    currentCharacter = resolveStudioCharacter(context, charId);
    currentAvatar = String(currentCharacter?.avatar || '').trim();
    isStudioOpen = true;
    chatSwitchGeneration += 1;

    try {
        allowCardApp(charId);
        // Ensure skeleton files exist
        await ensureSkeletonFiles(charId);

        // Load file list
        fileList = await fetchFileList(charId);

        // Inject CSS
        if (!document.getElementById('card-app-studio-style')) {
            const link = document.createElement('link');
            link.id = 'card-app-studio-style';
            link.rel = 'stylesheet';
            link.href = '/scripts/extensions/card-app/studio/studio.css';
            document.head.appendChild(link);
        }

        // Create panels
        const leftPanel = document.createElement('div');
        leftPanel.innerHTML = buildLeftPanelHtml();
        document.body.appendChild(leftPanel.firstElementChild);

        const rightPanel = document.createElement('div');
        rightPanel.innerHTML = buildRightPanelHtml();
        document.body.appendChild(rightPanel.firstElementChild);

        // Mobile tab bar (CSS @media decides whether it's visible)
        const mobileTabs = document.createElement('div');
        mobileTabs.innerHTML = buildMobileTabsHtml();
        document.body.appendChild(mobileTabs.firstElementChild);

        // Sync auto-apply checkbox from persisted settings
        const autoApplyEl = document.querySelector('[data-studio-toggle="auto-apply"]');
        if (autoApplyEl) autoApplyEl.checked = isAutoApplyEnabled();

        // Add body class for margin adjustment
        document.body.classList.add('card-app-studio-active');

        // Render file list
        const fileListEl = document.querySelector('[data-studio-file-list]');
        if (fileListEl) renderFileList(fileListEl);

        // Initialize CodeMirror 6 editor
        const codeContainer = document.querySelector('[data-studio-code]');
        if (codeContainer) {
            await createCMEditor(codeContainer, '', '');
        }

        // Open first file
        const firstFile = fileList.find(f => f.type === 'file');
        if (firstFile) {
            await openFile(firstFile.path);
        }

        // Load or create session (V2 lightweight index + lazy single-session body)
        await loadLatestSessionForCurrentCharacter();

        // Mount shared image attachment tray onto the CardApp Studio composer
        const composerEl = document.querySelector(`#${STUDIO_PANEL_LEFT_ID} .card-app-studio-composer`);
        const studioInputEl = composerEl?.querySelector('[data-studio-input]');
        const actionsEl = composerEl?.querySelector('.card-app-studio-composer-actions');
        if (composerEl && studioInputEl) {
            attachmentTray?.destroy();
            attachmentTray = createImageAttachmentTray({
                composerEl,
                textareaEl: studioInputEl,
                buttonClass: 'card-app-studio-att-btn',
                onError: (msg) => {
                    if (typeof toastr !== 'undefined') toastr.error(msg);
                },
            });
            composerEl.insertBefore(attachmentTray.trayEl, studioInputEl);
            if (actionsEl) {
                actionsEl.insertBefore(attachmentTray.fileInput, actionsEl.firstChild);
                actionsEl.insertBefore(attachmentTray.attachButton, actionsEl.firstChild);
            } else {
                composerEl.appendChild(attachmentTray.fileInput);
                composerEl.appendChild(attachmentTray.attachButton);
            }
        }

        // Load history
        renderHistory();

        // Bind events
        bindStudioEvents();

        console.log(`[${MODULE_NAME}] Studio opened for ${charId}`);
    } catch (err) {
        await closeCardAppStudio();
        throw err;
    }
}

async function closeCardAppStudio() {
    if (!isStudioOpen) return;

    attachmentTray?.destroy();
    attachmentTray = null;

    // Destroy CM6 editor
    destroyCMEditor();

    // Remove panels
    document.getElementById(STUDIO_PANEL_LEFT_ID)?.remove();
    document.getElementById(STUDIO_PANEL_RIGHT_ID)?.remove();
    document.getElementById(STUDIO_MOBILE_TABS_ID)?.remove();

    // Remove body classes
    document.body.classList.remove(
        'card-app-studio-active',
        'card-app-studio-mobile-tab-right',
        'card-app-studio-mobile-tab-preview',
    );

    mobileActiveTab = 'left';

    // Save conversation before clearing state
    if (currentSessionId && conversationMessages.length > 0) {
        const summary = generateSessionSummary(conversationMessages);
        try {
            await saveCurrentSession(currentSessionId, conversationMessages, summary);
        } catch (err) {
            console.error(`[${MODULE_NAME}] Failed to save session on close:`, err);
            if (typeof toastr !== 'undefined') {
                toastr.error(formatSaveSessionsError(err?.reason, err?.hint));
            }
        }
    }
    isStudioOpen = false;
    currentCharId = null;
    currentCharacter = null;
    currentAvatar = null;
    currentFile = null;
    fileList = [];
    conversationMessages = [];
    currentSessionId = null;
    selectedStudioSessionIds.clear();
    isSending = false;
    if (activeAbortController) {
        activeAbortController.abort();
        activeAbortController = null;
    }
    document.removeEventListener('click', handleStudioClick);
    document.removeEventListener('keydown', handleStudioKeydown);
    if (boundChatChangedSource && boundChatChangedEvent) {
        if (typeof boundChatChangedSource.removeListener === 'function') {
            boundChatChangedSource.removeListener(boundChatChangedEvent, handleStudioChatChanged);
        } else if (typeof boundChatChangedSource.off === 'function') {
            boundChatChangedSource.off(boundChatChangedEvent, handleStudioChatChanged);
        }
    }
    boundChatChangedSource = null;
    boundChatChangedEvent = null;

    console.log(`[${MODULE_NAME}] Studio closed`);
}

function bindStudioEvents() {
    // Delegated click handler for both panels
    document.addEventListener('click', handleStudioClick);

    // Keyboard shortcuts
    document.addEventListener('keydown', handleStudioKeydown);

    // Follow active character changes in the main UI
    const ctx = getContext() || __ctx;
    const chatChangedEvent = ctx?.eventTypes?.CHAT_CHANGED;
    if (chatChangedEvent && typeof ctx?.eventSource?.on === 'function') {
        ctx.eventSource.on(chatChangedEvent, handleStudioChatChanged);
        boundChatChangedSource = ctx.eventSource;
        boundChatChangedEvent = chatChangedEvent;
    }

    // Auto-apply toggle (persist to extension_settings)
    const autoApplyEl = document.querySelector('[data-studio-toggle="auto-apply"]');
    if (autoApplyEl) {
        autoApplyEl.addEventListener('change', (e) => {
            setAutoApplyEnabled(Boolean(e.target.checked));
        });
    }

    // Session archive import file input
    const importInputEl = document.querySelector('[data-studio-import-input]');
    if (importInputEl) {
        importInputEl.addEventListener('change', (e) => {
            const file = e.target?.files?.[0];
            if (e.target) e.target.value = '';
            if (file) void handleImportStudioSessionsFile(file);
        });
    }

    // File list click
    const fileListEl = document.querySelector('[data-studio-file-list]');
    if (fileListEl) {
        fileListEl.addEventListener('click', async (e) => {
            const fileItem = e.target.closest('[data-studio-file]');
            if (fileItem) {
                const filePath = fileItem.dataset.studioFile;
                if (filePath) await openFile(filePath);
            }
        });
    }
}

// ==================== AI Chat UI ====================

/**
 * Render markdown content to sanitized HTML.
 * @param {string} text
 * @returns {string}
 */
function renderMarkdown(text) {
    if (!text) return '';
    const html = mdConverter.makeHtml(text);
    return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

/**
 * Generate a simple unified diff view.
 * @param {string|null} oldContent
 * @param {string} newContent
 * @param {string} filePath
 * @returns {string} HTML string
 */
function generateDiffPreview(oldContent, newContent, filePath) {
    const isNewFile = oldContent === null || oldContent === undefined;
    const headerLabel = isNewFile ? t('New file') : t('Modified');

    if (isNewFile) {
        const lines = String(newContent).split('\n');
        const preview = lines.map((line, i) =>
            `<tr class="diff-row diff-add"><td class="diff-ln">${i + 1}</td><td class="diff-text"><span class="diff-marker">+</span>${escapeHtml(line) || '&nbsp;'}</td></tr>`,
        ).join('');
        return `<div class="card-app-studio-diff-preview">
            <div class="diff-header"><span class="diff-badge add">${escapeHtml(headerLabel)}</span> <strong>${escapeHtml(filePath)}</strong></div>
            <table class="diff-table">${preview}</table>
        </div>`;
    }

    // Existing file — compute complete line-level diff with DiffMatchPatch
    const dmp = new DiffMatchPatch();
    const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(String(oldContent), String(newContent));
    const diffs = dmp.diff_main(chars1, chars2, false);
    dmp.diff_charsToLines_(diffs, lineArray);

    const rows = [];
    let oldLineNum = 1;
    let newLineNum = 1;

    for (const [op, text] of diffs) {
        const lines = text.split('\n');
        if (lines[lines.length - 1] === '') lines.pop();

        for (const line of lines) {
            if (op === 0) {
                rows.push(`<tr class="diff-row diff-eq"><td class="diff-ln">${oldLineNum}</td><td class="diff-ln">${newLineNum}</td><td class="diff-text">${escapeHtml(line) || '&nbsp;'}</td></tr>`);
                oldLineNum++;
                newLineNum++;
            } else if (op === -1) {
                rows.push(`<tr class="diff-row diff-del"><td class="diff-ln">${oldLineNum}</td><td class="diff-ln"></td><td class="diff-text"><span class="diff-marker">−</span>${escapeHtml(line) || '&nbsp;'}</td></tr>`);
                oldLineNum++;
            } else if (op === 1) {
                rows.push(`<tr class="diff-row diff-add"><td class="diff-ln"></td><td class="diff-ln">${newLineNum}</td><td class="diff-text"><span class="diff-marker">+</span>${escapeHtml(line) || '&nbsp;'}</td></tr>`);
                newLineNum++;
            }
        }
    }

    return `<div class="card-app-studio-diff-preview">
        <div class="diff-header"><span class="diff-badge mod">${escapeHtml(headerLabel)}</span> <strong>${escapeHtml(filePath)}</strong></div>
        <table class="diff-table">${rows.join('')}</table>
    </div>`;
}

/**
 * Get a human-readable label for a tool name.
 * @param {string} name
 * @returns {{ icon: string, label: string }}
 */
function getToolDisplay(name) {
    const map = {
        cardapp_list_files: { icon: '📂', label: t('List files') },
        cardapp_read_file: { icon: '📖', label: t('Read file') },
        cardapp_write_file: { icon: '✏️', label: t('Write file') },
        cardapp_patch_file: { icon: '🩹', label: t('Patch file') },
        cardapp_delete_file: { icon: '🗑️', label: t('Delete file') },
        cardapp_rename_file: { icon: '📝', label: t('Rename file') },
        cardapp_set_enabled: { icon: '🔌', label: t('Toggle CardApp') },
    };
    return map[name] || { icon: '🔧', label: name };
}

function renderChatMessage(role, content, toolInfo = null, attachments = []) {
    const chatEl = document.querySelector('[data-studio-chat]');
    if (!chatEl) return;
    const msgEl = document.createElement('div');
    msgEl.className = `card-app-studio-chat-msg ${role}`;
    if (toolInfo) {
        const display = getToolDisplay(toolInfo.name);
        msgEl.innerHTML = `<div class="card-app-studio-tool-call">
            <span class="tool-icon">${toolInfo.ok ? '✅' : '❌'}</span>
            <span class="tool-label">${escapeHtml(display.icon)} ${escapeHtml(display.label)}</span>
            ${toolInfo.detail ? `<span class="tool-detail">${escapeHtml(toolInfo.detail)}</span>` : ''}
        </div>`;
    } else if (role === 'assistant') {
        msgEl.innerHTML = `<div class="card-app-studio-msg-content">${renderMarkdown(content)}</div>`;
    } else if (role === 'user') {
        if (content) {
            const pre = document.createElement('pre');
            pre.textContent = content;
            msgEl.appendChild(pre);
        }
        const attGrid = renderMessageAttachments(attachments);
        if (attGrid) {
            msgEl.appendChild(attGrid);
        }
    } else {
        msgEl.textContent = content;
    }
    chatEl.appendChild(msgEl);
    chatEl.scrollTop = chatEl.scrollHeight;
}

/**
 * Render a pending approval request for a batch of file modifications.
 * @param {object} batch - { items: [{edit, displayPath, tool}, ...], live, newLive }
 * @returns {Promise<boolean>} Promise that resolves to true if approved, false if rejected
 */
function renderPendingApproval(batch, abortSignal = null) {
    return new Promise((resolve) => {
        if (abortSignal?.aborted) {
            resolve(false);
            return;
        }
        const chatEl = document.querySelector('[data-studio-chat]');
        if (!chatEl) {
            resolve(false);
            return;
        }

        const msgEl = document.createElement('div');
        msgEl.className = 'card-app-studio-chat-msg approval';

        const items   = Array.isArray(batch?.items) ? batch.items : [];
        const live    = batch?.live    || { files: {} };
        const newLive = batch?.newLive || { files: {} };

        const parseBarePath = parseCardAppFilePath;

        const sections = items.map(item => {
            const displayPath = item.displayPath || '';
            if (item.kind === 'tool_write') {
                if (item.mode === 'delete') {
                    const deletedRows = item.oldContent
                        ? String(item.oldContent).split('\n').map((line, i) =>
                            `<tr class="diff-row diff-del"><td class="diff-ln">${i + 1}</td><td class="diff-text"><span class="diff-marker">−</span>${escapeHtml(line) || '&nbsp;'}</td></tr>`,
                        ).join('')
                        : '';
                    return `<div class="card-app-studio-diff-preview">
                        <div class="diff-header"><span class="diff-badge del">${escapeHtml(t('Delete'))}</span> <strong>${escapeHtml(displayPath)}</strong></div>
                        ${deletedRows ? `<table class="diff-table">${deletedRows}</table>` : ''}
                    </div>`;
                }
                if (item.mode === 'create') {
                    return generateDiffPreview(null, item.newContent ?? '', displayPath);
                }
                return generateDiffPreview(item.oldContent ?? '', item.newContent ?? '', displayPath);
            }
            const edit = item.edit;
            if (!edit) return '';
            if (edit.op === 'set') {
                const bare = parseBarePath(edit.path);
                const oldContent = bare in (live.files || {}) ? live.files[bare] : null;
                return generateDiffPreview(oldContent, edit.newValue, displayPath);
            }
            if (edit.op === 'cardapp_patch_file') {
                const oldContent = edit.path in (live.files || {}) ? live.files[edit.path] : null;
                const newContent = newLive.files?.[edit.path] ?? '';
                return generateDiffPreview(oldContent, newContent, displayPath);
            }
            if (edit.op === 'unset') {
                return `<div class="card-app-studio-diff-preview">
                    <div class="diff-header"><span class="diff-badge del">${escapeHtml(t('Delete'))}</span> <strong>${escapeHtml(displayPath)}</strong></div>
                </div>`;
            }
            if (edit.op === 'cardapp_rename_file') {
                return `<div class="card-app-studio-diff-preview">
                    <div class="diff-header"><span class="diff-badge mod">${escapeHtml(t('Rename'))}</span> <strong>${escapeHtml(displayPath)}</strong></div>
                </div>`;
            }
            return '';
        }).join('');

        const hasToolWrite = items.some(it => it.kind === 'tool_write');
        const headerText = hasToolWrite
            ? (items.length === 1 ? t('Approve proposed change?') : tFormat('Approve ${0} proposed changes?', items.length))
            : (items.length === 1 ? t('Approve file change?') : tFormat('Approve ${0} file changes?', items.length));

        msgEl.innerHTML = `
            <div class="card-app-studio-approval-header">
                <span>🔔 ${escapeHtml(headerText)}</span>
            </div>
            ${sections}
            <div class="card-app-studio-approval-actions">
                <button class="card-app-studio-btn small primary" data-approval-action="approve">${escapeHtml(t('Approve'))}</button>
                <button class="card-app-studio-btn small" data-approval-action="reject">${escapeHtml(t('Reject'))}</button>
            </div>
        `;

        chatEl.appendChild(msgEl);
        chatEl.scrollTop = chatEl.scrollHeight;

        const approveBtn = msgEl.querySelector('[data-approval-action="approve"]');
        const rejectBtn = msgEl.querySelector('[data-approval-action="reject"]');

        let settled = false;
        const cleanup = () => {
            if (abortSignal) abortSignal.removeEventListener('abort', handleAbort);
            approveBtn.removeEventListener('click', handleApprove);
            rejectBtn.removeEventListener('click', handleReject);
        };
        const settle = (approved, cssClass) => {
            if (settled) return;
            settled = true;
            cleanup();
            approveBtn.disabled = true;
            rejectBtn.disabled = true;
            if (cssClass) msgEl.classList.add(cssClass);
            resolve(approved);
        };
        const handleApprove = () => settle(true, 'approved');
        const handleReject = () => settle(false, 'rejected');
        const handleAbort = () => settle(false, 'rejected');

        approveBtn.addEventListener('click', handleApprove, { once: true });
        rejectBtn.addEventListener('click', handleReject, { once: true });
        if (abortSignal) abortSignal.addEventListener('abort', handleAbort, { once: true });
    });
}

function showLoadingMessage() {
    const chatEl = document.querySelector('[data-studio-chat]');
    if (!chatEl) return null;
    const msgEl = document.createElement('div');
    msgEl.className = 'card-app-studio-chat-msg assistant loading';
    msgEl.innerHTML = `<div class="card-app-studio-loading-dots">
        <span></span><span></span><span></span>
    </div>
    <span class="card-app-studio-loading-text">${escapeHtml(t('Thinking...'))}</span>`;
    chatEl.appendChild(msgEl);
    chatEl.scrollTop = chatEl.scrollHeight;
    return msgEl;
}

function syncComposerState() {
    const sendBtn = document.querySelector('[data-studio-action="send"]');
    const stopBtn = document.querySelector('[data-studio-action="stop"]');
    const input = document.querySelector('[data-studio-input]');
    if (sendBtn) sendBtn.disabled = isSending;
    if (stopBtn) stopBtn.disabled = !isSending;
    if (input) input.disabled = isSending;
    attachmentTray?.setDisabled(isSending);
}

/**
 * Render the session list UI.
 */
async function renderSessionList() {
    const listEl = document.querySelector('[data-studio-sessions-list]');
    const bulkEl = document.querySelector('[data-studio-sessions-bulk]');
    const clearAllBtn = document.querySelector('[data-studio-action="clear-all-sessions"]');
    if (!listEl) return;

    let sessions;
    try {
        sessions = await loadAllSessions();
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to render session list:`, err);
        if (bulkEl) {
            bulkEl.style.display = 'none';
            bulkEl.innerHTML = '';
        }
        listEl.innerHTML = `<div class="card-app-studio-empty">${escapeHtml(tFormat('Load failed: ${0}', err?.message || String(err)))}</div>`;
        return;
    }

    const liveIds = new Set(sessions.map(s => s.id));
    for (const id of [...selectedStudioSessionIds]) {
        if (!liveIds.has(id)) selectedStudioSessionIds.delete(id);
    }

    if (clearAllBtn) {
        clearAllBtn.disabled = sessions.length === 0 || isSending;
    }

    if (sessions.length === 0) {
        if (bulkEl) {
            bulkEl.style.display = 'none';
            bulkEl.innerHTML = '';
        }
        listEl.innerHTML = `<div class="card-app-studio-empty">${escapeHtml(t('No sessions yet'))}</div>`;
        return;
    }

    // Sort by updatedAt descending
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    if (bulkEl) {
        if (selectedStudioSessionIds.size > 0) {
            const allChecked = selectedStudioSessionIds.size === sessions.length;
            bulkEl.style.display = 'flex';
            bulkEl.innerHTML = `
                <input type="checkbox" class="card-app-studio-session-check" data-studio-action="toggle-select-all-sessions" title="${escapeHtml(t('Select all'))}" aria-label="${escapeHtml(t('Select all'))}" ${allChecked ? 'checked' : ''} />
                <span class="card-app-studio-sessions-bulk-count">${escapeHtml(`${t('Selected')}: ${selectedStudioSessionIds.size}`)}</span>
                <button class="card-app-studio-btn small" data-studio-action="export-selected-sessions">${escapeHtml(t('Export'))}</button>
                <button class="card-app-studio-btn small danger" data-studio-action="delete-selected-sessions">${escapeHtml(t('Delete'))}</button>
                <button class="card-app-studio-btn small" data-studio-action="clear-session-selection" title="${escapeHtml(t('Clear selection'))}">✕</button>
            `;
        } else {
            bulkEl.style.display = 'none';
            bulkEl.innerHTML = '';
        }
    }

    listEl.innerHTML = sessions.map(session => {
        const isCurrent = session.id === currentSessionId;
        const isChecked = selectedStudioSessionIds.has(session.id);
        const timeAgo = formatTimeAgo(new Date(session.updatedAt).toISOString());
        return `
            <div class="card-app-studio-session-item ${isCurrent ? 'current' : ''}" data-session-id="${escapeHtml(session.id)}">
                <input type="checkbox" class="card-app-studio-session-check" data-studio-action="toggle-session-select" data-session-id="${escapeHtml(session.id)}" title="${escapeHtml(session.summary)}" aria-label="${escapeHtml(session.summary)}" ${isChecked ? 'checked' : ''} />
                <div class="session-info">
                    <span class="session-summary">${escapeHtml(session.summary)}</span>
                    <span class="session-time">${escapeHtml(timeAgo)}</span>
                </div>
                <div class="session-actions">
                    ${isCurrent ? `<span class="session-badge">${escapeHtml(t('Current'))}</span>` : `<button class="card-app-studio-btn small" data-studio-action="load-session" data-session-id="${escapeHtml(session.id)}">${escapeHtml(t('Load'))}</button>`}
                    <button class="card-app-studio-btn small" data-studio-action="export-session" data-session-id="${escapeHtml(session.id)}" title="${escapeHtml(t('Export'))}">⬇</button>
                    <button class="card-app-studio-btn small" data-studio-action="delete-session" data-session-id="${escapeHtml(session.id)}" title="${escapeHtml(t('Delete'))}">🗑</button>
                </div>
            </div>
        `;
    }).join('');
}

/**
 * Toggle the sessions panel visibility.
 */
function toggleSessionsPanel() {
    const panel = document.querySelector('[data-studio-sessions]');
    if (!panel) return;

    const isVisible = panel.style.display !== 'none';
    panel.style.display = isVisible ? 'none' : 'flex';

    if (!isVisible) {
        renderSessionList();
    }
}

/**
 * Export one, several, or all CardApp Studio sessions for the active character.
 * @param {string | string[] | null} targetSessionIds
 */
async function handleExportStudioSessions(targetSessionIds = null) {
    const avatar = getCurrentAvatar();
    if (!avatar) {
        toastr.error(t('No character selected'));
        return;
    }
    try {
        if (currentSessionId && conversationMessages.length > 0) {
            await saveCurrentSession(currentSessionId, conversationMessages, generateSessionSummary(conversationMessages), avatar);
        }
        const summaries = await loadAllSessions(avatar);
        const filterSet = Array.isArray(targetSessionIds)
            ? new Set(targetSessionIds.map(id => String(id || '').trim()).filter(Boolean))
            : (targetSessionIds ? new Set([String(targetSessionIds).trim()]) : null);
        const targetSummaries = filterSet
            ? summaries.filter(s => filterSet.has(s.id))
            : summaries;

        const fullSessions = [];
        for (const meta of targetSummaries) {
            const messages = meta.id === currentSessionId && conversationMessages.length > 0
                ? conversationMessages
                : await loadSession(meta.id, avatar);
            fullSessions.push({
                id: meta.id,
                summary: meta.summary,
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt,
                messages,
            });
        }

        if (fullSessions.length === 0) {
            toastr.info(t('No sessions to export'));
            return;
        }
        const titleHint = fullSessions.length === 1 ? fullSessions[0].summary : '';
        const baseFilename = buildArchiveFilenameStem('luker-cardapp-studio', titleHint);
        const result = await buildChatSessionExport({
            kind: CHAT_ARCHIVE_KINDS.CARDAPP_STUDIO,
            sessions: fullSessions,
            baseFilename,
            context: getContext(),
        });
        triggerBlobDownload(result.blob, result.filename);
        toastr.success(tFormat('Exported ${0} session(s) (${1})', result.sessionCount, result.format.toUpperCase()));
        for (const warn of result.warnings) {
            toastr.warning(warn);
        }
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to export CardApp Studio sessions:`, err);
        toastr.error(tFormat('Export failed: ${0}', err?.message || String(err)));
    }
}

/**
 * Import one or more CardApp Studio sessions from a `.json` or `.zip` archive.
 * @param {File} file
 */
async function handleImportStudioSessionsFile(file) {
    const avatar = getCurrentAvatar();
    if (!avatar) {
        toastr.error(t('No character selected'));
        return;
    }
    if (isSending) {
        toastr.warning(t('Wait for the current response to finish before importing'));
        return;
    }
    let importedArchive = null;
    let savedCount = 0;
    try {
        importedArchive = await importChatSessionArchive({
            file,
            expectedKind: CHAT_ARCHIVE_KINDS.CARDAPP_STUDIO,
            context: getContext(),
        });
        let firstNewId = '';
        for (const rawSess of importedArchive.sessions) {
            const messages = Array.isArray(rawSess.messages) ? rawSess.messages : [];
            const newId = generateSessionId();
            const summary = String(rawSess.summary || '').trim() || generateSessionSummary(messages);
            await saveCurrentSession(newId, messages, summary, avatar);
            savedCount += 1;
            if (!firstNewId) firstNewId = newId;
        }
        await renderSessionList();
        if (firstNewId) {
            await loadSessionById(firstNewId);
        }
        toastr.success(tFormat('Imported ${0} session(s)', savedCount));
        for (const warn of importedArchive.warnings) {
            toastr.warning(warn);
        }
    } catch (err) {
        if (importedArchive && savedCount === 0) {
            await importedArchive.rollback();
        }
        console.error(`[${MODULE_NAME}] Failed to import CardApp Studio sessions:`, err);
        toastr.error(tFormat('Import failed: ${0}', err?.message || String(err)));
    }
}

/**
 * Create a new session.
 */
async function createNewSession() {
    try {
        // Save current session if it has messages
        if (currentSessionId && conversationMessages.length > 0) {
            const summary = generateSessionSummary(conversationMessages);
            await saveCurrentSession(currentSessionId, conversationMessages, summary);
        }

        // Create new session
        currentSessionId = generateSessionId();
        conversationMessages = [];

        // Clear chat UI
        const chatEl = document.querySelector('[data-studio-chat]');
        if (chatEl) chatEl.innerHTML = '';

        // Update session list
        await renderSessionList();

        toastr.info(t('New session created'));
    } catch (err) {
        console.error(`[${MODULE_NAME}] Failed to create new session:`, err);
        toastr.error(formatSaveSessionsError(err?.reason, err?.hint));
    }
}

/**
 * Load a session by ID.
 * @param {string} sessionId
 */
async function loadSessionById(sessionId) {
    try {
        // Save current session if it has messages
        if (currentSessionId && conversationMessages.length > 0) {
            const summary = generateSessionSummary(conversationMessages);
            await saveCurrentSession(currentSessionId, conversationMessages, summary);
        }

        // Load new session
        const messages = await loadSession(sessionId);
        currentSessionId = sessionId;
        conversationMessages = messages;

        // Clear and re-render chat
        const chatEl = document.querySelector('[data-studio-chat]');
        if (chatEl) {
            chatEl.innerHTML = '';
            for (const msg of conversationMessages) {
                if (msg.role === 'user') {
                    renderChatMessage('user', msg.content, null, msg.attachments);
                } else if (msg.role === 'assistant' && msg.content) {
                    renderChatMessage('assistant', msg.content);
                }
            }
        }

        // Update session list
        await renderSessionList();

        toastr.success(t('Session loaded'));
    } catch (err) {
        toastr.error(tFormat('Load failed: ${0}', err.message));
    }
}

/**
 * Delete one or more sessions by ID with user confirmation.
 * @param {string[]} sessionIds
 * @param {{ isClearAll?: boolean }} [options]
 */
async function deleteSessionsByIds(sessionIds, { isClearAll = false } = {}) {
    const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map(id => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return;
    if (isSending) return;

    const promptMsg = isClearAll
        ? tFormat('Delete all ${0} saved session(s)? This cannot be undone.', ids.length)
        : (ids.length > 1
            ? tFormat('Delete ${0} selected session(s)? This cannot be undone.', ids.length)
            : t('Delete this session?'));
    if (!(await confirmStudioAction(promptMsg))) return;

    try {
        const idSet = new Set(ids);
        const deletingCurrent = Boolean(currentSessionId && idSet.has(currentSessionId));
        const livePaths = deletingCurrent
            ? collectAttachmentPathsFromRecords(conversationMessages, { filter: isAiAttachmentPath })
            : [];
        await deleteSessions(ids, livePaths);
        for (const id of ids) {
            selectedStudioSessionIds.delete(id);
        }

        if (deletingCurrent) {
            currentSessionId = generateSessionId();
            conversationMessages = [];
            const chatEl = document.querySelector('[data-studio-chat]');
            if (chatEl) chatEl.innerHTML = '';
        }

        await renderSessionList();
        toastr.success(ids.length > 1 ? tFormat('Deleted ${0} session(s)', ids.length) : t('Session deleted'));
    } catch (err) {
        toastr.error(tFormat('Delete failed: ${0}', err.message));
    }
}

/**
 * Delete a session by ID.
 * @param {string} sessionId
 */
async function deleteSessionById(sessionId) {
    await deleteSessionsByIds([sessionId]);
}

async function handleAISend() {
    const input = document.querySelector('[data-studio-input]');
    if (!input || !currentCharId) return;
    const userText = input.value.trim();
    const hasPendingImages = Boolean(attachmentTray?.hasItems());
    if ((!userText && !hasPendingImages) || isSending) return;
    isSending = true;
    const controller = new AbortController();
    activeAbortController = controller;
    const turnCharId = currentCharId;
    const turnAvatar = getCurrentAvatar();
    const turnSessionId = currentSessionId;
    const turnMessages = conversationMessages;
    const isCurrentTurnTarget = () => isStudioOpen && currentCharId === turnCharId && currentSessionId === turnSessionId;
    syncComposerState();

    let attachments = [];
    if (hasPendingImages) {
        try {
            attachments = await attachmentTray.commit(
                files => uploadChatAttachments(getContext(), files, { signal: controller.signal }),
            );
        } catch (err) {
            if (activeAbortController === controller) {
                isSending = false;
                activeAbortController = null;
                syncComposerState();
            }
            if (!isAbortError(err, controller.signal) && typeof toastr !== 'undefined') {
                toastr.error(String(err?.message || err));
            }
            return;
        }
    }

    input.value = '';
    renderChatMessage('user', userText, null, attachments);
    let loadingEl = showLoadingMessage();
    const messageCountBefore = turnMessages.length;
    let checkpointChain = Promise.resolve();
    let persistedMsgCount = messageCountBefore;
    const persistIncremental = () => {
        if (!turnCharId || !turnAvatar || !turnSessionId || turnMessages.length === 0 || !isCurrentTurnTarget()) {
            return Promise.resolve();
        }
        const snapshotMsgs = turnMessages.slice();
        const summary = generateSessionSummary(snapshotMsgs);
        const task = checkpointChain.then(async () => {
            if (!isCurrentTurnTarget()) return;
            await saveCurrentSession(turnSessionId, snapshotMsgs, summary, turnAvatar);
            persistedMsgCount = snapshotMsgs.length;
            await renderSessionList();
        });
        checkpointChain = task.catch((cpErr) => {
            console.error(`[${MODULE_NAME}] Incremental session checkpoint failed:`, cpErr);
            if (isCurrentTurnTarget()) {
                toastr?.error?.(formatSaveSessionsError(cpErr?.reason, cpErr?.hint));
            }
        });
        return checkpointChain;
    };
    try {
        // Read prompt & slot settings from CardApp and resolve AI via shared task AI assignment helper.
        const ctx = getContext();
        const cardAppSettings = ensureCardAppSettings(ctx);
        const {
            apiPresetName: apiProfileName,
            llmPresetName,
        } = resolveTaskAiForRole('card-app-studio', {}, ctx);
        const liveCharacter = syncCurrentCharacter();
        const result = await sendAIMessage(turnCharId, turnMessages, userText, {
            abortSignal: controller.signal,
            character: liveCharacter,
            attachments,
            llmPresetName,
            apiPresetName: apiProfileName,
            toolCallRetryMax: cardAppSettings.toolCallRetryMax,
            systemPrompt: cardAppSettings.cardAppStudioSystemPrompt,
            onCheckpoint: () => persistIncremental(),
            onAssistantText: (text) => {
                if (!isCurrentTurnTarget()) return;
                if (loadingEl?.parentNode) loadingEl.remove();
                renderChatMessage('assistant', text);
                loadingEl = showLoadingMessage();
            },
            onToolCall: (name, args, toolResult) => {
                if (!isCurrentTurnTarget()) return;
                let detail = '';
                if (name === TOOL_NAMES.READ_FILE) detail = args.path;
                else if (name === TOOL_NAMES.WRITE_FILE) detail = args.path;
                else if (name === TOOL_NAMES.PATCH_FILE) detail = args.path;
                else if (name === TOOL_NAMES.DELETE_FILE) detail = args.path;
                else if (name === TOOL_NAMES.RENAME_FILE) detail = `${args.from_path} → ${args.to_path}`;
                else if (name === TOOL_NAMES.LIST_FILES) detail = `${toolResult?.files?.length || 0} files`;
                else if (name === TOOL_NAMES.WORLDINFO_CREATE_BOOK) detail = String(args?.book_name || '');
                else if (name === TOOL_NAMES.WORLDINFO_CREATE_ENTRY) detail = `${args?.book_name || '?'} / ${args?.comment || '(new)'}`;
                else if (name === TOOL_NAMES.WORLDINFO_UPDATE_ENTRY) detail = `${args?.book_name || '?'} #${args?.uid ?? '?'}`;
                else if (name === TOOL_NAMES.WORLDINFO_DELETE_ENTRY) detail = `${args?.book_name || '?'} #${args?.uid ?? '?'}`;
                else if (name === TOOL_NAMES.WORLDINFO_REPLACE_ENTRIES) detail = `${args?.book_name || '?'} (${Array.isArray(args?.entries) ? args.entries.length : 0})`;
                else if (name === TOOL_NAMES.REGEX_LIST_SCRIPTS) {
                    const scope = String(args?.scope || 'all');
                    if (scope === 'all') {
                        const cc = toolResult?.character?.length || 0;
                        const gc = toolResult?.global?.length || 0;
                        detail = `character: ${cc}, global: ${gc}`;
                    } else {
                        detail = `${scope}: ${toolResult?.scripts?.length || 0}`;
                    }
                } else if (name === TOOL_NAMES.REGEX_CREATE_SCRIPT) detail = `${args?.scope || '?'} / ${args?.scriptName || '(unnamed)'}`;
                else if (name === TOOL_NAMES.REGEX_UPDATE_SCRIPT) detail = `${args?.scope || '?'} / ${args?.id || '?'}`;
                else if (name === TOOL_NAMES.REGEX_DELETE_SCRIPT) detail = `${args?.scope || '?'} / ${args?.id || '?'}`;
                renderChatMessage('tool', '', { name, detail, ok: toolResult.ok });
            },
            onPendingApproval: isAutoApplyEnabled() ? null : async (batch) => {
                if (!isCurrentTurnTarget() || controller.signal.aborted) return false;
                return await renderPendingApproval(batch, controller.signal);
            },
        });
        if (loadingEl?.parentNode) loadingEl.remove();
        if (isCurrentTurnTarget() && result.modifiedFiles.length > 0) {
            fileList = await fetchFileList(turnCharId);
            const fileListEl = document.querySelector('[data-studio-file-list]');
            if (fileListEl) renderFileList(fileListEl);
            if (currentFile && result.modifiedFiles.includes(currentFile)) await openFile(currentFile);
            await reloadCardApp();
        }
    } catch (err) {
        if (loadingEl?.parentNode) loadingEl.remove();
        if (persistedMsgCount === messageCountBefore && turnMessages.length === messageCountBefore && attachments.length > 0) {
            await cleanupRemovedAttachments(attachments.map(a => a.path));
        }
        if (isCurrentTurnTarget()) {
            renderChatMessage(
                'assistant',
                isAbortError(err, controller.signal)
                    ? t('(Request cancelled)')
                    : tFormat('Error: ${0}', err?.message || String(err)),
            );
        }
    } finally {
        await checkpointChain;
        if (isCurrentTurnTarget()) syncCurrentCharacter();
        // Auto-save conversation with summary before unlocking the composer so
        // an immediate Clear Chat / session switch never races against an in-flight write.
        if (turnCharId && turnAvatar && turnSessionId && turnMessages.length > 0 && isCurrentTurnTarget()) {
            const summary = generateSessionSummary(turnMessages);
            try {
                await saveCurrentSession(turnSessionId, turnMessages, summary, turnAvatar);
                await renderSessionList();
            } catch (err) {
                console.error(`[${MODULE_NAME}] Auto-save session failed:`, err);
                toastr?.error?.(formatSaveSessionsError(err?.reason, err?.hint));
            }
        }
        if (activeAbortController === controller) {
            activeAbortController = null;
            isSending = false;
            syncComposerState();
        }
    }
}

function handleAIStop() {
    if (activeAbortController && !activeAbortController.signal.aborted) {
        activeAbortController.abort();
        syncComposerState();
    }
}

async function handleStudioClick(e) {
    const actionEl = e.target.closest('[data-studio-action]');
    if (!actionEl) return;

    const action = actionEl.dataset.studioAction;
    switch (action) {
        case 'close':
            closeCardAppStudio();
            break;
        case 'save':
            handleSaveCurrentFile();
            break;
        case 'reload':
            reloadCardApp();
            break;
        case 'new-file':
            handleNewFile();
            break;
        case 'send':
            handleAISend();
            break;
        case 'stop':
            handleAIStop();
            break;
        case 'clear-chat': {
            try {
                const livePaths = collectAttachmentPathsFromRecords(conversationMessages, { filter: isAiAttachmentPath });
                if (currentSessionId) {
                    await deleteSession(currentSessionId, livePaths);
                } else {
                    await cleanupRemovedAttachments(livePaths);
                }
                conversationMessages = [];
                currentSessionId = generateSessionId();
                const chatEl = document.querySelector('[data-studio-chat]');
                if (chatEl) chatEl.innerHTML = '';
                await renderSessionList();
            } catch (err) {
                console.error(`[${MODULE_NAME}] Failed to clear studio chat session:`, err);
                toastr.error(tFormat('Delete failed: ${0}', err?.message || String(err)));
            }
            break;
        }
        case 'sessions-toggle':
            toggleSessionsPanel();
            break;
        case 'new-session':
            await createNewSession();
            break;
        case 'import-sessions': {
            const importInput = document.querySelector('[data-studio-import-input]');
            if (importInput && !isSending) importInput.click();
            break;
        }
        case 'export-all-sessions':
            await handleExportStudioSessions(null);
            break;
        case 'export-selected-sessions': {
            if (selectedStudioSessionIds.size > 0) {
                await handleExportStudioSessions([...selectedStudioSessionIds]);
            }
            break;
        }
        case 'export-session': {
            const sessionId = actionEl.dataset.sessionId;
            if (sessionId) await handleExportStudioSessions(sessionId);
            break;
        }
        case 'load-session': {
            const sessionId = actionEl.dataset.sessionId;
            if (sessionId) await loadSessionById(sessionId);
            break;
        }
        case 'delete-session': {
            const sessionId = actionEl.dataset.sessionId;
            if (sessionId) await deleteSessionById(sessionId);
            break;
        }
        case 'delete-selected-sessions': {
            if (selectedStudioSessionIds.size > 0) {
                await deleteSessionsByIds([...selectedStudioSessionIds]);
            }
            break;
        }
        case 'clear-all-sessions': {
            const allSessions = await loadAllSessions().catch(() => []);
            if (allSessions.length > 0) {
                await deleteSessionsByIds(allSessions.map(s => s.id), { isClearAll: true });
            }
            break;
        }
        case 'toggle-session-select': {
            const sessionId = actionEl.dataset.sessionId;
            if (sessionId) {
                if (actionEl.checked) selectedStudioSessionIds.add(sessionId);
                else selectedStudioSessionIds.delete(sessionId);
                await renderSessionList();
            }
            break;
        }
        case 'toggle-select-all-sessions': {
            const allSessions = await loadAllSessions().catch(() => []);
            if (actionEl.checked) {
                for (const s of allSessions) selectedStudioSessionIds.add(s.id);
            } else {
                selectedStudioSessionIds.clear();
            }
            await renderSessionList();
            break;
        }
        case 'clear-session-selection': {
            selectedStudioSessionIds.clear();
            await renderSessionList();
            break;
        }
        case 'refresh-history':
            renderHistory();
            break;
        case 'rollback': {
            const hash = actionEl.dataset.studioHash;
            if (hash) handleRollback(hash);
            break;
        }
        case 'mobile-tab-left':
            setMobileActiveTab('left');
            break;
        case 'mobile-tab-right':
            setMobileActiveTab('right');
            break;
        case 'mobile-tab-preview':
            setMobileActiveTab('preview');
            break;
    }
}

function handleStudioKeydown(e) {
    if (!isStudioOpen) return;

    // Ctrl+S: Save current file
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        handleSaveCurrentFile();
        return;
    }

    // Enter behavior in the AI input is the textarea default (newline).
    // Sending is via the Send button only. Mobile keyboards have no Ctrl key,
    // so an Enter-to-send shortcut here would always lose newlines for
    // touch users.

    // Escape: Close studio (only if not composing, not in a nested dialog/overlay,
    // and not focused in AI input textarea or CM6 editor)
    if (
        e.key === 'Escape'
        && !e.isComposing
        && e.keyCode !== 229
        && !isAnyNativePopupOpen()
        && !getContext()?.Popup?.util?.isPopupOpen?.()
        && !document.querySelector('.lw-dialog-backdrop, .lw-att-lightbox')
        && document.activeElement?.tagName !== 'TEXTAREA'
        && !document.activeElement?.closest('.cm-editor')
    ) {
        closeCardAppStudio();
        return;
    }
}
