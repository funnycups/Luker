import { randomUUID } from 'node:crypto';
import express from 'express';
import { strToU8, zipSync } from 'fflate';
import _ from 'lodash';
import sanitize from 'sanitize-filename';

import { ChatIntegrityConflictError, ChatValidationError } from '../chats/errors.js';
import {
    getChat,
    resolveChatTarget,
    saveChat,
    setChatState,
    deleteChatState,
} from '../chats/service.js';
import {
    loadAllChatSidecars,
    resolveFamilyKey,
} from '../chats/timeline/chat-helpers.js';
import {
    createManualCheckpoint,
    deleteTargetTimeline,
    diffCommits,
    flushTimelineQueue,
    getCommitDetail,
    getOverview,
    getTargetStatus,
    getTimelineGraph,
    getTimelineMindmap,
    getTimeMachineIndex,
    openTimelineDbExportStream,
    reconstructCommit,
    renameBranch,
    resolveFloorSnapshot,
    resolveSnapshotWindow,
    runGc,
    scheduleTimelineSnapshot,
    setTargetBackupEnabled,
    updateCommitMeta,
    updateUserPolicy,
} from '../chats/timeline/index.js';
import { resolveAvailableTargetName, resolveAvatarDirectoryName } from '../chats/transforms.js';
import { ConflictError, InvalidArgumentError, NotFoundError, StorageReadOnlyError } from '../storage/errors.js';
import { getChatRepo, getGroupRepo } from '../storage/index.js';
import { assertSafeRepoName, assertSafeRepoNameShape, stripJsonlExt } from '../storage/name-validation.js';

export const router = express.Router();

const POLICY_ALLOWED_KEYS = new Set([
    'defaultMode',
    'branchDisplayMode',
    'maxPerCardBytes',
    'maxTotalBytes',
    'warmDays',
    'coldDays',
    'autoPruneColdShortBranches',
]);

const EXTERNAL_RESTORE_WARNINGS = Object.freeze([
    '聊天正文、Swipes、变量操作日志与全部 .luker-state.* 扩展状态已随本次回滚恢复；页面重载后 shujuku 将按历史楼层自动重放并对齐托管世界书条目。',
    '全局记忆世界书（如 __MEMORY_GRAPH__）、非托管世界书条目及外置向量索引不会自动回滚，如有需要请手动核对或重建索引。',
]);

function ownerFromRequest(request) {
    const handle = String(request?.user?.profile?.handle || '').trim();
    const directories = request?.user?.directories;
    if (!handle || !directories) {
        return null;
    }
    return { handle, directories };
}

function buildChatTargetArgs(target, chatName = target.chatName) {
    if (target.isGroup) {
        return {
            isGroup: true,
            groupId: chatName,
            parentGroupId: target.familyKey,
        };
    }
    return {
        isGroup: false,
        charDir: target.charDir,
        avatarUrl: target.avatarUrl,
        name: chatName,
    };
}

async function resolveTimelineTarget(owner, body, { requireChatName = false } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new InvalidArgumentError('Request body must be a JSON object.');
    }
    const isGroup = Boolean(body.isGroup ?? body.is_group);
    const rawChatName = body.chatName !== undefined && body.chatName !== null
        ? stripJsonlExt(String(body.chatName).trim())
        : '';
    if (rawChatName) {
        assertSafeRepoNameShape(rawChatName, { field: 'chatName' });
    }
    if (requireChatName && !rawChatName) {
        throw new InvalidArgumentError('Expected chatName.');
    }

    if (isGroup) {
        const rawGroupId = String(body.groupId ?? body.id ?? '').trim();
        let familyKey = rawGroupId;
        if (familyKey) {
            assertSafeRepoNameShape(familyKey, { field: 'groupId' });
        } else if (rawChatName) {
            familyKey = await resolveFamilyKey(owner, { isGroup: true, name: rawChatName });
            assertSafeRepoNameShape(familyKey, { field: 'groupId' });
        } else {
            throw new InvalidArgumentError('Expected groupId.');
        }

        return {
            isGroup: true,
            familyKey,
            chatName: rawChatName,
            charDir: '',
            avatarUrl: '',
        };
    }

    const rawAvatar = String(body.avatarUrl ?? body.avatar_url ?? '').trim();
    const rawCharDir = String(body.charDir ?? body.chName ?? '').trim();
    const familyKey = rawAvatar ? resolveAvatarDirectoryName(rawAvatar) : rawCharDir;
    assertSafeRepoNameShape(familyKey, { field: 'charDir' });

    return {
        isGroup: false,
        familyKey,
        chatName: rawChatName,
        charDir: familyKey,
        avatarUrl: rawAvatar || `${familyKey}.png`,
    };
}

