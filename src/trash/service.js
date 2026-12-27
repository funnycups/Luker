import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import writeFileAtomic from 'write-file-atomic';

import { invalidateAllCharacterCaches } from '../characters/cache.js';
import {
    readCharacterChatPointer,
    readCharacterDedicatedPersonas,
    resolveCharacterCardPath,
    writeCharacterChatPointer,
    writeCharacterDedicatedPersonas,
} from '../characters/chat-pointer.js';
import { withCharacterFileLocks } from '../characters/locks.js';
import { invalidateRecentChatIndex } from '../chats/recent-index.js';
import { invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import {
    getChatRepo,
    getGroupRepo,
    getNamedDocRepo,
    getPresetRepo,
    getSettingsRepo,
    getStorageEngine,
    getWorldInfoRepo,
    isStorageInitialized,
} from '../storage/index.js';
import { decodeJsonPointer } from '../storage/json-pointer.js';
import {
    cloneJsonRecord as cloneJson,
    encodeJsonPointerSegment,
    isPlainRecord as isPlainObject,
} from '../storage/json-utils.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable, isReadOnly } from '../storage/read-only-mode.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { BUCKET_TO_DIR } from '../storage/repositories/named-doc-repo.js';
import { PRESET_FOLDER_BY_API_ID } from '../storage/repositories/preset-repo.js';
import { withCompositeWorldMutation, withWorldReferenceOperation } from '../storage/world-reference-coordination.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { getUserDirectories } from '../users/directories.js';
import { isPathUnderParent, resolvePathWithinParent } from '../util.js';
import {
    TrashConflictError,
    TrashError,
    TrashNotFoundError,
    TrashValidationError,
} from './errors.js';

/** Default retention window (10 minutes) for staged short-term trash entries. */
export const TRASH_TTL_MS = 10 * 60 * 1000;

const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1000;
const MANIFEST_FILENAME = 'manifest.json';
const FILES_DIRNAME = 'files';

const VALID_TRASH_KINDS = new Set([
    'character',
    'chat',
    'group_chat',
    'group',
    'world_info',
    'preset',
    'theme',
    'quick_reply',
    'named_doc',
]);

const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_POINTER_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** @type {Map<string, Promise<void>>} */
const trashTokenQueues = new Map();

function assertValidHandle(rawHandle) {
    if (typeof rawHandle !== 'string') {
        throw new TrashValidationError('Invalid trash owner handle.');
    }
    const handle = rawHandle.trim();
    if (!handle || handle !== rawHandle || handle === '.' || handle === '..' || handle.includes('..') || /[/\\\x00]/.test(handle)) {
        throw new TrashValidationError('Invalid trash owner handle.');
    }
    return handle;
}

function assertValidTokenId(rawTokenId) {
    if (typeof rawTokenId !== 'string' || !SAFE_TOKEN_RE.test(rawTokenId) || rawTokenId.includes('..')) {
        throw new TrashValidationError('Invalid trash tokenId.');
    }
    return rawTokenId;
}

function resolveOwnerHandle(owner) {
    const raw = owner?.handle ?? owner?.profile?.handle;
    return assertValidHandle(raw);
}

export function resolveOwnerDirectories(owner) {
    if (owner?.directories && typeof owner.directories === 'object') {
        return owner.directories;
    }
    const rawHandle = owner?.handle ?? owner?.profile?.handle;
    const handle = typeof rawHandle === 'string' ? rawHandle.trim() : '';
    if (!handle || handle === '.' || handle === '..' || handle.includes('..') || /[/\\\x00]/.test(handle)) {
        return null;
    }
    if (isStorageInitialized()) {
        const engine = getStorageEngine();
        if (typeof engine?._directoriesByHandle === 'function') {
            const engineDirs = engine._directoriesByHandle(handle);
            if (engineDirs && typeof engineDirs === 'object') {
                return engineDirs;
            }
        }
    }
    if (typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.trim().length > 0) {
        const fallbackDirs = getUserDirectories(handle);
        if (fallbackDirs && typeof fallbackDirs === 'object') {
            return fallbackDirs;
        }
    }
    return null;
}

export function resolveOwnerUserRoot(owner) {
    const directRoot = resolveOwnerDirectories(owner)?.root;
    if (typeof directRoot === 'string' && directRoot.trim().length > 0 && !directRoot.includes('\0')) {
        return directRoot;
    }
    const rawHandle = owner?.handle ?? owner?.profile?.handle;
    const handle = typeof rawHandle === 'string' ? rawHandle.trim() : '';
    if (!handle || handle === '.' || handle === '..' || handle.includes('..') || /[/\\\x00]/.test(handle)) {
        return null;
    }
    if (typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.trim().length > 0) {
        const fallbackRoot = getUserDirectories(handle)?.root;
        if (typeof fallbackRoot === 'string' && fallbackRoot.trim().length > 0 && !fallbackRoot.includes('\0')) {
            return fallbackRoot;
        }
    }
    return null;
}

function resolveRequiredOwnerUserRoot(owner) {
    if (owner?.directories !== undefined) {
        const explicitRoot = owner.directories?.root;
        if (typeof explicitRoot !== 'string' || !explicitRoot.trim() || explicitRoot.includes('\0')) {
            throw new TrashValidationError('Invalid trash owner: missing user root directory.');
        }
        return explicitRoot;
    }
    const inferredRoot = resolveOwnerUserRoot(owner);
    if (typeof inferredRoot !== 'string' || !inferredRoot.trim() || inferredRoot.includes('\0')) {
        throw new TrashValidationError('Invalid trash owner: missing user root directory.');
    }
    return inferredRoot;
}

function resolveDataRootFromOwnerOrRoot(ownerOrRoot) {
    if (typeof ownerOrRoot === 'string') {
        if (!ownerOrRoot.trim() || ownerOrRoot.includes('\0')) {
            throw new TrashValidationError('Invalid trash data root.');
        }
        return path.resolve(ownerOrRoot);
    }
    const directRoot = ownerOrRoot?.directories?.root ?? ownerOrRoot?.root;
    const userRoot = (typeof directRoot === 'string' && directRoot.trim() && !directRoot.includes('\0'))
        ? directRoot
        : (ownerOrRoot?.directories === undefined ? resolveOwnerUserRoot(ownerOrRoot) : null);
    if (typeof userRoot !== 'string' || !userRoot.trim() || userRoot.includes('\0')) {
        throw new TrashValidationError('Invalid trash owner: missing user root directory.');
    }
    return path.resolve(userRoot, '..');
}

/**
 * Resolves the per-user trash root directory (`<dataRoot>/_trash/<handle>`) outside `owner.directories.root`.
 * Rejects any handle or root path that could escape `<dataRoot>/_trash`.
 * @param {object} owner User owner `{ handle | profile.handle, directories?: { root } }`
 * @returns {string} Absolute path to `<dataRoot>/_trash/<handle>`
 */
export function resolveUserTrashRoot(owner) {
    const handle = resolveOwnerHandle(owner);
    const userRoot = resolveRequiredOwnerUserRoot(owner);
    const resolvedUserRoot = path.resolve(userRoot);
    const dataRoot = path.resolve(resolvedUserRoot, '..');
    const trashBase = path.resolve(dataRoot, '_trash');
    const userTrashRoot = path.resolve(trashBase, handle);
    if (path.dirname(userTrashRoot) !== trashBase || !isPathUnderParent(trashBase, userTrashRoot)) {
        throw new TrashValidationError('Invalid trash root path.');
    }
    if (userTrashRoot === resolvedUserRoot || isPathUnderParent(resolvedUserRoot, userTrashRoot)) {
        throw new TrashValidationError('Trash root must reside outside user root.');
    }
    return userTrashRoot;
}

function resolveTrashEntryDir(owner, tokenId) {
    const handle = resolveOwnerHandle(owner);
    const userTrashRoot = resolveUserTrashRoot(owner);
    const safeTokenId = assertValidTokenId(tokenId);
    const entryDir = path.resolve(userTrashRoot, safeTokenId);
    if (path.dirname(entryDir) !== userTrashRoot || !isPathUnderParent(userTrashRoot, entryDir)) {
        throw new TrashValidationError('Trash tokenId escapes user trash directory.');
    }
    return { handle, userTrashRoot, tokenId: safeTokenId, entryDir };
}

async function withTrashTokenLock(handle, tokenId, task) {
    const key = `${handle}\0${tokenId}`;
    const previous = trashTokenQueues.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const current = previous.then(() => gate);
    trashTokenQueues.set(key, current);
    await previous;
    try {
        return await task();
    } finally {
        release();
        if (trashTokenQueues.get(key) === current) {
            trashTokenQueues.delete(key);
        }
    }
}

export async function withOptionalSyncGate(owner, syncGate, task, gateOptions = undefined) {
    if (syncGate === false) {
        return task();
    }
    const userRoot = resolveOwnerUserRoot(owner);
    if (typeof userRoot === 'string' && userRoot.length > 0) {
        const handle = String(owner?.handle ?? owner?.profile?.handle ?? '').trim() || null;
        return gateOptions !== undefined
            ? runGatedWrite({ userRoot, handle }, task, gateOptions)
            : runGatedWrite({ userRoot, handle }, task);
    }
    return task();
}

async function movePathCrossDevice(src, dst) {
    try {
        await fs.promises.rename(src, dst);
    } catch (err) {
        if (err?.code !== 'EXDEV') {
            throw err;
        }
        try {
            await fs.promises.cp(src, dst, {
                recursive: true,
                preserveTimestamps: true,
                verbatimSymlinks: true,
            });
        } catch (cpErr) {
            await fs.promises.rm(dst, { recursive: true, force: true }).catch(() => {});
            throw cpErr;
        }
        await fs.promises.rm(src, { recursive: true, force: true });
    }
}

async function pathExists(targetPath) {
    try {
        await fs.promises.lstat(targetPath);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

async function resolveNearestExistingRealPath(targetPath) {
    let cursor = path.resolve(targetPath);
    const missingParts = [];
    while (true) {
        try {
            const real = await fs.promises.realpath(cursor);
            return missingParts.length === 0 ? real : path.resolve(real, ...missingParts.reverse());
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                throw error;
            }
            const parent = path.dirname(cursor);
            if (parent === cursor) {
                return path.resolve(targetPath);
            }
            missingParts.push(path.basename(cursor));
            cursor = parent;
        }
    }
}

async function assertMovePathWithinUserRoot(resolvedUserRoot, rawFrom) {
    if (typeof rawFrom !== 'string' || !rawFrom || rawFrom.includes('\0') || !path.isAbsolute(rawFrom)) {
        throw new TrashValidationError('Invalid fsMove source path: expected an absolute path.');
    }
    const resolvedFrom = path.resolve(rawFrom);
    if (resolvedFrom === resolvedUserRoot || !isPathUnderParent(resolvedUserRoot, resolvedFrom)) {
        throw new TrashValidationError(`fsMove path escapes user root: ${rawFrom}`);
    }
    if (await pathExists(resolvedUserRoot)) {
        const realUserRoot = await fs.promises.realpath(resolvedUserRoot);
        const realParent = await resolveNearestExistingRealPath(path.dirname(resolvedFrom));
        if (realParent !== realUserRoot && !isPathUnderParent(realUserRoot, realParent)) {
            throw new TrashValidationError(`fsMove parent escapes user root via symlink: ${rawFrom}`);
        }
    }
    return resolvedFrom;
}

function buildTrashRelativePath(index, resolvedFrom, rawTrashRelPath, filesDir) {
    if (rawTrashRelPath !== undefined && rawTrashRelPath !== null) {
        if (typeof rawTrashRelPath !== 'string' || !rawTrashRelPath.trim() || rawTrashRelPath.includes('\0') || path.isAbsolute(rawTrashRelPath)) {
            throw new TrashValidationError('Invalid fsMove trashRelPath.');
        }
        const resolved = resolvePathWithinParent(filesDir, rawTrashRelPath);
        if (!resolved || resolved === path.resolve(filesDir)) {
            throw new TrashValidationError('fsMove trashRelPath escapes trash entry files directory.');
        }
        return path.relative(filesDir, resolved).split(path.sep).join('/');
    }
    const base = path.basename(resolvedFrom).replace(/[^A-Za-z0-9._-]/g, '_') || 'item';
    return `${index}/${base}`;
}

function assertSafeRepoSegment(value, label) {
    if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..' || /[/\\\x00]/.test(value)) {
        throw new TrashValidationError(`Invalid ${label} in repoRecords.`);
    }
    return value.trim();
}

function normalizeRepoRecord(raw, index) {
    if (!isPlainObject(raw)) {
        throw new TrashValidationError(`repoRecords[${index}] must be an object.`);
    }
    const kind = String(raw.kind || '').trim();
    if (kind === 'chat' || kind === 'group_chat') {
        const isGroup = kind === 'group_chat' || Boolean(raw.isGroup);
        const rawName = stripJsonlExt(String(raw.name ?? raw.groupId ?? ''));
        const name = assertSafeRepoSegment(rawName, 'chat.name');
        const groupId = isGroup
            ? assertSafeRepoSegment(stripJsonlExt(String(raw.groupId ?? raw.name ?? '')), 'chat.groupId')
            : undefined;
        const charDir = isGroup ? '' : assertSafeRepoSegment(String(raw.charDir ?? ''), 'chat.charDir');
        const record = raw.record ?? raw.doc;
        if (!isPlainObject(record) || !isPlainObject(record.header) || !Array.isArray(record.body)) {
            throw new TrashValidationError(`repoRecords[${index}] chat record must contain header object and body array.`);
        }
        const rawStates = raw.states ?? raw.sidecars;
        if (rawStates !== undefined && !isPlainObject(rawStates)) {
            throw new TrashValidationError(`repoRecords[${index}] chat states must be an object map.`);
        }
        return {
            kind: isGroup ? 'group_chat' : 'chat',
            isGroup,
            charDir,
            name,
            groupId,
            record: cloneJson({
                header: record.header,
                body: record.body,
                integrity: record.integrity,
                updatedAt: record.updatedAt,
                createdAt: record.createdAt,
            }),
            states: rawStates ? cloneJson(rawStates) : {},
        };
    }

    if (kind === 'group') {
        const doc = cloneJson(raw.doc ?? raw.record);
        if (!isPlainObject(doc)) {
            throw new TrashValidationError(`repoRecords[${index}] group doc must be an object.`);
        }
        const id = assertSafeRepoSegment(String(raw.id ?? doc.id ?? ''), 'group.id');
        return { kind: 'group', id, doc };
    }

    if (kind === 'world_info') {
        const name = assertSafeRepoSegment(String(raw.name ?? ''), 'world_info.name');
        const doc = cloneJson(raw.doc ?? raw.record);
        if (!isPlainObject(doc) || !isPlainObject(doc.entries)) {
            throw new TrashValidationError(`repoRecords[${index}] world_info doc must contain an entries object.`);
        }
        return { kind: 'world_info', name, doc };
    }

    if (kind === 'preset') {
        const apiId = String(raw.apiId || '').trim();
        if (!Object.prototype.hasOwnProperty.call(PRESET_FOLDER_BY_API_ID, apiId)) {
            throw new TrashValidationError(`repoRecords[${index}] preset has invalid apiId.`);
        }
        const name = assertSafeRepoSegment(String(raw.name ?? ''), 'preset.name');
        const doc = cloneJson(raw.doc ?? raw.record);
        if (!isPlainObject(doc)) {
            throw new TrashValidationError(`repoRecords[${index}] preset doc must be an object.`);
        }
        const rawStates = raw.states ?? raw.sidecars;
        if (rawStates !== undefined && !isPlainObject(rawStates)) {
            throw new TrashValidationError(`repoRecords[${index}] preset states must be an object map.`);
        }
        return {
            kind: 'preset',
            apiId,
            name,
            doc,
            states: rawStates ? cloneJson(rawStates) : {},
        };
    }

    if (kind === 'preset_state') {
        const apiId = String(raw.apiId || '').trim();
        if (!Object.prototype.hasOwnProperty.call(PRESET_FOLDER_BY_API_ID, apiId)) {
            throw new TrashValidationError(`repoRecords[${index}] preset_state has invalid apiId.`);
        }
        const name = assertSafeRepoSegment(String(raw.name ?? ''), 'preset_state.name');
        const rawStates = raw.states ?? raw.sidecars;
        if (!isPlainObject(rawStates)) {
            throw new TrashValidationError(`repoRecords[${index}] preset_state states must be an object map.`);
        }
        return {
            kind: 'preset_state',
            apiId,
            name,
            states: cloneJson(rawStates),
        };
    }

    if (kind === 'theme' || kind === 'quick_reply' || kind === 'named_doc' || kind === 'named-doc') {
        const defaultBucket = kind === 'theme' ? 'themes' : (kind === 'quick_reply' ? 'quickReplies' : '');
        const bucket = String(raw.bucket || defaultBucket).trim();
        if (!Object.prototype.hasOwnProperty.call(BUCKET_TO_DIR, bucket)) {
            throw new TrashValidationError(`repoRecords[${index}] named-doc has invalid bucket.`);
        }
        const name = assertSafeRepoSegment(String(raw.name ?? ''), `${kind}.name`);
        const doc = cloneJson(raw.doc ?? raw.record);
        if (!isPlainObject(doc)) {
            throw new TrashValidationError(`repoRecords[${index}] ${kind} doc must be an object.`);
        }
        return {
            kind: kind === 'theme' ? 'theme' : (kind === 'quick_reply' ? 'quick_reply' : 'named_doc'),
            bucket,
            name,
            doc,
        };
    }

    throw new TrashValidationError(`repoRecords[${index}] has unsupported kind "${kind}".`);
}

function normalizeStringList(raw) {
    if (!Array.isArray(raw)) {
        return [];
    }
    return raw.filter((item) => typeof item === 'string' && item.length > 0);
}

function normalizeGroupMemberRollback(raw) {
    if (raw == null) {
        return [];
    }
    const list = Array.isArray(raw) ? raw : [raw];
    return list.map((entry, index) => {
        if (!isPlainObject(entry)) {
            throw new TrashValidationError(`groupMemberRollback[${index}] must be an object.`);
        }
        const groupId = assertSafeRepoSegment(String(entry.groupId ?? entry.id ?? ''), 'groupMemberRollback.groupId');
        const members = normalizeStringList(entry.members);
        const disabledMembers = normalizeStringList(entry.disabled_members ?? entry.disabledMembers);
        const chats = normalizeStringList(entry.chats);
        const rawChatId = entry.chat_id ?? entry.chatId;
        const chatId = typeof rawChatId === 'string' && rawChatId.trim() ? rawChatId.trim() : undefined;
        const rawReplacedChatId = entry.replacedChatId ?? entry.replaced_chat_id;
        const replacedChatId = typeof rawReplacedChatId === 'string' ? rawReplacedChatId.trim() : undefined;
        return {
            groupId,
            members,
            disabled_members: disabledMembers,
            chats,
            ...(chatId !== undefined ? { chat_id: chatId } : {}),
            ...(replacedChatId !== undefined ? { replacedChatId } : {}),
        };
    });
}

function normalizeCharacterPointerRollback(raw) {
    if (raw == null) {
        return [];
    }
    const list = Array.isArray(raw) ? raw : [raw];
    return list.map((entry, index) => {
        if (!isPlainObject(entry)) {
            throw new TrashValidationError(`characterPointerRollback[${index}] must be an object.`);
        }
        const avatarUrl = assertSafeRepoSegment(String(entry.avatarUrl ?? entry.avatar ?? ''), 'characterPointerRollback.avatarUrl');
        if (typeof entry.previousChat !== 'string') {
            throw new TrashValidationError(`characterPointerRollback[${index}].previousChat must be a string.`);
        }
        const replacedChat = entry.replacedChat !== undefined ? String(entry.replacedChat) : undefined;
        return {
            avatarUrl,
            previousChat: entry.previousChat,
            ...(replacedChat !== undefined ? { replacedChat } : {}),
        };
    });
}

function normalizeCharacterDedicatedPersonaLorebookRollback(raw) {
    if (raw == null) {
        return [];
    }
    const list = Array.isArray(raw) ? raw : [raw];
    return list.map((item, index) => {
        if (!isPlainObject(item)) {
            throw new TrashValidationError(`characterDedicatedPersonaLorebookRollback[${index}] must be an object.`);
        }
        const avatarUrl = assertSafeRepoSegment(
            String(item.avatarUrl ?? item.avatar ?? ''),
            'characterDedicatedPersonaLorebookRollback.avatarUrl',
        );
        if (!Array.isArray(item.entries) || item.entries.length === 0) {
            throw new TrashValidationError(`characterDedicatedPersonaLorebookRollback[${index}].entries must be a non-empty array.`);
        }
        const entries = item.entries.map((entry, entryIdx) => {
            if (!isPlainObject(entry)) {
                throw new TrashValidationError(`characterDedicatedPersonaLorebookRollback[${index}].entries[${entryIdx}] must be an object.`);
            }
            const avatar = String(entry.avatar ?? '').trim();
            const previousLorebook = String(entry.previousLorebook ?? '').trim();
            if (!avatar || !previousLorebook) {
                throw new TrashValidationError(`characterDedicatedPersonaLorebookRollback[${index}].entries[${entryIdx}] requires avatar and previousLorebook.`);
            }
            return { avatar, previousLorebook };
        });
        return { avatarUrl, entries };
    });
}

function decodeAndValidatePointer(rawPath, label) {
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) {
        throw new TrashValidationError(`${label} must be a non-empty JSON Pointer starting with "/".`);
    }
    let segments;
    try {
        segments = decodeJsonPointer(rawPath);
    } catch (err) {
        throw new TrashValidationError(`${label} has invalid JSON Pointer: ${err.message}`);
    }
    if (segments.length === 0) {
        throw new TrashValidationError(`${label} cannot target document root.`);
    }
    for (const seg of segments) {
        if (UNSAFE_POINTER_SEGMENTS.has(seg)) {
            throw new TrashValidationError(`${label} contains unsafe segment "${seg}".`);
        }
    }
    return segments;
}