function sanitizePolicyPatch(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new InvalidArgumentError('Expected policy patch object.');
    }
    const patch = {};
    for (const [key, value] of Object.entries(raw)) {
        if (POLICY_ALLOWED_KEYS.has(key)) {
            patch[key] = value;
        }
    }
    return patch;
}

function assertNonEmptyString(value, fieldName) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new InvalidArgumentError(`Expected ${fieldName}.`);
    }
    return value.trim();
}

function parseOptionalPositiveInt(value, fieldName) {
    if (value === undefined || value === null || value === '') return undefined;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 1) {
        throw new InvalidArgumentError(`Expected positive integer for ${fieldName}.`);
    }
    return num;
}

function parseOptionalNonNegativeInt(value, fieldName) {
    if (value === undefined || value === null || value === '') return undefined;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 0) {
        throw new InvalidArgumentError(`Expected non-negative integer for ${fieldName}.`);
    }
    return num;
}

/**
 * 按 UTF-8 字节预算安全截断字符串，绝不劈断多字节中文或 UTF-16 代理对。
 * @param {string} str
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8Bytes(str, maxBytes) {
    const text = String(str ?? '');
    if (maxBytes <= 0 || !text) return '';
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
    let usedBytes = 0;
    let endIdx = 0;
    for (const ch of text) {
        const chBytes = Buffer.byteLength(ch, 'utf8');
        if (usedBytes + chBytes > maxBytes) break;
        usedBytes += chBytes;
        endIdx += ch.length;
    }
    return text.slice(0, endIdx).trimEnd();
}

function formatRestoreTimestamp() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    return `${hh}${mm}`;
}

function buildContentDisposition(filename) {
    const fallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'chat-backup';
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function handleTimelineError(response, error) {
    if (error instanceof ChatIntegrityConflictError) {
        return response.status(409).send({
            error: 'integrity',
            current_integrity: typeof error.currentIntegrity === 'string' ? error.currentIntegrity : '',
        });
    }
    if (error instanceof ConflictError) {
        return response.status(409).send({
            error: error.code || 'conflict',
            details: error.details,
        });
    }
    if (error instanceof NotFoundError || error?.code === 'TIMELINE_NOT_FOUND' || error?.code === 'ENOENT') {
        return response.status(404).send({ error: error.message || 'Not found.' });
    }
    if (error instanceof ChatValidationError) {
        return response.status(error.status).send({ error: error.code });
    }
    if (error instanceof InvalidArgumentError) {
        return response.status(400).send({ error: error.message });
    }
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    if (typeof error?.status === 'number' && error.status >= 400 && error.status < 500) {
        return response.status(error.status).send({ error: error.message || 'Bad request.' });
    }
    console.error('[chat-timeline] route error:', error);
    return response.status(500).send({ error: error?.message || 'Timeline backup operation failed.' });
}

router.post('/policy/get', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const overview = await getOverview(owner);
        return response.json(overview);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/policy/update', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const patch = sanitizePolicyPatch(request.body);
        const policy = await updateUserPolicy(owner, patch);
        return response.json({ ok: true, policy });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/target/toggle', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        if (typeof request.body?.enabled !== 'boolean') {
            throw new InvalidArgumentError('Field "enabled" must be a boolean.');
        }

        const result = await setTargetBackupEnabled(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            enabled: request.body.enabled,
        });

        let finalStatus = result.status;
        if (!request.body.enabled && request.body.clearHistory === true) {
            await deleteTargetTimeline(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
                softDelete: true,
            });
            finalStatus = await getTargetStatus(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
            });
        } else if (request.body.enabled && request.body.captureInitial !== false && target.chatName) {
            const chatArgs = buildChatTargetArgs(target);
            void (async () => {
                try {
                    const chat = await getChat(owner, chatArgs);
                    if (!chat) return;
                    const sidecars = await loadAllChatSidecars(owner, chatArgs, resolveChatTarget);
                    scheduleTimelineSnapshot(owner, {
                        kind: 'write',
                        opReason: 'initial_capture',
                        isGroup: target.isGroup,
                        familyKey: target.familyKey,
                        chatName: target.chatName,
                        charDir: target.charDir,
                        header: chat.header,
                        body: chat.body,
                        integrity: chat.integrity,
                        sidecars,
                    });
                } catch (err) {
                    console.warn('[chat-timeline] initial capture failed:', err);
                }
            })();
        }

        return response.json({
            ok: true,
            policy: result.policy,
            status: finalStatus,
        });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/target/status', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const status = await getTargetStatus(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
        });
        return response.json(status);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/target/delete', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const result = await deleteTargetTimeline(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            softDelete: request.body?.softDelete !== false,
        });
        return response.json({ ok: true, ...result });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/snapshot', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body, { requireChatName: true });
        const chatArgs = buildChatTargetArgs(target);
        const chat = await getChat(owner, chatArgs);
        if (!chat) {
            throw new NotFoundError('chat', { chatName: target.chatName });
        }
        const sidecars = await loadAllChatSidecars(owner, chatArgs, resolveChatTarget);
        const isCheckpoint = Boolean(request.body?.isCheckpoint);
        const label = typeof request.body?.label === 'string' ? request.body.label.trim().slice(0, 120) : '';
        const note = typeof request.body?.note === 'string' ? request.body.note.trim().slice(0, 500) : '';

        scheduleTimelineSnapshot(owner, {
            kind: isCheckpoint ? 'checkpoint' : 'manual',
            forceSnapshot: true,
            pinned: true,
            isCheckpoint,
            label,
            note,
            opReason: isCheckpoint ? 'checkpoint' : 'manual',
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            chatName: target.chatName,
            charDir: target.charDir,
            header: chat.header,
            body: chat.body,
            integrity: chat.integrity,
            sidecars,
        });
        await flushTimelineQueue(owner.handle);

        const status = await getTargetStatus(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
        });
        const graph = await getTimelineGraph(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            chatName: target.chatName,
            limit: 5,
        });
        const latestCommit = Array.isArray(graph?.commits) && graph.commits.length > 0
            ? graph.commits.at(-1)
            : null;
        if (isCheckpoint && latestCommit && (!Array.isArray(graph?.checkpoints) || !graph.checkpoints.some(cp => cp.commitId === latestCommit.id))) {
            await createManualCheckpoint(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
                commitId: latestCommit.id,
                floorIndex: Math.max(0, chat.body.length - 1),
                name: label || `检查点 F${chat.body.length}`,
                note,
            });
        }

        return response.json({
            ok: true,
            commitId: latestCommit?.id || '',
            status,
        });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/graph', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const graph = await getTimelineGraph(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            chatName: target.chatName || undefined,
            mode: request.body?.mode,
            includeStateUpdates: Boolean(request.body?.includeStateUpdates),
            includeAutosave: Boolean(request.body?.includeAutosave),
            limit: request.body?.limit,
        });
        return response.json(graph);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/mindmap', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const [mindmap, status] = await Promise.all([
            getTimelineMindmap(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
            }),
            getTargetStatus(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
            }),
        ]);
        return response.json({ ...mindmap, status });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/floor/preview', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const headCommitId = assertNonEmptyString(request.body?.headCommitId, 'headCommitId');
        const targetFloor = Number(request.body?.targetFloor);
        if (!Number.isInteger(targetFloor) || targetFloor < 1) {
            throw new InvalidArgumentError('Expected positive integer for targetFloor.');
        }
        const rawRadius = request.body?.contextRadius;
        const parsedRadius = rawRadius === undefined || rawRadius === null || rawRadius === ''
            ? 1
            : Number(rawRadius);
        const contextRadius = Number.isFinite(parsedRadius)
            ? Math.min(2, Math.max(0, Math.trunc(parsedRadius)))
            : 1;
        const snapshot = await resolveFloorSnapshot(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            headCommitId,
            targetFloor,
            contextRadius,
        });
        return response.json(snapshot);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/timemachine', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const [index, status] = await Promise.all([
            getTimeMachineIndex(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
            }),
            getTargetStatus(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
            }),
        ]);
        return response.json({ ...index, status });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/snapshot/window', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const headCommitId = assertNonEmptyString(request.body?.headCommitId, 'headCommitId');
        const targetFloor = parseOptionalPositiveInt(request.body?.targetFloor, 'targetFloor');
        const endFloor = parseOptionalPositiveInt(request.body?.endFloor, 'endFloor');
        const rawLimit = request.body?.limit;
        let limit = 12;
        if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
            const parsedLimit = Number(rawLimit);
            if (!Number.isFinite(parsedLimit)) {
                throw new InvalidArgumentError('Expected number for limit.');
            }
            limit = Math.min(30, Math.max(1, Math.trunc(parsedLimit)));
        }
        const includeVersions = request.body?.includeVersions !== false;
        const result = await resolveSnapshotWindow(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            headCommitId,
            targetFloor,
            endFloor,
            limit,
            includeVersions,
        });
        return response.json(result);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/commit/detail', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const commitId = assertNonEmptyString(request.body?.commitId, 'commitId');
        const detailOpts = {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            commitId,
            floorOffset: request.body?.floorOffset,
            floorLimit: request.body?.floorLimit,
        };
        if (typeof request.body?.previewOnly === 'boolean') {
            detailOpts.previewOnly = request.body.previewOnly;
        }
        const detail = await getCommitDetail(owner, detailOpts);
        return response.json(detail);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/commit/update', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const commitId = assertNonEmptyString(request.body?.commitId, 'commitId');
        const commit = await updateCommitMeta(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            commitId,
            pinned: request.body?.pinned,
            label: request.body?.label,
        });
        return response.json({ ok: true, commit });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/commit/diff', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const fromCommitId = assertNonEmptyString(request.body?.fromCommitId, 'fromCommitId');
        const toCommitId = assertNonEmptyString(request.body?.toCommitId, 'toCommitId');
        const diffOpts = {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            fromCommitId,
            toCommitId,
        };
        const rawLimit = request.body?.limit;
        if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '' && typeof rawLimit !== 'boolean') {
            const parsedLimit = Number(rawLimit);
            if (Number.isInteger(parsedLimit) && parsedLimit >= 1) {
                diffOpts.limit = Math.min(100, Math.max(1, parsedLimit));
            }
        }
        const rawOffset = request.body?.offset;
        if (rawOffset !== undefined && rawOffset !== null && rawOffset !== '' && typeof rawOffset !== 'boolean') {
            const parsedOffset = Number(rawOffset);
            if (Number.isInteger(parsedOffset) && parsedOffset >= 0) {
                diffOpts.offset = Math.max(0, parsedOffset);
            }
        }
        if (typeof request.body?.summaryOnly === 'boolean') {
            diffOpts.summaryOnly = request.body.summaryOnly;
        }
        const diff = await diffCommits(owner, diffOpts);
        return response.json(diff);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/checkpoint/create', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const targetFloor = parseOptionalPositiveInt(request.body?.targetFloor, 'targetFloor');
        let commitId = typeof request.body?.commitId === 'string' ? request.body.commitId.trim() : '';
        const headCommitId = typeof request.body?.headCommitId === 'string' ? request.body.headCommitId.trim() : '';
        let floorIndex = request.body?.floorIndex;

        if (targetFloor !== undefined) {
            floorIndex = targetFloor - 1;
            if (headCommitId || !commitId) {
                const lookupHead = headCommitId || commitId;
                if (!lookupHead) {
                    throw new InvalidArgumentError('Expected commitId or headCommitId.');
                }
                const resolved = await resolveFloorSnapshot(owner, {
                    isGroup: target.isGroup,
                    familyKey: target.familyKey,
                    headCommitId: lookupHead,
                    targetFloor,
                    contextRadius: 0,
                });
                commitId = resolved?.exactCommitId || lookupHead;
            }
        }
        if (!commitId) {
            throw new InvalidArgumentError('Expected commitId.');
        }

        const name = assertNonEmptyString(request.body?.name, 'name').slice(0, 120);
        const note = typeof request.body?.note === 'string' ? request.body.note.trim().slice(0, 500) : '';
        const checkpoint = await createManualCheckpoint(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            commitId,
            floorIndex,
            name,
            note,
        });
        return response.json({ ok: true, checkpoint });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/branch/update', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const branchId = assertNonEmptyString(request.body?.branchId, 'branchId');
        const branch = await renameBranch(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            branchId,
            name: request.body?.name,
            isArchived: request.body?.isArchived,
        });
        return response.json({ ok: true, branch });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/restore/new', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const commitId = assertNonEmptyString(request.body?.commitId, 'commitId');
        const targetFloor = parseOptionalPositiveInt(request.body?.targetFloor, 'targetFloor');
        const targetSwipeId = parseOptionalNonNegativeInt(request.body?.targetSwipeId, 'targetSwipeId');
        const reconstructed = await reconstructCommit(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            commitId,
            targetFloor,
            targetSwipeId,
        });
        const bodyMessages = Array.isArray(reconstructed?.body) ? reconstructed.body : [];
        let baseLabel;
        if (typeof request.body?.newChatName === 'string' && request.body.newChatName.trim()) {
            baseLabel = sanitize(stripJsonlExt(request.body.newChatName.trim())).trim();
        } else {
            const restoreSuffix = `[恢复 F${bodyMessages.length} ${formatRestoreTimestamp()}]`;
            const suffixBytes = Buffer.byteLength(` ${restoreSuffix}`, 'utf8');
            // 预留 " (99)" 重名消歧字节，保证拼完后严格 <= 128 UTF-8 字节
            const maxPrefixBytes = Math.max(16, 122 - suffixBytes);
            const rawPrefix = sanitize(stripJsonlExt(String(
                reconstructed?.commit?.chatName || target.chatName || target.familyKey || '',
            ).trim())).trim();
            const safePrefix = truncateUtf8Bytes(rawPrefix, maxPrefixBytes);
            baseLabel = sanitize(`${safePrefix ? `${safePrefix} ` : ''}${restoreSuffix}`).trim();
        }
        if (!baseLabel) {
            throw new InvalidArgumentError('Invalid target chat name.');
        }

        const repo = getChatRepo();
        const finalName = await resolveAvailableTargetName(
            repo,
            owner.handle,
            target.charDir,
            baseLabel,
            { isGroup: target.isGroup },
        );
        assertSafeRepoName(finalName, { field: 'newChatName' });

        const headerClone = _.cloneDeep(reconstructed.header || {});
        if (!_.isObjectLike(headerClone.chat_metadata) || Array.isArray(headerClone.chat_metadata)) {
            headerClone.chat_metadata = {};
        }
        headerClone.chat_metadata.integrity = randomUUID();

        const newChatTarget = buildChatTargetArgs(target, finalName);
        const savedNew = await saveChat(owner, newChatTarget, {
            chatData: [headerClone, ...bodyMessages],
            force: true,
            checkIntegrity: false,
            allowHeaderless: target.isGroup,
            syncGate: false,
            skipTimelineHook: true,
            opReason: 'restore_new',
        });

        const sidecars = reconstructed.sidecars || {};
        const restoredSidecars = {};
        let sidecarCount = 0;
        for (const [namespace, doc] of Object.entries(sidecars)) {
            if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
                await setChatState(owner, newChatTarget, {
                    namespace,
                    data: doc,
                    syncGate: false,
                    skipTimelineHook: true,
                });
                restoredSidecars[namespace] = doc;
                sidecarCount += 1;
            }
        }

        if (target.isGroup && target.familyKey) {
            const groupRepo = getGroupRepo();
            const group = await groupRepo.get(owner.handle, target.familyKey);
            if (group && typeof group === 'object') {
                const existingChats = Array.isArray(group.chats) ? group.chats.map(String) : [];
                if (!existingChats.includes(finalName)) {
                    await groupRepo.save(owner.handle, target.familyKey, {
                        ...group,
                        chats: [...existingChats, finalName],
                    });
                }
            }
        }

        // 在主聊天与全部 sidecars 全部同步落盘后，再以完整 sidecars 提交 1 次干净的时间线快照，避免异步竟态与冗余 state_change 提交。
        headerClone.chat_metadata.integrity = savedNew.integrity;
        scheduleTimelineSnapshot(owner, {
            kind: 'write',
            forceSnapshot: true,
            opReason: 'restore_new',
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            chatName: finalName,
            charDir: target.charDir,
            header: headerClone,
            body: bodyMessages,
            integrity: savedNew.integrity,
            sidecars: restoredSidecars,
            sidecarLoader: async () => restoredSidecars,
            mutationHint: { kind: 'full' },
        });
        await flushTimelineQueue(owner.handle);

        return response.json({
            ok: true,
            fileName: `${finalName}.jsonl`,
            fileId: finalName,
            floorCount: bodyMessages.length,
            sidecarCount,
            exactStateMatch: reconstructed?.exactStateMatch !== undefined
                ? Boolean(reconstructed.exactStateMatch)
                : true,
        });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/restore/in-place', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body, { requireChatName: true });
        const commitId = assertNonEmptyString(request.body?.commitId, 'commitId');
        const targetFloor = parseOptionalPositiveInt(request.body?.targetFloor, 'targetFloor');
        const targetSwipeId = parseOptionalNonNegativeInt(request.body?.targetSwipeId, 'targetSwipeId');
        const expectedIntegrity = typeof request.body?.expectedIntegrity === 'string'
            ? request.body.expectedIntegrity.trim()
            : '';

        await flushTimelineQueue(owner.handle);

        const chatArgs = buildChatTargetArgs(target);
        const currentChat = await getChat(owner, chatArgs);
        if (expectedIntegrity) {
            const actualIntegrity = String(currentChat?.integrity || '');
            if (!currentChat || actualIntegrity !== expectedIntegrity) {
                return response.status(409).send({
                    error: 'integrity',
                    current_integrity: actualIntegrity,
                });
            }
        }

        let safetyCommitId = '';
        if (currentChat) {
            const currentSidecars = await loadAllChatSidecars(owner, chatArgs, resolveChatTarget);
            scheduleTimelineSnapshot(owner, {
                kind: 'write',
                pinned: true,
                label: '回滚前自动快照',
                opReason: 'pre_restore',
                isGroup: target.isGroup,
                familyKey: target.familyKey,
                chatName: target.chatName,
                charDir: target.charDir,
                header: currentChat.header,
                body: currentChat.body,
                integrity: currentChat.integrity,
                sidecars: currentSidecars,
            });
            await flushTimelineQueue(owner.handle);
            const recentGraph = await getTimelineGraph(owner, {
                isGroup: target.isGroup,
                familyKey: target.familyKey,
                chatName: target.chatName,
                limit: 10,
            });
            const commits = Array.isArray(recentGraph?.commits) ? recentGraph.commits : [];
            const preRestoreCommit = [...commits].reverse().find(c => c?.opReason === 'pre_restore');
            safetyCommitId = preRestoreCommit?.id || commits.at(-1)?.id || '';
        }

        const reconstructed = await reconstructCommit(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            commitId,
            targetFloor,
            targetSwipeId,
        });
        const bodyMessages = Array.isArray(reconstructed?.body) ? reconstructed.body : [];
        const targetHeader = _.cloneDeep(reconstructed.header || {});
        if (!_.isObjectLike(targetHeader.chat_metadata) || Array.isArray(targetHeader.chat_metadata)) {
            targetHeader.chat_metadata = {};
        }
        if (expectedIntegrity) {
            targetHeader.chat_metadata.integrity = expectedIntegrity;
        } else {
            delete targetHeader.chat_metadata.integrity;
        }

        const saved = await saveChat(owner, chatArgs, {
            chatData: [targetHeader, ...bodyMessages],
            force: !expectedIntegrity,
            checkIntegrity: Boolean(expectedIntegrity),
            allowHeaderless: target.isGroup,
            syncGate: false,
            skipTimelineHook: true,
            opReason: 'restore_in_place',
        });

        const repo = getChatRepo();
        const existingNamespaces = await repo.listStateNamespaces(
            owner.handle,
            target.charDir,
            target.chatName,
            { isGroup: target.isGroup, groupId: target.isGroup ? target.chatName : undefined },
        );
        const targetSidecars = reconstructed.sidecars || {};
        const restoredSidecars = {};
        let removedSidecarCount = 0;
        let restoredSidecarCount = 0;

        for (const ns of existingNamespaces) {
            if (!Object.hasOwn(targetSidecars, ns)) {
                await deleteChatState(owner, chatArgs, ns, { syncGate: false, skipTimelineHook: true });
                removedSidecarCount += 1;
            }
        }

        for (const [namespace, doc] of Object.entries(targetSidecars)) {
            if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
                await setChatState(owner, chatArgs, {
                    namespace,
                    data: doc,
                    syncGate: false,
                    skipTimelineHook: true,
                });
                restoredSidecars[namespace] = doc;
                restoredSidecarCount += 1;
            }
        }

        targetHeader.chat_metadata.integrity = saved.integrity;
        scheduleTimelineSnapshot(owner, {
            kind: 'write',
            forceSnapshot: true,
            pinned: true,
            label: '回滚后快照',
            opReason: 'restore_in_place',
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            chatName: target.chatName,
            charDir: target.charDir,
            header: targetHeader,
            body: bodyMessages,
            integrity: saved.integrity,
            sidecars: restoredSidecars,
            sidecarLoader: async () => restoredSidecars,
            mutationHint: { kind: 'full' },
        });
        await flushTimelineQueue(owner.handle);

        return response.json({
            ok: true,
            integrity: saved.integrity,
            floorCount: bodyMessages.length,
            safetyCommitId,
            restoredSidecarCount,
            removedSidecarCount,
            exactStateMatch: reconstructed?.exactStateMatch !== undefined
                ? Boolean(reconstructed.exactStateMatch)
                : true,
            externalWarnings: EXTERNAL_RESTORE_WARNINGS,
        });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/export', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const commitId = assertNonEmptyString(request.body?.commitId, 'commitId');
        const targetFloor = parseOptionalPositiveInt(request.body?.targetFloor, 'targetFloor');
        const targetSwipeId = parseOptionalNonNegativeInt(request.body?.targetSwipeId, 'targetSwipeId');
        const format = request.body?.format === 'zip' ? 'zip' : 'jsonl';

        const reconstructed = await reconstructCommit(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            commitId,
            targetFloor,
            targetSwipeId,
        });
        const bodyMessages = Array.isArray(reconstructed?.body) ? reconstructed.body : [];
        const baseName = sanitize(`${reconstructed?.commit?.chatName || target.chatName || target.familyKey}_F${bodyMessages.length}_${commitId.slice(0, 8)}`) || 'chat-timeline';
        const jsonlLines = [reconstructed.header || {}, ...bodyMessages].map(item => JSON.stringify(item));
        const jsonlText = `${jsonlLines.join('\n')}\n`;

        if (format === 'zip') {
            const sidecars = reconstructed.sidecars || {};
            const files = {
                'chat.jsonl': strToU8(jsonlText),
                'manifest.json': strToU8(JSON.stringify({
                    exportedAt: new Date().toISOString(),
                    commitId,
                    isGroup: target.isGroup,
                    familyKey: target.familyKey,
                    chatName: reconstructed?.commit?.chatName || target.chatName || '',
                    floorCount: bodyMessages.length,
                    sidecarNamespaces: Object.keys(sidecars),
                }, null, 2)),
            };
            for (const [ns, doc] of Object.entries(sidecars)) {
                const safeNs = sanitize(ns) || 'state';
                files[`sidecars/${safeNs}.json`] = strToU8(JSON.stringify(doc, null, 2));
            }
            const zipLevel = Buffer.byteLength(jsonlText, 'utf8') > 32 * 1024 * 1024 ? 1 : 6;
            const zipped = zipSync(files, { level: zipLevel });
            response.setHeader('Content-Type', 'application/zip');
            response.setHeader('Content-Disposition', buildContentDisposition(`${baseName}.zip`));
            return response.status(200).send(Buffer.from(zipped.buffer, zipped.byteOffset, zipped.byteLength));
        }

        response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        response.setHeader('Content-Disposition', buildContentDisposition(`${baseName}.jsonl`));
        return response.status(200).send(jsonlText);
    } catch (error) {
        return handleTimelineError(response, error);
    }
});

router.post('/export-db', async (request, response) => {
    let exporter = null;
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        exporter = await openTimelineDbExportStream(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
        });
        const { filename, sizeBytes, stream, cleanup } = exporter;
        response.setHeader('Content-Type', 'application/x-sqlite3');
        response.setHeader('Content-Disposition', buildContentDisposition(filename));
        if (Number.isFinite(sizeBytes) && sizeBytes >= 0) {
            response.setHeader('Content-Length', String(sizeBytes));
        }
        const finalize = () => {
            void cleanup();
        };
        response.once('close', finalize);
        response.once('finish', finalize);
        stream.once('error', () => {
            void cleanup();
            if (!response.headersSent) {
                response.sendStatus(500);
            } else if (!response.destroyed) {
                response.destroy();
            }
        });
        return stream.pipe(response);
    } catch (error) {
        if (exporter?.cleanup) {
            await exporter.cleanup().catch(() => {});
        }
        return handleTimelineError(response, error);
    }
});

router.post('/gc', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (!owner) return response.sendStatus(401);
        const target = await resolveTimelineTarget(owner, request.body);
        const rawMaxBytes = request.body?.maxBytes;
        let maxBytes;
        if (rawMaxBytes !== undefined && rawMaxBytes !== null && rawMaxBytes !== '') {
            const parsedMaxBytes = Number(rawMaxBytes);
            if (!Number.isInteger(parsedMaxBytes) || parsedMaxBytes < 1024 * 1024) {
                throw new InvalidArgumentError('Expected integer >= 1048576 for maxBytes.');
            }
            maxBytes = parsedMaxBytes;
        }
        const result = await runGc(owner, {
            isGroup: target.isGroup,
            familyKey: target.familyKey,
            aggressive: Boolean(request.body?.aggressive),
            maxBytes,
        });
        return response.json({ ok: true, ...result });
    } catch (error) {
        return handleTimelineError(response, error);
    }
});