function formatJsonPointer(segments) {
    return segments.length === 0
        ? ''
        : `/${segments.map(encodeJsonPointerSegment).join('/')}`;
}

function normalizeSettingsRollback(raw) {
    if (raw == null) {
        return [];
    }
    const list = Array.isArray(raw)
        ? raw
        : (isPlainObject(raw) && Array.isArray(raw.rules) ? raw.rules : null);
    if (!Array.isArray(list)) {
        throw new TrashValidationError('settingsRollback must be an array of rollback rules.');
    }

    return list.map((rule, index) => {
        if (!isPlainObject(rule)) {
            throw new TrashValidationError(`settingsRollback[${index}] must be an object.`);
        }
        const rawType = String(rule.type || '').trim();
        if (rawType === 'map_entry') {
            decodeAndValidatePointer(rule.path, `settingsRollback[${index}].path`);
            if (typeof rule.key !== 'string' || !rule.key || UNSAFE_POINTER_SEGMENTS.has(rule.key)) {
                throw new TrashValidationError(`settingsRollback[${index}].key must be a safe non-empty string.`);
            }
            return {
                type: 'map_entry',
                path: rule.path,
                key: rule.key,
                value: cloneJson(rule.value),
                overwrite: Boolean(rule.overwrite),
            };
        }
        if (rawType === 'array_item') {
            decodeAndValidatePointer(rule.path, `settingsRollback[${index}].path`);
            const matchBy = Array.isArray(rule.matchBy)
                ? rule.matchBy.map(String)
                : (typeof rule.matchBy === 'string' && rule.matchBy ? rule.matchBy : undefined);
            const mergeArrayField = typeof rule.mergeArrayField === 'string' && rule.mergeArrayField
                ? rule.mergeArrayField
                : undefined;
            if (mergeArrayField && UNSAFE_POINTER_SEGMENTS.has(mergeArrayField)) {
                throw new TrashValidationError(`settingsRollback[${index}].mergeArrayField is unsafe.`);
            }
            return {
                type: 'array_item',
                path: rule.path,
                value: cloneJson(rule.value),
                ...(Number.isInteger(rule.index) && rule.index >= 0 ? { index: rule.index } : {}),
                ...(matchBy !== undefined ? { matchBy } : {}),
                ...(mergeArrayField !== undefined ? { mergeArrayField } : {}),
                ...(Array.isArray(rule.mergeValue) ? { mergeValue: cloneJson(rule.mergeValue) } : {}),
                createIfMissing: rule.createIfMissing !== false,
            };
        }
        if (rawType === 'conditional_scalar' || rawType === 'scalar') {
            decodeAndValidatePointer(rule.path, `settingsRollback[${index}].path`);
            let condition;
            if (rule.condition !== undefined) {
                if (!isPlainObject(rule.condition)) {
                    throw new TrashValidationError(`settingsRollback[${index}].condition must be an object.`);
                }
                decodeAndValidatePointer(rule.condition.path, `settingsRollback[${index}].condition.path`);
                condition = {
                    path: rule.condition.path,
                    ...(rule.condition.whenEquals !== undefined ? { whenEquals: cloneJson(rule.condition.whenEquals) } : {}),
                    ...(rule.condition.whenAbsentOrEmpty !== undefined ? { whenAbsentOrEmpty: Boolean(rule.condition.whenAbsentOrEmpty) } : {}),
                };
            }
            return {
                type: 'conditional_scalar',
                path: rule.path,
                value: cloneJson(rule.value),
                whenAbsentOrEmpty: rule.whenAbsentOrEmpty !== undefined
                    ? Boolean(rule.whenAbsentOrEmpty)
                    : (condition === undefined && rule.whenEquals === undefined),
                ...(rule.whenEquals !== undefined ? { whenEquals: cloneJson(rule.whenEquals) } : {}),
                onlyIfParentExists: Boolean(rule.onlyIfParentExists),
                ...(condition ? { condition } : {}),
            };
        }
        if (rawType === 'patch' || (!rawType && typeof rule.op === 'string')) {
            const op = String(rule.op || '').trim();
            if (!['add', 'replace', 'remove', 'test'].includes(op)) {
                throw new TrashValidationError(`settingsRollback[${index}] has unsupported patch op "${op}".`);
            }
            decodeAndValidatePointer(rule.path, `settingsRollback[${index}].path`);
            return {
                type: 'patch',
                op,
                path: rule.path,
                ...(op !== 'remove' ? { value: cloneJson(rule.value) } : {}),
            };
        }
        throw new TrashValidationError(`settingsRollback[${index}] has unsupported rule type "${rawType}".`);
    });
}

function resolveEffectiveSettingsPath(pointer, settingsDoc) {
    if (pointer === '/world_info' || pointer.startsWith('/world_info/')) {
        const hasTopLevel = isPlainObject(settingsDoc?.world_info);
        const hasNested = isPlainObject(settingsDoc?.world_info_settings?.world_info);
        if (!hasTopLevel && hasNested) {
            return `/world_info_settings${pointer}`;
        }
    } else if (pointer === '/world_info_settings/world_info' || pointer.startsWith('/world_info_settings/world_info/')) {
        const hasTopLevel = isPlainObject(settingsDoc?.world_info);
        const hasNested = isPlainObject(settingsDoc?.world_info_settings?.world_info);
        if (hasTopLevel && !hasNested) {
            return pointer.slice('/world_info_settings'.length);
        }
    }
    return pointer;
}

function readPointerValue(doc, pointer) {
    const segments = decodeJsonPointer(pointer);
    let current = doc;
    for (const seg of segments) {
        if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, seg)) {
            return { exists: false, value: undefined };
        }
        current = current[seg];
    }
    return { exists: true, value: current };
}

function matchesScalarCondition(currentVal, { whenEquals, whenAbsentOrEmpty }) {
    const isAbsentOrEmpty = currentVal === undefined || currentVal === null || currentVal === '';
    if (whenEquals !== undefined) {
        const allowed = Array.isArray(whenEquals) ? whenEquals : [whenEquals];
        if (allowed.some((candidate) => _.isEqual(currentVal, candidate))) {
            return true;
        }
        return whenAbsentOrEmpty === true && isAbsentOrEmpty;
    }
    if (whenAbsentOrEmpty !== false) {
        return isAbsentOrEmpty;
    }
    return true;
}

function canEnsureObjectParent(workingDoc, parentSegments, onlyIfParentExists) {
    let current = workingDoc;
    let missingFrom = -1;
    for (let i = 0; i < parentSegments.length; i++) {
        if (!isPlainObject(current)) {
            return { possible: false, existsAsObject: false, parentObj: null };
        }
        const seg = parentSegments[i];
        const hasOwn = Object.prototype.hasOwnProperty.call(current, seg);
        const val = hasOwn ? current[seg] : undefined;
        if (!hasOwn || val === undefined || val === null) {
            if (onlyIfParentExists) {
                return { possible: false, existsAsObject: false, parentObj: null };
            }
            missingFrom = i;
            break;
        }
        current = val;
    }
    if (missingFrom !== -1) {
        return { possible: true, existsAsObject: false, parentObj: null };
    }
    if (!isPlainObject(current)) {
        return { possible: false, existsAsObject: false, parentObj: null };
    }
    return { possible: true, existsAsObject: true, parentObj: current };
}

function ensureContainerPath(workingDoc, ops, segments, leafKind) {
    let current = workingDoc;
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!isPlainObject(current)) {
            return { ok: false, container: null };
        }
        const prefixPointer = formatJsonPointer(segments.slice(0, i + 1));
        const hasOwn = Object.prototype.hasOwnProperty.call(current, seg);
        if (!hasOwn || current[seg] === undefined || current[seg] === null) {
            const containerValue = (i === segments.length - 1 && leafKind === 'array') ? [] : {};
            const op = hasOwn ? 'replace' : 'add';
            ops.push({ op, path: prefixPointer, value: cloneJson(containerValue) });
            current[seg] = containerValue;
        }
        current = current[seg];
    }

    if (leafKind === 'array' && !Array.isArray(current)) {
        return { ok: false, container: null };
    }
    if (leafKind === 'object' && !isPlainObject(current) && !Array.isArray(current)) {
        return { ok: false, container: null };
    }
    return { ok: true, container: current };
}

function emitAndApply(workingDoc, ops, opObj) {
    const cloned = cloneJson(opObj);
    applyJsonPatch(workingDoc, [cloned], { mutate: true });
    ops.push(cloned);
}

/**
 * Computes minimal RFC 6902 JSON Patch operations against the live settings document
 * without overwriting unrelated concurrent user edits.
 * @param {object} liveSettings
 * @param {Array<object>} rules
 * @returns {Array<object>}
 */
function computeSettingsRollbackOperations(liveSettings, rules) {
    if (!Array.isArray(rules) || rules.length === 0) {
        return [];
    }
    const initialDoc = isPlainObject(liveSettings) ? liveSettings : {};
    const workingDoc = cloneJson(initialDoc);
    const ops = [];

    for (const rule of rules) {
        if (rule.type === 'map_entry') {
            const effectivePath = resolveEffectiveSettingsPath(rule.path, workingDoc);
            const segments = decodeJsonPointer(effectivePath);
            const ensured = ensureContainerPath(workingDoc, ops, segments, 'object');
            if (!ensured.ok) {
                continue;
            }
            const container = ensured.container;
            if (Array.isArray(container)) {
                const matchedIdx = container.findIndex((item) => isPlainObject(item) && item.name === rule.key);
                const entryValue = isPlainObject(rule.value)
                    ? (Object.prototype.hasOwnProperty.call(rule.value, 'name')
                        ? cloneJson(rule.value)
                        : { name: rule.key, ...cloneJson(rule.value) })
                    : { name: rule.key, value: cloneJson(rule.value) };
                if (matchedIdx !== -1) {
                    if (rule.overwrite && !_.isEqual(container[matchedIdx], entryValue)) {
                        emitAndApply(workingDoc, ops, {
                            op: 'replace',
                            path: `${effectivePath}/${matchedIdx}`,
                            value: entryValue,
                        });
                    }
                } else {
                    emitAndApply(workingDoc, ops, {
                        op: 'add',
                        path: `${effectivePath}/${container.length}`,
                        value: entryValue,
                    });
                }
            } else {
                const keyPointer = `${effectivePath}/${encodeJsonPointerSegment(rule.key)}`;
                const hasKey = Object.prototype.hasOwnProperty.call(container, rule.key);
                if (hasKey) {
                    if (rule.overwrite && !_.isEqual(container[rule.key], rule.value)) {
                        emitAndApply(workingDoc, ops, {
                            op: 'replace',
                            path: keyPointer,
                            value: cloneJson(rule.value),
                        });
                    }
                } else {
                    emitAndApply(workingDoc, ops, {
                        op: 'add',
                        path: keyPointer,
                        value: cloneJson(rule.value),
                    });
                }
            }
            continue;
        }

        if (rule.type === 'array_item') {
            const effectivePath = resolveEffectiveSettingsPath(rule.path, workingDoc);
            const segments = decodeJsonPointer(effectivePath);
            let arr;
            if (rule.createIfMissing === false) {
                const probe = readPointerValue(workingDoc, effectivePath);
                if (!probe.exists || !Array.isArray(probe.value)) {
                    continue;
                }
                arr = probe.value;
            } else {
                const ensured = ensureContainerPath(workingDoc, ops, segments, 'array');
                if (!ensured.ok) {
                    continue;
                }
                arr = ensured.container;
            }

            if (rule.matchBy !== undefined) {
                const matchFields = Array.isArray(rule.matchBy) ? rule.matchBy : [rule.matchBy];
                const matchedIdx = arr.findIndex(
                    (item) => isPlainObject(item) && matchFields.every((f) => _.isEqual(item[f], rule.value?.[f])),
                );
                if (matchedIdx !== -1) {
                    if (rule.mergeArrayField) {
                        const fieldName = rule.mergeArrayField;
                        const itemsToMerge = Array.isArray(rule.mergeValue)
                            ? rule.mergeValue
                            : (Array.isArray(rule.value?.[fieldName]) ? rule.value[fieldName] : []);
                        const liveItem = arr[matchedIdx];
                        const fieldPointer = `${effectivePath}/${matchedIdx}/${encodeJsonPointerSegment(fieldName)}`;
                        if (!Array.isArray(liveItem[fieldName])) {
                            if (itemsToMerge.length > 0) {
                                const hasField = Object.prototype.hasOwnProperty.call(liveItem, fieldName);
                                emitAndApply(workingDoc, ops, {
                                    op: hasField ? 'replace' : 'add',
                                    path: fieldPointer,
                                    value: cloneJson(itemsToMerge),
                                });
                            }
                        } else {
                            for (const subItem of itemsToMerge) {
                                if (!liveItem[fieldName].some((existing) => _.isEqual(existing, subItem))) {
                                    emitAndApply(workingDoc, ops, {
                                        op: 'add',
                                        path: `${fieldPointer}/${liveItem[fieldName].length}`,
                                        value: cloneJson(subItem),
                                    });
                                }
                            }
                        }
                    }
                    continue;
                }
                if (rule.createIfMissing === false) {
                    continue;
                }
            } else if (arr.some((existing) => _.isEqual(existing, rule.value))) {
                continue;
            }

            const insertIdx = Number.isInteger(rule.index) && rule.index >= 0
                ? Math.min(rule.index, arr.length)
                : arr.length;
            emitAndApply(workingDoc, ops, {
                op: 'add',
                path: `${effectivePath}/${insertIdx}`,
                value: cloneJson(rule.value),
            });
            continue;
        }

        if (rule.type === 'conditional_scalar') {
            if (rule.value === undefined) {
                continue;
            }
            if (rule.condition) {
                const condEffective = resolveEffectiveSettingsPath(rule.condition.path, initialDoc);
                const condRead = readPointerValue(initialDoc, condEffective);
                if (!matchesScalarCondition(condRead.value, rule.condition)) {
                    continue;
                }
            }
            const effectivePath = resolveEffectiveSettingsPath(rule.path, workingDoc);
            const segments = decodeJsonPointer(effectivePath);
            const parentSegments = segments.slice(0, -1);
            const leafKey = segments[segments.length - 1];

            const parentProbe = canEnsureObjectParent(workingDoc, parentSegments, rule.onlyIfParentExists);
            if (!parentProbe.possible) {
                continue;
            }

            const hasProp = parentProbe.existsAsObject
                ? Object.prototype.hasOwnProperty.call(parentProbe.parentObj, leafKey)
                : false;
            const currentVal = hasProp ? parentProbe.parentObj[leafKey] : undefined;
            if (_.isEqual(currentVal, rule.value)) {
                continue;
            }
            if (!matchesScalarCondition(currentVal, rule)) {
                continue;
            }

            if (parentSegments.length > 0 && !parentProbe.existsAsObject) {
                const ensuredParent = ensureContainerPath(workingDoc, ops, parentSegments, 'object');
                if (!ensuredParent.ok || !isPlainObject(ensuredParent.container)) {
                    continue;
                }
            }

            emitAndApply(workingDoc, ops, {
                op: hasProp ? 'replace' : 'add',
                path: formatJsonPointer(segments),
                value: cloneJson(rule.value),
            });
            continue;
        }

        if (rule.type === 'patch') {
            const effectivePath = resolveEffectiveSettingsPath(rule.path, workingDoc);
            emitAndApply(workingDoc, ops, {
                op: rule.op,
                path: effectivePath,
                ...(rule.op !== 'remove' ? { value: cloneJson(rule.value) } : {}),
            });
        }
    }

    return ops;
}

function mergeUniqueStrings(existingList, addedList) {
    const base = Array.isArray(existingList) ? [...existingList] : [];
    const seen = new Set(base);
    const added = [];
    for (const item of addedList) {
        if (!seen.has(item)) {
            seen.add(item);
            base.push(item);
            added.push(item);
        }
    }
    return { merged: base, added };
}

async function runReverseRollbacks(rollbackActions) {
    for (let i = rollbackActions.length - 1; i >= 0; i--) {
        try {
            await rollbackActions[i]();
        } catch (rollbackErr) {
            console.error('[trash] restore rollback step failed:', rollbackErr);
        }
    }
}

async function collectRestoreCollisions(handle, filesDir, manifest) {
    const conflicts = [];
    const fsMoves = Array.isArray(manifest.fsMoves) ? manifest.fsMoves : [];
    for (const move of fsMoves) {
        const trashPath = resolvePathWithinParent(filesDir, move.trashRelPath);
        if (!trashPath || !(await pathExists(trashPath))) {
            throw new TrashError(`Staged trash file missing for ${move.from}`, {
                code: 'corrupt_trash_entry',
                status: 500,
            });
        }
        if (move.conflictCheck !== false && (await pathExists(move.from))) {
            conflicts.push({
                kind: move.kind || 'file',
                path: move.from,
                target: path.basename(move.from),
                reason: 'target_exists',
            });
        }
    }

    const repoRecords = Array.isArray(manifest.repoRecords) ? manifest.repoRecords : [];
    if (repoRecords.length === 0) {
        return conflicts;
    }

    const chatRepo = getChatRepo();
    const groupRepo = getGroupRepo();
    const worldRepo = getWorldInfoRepo();
    const presetRepo = getPresetRepo();
    const namedDocRepo = getNamedDocRepo();
    let cachedGroupIds = null;

    for (const rec of repoRecords) {
        if (rec.kind === 'chat' || rec.kind === 'group_chat') {
            const isGroup = rec.kind === 'group_chat' || Boolean(rec.isGroup);
            const exists = await chatRepo.exists(handle, rec.charDir ?? '', rec.name, {
                isGroup,
                groupId: isGroup ? (rec.groupId ?? rec.name) : undefined,
            });
            if (exists) {
                conflicts.push({
                    kind: isGroup ? 'group_chat' : 'chat',
                    charDir: rec.charDir ?? '',
                    name: rec.name,
                    ...(isGroup ? { groupId: rec.groupId ?? rec.name } : {}),
                    reason: 'target_exists',
                });
            }
        } else if (rec.kind === 'group') {
            const existingGroup = await groupRepo.get(handle, rec.id);
            if (existingGroup !== null) {
                conflicts.push({ kind: 'group', id: rec.id, reason: 'target_exists' });
            } else {
                if (cachedGroupIds === null) {
                    const listed = await groupRepo.list(handle);
                    cachedGroupIds = new Set(listed.map((entry) => String(entry?.key?.id || '')));
                }
                if (cachedGroupIds.has(String(rec.id))) {
                    conflicts.push({ kind: 'group', id: rec.id, reason: 'target_exists' });
                }
            }
        } else if (rec.kind === 'world_info') {
            if (await worldRepo.exists(handle, rec.name)) {
                conflicts.push({ kind: 'world_info', name: rec.name, reason: 'target_exists' });
            }
        } else if (rec.kind === 'preset') {
            if (await presetRepo.exists(handle, rec.apiId, rec.name)) {
                conflicts.push({ kind: 'preset', apiId: rec.apiId, name: rec.name, reason: 'target_exists' });
            }
        } else if (rec.kind === 'preset_state') {
            for (const ns of Object.keys(rec.states || {})) {
                if ((await presetRepo.getState(handle, rec.apiId, rec.name, ns)) != null) {
                    conflicts.push({ kind: 'preset_state', apiId: rec.apiId, name: rec.name, namespace: ns, reason: 'target_exists' });
                    break;
                }
            }
        } else if (rec.kind === 'theme' || rec.kind === 'quick_reply' || rec.kind === 'named_doc') {
            const bucket = rec.bucket || (rec.kind === 'quick_reply' ? 'quickReplies' : 'themes');
            const readRes = await namedDocRepo.read(handle, bucket, rec.name);
            if (readRes?.exists) {
                conflicts.push({
                    kind: rec.kind,
                    bucket,
                    name: rec.name,
                    reason: 'target_exists',
                });
            }
        }
    }

    return conflicts;
}

function collectCharacterPngPaths(owner, manifest) {
    const resolvedDirs = resolveOwnerDirectories(owner);
    const charactersDir = resolvedDirs?.characters;
    const resolvedCharsDir = typeof charactersDir === 'string' && charactersDir
        ? path.resolve(charactersDir)
        : null;
    const pngPaths = [];
    for (const move of manifest.fsMoves || []) {
        if (typeof move?.from !== 'string') continue;
        const resolved = path.resolve(move.from);
        if (move.kind === 'character_png' || (resolvedCharsDir && path.dirname(resolved) === resolvedCharsDir && /\.png$/i.test(resolved))) {
            pngPaths.push(resolved);
        }
    }
    if (resolvedCharsDir) {
        const lockOwner = owner?.directories ? owner : { ...owner, directories: resolvedDirs };
        for (const entry of manifest.characterPointerRollback || []) {
            if (typeof entry?.avatarUrl === 'string' && entry.avatarUrl) {
                pngPaths.push(resolveCharacterCardPath(lockOwner, entry.avatarUrl));
            }
        }
        for (const entry of manifest.characterDedicatedPersonaLorebookRollback || []) {
            if (typeof entry?.avatarUrl === 'string' && entry.avatarUrl) {
                pngPaths.push(resolveCharacterCardPath(lockOwner, entry.avatarUrl));
            }
        }
    }
    return pngPaths;
}

async function invalidateCachesAfterRestore(owner, handle, manifest) {
    const resolvedDirs = resolveOwnerDirectories(owner);
    const characterPngPaths = collectCharacterPngPaths(owner, manifest);
    if (characterPngPaths.length > 0) {
        invalidateAllCharacterCaches(handle, {
            filePaths: characterPngPaths,
            avatars: characterPngPaths.map((filePath) => path.basename(filePath)),
        });
    }

    const repoRecords = Array.isArray(manifest.repoRecords) ? manifest.repoRecords : [];
    const touchesChats = manifest.kind === 'chat'
        || manifest.kind === 'group_chat'
        || manifest.kind === 'group'
        || manifest.kind === 'character'
        || repoRecords.some((rec) => rec.kind === 'chat' || rec.kind === 'group_chat' || rec.kind === 'group');
    if (touchesChats && resolvedDirs) {
        await invalidateRecentChatIndex({ handle, directories: resolvedDirs });
    }

    const skillsRoot = resolvedDirs?.root ? path.join(resolvedDirs.root, 'skills') : '';
    const touchesSkills = manifest.kind === 'character'
        || manifest.kind === 'preset'
        || (manifest.fsMoves || []).some((move) => Boolean(move.skillScope)
            || move.kind === 'skill_dir'
            || (skillsRoot && isPathUnderParent(skillsRoot, move.from)));
    if (touchesSkills) {
        invalidateSkillMemoryIndex(handle);
    }
}

/**
 * Stages deleted files, serialized repository records, group membership rollbacks,
 * and settings rollback rules into `<dataRoot>/_trash/<handle>/<tokenId>`.
 * Rolls back all prior `fsMoves` in reverse order if any step fails.
 *
 * @param {object} owner User owner `{ handle | profile.handle, directories }`
 * @param {object} spec Staging specification
 * @returns {Promise<{ tokenId: string, expiresAt: number, manifest: object }>}
 */
export async function stageTrashEntry(owner, spec) {
    assertWritable();
    if (!isPlainObject(spec) || !VALID_TRASH_KINDS.has(spec.kind)) {
        throw new TrashValidationError(`Invalid trash kind: ${String(spec?.kind ?? '')}`);
    }

    const handle = resolveOwnerHandle(owner);
    const userTrashRoot = resolveUserTrashRoot(owner);
    const resolvedUserRoot = path.resolve(resolveRequiredOwnerUserRoot(owner));

    const tokenId = spec.tokenId !== undefined
        ? assertValidTokenId(spec.tokenId)
        : crypto.randomUUID();
    const { entryDir } = resolveTrashEntryDir(owner, tokenId);
    const filesDir = path.join(entryDir, FILES_DIRNAME);

    const ttlMs = (typeof spec.ttlMs === 'number' && Number.isFinite(spec.ttlMs) && spec.ttlMs > 0)
        ? spec.ttlMs
        : TRASH_TTL_MS;

    const rawFsMoves = spec.fsMoves === undefined ? [] : spec.fsMoves;
    if (!Array.isArray(rawFsMoves)) {
        throw new TrashValidationError('fsMoves must be an array.');
    }

    const validatedFsMoves = [];
    const seenFrom = new Set();
    const seenTrashRelPaths = new Set();
    for (let i = 0; i < rawFsMoves.length; i++) {
        const move = rawFsMoves[i];
        if (!isPlainObject(move)) {
            throw new TrashValidationError(`fsMoves[${i}] must be an object.`);
        }
        const resolvedFrom = await assertMovePathWithinUserRoot(resolvedUserRoot, move.from);
        if (seenFrom.has(resolvedFrom)) {
            throw new TrashValidationError(`Duplicate fsMove source path: ${resolvedFrom}`);
        }
        seenFrom.add(resolvedFrom);
        const trashRelPath = buildTrashRelativePath(i, resolvedFrom, move.trashRelPath, filesDir);
        for (const existingRelPath of seenTrashRelPaths) {
            if (
                existingRelPath === trashRelPath
                || existingRelPath.startsWith(`${trashRelPath}/`)
                || trashRelPath.startsWith(`${existingRelPath}/`)
            ) {
                throw new TrashValidationError(`Colliding fsMove trashRelPath: ${trashRelPath}`);
            }
        }
        seenTrashRelPaths.add(trashRelPath);
        validatedFsMoves.push({
            from: resolvedFrom,
            trashRelPath,
            ...(typeof move.kind === 'string' && move.kind ? { kind: move.kind } : {}),
            ...(move.conflictCheck === false ? { conflictCheck: false } : {}),
            ...(move.skillScope === true ? { skillScope: true } : {}),
        });
    }

    const rawRepoRecords = spec.repoRecords === undefined ? [] : spec.repoRecords;
    if (!Array.isArray(rawRepoRecords)) {
        throw new TrashValidationError('repoRecords must be an array.');
    }
    const repoRecords = rawRepoRecords.map((rec, idx) => normalizeRepoRecord(rec, idx));
    const groupMemberRollback = normalizeGroupMemberRollback(spec.groupMemberRollback);
    const characterPointerRollback = normalizeCharacterPointerRollback(spec.characterPointerRollback);
    const characterDedicatedPersonaLorebookRollback = normalizeCharacterDedicatedPersonaLorebookRollback(
        spec.characterDedicatedPersonaLorebookRollback,
    );
    const settingsRollback = normalizeSettingsRollback(spec.settingsRollback);

    return withTrashTokenLock(handle, tokenId, async () => {
        if (await pathExists(entryDir)) {
            throw new TrashValidationError(`Trash entry already exists for token ${tokenId}.`);
        }

        await fs.promises.mkdir(userTrashRoot, { recursive: true, mode: 0o700 });
        await fs.promises.mkdir(entryDir, { recursive: true, mode: 0o700 });

        const completedMoves = [];
        try {
            if (validatedFsMoves.length > 0) {
                await fs.promises.mkdir(filesDir, { recursive: true, mode: 0o700 });
                for (const move of validatedFsMoves) {
                    const destPath = path.resolve(filesDir, move.trashRelPath);
                    await fs.promises.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
                    await movePathCrossDevice(move.from, destPath);
                    completedMoves.push({ from: move.from, trashPath: destPath });
                }
            }

            const now = Date.now();
            const expiresAt = now + ttlMs;
            const manifest = {
                version: 1,
                tokenId,
                handle,
                kind: spec.kind,
                state: 'active',
                createdAt: now,
                expiresAt,
                ...(spec.summary !== undefined ? { summary: cloneJson(spec.summary) } : {}),
                fsMoves: validatedFsMoves,
                repoRecords,
                groupMemberRollback,
                ...(characterPointerRollback.length > 0 ? { characterPointerRollback } : {}),
                ...(characterDedicatedPersonaLorebookRollback.length > 0 ? { characterDedicatedPersonaLorebookRollback } : {}),
                settingsRollback,
            };

            const manifestPath = path.join(entryDir, MANIFEST_FILENAME);
            await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });

            return { tokenId, expiresAt, manifest };
        } catch (err) {
            let rollbackFailed = false;
            for (let i = completedMoves.length - 1; i >= 0; i--) {
                const moved = completedMoves[i];
                try {
                    await fs.promises.mkdir(path.dirname(moved.from), { recursive: true });
                    await movePathCrossDevice(moved.trashPath, moved.from);
                } catch (rollbackErr) {
                    rollbackFailed = true;
                    console.error('[trash] failed to roll back fsMove during stage:', moved.from, rollbackErr);
                }
            }
            if (!rollbackFailed) {
                await fs.promises.rm(entryDir, { recursive: true, force: true }).catch(() => {});
            }
            throw err;
        }
    });
}

/**
 * Restores a staged trash entry (files, repos + sidecars, group set-merges, and
 * minimal RFC 6902 settings rollback), checking pre-flight collisions before
 * mutating any live state.
 *
 * @param {object} owner User owner `{ handle | profile.handle, directories }`
 * @param {string} tokenId Trash token identifier
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, kind: string, restored: object, updatedGroups: Array<object>, settingsDelta: { operations: Array<object> } }>}
 */
export async function restoreTrashEntry(owner, tokenId, { syncGate = true } = {}) {
    assertWritable();
    const { handle, entryDir } = resolveTrashEntryDir(owner, tokenId);

    return withOptionalSyncGate(owner, syncGate, () =>
        withTrashTokenLock(handle, tokenId, async () => {
            assertWritable();

            const manifestPath = path.join(entryDir, MANIFEST_FILENAME);
            let rawManifest;
            try {
                rawManifest = await fs.promises.readFile(manifestPath, 'utf8');
            } catch (err) {
                if (err?.code === 'ENOENT') {
                    throw new TrashNotFoundError('Trash entry not found.');
                }
                throw err;
            }

            let manifest;
            try {
                manifest = JSON.parse(rawManifest);
            } catch (err) {
                throw new TrashError('Trash manifest is corrupted.', {
                    code: 'corrupt_manifest',
                    status: 500,
                    details: err?.message,
                });
            }

            if (!isPlainObject(manifest) || manifest.state !== 'active') {
                throw new TrashNotFoundError('Trash entry is no longer active.');
            }
            if (manifest.pinned !== true && typeof manifest.expiresAt === 'number' && Date.now() >= manifest.expiresAt) {
                throw new TrashNotFoundError('Trash entry has expired.');
            }

            const resolvedUserRoot = path.resolve(resolveRequiredOwnerUserRoot(owner));
            const filesDir = path.join(entryDir, FILES_DIRNAME);
            if (manifest.fsMoves !== undefined && !Array.isArray(manifest.fsMoves)) {
                throw new TrashValidationError('Trash manifest fsMoves must be an array.');
            }
            const manifestFsMoves = manifest.fsMoves || [];
            for (let i = 0; i < manifestFsMoves.length; i++) {
                const move = manifestFsMoves[i];
                if (!isPlainObject(move)) {
                    throw new TrashValidationError(`Trash manifest fsMoves[${i}] must be an object.`);
                }
                await assertMovePathWithinUserRoot(resolvedUserRoot, move.from);
                const resolvedTrash = resolvePathWithinParent(filesDir, move.trashRelPath);
                if (!resolvedTrash || resolvedTrash === path.resolve(filesDir)) {
                    throw new TrashValidationError('Trash manifest contains invalid trashRelPath.');
                }
            }
            const normalizedRepoRecords = (Array.isArray(manifest.repoRecords) ? manifest.repoRecords : [])
                .map((rec, idx) => normalizeRepoRecord(rec, idx));
            const normalizedGroupRollbacks = normalizeGroupMemberRollback(manifest.groupMemberRollback);
            const normalizedCharacterPointerRollbacks = normalizeCharacterPointerRollback(manifest.characterPointerRollback);
            const normalizedCharacterDedicatedPersonaLorebookRollbacks = normalizeCharacterDedicatedPersonaLorebookRollback(
                manifest.characterDedicatedPersonaLorebookRollback,
            );
            const normalizedSettingsRollbacks = normalizeSettingsRollback(manifest.settingsRollback);
            const validatedManifest = {
                ...manifest,
                repoRecords: normalizedRepoRecords,
                groupMemberRollback: normalizedGroupRollbacks,
                characterPointerRollback: normalizedCharacterPointerRollbacks,
                characterDedicatedPersonaLorebookRollback: normalizedCharacterDedicatedPersonaLorebookRollbacks,
                settingsRollback: normalizedSettingsRollbacks,
            };

            const runLockedRestore = async () => {
                const conflicts = await collectRestoreCollisions(handle, filesDir, validatedManifest);
                if (conflicts.length > 0) {
                    throw new TrashConflictError('Restore target already exists.', { conflicts });
                }

                const rollbackActions = [];
                const restored = {
                    fsMoves: [],
                    repoRecords: [],
                };
                const updatedGroups = [];
                const updatedCharacters = [];
                let settingsOperations = [];

                try {
                    // 1. Restore filesystem moves
                    for (const move of validatedManifest.fsMoves || []) {
                        const trashPath = resolvePathWithinParent(filesDir, move.trashRelPath);
                        await fs.promises.mkdir(path.dirname(move.from), { recursive: true });
                        await movePathCrossDevice(trashPath, move.from);
                        rollbackActions.push(async () => {
                            await fs.promises.mkdir(path.dirname(trashPath), { recursive: true });
                            await movePathCrossDevice(move.from, trashPath);
                        });
                        restored.fsMoves.push({ from: move.from, kind: move.kind || 'file' });
                    }

                    // 2. Restore repository records in dependency order:
                    //    worlds -> groups -> chats/group_chats -> presets -> named-docs/themes
                    const rawRecords = validatedManifest.repoRecords;
                    const priorityOrder = {
                        world_info: 0,
                        group: 1,
                        chat: 2,
                        group_chat: 2,
                        preset: 3,
                        theme: 4,
                        quick_reply: 4,
                        named_doc: 4,
                    };
                    const orderedRecords = [...rawRecords].sort(
                        (a, b) => (priorityOrder[a.kind] ?? 99) - (priorityOrder[b.kind] ?? 99),
                    );

                    for (const rec of orderedRecords) {
                        if (rec.kind === 'world_info') {
                            const repo = getWorldInfoRepo();
                            await repo.save(handle, rec.name, rec.doc);
                            rollbackActions.push(() => repo.delete(handle, rec.name));
                            restored.repoRecords.push({ kind: 'world_info', name: rec.name });
                        } else if (rec.kind === 'group') {
                            const repo = getGroupRepo();
                            await repo.save(handle, rec.id, rec.doc);
                            rollbackActions.push(() => repo.delete(handle, rec.id, { deleteChats: false }));
                            restored.repoRecords.push({ kind: 'group', id: rec.id });
                        } else if (rec.kind === 'chat' || rec.kind === 'group_chat') {
                            const repo = getChatRepo();
                            const isGroup = rec.kind === 'group_chat' || Boolean(rec.isGroup);
                            const repoOpts = isGroup
                                ? { isGroup: true, groupId: rec.groupId ?? rec.name }
                                : { isGroup: false };
                            await repo.saveRaw(handle, rec.charDir ?? '', rec.name, rec.record, repoOpts);
                            rollbackActions.push(() => repo.delete(handle, rec.charDir ?? '', rec.name, repoOpts));
                            for (const [ns, stateDoc] of Object.entries(rec.states || {})) {
                                await repo.setState(handle, rec.charDir ?? '', rec.name, ns, stateDoc, repoOpts);
                            }
                            restored.repoRecords.push({
                                kind: isGroup ? 'group_chat' : 'chat',
                                charDir: rec.charDir ?? '',
                                name: rec.name,
                                ...(isGroup ? { groupId: rec.groupId ?? rec.name } : {}),
                            });
                        } else if (rec.kind === 'preset') {
                            const repo = getPresetRepo();
                            await repo.save(handle, rec.apiId, rec.name, rec.doc);
                            rollbackActions.push(() => repo.delete(handle, rec.apiId, rec.name));
                            for (const [ns, stateDoc] of Object.entries(rec.states || {})) {
                                await repo.setState(handle, rec.apiId, rec.name, ns, stateDoc);
                            }
                            restored.repoRecords.push({ kind: 'preset', apiId: rec.apiId, name: rec.name });
                        } else if (rec.kind === 'preset_state') {
                            const repo = getPresetRepo();
                            const restoredNamespaces = [];
                            for (const [ns, stateDoc] of Object.entries(rec.states || {})) {
                                await repo.setState(handle, rec.apiId, rec.name, ns, stateDoc);
                                restoredNamespaces.push(ns);
                            }
                            rollbackActions.push(async () => {
                                for (const ns of restoredNamespaces) {
                                    await repo.deleteState(handle, rec.apiId, rec.name, ns);
                                }
                            });
                            restored.repoRecords.push({ kind: 'preset_state', apiId: rec.apiId, name: rec.name });
                        } else if (rec.kind === 'theme' || rec.kind === 'quick_reply' || rec.kind === 'named_doc') {
                            const repo = getNamedDocRepo();
                            const bucket = rec.bucket || (rec.kind === 'quick_reply' ? 'quickReplies' : 'themes');
                            await repo.save(handle, bucket, rec.name, rec.doc);
                            rollbackActions.push(() => repo.delete(handle, bucket, rec.name));
                            restored.repoRecords.push({ kind: rec.kind, bucket, name: rec.name });
                        }
                    }

                    // 3. Apply groupMemberRollback via set-merge against live GroupRepo
                    const groupRollbacks = validatedManifest.groupMemberRollback;
                    if (groupRollbacks.length > 0) {
                        const groupRepo = getGroupRepo();
                        for (const entry of groupRollbacks) {
                            const liveGroup = await groupRepo.get(handle, entry.groupId);
                            if (!isPlainObject(liveGroup)) {
                                continue;
                            }
                            const prevSnapshot = cloneJson(liveGroup);
                            const nextGroup = cloneJson(liveGroup);
                            let changed = false;

                            let membersAdded = [];
                            if (entry.members.length > 0) {
                                const res = mergeUniqueStrings(liveGroup.members, entry.members);
                                if (res.added.length > 0) {
                                    nextGroup.members = res.merged;
                                    membersAdded = res.added;
                                    changed = true;
                                }
                            }

                            let disabledMembersAdded = [];
                            if (entry.disabled_members.length > 0) {
                                const res = mergeUniqueStrings(liveGroup.disabled_members, entry.disabled_members);
                                if (res.added.length > 0) {
                                    nextGroup.disabled_members = res.merged;
                                    disabledMembersAdded = res.added;
                                    changed = true;
                                }
                            }

                            let chatsAdded = [];
                            if (entry.chats.length > 0) {
                                const res = mergeUniqueStrings(liveGroup.chats, entry.chats);
                                if (res.added.length > 0) {
                                    nextGroup.chats = res.merged;
                                    chatsAdded = res.added;
                                    changed = true;
                                }
                            }

                            let chatIdRestored = false;
                            const liveChatId = typeof liveGroup.chat_id === 'string' ? liveGroup.chat_id.trim() : '';
                            const matchesReplaced = entry.replacedChatId !== undefined && liveChatId === entry.replacedChatId;
                            if (entry.chat_id && (!liveChatId || matchesReplaced)) {
                                nextGroup.chat_id = entry.chat_id;
                                chatIdRestored = true;
                                changed = true;
                            }

                            if (changed) {
                                await groupRepo.save(handle, entry.groupId, nextGroup);
                                rollbackActions.push(() => groupRepo.save(handle, entry.groupId, prevSnapshot));
                                updatedGroups.push({
                                    id: entry.groupId,
                                    members: Array.isArray(nextGroup.members) ? nextGroup.members : [],
                                    disabled_members: Array.isArray(nextGroup.disabled_members) ? nextGroup.disabled_members : [],
                                    chats: Array.isArray(nextGroup.chats) ? nextGroup.chats : [],
                                    chat_id: nextGroup.chat_id,
                                    membersAdded,
                                    disabledMembersAdded,
                                    chatsAdded,
                                    chatIdRestored,
                                });
                            }
                        }
                    }

                    // 4. Restore character PNG chat pointer when it still matches the replacement (or is empty)
                    for (const ptrRollback of validatedManifest.characterPointerRollback) {
                        const livePtr = await readCharacterChatPointer(owner, ptrRollback.avatarUrl);
                        if (!livePtr.exists) {
                            continue;
                        }
                        const liveBase = stripJsonlExt(livePtr.chat);
                        const replacedBase = ptrRollback.replacedChat !== undefined ? stripJsonlExt(ptrRollback.replacedChat) : undefined;
                        if (!liveBase || (replacedBase !== undefined && liveBase === replacedBase)) {
                            const updated = await writeCharacterChatPointer(owner, ptrRollback.avatarUrl, ptrRollback.previousChat);
                            if (updated) {
                                rollbackActions.push(() => writeCharacterChatPointer(owner, ptrRollback.avatarUrl, livePtr.chat));
                                updatedCharacters.push({ avatar: ptrRollback.avatarUrl, chat: ptrRollback.previousChat });
                            }
                        }
                    }

                    // 4b. Restore cleared dedicated persona lorebook links when still empty
                    for (const personaRollback of validatedManifest.characterDedicatedPersonaLorebookRollback) {
                        const live = await readCharacterDedicatedPersonas(owner, personaRollback.avatarUrl);
                        if (!live.exists || live.entries.length === 0) {
                            continue;
                        }
                        const restoreMap = new Map(personaRollback.entries.map((item) => [item.avatar, item.previousLorebook]));
                        let changed = false;
                        const nextEntries = live.entries.map((entry) => {
                            if (!isPlainObject(entry)) {
                                return entry;
                            }
                            const personaAvatar = String(entry.avatar ?? '').trim();
                            const previousLorebook = restoreMap.get(personaAvatar);
                            if (!previousLorebook) {
                                return entry;
                            }
                            const currentLorebook = typeof entry.lorebook === 'string' ? entry.lorebook.trim() : '';
                            if (currentLorebook) {
                                return entry;
                            }
                            changed = true;
                            return { ...entry, lorebook: previousLorebook };
                        });
                        if (changed) {
                            const previousSnapshot = cloneJson(live.entries);
                            const updated = await writeCharacterDedicatedPersonas(owner, personaRollback.avatarUrl, nextEntries);
                            if (updated) {
                                rollbackActions.push(() => writeCharacterDedicatedPersonas(owner, personaRollback.avatarUrl, previousSnapshot));
                                updatedCharacters.push({
                                    avatar: personaRollback.avatarUrl,
                                    dedicatedPersonaLorebooksRestored: true,
                                });
                            }
                        }
                    }

                    // 5. Compute & apply minimal RFC 6902 settingsRollback via SettingsRepo.patch
                    const settingsRules = validatedManifest.settingsRollback;
                    if (settingsRules.length > 0) {
                        const settingsRepo = getSettingsRepo();
                        const liveSettings = await settingsRepo.get(handle);
                        settingsOperations = computeSettingsRollbackOperations(liveSettings, settingsRules);
                        if (settingsOperations.length > 0) {
                            if (liveSettings == null) {
                                const seeded = applyJsonPatch({}, settingsOperations);
                                await settingsRepo.save(handle, seeded);
                            } else {
                                await settingsRepo.patch(handle, settingsOperations);
                            }
                        }
                    }
                } catch (err) {
                    await runReverseRollbacks(rollbackActions);
                    throw err;
                }

                await invalidateCachesAfterRestore(owner, handle, validatedManifest);

                // Transition to purging before deleting entryDir so an abrupt crash never resurrects restored items.
                try {
                    const purgingManifest = { ...validatedManifest, state: 'purging', purgingAt: Date.now() };
                    await writeFileAtomic(manifestPath, JSON.stringify(purgingManifest, null, 2), { encoding: 'utf8', mode: 0o600 });
                } catch {
                    // Best-effort state marker before immediate removal
                }
                await fs.promises.rm(entryDir, { recursive: true, force: true });

                return {
                    ok: true,
                    kind: validatedManifest.kind,
                    restored,
                    updatedGroups,
                    updatedCharacters,
                    settingsDelta: { operations: settingsOperations },
                };
            };

            const characterPngPaths = collectCharacterPngPaths(owner, validatedManifest);
            const runWithUserSerialization = () => (
                isStorageInitialized()
                    ? withCompositeWorldMutation(getStorageEngine(), handle, [], runLockedRestore)
                    : runLockedRestore()
            );
            const runWithCharacterLocks = () => (
                characterPngPaths.length > 0
                    ? withCharacterFileLocks(characterPngPaths, runWithUserSerialization)
                    : runWithUserSerialization()
            );

            if (isStorageInitialized()) {
                return withWorldReferenceOperation(getStorageEngine(), handle, runWithCharacterLocks);
            }
            return runWithCharacterLocks();
        }),
    );
}

/**
 * Marks an active staged trash entry as pinned so periodic TTL sweeps do not
 * purge it while an external undo ledger still references `tokenId`.
 *
 * @param {object} owner User owner `{ handle | profile.handle, directories }`
 * @param {string} tokenId Trash token identifier
 * @returns {Promise<{ ok: true, pinned: true }>}
 */
export async function pinTrashEntry(owner, tokenId) {
    assertWritable();
    const { handle, entryDir } = resolveTrashEntryDir(owner, tokenId);

    return withTrashTokenLock(handle, tokenId, async () => {
        assertWritable();
        const manifestPath = path.join(entryDir, MANIFEST_FILENAME);
        let raw;
        try {
            raw = await fs.promises.readFile(manifestPath, 'utf8');
        } catch (err) {
            if (err?.code === 'ENOENT') {
                throw new TrashNotFoundError('Trash entry not found.');
            }
            throw err;
        }
        const manifest = JSON.parse(raw);
        if (!isPlainObject(manifest) || manifest.state !== 'active') {
            throw new TrashNotFoundError('Trash entry is no longer active.');
        }
        if (manifest.pinned !== true) {
            const nextManifest = { ...manifest, pinned: true };
            await writeFileAtomic(manifestPath, JSON.stringify(nextManifest, null, 2), { encoding: 'utf8', mode: 0o600 });
        }
        return { ok: true, pinned: true };
    });
}

/**
 * Releases a previously pinned staged trash entry so normal TTL expiration
 * applies again. Idempotent when the entry was already restored or purged.
 *
 * @param {object} owner User owner `{ handle | profile.handle, directories }`
 * @param {string} tokenId Trash token identifier
 * @returns {Promise<{ ok: true, missing: boolean }>}
 */
export async function unpinTrashEntry(owner, tokenId) {
    assertWritable();
    const { handle, entryDir } = resolveTrashEntryDir(owner, tokenId);

    return withTrashTokenLock(handle, tokenId, async () => {
        assertWritable();
        const manifestPath = path.join(entryDir, MANIFEST_FILENAME);
        let raw;
        try {
            raw = await fs.promises.readFile(manifestPath, 'utf8');
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return { ok: true, missing: true };
            }
            throw err;
        }
        let manifest;
        try {
            manifest = JSON.parse(raw);
        } catch {
            return { ok: true, missing: false };
        }
        if (isPlainObject(manifest) && manifest.state === 'active' && manifest.pinned === true) {
            const nextManifest = { ...manifest, pinned: false };
            await writeFileAtomic(manifestPath, JSON.stringify(nextManifest, null, 2), { encoding: 'utf8', mode: 0o600 });
        }
        return { ok: true, missing: false };
    });
}

/**
 * Checks whether a staged trash entry is still active and eligible for restore.
 *
 * @param {object} owner User owner `{ handle | profile.handle, directories }`
 * @param {string} tokenId Trash token identifier
 * @returns {Promise<{ active: boolean, kind?: string, pinned?: boolean, summary?: any }>}
 */
export async function getTrashEntryStatus(owner, tokenId) {
    let entryDir;
    try {
        ({ entryDir } = resolveTrashEntryDir(owner, tokenId));
    } catch {
        return { active: false };
    }
    const manifestPath = path.join(entryDir, MANIFEST_FILENAME);
    let raw;
    try {
        raw = await fs.promises.readFile(manifestPath, 'utf8');
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { active: false };
        }
        throw err;
    }
    let manifest;
    try {
        manifest = JSON.parse(raw);
    } catch {
        return { active: false };
    }
    if (!isPlainObject(manifest) || manifest.state !== 'active') {
        return { active: false };
    }
    const pinned = manifest.pinned === true;
    if (!pinned && typeof manifest.expiresAt === 'number' && Date.now() >= manifest.expiresAt) {
        return { active: false };
    }
    return {
        active: true,
        kind: manifest.kind,
        pinned,
        summary: manifest.summary ?? null,
    };
}

/**
 * Permanently deletes a staged trash entry directory. Idempotent across repeat
 * calls and missing tokens. Fails closed when storage is read-only.
 *
 * @param {object} owner User owner `{ handle | profile.handle, directories }`
 * @param {string} tokenId Trash token identifier
 * @returns {Promise<{ ok: true, alreadyPurged: boolean }>}
 */
export async function commitTrashEntry(owner, tokenId) {
    assertWritable();
    const { handle, entryDir } = resolveTrashEntryDir(owner, tokenId);

    return withTrashTokenLock(handle, tokenId, async () => {
        assertWritable();
        if (!(await pathExists(entryDir))) {
            return { ok: true, alreadyPurged: true };
        }

        let alreadyPurged = false;
        const manifestPath = path.join(entryDir, MANIFEST_FILENAME);
        try {
            const raw = await fs.promises.readFile(manifestPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed?.state === 'purging') {
                alreadyPurged = true;
            } else if (isPlainObject(parsed)) {
                const purgingManifest = { ...parsed, state: 'purging', purgingAt: Date.now() };
                await writeFileAtomic(manifestPath, JSON.stringify(purgingManifest, null, 2), { encoding: 'utf8', mode: 0o600 }).catch(() => {});
            }
        } catch {
            // Missing or unreadable manifest: still purge directory cleanly
        }

        await fs.promises.rm(entryDir, { recursive: true, force: true });
        return { ok: true, alreadyPurged };
    });
}

/**
 * Rolls back a freshly staged trash entry when a downstream repository or card mutation
 * fails before the operation commits, moving staged files back and removing the trash dir.
 *
 * @param {object} owner User owner `{ handle | profile.handle, directories }`
 * @param {{ tokenId?: string, manifest?: object } | null} staged
 * @returns {Promise<void>}
 */
export async function rollbackStagedTrashEntry(owner, staged) {
    if (!staged?.tokenId || !staged?.manifest) {
        return;
    }
    const { handle, entryDir } = resolveTrashEntryDir(owner, staged.tokenId);
    const filesDir = path.join(entryDir, FILES_DIRNAME);

    await withTrashTokenLock(handle, staged.tokenId, async () => {
        const moves = Array.isArray(staged.manifest.fsMoves) ? staged.manifest.fsMoves : [];
        let allRestored = true;
        for (let i = moves.length - 1; i >= 0; i--) {
            const move = moves[i];
            const stagedPath = resolvePathWithinParent(filesDir, move.trashRelPath);
            if (!stagedPath) {
                allRestored = false;
                continue;
            }
            try {
                await fs.promises.mkdir(path.dirname(move.from), { recursive: true });
                await movePathCrossDevice(stagedPath, move.from);
            } catch (err) {
                allRestored = false;
                console.error('[trash] failed to roll back staged trash move:', move.from, err);
            }
        }
        if (allRestored) {
            await fs.promises.rm(entryDir, { recursive: true, force: true }).catch(() => {});
        }
    });
}

/**
 * Purges all staged trash entries for a deleted or reset user account.
 *
 * @param {string | object} ownerOrRoot Data root path or user owner / directories object
 * @param {string} handle User profile handle
 * @returns {Promise<void>}
 */
export async function purgeUserTrash(ownerOrRoot, handle) {
    assertWritable();
    const resolvedHandle = handle !== undefined
        ? handle
        : (ownerOrRoot?.handle ?? ownerOrRoot?.profile?.handle);
    const safeHandle = assertValidHandle(resolvedHandle);
    const dataRoot = resolveDataRootFromOwnerOrRoot(ownerOrRoot);
    const trashBase = path.resolve(dataRoot, '_trash');
    const userTrashRoot = path.resolve(trashBase, safeHandle);
    if (path.dirname(userTrashRoot) !== trashBase || !isPathUnderParent(trashBase, userTrashRoot)) {
        throw new TrashValidationError('Invalid trash purge target path.');
    }

    let entries = [];
    try {
        entries = await fs.promises.readdir(userTrashRoot, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return;
        }
        throw err;
    }

    for (const entry of entries) {
        if (!entry.isDirectory() || !SAFE_TOKEN_RE.test(entry.name) || entry.name.includes('..')) {
            continue;
        }
        await withTrashTokenLock(safeHandle, entry.name, async () => {
            await fs.promises.rm(path.join(userTrashRoot, entry.name), { recursive: true, force: true });
        });
    }

    await fs.promises.rm(userTrashRoot, { recursive: true, force: true });
}

/**
 * Sweeps expired and stale `purging` trash entries under `<dataRoot>/_trash`.
 *
 * @param {string} dataRoot Application data root directory
 * @param {{ now?: () => number }} [options]
 * @returns {Promise<{ scanned: number, removed: number }>}
 */
export async function sweepExpiredTrashEntries(dataRoot, { now = () => Date.now() } = {}) {
    if (isReadOnly()) {
        return { scanned: 0, removed: 0 };
    }
    if (typeof dataRoot !== 'string' || !dataRoot.trim() || dataRoot.includes('\0')) {
        return { scanned: 0, removed: 0 };
    }

    const trashBase = path.resolve(dataRoot, '_trash');
    let handleDirs;
    try {
        handleDirs = await fs.promises.readdir(trashBase, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { scanned: 0, removed: 0 };
        }
        throw err;
    }

    let scanned = 0;
    let removed = 0;

    for (const handleDirent of handleDirs) {
        if (!handleDirent.isDirectory()) {
            continue;
        }
        let safeHandle;
        try {
            safeHandle = assertValidHandle(handleDirent.name);
        } catch {
            continue;
        }
        const userTrashRoot = path.resolve(trashBase, safeHandle);
        if (path.dirname(userTrashRoot) !== trashBase || !isPathUnderParent(trashBase, userTrashRoot)) {
            continue;
        }

        let tokenDirs;
        try {
            tokenDirs = await fs.promises.readdir(userTrashRoot, { withFileTypes: true });
        } catch (err) {
            if (err?.code === 'ENOENT') {
                continue;
            }
            throw err;
        }

        for (const tokenDirent of tokenDirs) {
            if (!tokenDirent.isDirectory()) {
                continue;
            }
            if (!SAFE_TOKEN_RE.test(tokenDirent.name) || tokenDirent.name.includes('..')) {
                continue;
            }
            const tokenId = tokenDirent.name;
            const entryDir = path.resolve(userTrashRoot, tokenId);
            if (path.dirname(entryDir) !== userTrashRoot || !isPathUnderParent(userTrashRoot, entryDir)) {
                continue;
            }

            scanned += 1;
            const didRemove = await withTrashTokenLock(safeHandle, tokenId, async () => {
                if (!(await pathExists(entryDir))) {
                    return false;
                }
                const manifestPath = path.join(entryDir, MANIFEST_FILENAME);
                const currentTime = now();
                let shouldRemove = false;
                let raw;
                try {
                    raw = await fs.promises.readFile(manifestPath, 'utf8');
                } catch (err) {
                    if (err?.code === 'ENOENT') {
                        try {
                            const st = await fs.promises.lstat(entryDir);
                            if (st.mtimeMs + TRASH_TTL_MS <= currentTime) {
                                shouldRemove = true;
                            }
                        } catch {
                            shouldRemove = false;
                        }
                    } else {
                        // Transient filesystem errors must not delete active trash entries.
                        console.warn(`[trash] skipping sweep of ${entryDir} due to read error:`, err?.message || err);
                        return false;
                    }
                }
                if (raw !== undefined) {
                    let manifest;
                    try {
                        manifest = JSON.parse(raw);
                    } catch {
                        // Corrupt JSON manifest
                        shouldRemove = true;
                    }
                    if (!shouldRemove) {
                        if (!isPlainObject(manifest) || manifest.state !== 'active') {
                            shouldRemove = true;
                        } else if (manifest.pinned === true) {
                            shouldRemove = false;
                        } else if (typeof manifest.expiresAt === 'number' && Number.isFinite(manifest.expiresAt)) {
                            if (currentTime >= manifest.expiresAt) {
                                shouldRemove = true;
                            }
                        } else {
                            try {
                                const st = await fs.promises.lstat(entryDir);
                                if (st.mtimeMs + TRASH_TTL_MS <= currentTime) {
                                    shouldRemove = true;
                                }
                            } catch {
                                shouldRemove = false;
                            }
                        }
                    }
                }

                if (shouldRemove) {
                    await fs.promises.rm(entryDir, { recursive: true, force: true });
                    return true;
                }
                return false;
            });

            if (didRemove) {
                removed += 1;
            }
        }

        try {
            const remaining = await fs.promises.readdir(userTrashRoot);
            if (remaining.length === 0) {
                await fs.promises.rmdir(userTrashRoot);
            }
        } catch {
            // Best-effort empty user trash directory cleanup
        }
    }

    return { scanned, removed };
}

/**
 * Starts the background periodic sweep timer for expired trash entries.
 * The timer is `.unref()`'d so it does not keep the process alive; returns an idempotent stop function.
 *
 * @param {string} dataRoot Application data root directory
 * @param {{ intervalMs?: number }} [options]
 * @returns {() => void} Stop function
 */
export function startTrashCleanupScheduler(dataRoot, { intervalMs = DEFAULT_CLEANUP_INTERVAL_MS } = {}) {
    let stopped = false;
    const timer = setInterval(() => {
        if (stopped) {
            return;
        }
        sweepExpiredTrashEntries(dataRoot).catch((err) => {
            console.warn('[trash] periodic cleanup sweep failed:', err?.message || err);
        });
    }, intervalMs);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }

    return function stopTrashCleanupScheduler() {
        if (stopped) {
            return;
        }
        stopped = true;
        clearInterval(timer);
    };
}
