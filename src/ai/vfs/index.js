import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';

import { InMemoryFs } from 'just-bash';

import { PUBLIC_DIRECTORIES } from '../../constants.js';
import { serverDirectory } from '../../server-directory.js';
import { encodeScopePath } from '../../skills/scope.js';
import { normalizeExtKeyForMatch } from './extension-skills.js';
import { getChat, getChatState } from '../../chats/service.js';
import { getSettings } from '../../settings/service.js';
import { ConflictError } from '../../storage/errors.js';
import { getStorageEngine } from '../../storage/index.js';
import { getTrashEntryStatus, restoreTrashEntry } from '../../trash/service.js';
import { isVfsBashPythonAvailable } from '../bash-capabilities.js';
import {
    characterExists,
    createCharacterMount,
    deleteBoundPresetDirect,
    deleteBoundPresetStateDirect,
    deleteCardAppFileDirect,
    deleteCharacterForRevert,
    deleteCharacterStateDirect,
    listBoundPresetStateNamespacesForAvatar,
    readBoundPresetSnapshot,
    readBoundPresetStateSnapshot,
    readCardAppFileSnapshot,
    readCharLoreSnapshot,
    readCharacterAvatarSnapshot,
    readCharacterCardSnapshot,
    readCharacterStateSnapshot,
    renameCharacterDirect,
    writeBoundPresetDirect,
    writeBoundPresetStateDirect,
    writeCardAppFileDirect,
    writeCharLoreDirect,
    writeCharacterAvatarDirect,
    writeCharacterCardDirect,
    writeCharacterStateDirect,
} from './mounts/character-mount.js';
import {
    createAssetsMount,
    deleteAssetFileDirect,
    deleteAssetFontDirect,
    readAssetFileSnapshot,
    readAssetFontSnapshot,
    restoreAssetFontFromSnapshot,
    writeAssetFileDirect,
} from './mounts/assets-mount.js';
import {
    createChatMount,
    createChatsMount,
    createMemoryGraphMount,
    deleteChatFloorDirect,
    deleteChatForRevert,
    deleteFloorStateDirect,
    deleteFloorStateLogDirect,
    deleteMgNodeDirect,
    deleteMgStoreIfEmptyDirect,
    deletePlainChatStateDirect,
    hasActiveChatGeneration,
    parseChatKey,
    readChatFloorSnapshot,
    readChatMetadataSnapshot,
    readFloorStateLogSnapshot,
    readFloorStateSnapshotForVfs,
    readGroupMetadataSnapshot,
    readMgEdgesSnapshot,
    readMgNodeSnapshot,
    readPlainChatStateSnapshot,
    renameChatForRevert,
    writeChatFloorDirect,
    writeChatMetadataDirect,
    writeFloorStateDirect,
    writeFloorStateLogDirect,
    writeGroupMetadataDirect,
    writeMgEdgesDirect,
    writeMgNodeDirect,
    writePlainChatStateDirect,
} from './mounts/chat-mg-mount.js';
import {
    createGroupsMount,
    deleteGroupDirectRaw,
} from './mounts/groups-mount.js';
import {
    createPresetMount,
    deleteGlobalPresetDirect,
    deleteGlobalPresetStateDirect,
    inspectGlobalPresetSurvivingChildren,
    readGlobalPresetSnapshot,
    readGlobalPresetStateSnapshot,
    writeGlobalPresetDirect,
    writeGlobalPresetStateDirect,
} from './mounts/preset-mount.js';
import {
    createSettingsMount,
    deleteComfyWorkflowDirect,
    deleteExtensionSettingsDirect,
    deleteGlobalStateDirect,
    deleteMovingUiDirect,
    deleteQuickReplyDirect,
    readComfyWorkflowSnapshot,
    readExtensionSettingsSnapshot,
    readGlobalStateSnapshot,
    readMovingUiSnapshot,
    readQuickReplySnapshot,
    readSettingsSliceSnapshot,
    writeComfyWorkflowDirect,
    writeExtensionSettingsDirect,
    writeGlobalStateDirect,
    writeMovingUiDirect,
    writeQuickReplyDirect,
    writeSettingsSliceDirect,
} from './mounts/settings-mount.js';
import {
    createSkillsMount,
    createRuntimeMount,
    deleteUserSkillFileDirect,
    listUserSkillAuxFiles,
    parseSkillResourceId,
    readUserSkillFileSnapshot,
    writeUserSkillFileDirect,
} from './mounts/skills-runtime-mount.js';
import {
    createWorldbookMount,
    deleteWorldBookDirect,
    deleteWorldBookEntryDirect,
    listWorldBookEntryIds,
    readWorldBookEntrySnapshot,
    readWorldBookMetaSnapshot,
    writeWorldBookEntryDirect,
    writeWorldBookMetaDirect,
} from './mounts/worldbook-mount.js';
import {
    canAccessAdminRuntime,
    createAdminMount,
    readAdminConfigSnapshot,
    writeAdminConfigDirect,
} from './mounts/admin-mount.js';
import { createAttachmentsMount } from './mounts/attachments-mount.js';
import {
    clearThemeCssDirect,
    createThemesMount,
    deleteThemeDirect,
    readThemeCssSnapshot,
    readThemeJsonSnapshot,
    writeThemeCssDirect,
    writeThemeJsonDirect,
} from './mounts/themes-mount.js';
import {
    cachedVfsRead,
    createVfsReadCache,
    decodeResourceSeg,
    dirnameVfs,
    encodeResourceSeg,
    formatJson,
    makeDirStat,
    makeDirent,
    makeFileStat,
    makeSymlinkStat,
    normalizeVfsOwner,
    normalizeVfsPath,
    resolveVfsPath,
    splitVfsPath,
    toUint8Array,
    vfsError,
    withOwnerVfsWriteLock,
    withVfsPersistentWrite,
} from './path-utils.js';

export { withOwnerVfsWriteLock, withVfsPersistentWrite };

const DEFAULT_REPO_ROOT = serverDirectory;
const serverVersionCache = new Map();

function readServerVersionForRoot(repoRoot) {
    const root = repoRoot || DEFAULT_REPO_ROOT;
    if (serverVersionCache.has(root)) {
        return serverVersionCache.get(root);
    }
    let version = '';
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        if (typeof parsed?.version === 'string') {
            version = parsed.version.trim();
        }
    } catch {
        version = '';
    }
    serverVersionCache.set(root, version);
    return version;
}

// downstream-limit(protocol): POSIX SYMLOOP_MAX bound (40) preventing infinite symlink resolution loops
const MAX_SYMLINK_HOPS = 40;

const ROOT_ENTRIES = Object.freeze([
    { name: 'env.json', kind: 'file' },
    { name: 'character', kind: 'directory' },
    { name: 'groups', kind: 'directory' },
    { name: 'chats', kind: 'directory' },
    { name: 'preset', kind: 'directory' },
    { name: 'worldbooks', kind: 'directory' },
    { name: 'themes', kind: 'directory' },
    { name: 'assets', kind: 'directory' },
    { name: 'chat', kind: 'directory' },
    { name: 'settings', kind: 'directory' },
    { name: 'memory-graph', kind: 'directory' },
    { name: 'skills', kind: 'directory' },
    { name: 'runtime', kind: 'directory' },
    { name: 'attachments', kind: 'directory' },
    { name: 'scratch', kind: 'directory' },
    { name: 'tmp', kind: 'symlink' },
]);

function isEnoentError(err) {
    return err?.code === 'ENOENT' || /^ENOENT\b/.test(String(err?.message || ''));
}

function encodeByteString(uint8) {
    return Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength).toString('latin1');
}

/**
 * Decode non-UTF-8 string write encodings (`binary`, `latin1`, `base64`, `hex`)
 * into raw bytes so mounts persist exact byte sequences instead of UTF-8 text.
 */
function unpackEncodedString(content, options) {
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const isEncodedString = typeof content === 'string'
        && (encoding === 'binary' || encoding === 'latin1' || encoding === 'base64' || encoding === 'hex');
    return isEncodedString ? toUint8Array(content, encoding) : content;
}

function decodeContentWithEncoding(uint8, options) {
    const encoding = typeof options === 'string' ? options : (options?.encoding || 'utf8');
    const buf = Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    if (encoding === 'latin1' || encoding === 'binary') return buf.toString('latin1');
    if (encoding === 'base64') return buf.toString('base64');
    if (encoding === 'hex') return buf.toString('hex');
    if (encoding === 'ascii') return buf.toString('ascii');
    return buf.toString('utf8');
}

function splitTwoEncoded(tail, delimiter, resourceId) {
    const idx = tail.indexOf(delimiter);
    if (idx <= 0 || idx === tail.length - 1 || tail.indexOf(delimiter, idx + 1) !== -1) {
        throw vfsError('EINVAL', `Malformed composite ResourceId: ${resourceId}`);
    }
    return [decodeResourceSeg(tail.slice(0, idx)), decodeResourceSeg(tail.slice(idx + 1))];
}

function splitThreeEncoded(tail, delimiter, resourceId) {
    const parts = tail.split(delimiter);
    if (parts.length !== 3 || parts.some(p => !p)) {
        throw vfsError('EINVAL', `Malformed composite ResourceId: ${resourceId}`);
    }
    return parts.map(decodeResourceSeg);
}

const ENV_NON_EXTENSION_KEYS = new Set([
    'disabledExtensions',
    'notifyUpdates',
    'variables',
    'character_allowed_regex',
    'preset_allowed_regex',
    'regex_presets',
    'regex_perf_detection',
    'expressionOverrides',
    'character_editor_assistant',
    'completion_preset_assistant',
]);

async function buildEnvDoc(ctx) {
    const settings = (await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {};
    const adminAccess = canAccessAdminRuntime(ctx);
    let storageEngine;
    if (adminAccess) {
        storageEngine = 'unknown';
        try {
            storageEngine = getStorageEngine()?.constructor?.name || 'unknown';
        } catch {
            // Storage may not be initialized in edge cases
        }
    }
    const extSettings = settings.extension_settings && typeof settings.extension_settings === 'object'
        ? settings.extension_settings
        : {};
    const disabledExtensions = Array.isArray(extSettings.disabledExtensions)
        ? [...new Set(extSettings.disabledExtensions.map(v => String(v || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b))
        : [];
    const disabledMatchSet = new Set(disabledExtensions.map(normalizeExtKeyForMatch));
    const enabledExtensions = Object.keys(extSettings)
        .filter((key) => !ENV_NON_EXTENSION_KEYS.has(key) && !disabledMatchSet.has(normalizeExtKeyForMatch(key)))
        .sort((a, b) => a.localeCompare(b));
    const serverVersion = readServerVersionForRoot(ctx.repoRoot);
    return {
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        ...(serverVersion ? { serverVersion } : {}),
        activeTabContext: ctx.activeTabContext || null,
        mainApi: settings.main_api || 'openai',
        enabledExtensions,
        disabledExtensions,
        ...(adminAccess ? { storageEngine } : {}),
        isAdmin: adminAccess,
        pageConnected: typeof ctx.pageRpc === 'function',
        bashPython: isVfsBashPythonAvailable(),
    };
}

/**
 * Create a per-user, per-session Luker virtual filesystem implementing just-bash's
 * async `IFileSystem` interface plus TurnLedger revert helpers.
 *
 * @param {{
 *   owner: { handle: string, directories?: Record<string, string>, isAdmin?: boolean },
 *   sessionId?: string,
 *   turnId?: string | null,
 *   activeTabContext?: object | null,
 *   turnLedger?: object | null,
 *   scratchFs?: import('just-bash').IFileSystem | null,
 *   pageRpc?: ((action: string, payload?: any) => Promise<any>) | null,
 *   onMutated?: ((event: any) => Promise<void> | void) | null,
 *   beforeSettingsWrite?: (() => Promise<void> | void) | null,
 *   readCacheBudgetBytes?: number,
 *   repoRoot?: string,
 *   docsDir?: string,
 *   scriptsDir?: string,
 *   thirdPartyExtensionsDir?: string,
 *   enableUserAccounts?: boolean,
 * }} options
 */
export function createLukerVfs({
    owner: rawOwner,
    sessionId = '',
    turnId = null,
    turnOpAdmitted = null,
    activeTabContext = null,
    turnLedger = null,
    scratchFs = null,
    attachments = [],
    pageRpc = null,
    onMutated = null,
    beforeSettingsWrite = null,
    assertWriteQuota = null,
    readCacheBudgetBytes = undefined,
    repoRoot = DEFAULT_REPO_ROOT,
    defaultRoot = null,
    docsDir = path.join(repoRoot, 'docs'),
    publicDir = path.join(repoRoot, 'public'),
    scriptsDir = path.join(repoRoot, 'public', 'scripts'),
    serverSrcDir = path.join(repoRoot, 'src'),
    thirdPartyExtensionsDir = undefined,
    builtInExtensionsDir = undefined,
    globalExtensionsDir = undefined,
    configPath = null,
    enableUserAccounts,
    extensionsEnabled,
} = {}) {
    const owner = normalizeVfsOwner(rawOwner);
    if (!owner || typeof owner.handle !== 'string' || !owner.handle.trim()) {
        throw vfsError('EINVAL', 'createLukerVfs requires owner with a non-empty handle');
    }

    const resolvedThirdPartyExtensionsDir = thirdPartyExtensionsDir
        ?? path.join(repoRoot, 'public', 'scripts', 'extensions', 'third-party');
    const resolvedBuiltInExtensionsDir = builtInExtensionsDir
        ?? path.join(scriptsDir, 'extensions');
    const resolvedGlobalExtensionsDir = globalExtensionsDir
        ?? thirdPartyExtensionsDir
        ?? (repoRoot !== DEFAULT_REPO_ROOT
            ? path.join(repoRoot, 'public', 'scripts', 'extensions', 'third-party')
            : path.resolve(PUBLIC_DIRECTORIES.globalExtensions));

    const scratch = scratchFs || new InMemoryFs();
    const readCache = createVfsReadCache(
        readCacheBudgetBytes !== undefined ? { budgetBytes: readCacheBudgetBytes } : {},
    );

    const ctx = {
        owner,
        sessionId: String(sessionId || ''),
        turnId: turnId ?? null,
        turnOpAdmitted,
        activeTabContext: activeTabContext ?? null,
        turnLedger: turnLedger ?? null,
        attachments: Array.isArray(attachments) ? attachments : [],
        pageRpc: pageRpc ?? null,
        onMutated: onMutated ?? null,
        beforeSettingsWrite: typeof beforeSettingsWrite === 'function' ? beforeSettingsWrite : null,
        readCache,
        defaultRoot,
        docsDir,
        publicDir,
        scriptsDir,
        serverSrcDir,
        thirdPartyExtensionsDir: resolvedThirdPartyExtensionsDir,
        builtInExtensionsDir: resolvedBuiltInExtensionsDir,
        globalExtensionsDir: resolvedGlobalExtensionsDir,
        configPath,
        enableUserAccounts,
        extensionsEnabled,
    };

    const mounts = {
        character: createCharacterMount(ctx),
        groups: createGroupsMount(ctx),
        chats: createChatsMount(ctx),
        preset: createPresetMount(ctx),
        worldbooks: createWorldbookMount(ctx),
        themes: createThemesMount(ctx),
        assets: createAssetsMount(ctx),
        chat: createChatMount(ctx),
        settings: createSettingsMount(ctx),
        'memory-graph': createMemoryGraphMount(ctx),
        skills: createSkillsMount(ctx),
        admin: createAdminMount(ctx),
        runtime: createRuntimeMount(ctx),
        attachments: createAttachmentsMount(ctx),
    };

    function toScratchSubPath(segs) {
        return segs.length === 0 ? '/' : `/${segs.join('/')}`;
    }

    function assertActiveTurnForMutation(mountName) {
        if (!ctx.turnLedger || !ctx.turnId) return;
        if (mountName === 'runtime' || mountName === 'attachments') return;
        if (ctx.turnOpAdmitted === false) {
            const err = new ConflictError('turn_not_active', { turnId: ctx.turnId });
            err.message = `turn-ledger: turn "${ctx.turnId}" is not active for handle "${ctx.owner.handle}"`;
            throw err;
        }
        if (typeof ctx.turnLedger.assertActiveTurn === 'function') {
            ctx.turnLedger.assertActiveTurn(ctx.owner, ctx.turnId, {
                allowFinalizing: ctx.turnOpAdmitted === true,
            });
        }
    }

    async function readlinkNoFollow(normalizedPath) {
        const segs = splitVfsPath(normalizedPath);
        if (segs.length === 1 && segs[0] === 'tmp') {
            return '/scratch';
        }
        if (segs.length >= 1 && segs[0] === 'scratch') {
            return await scratch.readlink(toScratchSubPath(segs.slice(1)));
        }
        if (segs.length >= 1 && mounts[segs[0]] && typeof mounts[segs[0]].readlink === 'function') {
            return await mounts[segs[0]].readlink(segs.slice(1));
        }
        throw vfsError('EINVAL', `Not a symlink: ${normalizedPath}`);
    }

    async function lstatNoFollow(normalizedPath) {
        const segs = splitVfsPath(normalizedPath);
        if (segs.length === 0) return makeDirStat();
        if (segs.length === 1 && segs[0] === 'env.json') {
            const envDoc = await buildEnvDoc(ctx);
            return makeFileStat(Buffer.byteLength(formatJson(envDoc), 'utf8'));
        }
        if (segs.length === 1 && segs[0] === 'tmp') {
            return makeSymlinkStat('/scratch');
        }
        if (segs[0] === 'scratch') {
            if (segs.length === 1) return makeDirStat();
            return await scratch.lstat(toScratchSubPath(segs.slice(1)));
        }
        const mount = mounts[segs[0]];
        if (!mount) throw vfsError('ENOENT', `No such file or directory: ${normalizedPath}`);
        return await mount.lstat(segs.slice(1));
    }

    async function resolveSymlinks(rawPath, { followFinal = true, allowMissingFinal = false } = {}) {
        let current = normalizeVfsPath(rawPath);
        let hops = 0;

        while (true) {
            const segs = splitVfsPath(current);
            let expanded = false;

            for (let i = 0; i < segs.length; i++) {
                const isLast = i === segs.length - 1;
                if (isLast && !followFinal) break;

                const prefix = `/${segs.slice(0, i + 1).join('/')}`;
                let st;
                try {
                    st = await lstatNoFollow(prefix);
                } catch (err) {
                    if (allowMissingFinal && isEnoentError(err)) {
                        break;
                    }
                    throw err;
                }

                if (st.isSymbolicLink) {
                    hops += 1;
                    if (hops > MAX_SYMLINK_HOPS) {
                        throw vfsError('ELOOP', `Too many levels of symbolic links: ${rawPath}`);
                    }
                    const target = await readlinkNoFollow(prefix);
                    const resolvedPrefix = target.startsWith('/')
                        ? normalizeVfsPath(target)
                        : resolveVfsPath(dirnameVfs(prefix), target);
                    const rest = segs.slice(i + 1);
                    current = rest.length > 0
                        ? normalizeVfsPath(`${resolvedPrefix}/${rest.join('/')}`)
                        : resolvedPrefix;
                    expanded = true;
                    break;
                }
            }

            if (!expanded) {
                return current;
            }
        }
    }

    async function readFileBufferResolved(resolvedPath) {
        const segs = splitVfsPath(resolvedPath);
        if (segs.length === 0) throw vfsError('EISDIR', 'Is a directory: /');
        if (segs.length === 1 && segs[0] === 'env.json') {
            return toUint8Array(formatJson(await buildEnvDoc(ctx)));
        }
        if (segs[0] === 'scratch') {
            if (segs.length === 1) throw vfsError('EISDIR', 'Is a directory: /scratch');
            return await scratch.readFileBuffer(toScratchSubPath(segs.slice(1)));
        }
        const mount = mounts[segs[0]];
        if (!mount) throw vfsError('ENOENT', `No such file or directory: ${resolvedPath}`);
        if (typeof mount.readFileBuffer === 'function') {
            return await mount.readFileBuffer(segs.slice(1));
        }
        const text = await mount.readFile(segs.slice(1));
        return toUint8Array(text);
    }

    // ────────────────────────── TurnLedger Revert Routing ──────────────────────────

    async function readResourceState(record) {
        const resourceId = String(record?.resourceId || '');
        if (resourceId.startsWith('card:')) {
            return await readCharacterCardSnapshot(owner, decodeResourceSeg(resourceId.slice('card:'.length)));
        }
        if (resourceId.startsWith('card_avatar:')) {
            return await readCharacterAvatarSnapshot(owner, decodeResourceSeg(resourceId.slice('card_avatar:'.length)));
        }
        if (resourceId.startsWith('asset_font:')) {
            return await readAssetFontSnapshot(owner, decodeResourceSeg(resourceId.slice('asset_font:'.length)));
        }
        if (resourceId.startsWith('asset_file:')) {
            const [bucket, relPath] = splitTwoEncoded(resourceId.slice('asset_file:'.length), '#', resourceId);
            return await readAssetFileSnapshot(owner, bucket, relPath);
        }
        if (resourceId === 'settings:world_info_char_lore') {
            return await readCharLoreSnapshot(owner);
        }
        if (resourceId.startsWith('bound_preset:')) {
            const [avatar, presetName] = splitTwoEncoded(resourceId.slice('bound_preset:'.length), '#', resourceId);
            return await readBoundPresetSnapshot(owner, avatar, presetName);
        }
        if (resourceId.startsWith('bound_preset_state:')) {
            const [avatar, presetName, namespace] = splitThreeEncoded(resourceId.slice('bound_preset_state:'.length), '#', resourceId);
            return await readBoundPresetStateSnapshot(owner, avatar, presetName, namespace);
        }
        if (resourceId.startsWith('state:character:')) {
            const [avatar, namespace] = splitTwoEncoded(resourceId.slice('state:character:'.length), '#', resourceId);
            return await readCharacterStateSnapshot(owner, avatar, namespace);
        }
        if (resourceId.startsWith('card_app_file:')) {
            const [avatar, relPath] = splitTwoEncoded(resourceId.slice('card_app_file:'.length), '#', resourceId);
            return await readCardAppFileSnapshot(owner, avatar, relPath, { binary: 'auto' });
        }
        if (resourceId.startsWith('card_app_bin:')) {
            const [avatar, relPath] = splitTwoEncoded(resourceId.slice('card_app_bin:'.length), '#', resourceId);
            return await readCardAppFileSnapshot(owner, avatar, relPath, { binary: true });
        }
        if (resourceId.startsWith('char_rename:')) {
            const newAvatar = decodeResourceSeg(resourceId.slice('char_rename:'.length));
            if (characterExists(owner, newAvatar)) {
                return { existed: true, kind: 'json', value: { avatar: newAvatar } };
            }
            const oldAvatar = typeof record?.beforeSnapshot?.value?.avatar === 'string'
                ? record.beforeSnapshot.value.avatar
                : '';
            if (oldAvatar && characterExists(owner, oldAvatar)) {
                return { existed: true, kind: 'json', value: { avatar: oldAvatar } };
            }
            return { existed: false, kind: 'json', value: null };
        }
        if (resourceId.startsWith('chat_rename:')) {
            const dstChatKey = decodeResourceSeg(resourceId.slice('chat_rename:'.length));
            if (await getChat(owner, parseChatKey(dstChatKey))) {
                return { existed: true, kind: 'json', value: { chatKey: dstChatKey } };
            }
            const srcChatKey = typeof record?.beforeSnapshot?.value?.chatKey === 'string'
                ? record.beforeSnapshot.value.chatKey
                : '';
            if (srcChatKey && await getChat(owner, parseChatKey(srcChatKey))) {
                return { existed: true, kind: 'json', value: { chatKey: srcChatKey } };
            }
            return { existed: false, kind: 'json', value: null };
        }
        if (resourceId.startsWith('trash_delete:')) {
            return { existed: false, kind: 'json', value: null };
        }
        if (resourceId.startsWith('preset:')) {
            const [apiId, name] = splitTwoEncoded(resourceId.slice('preset:'.length), ':', resourceId);
            return await readGlobalPresetSnapshot(owner, apiId, name);
        }
        if (resourceId.startsWith('state:preset:')) {
            const rest = resourceId.slice('state:preset:'.length);
            const colonIdx = rest.indexOf(':');
            if (colonIdx <= 0) throw vfsError('EINVAL', `Malformed composite ResourceId: ${resourceId}`);
            const apiId = decodeResourceSeg(rest.slice(0, colonIdx));
            const [name, namespace] = splitTwoEncoded(rest.slice(colonIdx + 1), '#', resourceId);
            return await readGlobalPresetStateSnapshot(owner, apiId, name, namespace);
        }
        if (resourceId.startsWith('wb_meta:')) {
            return await readWorldBookMetaSnapshot(owner, decodeResourceSeg(resourceId.slice('wb_meta:'.length)));
        }
        if (resourceId.startsWith('wb_entry:')) {
            const [bookName, uidStr] = splitTwoEncoded(resourceId.slice('wb_entry:'.length), '#', resourceId);
            return await readWorldBookEntrySnapshot(owner, bookName, Number(uidStr));
        }
        if (resourceId.startsWith('chat_meta:')) {
            const target = parseChatKey(decodeResourceSeg(resourceId.slice('chat_meta:'.length)));
            return await readChatMetadataSnapshot(owner, target);
        }
        if (resourceId.startsWith('group:')) {
            return await readGroupMetadataSnapshot(owner, decodeResourceSeg(resourceId.slice('group:'.length)));
        }
        if (resourceId.startsWith('comfy_workflow:')) {
            return await readComfyWorkflowSnapshot(owner, decodeResourceSeg(resourceId.slice('comfy_workflow:'.length)));
        }
        if (resourceId.startsWith('chat_floor:')) {
            const [chatKey, idxStr] = splitTwoEncoded(resourceId.slice('chat_floor:'.length), '#', resourceId);
            return await readChatFloorSnapshot(owner, parseChatKey(chatKey), Number(idxStr));
        }
        if (resourceId.startsWith('state:chat:')) {
            const [chatKey, ns] = splitTwoEncoded(resourceId.slice('state:chat:'.length), '#', resourceId);
            return await readPlainChatStateSnapshot(owner, parseChatKey(chatKey), ns);
        }
        if (resourceId.startsWith('floor_state:')) {
            const [chatKey, ns] = splitTwoEncoded(resourceId.slice('floor_state:'.length), '#', resourceId);
            return await readFloorStateSnapshotForVfs(owner, parseChatKey(chatKey), ns);
        }
        if (resourceId.startsWith('floor_state_log:')) {
            const [chatKey, ns] = splitTwoEncoded(resourceId.slice('floor_state_log:'.length), '#', resourceId);
            return await readFloorStateLogSnapshot(owner, parseChatKey(chatKey), ns);
        }
        if (resourceId.startsWith('mg_node:')) {
            const [chatKey, nodeId] = splitTwoEncoded(resourceId.slice('mg_node:'.length), '#', resourceId);
            return await readMgNodeSnapshot(owner, parseChatKey(chatKey), nodeId);
        }
        if (resourceId.startsWith('mg_edges:')) {
            const target = parseChatKey(decodeResourceSeg(resourceId.slice('mg_edges:'.length)));
            return await readMgEdgesSnapshot(owner, target);
        }
        if (resourceId.startsWith('settings:')) {
            return await readSettingsSliceSnapshot(owner, resourceId.slice('settings:'.length));
        }
        if (resourceId.startsWith('ext_settings:')) {
            return await readExtensionSettingsSnapshot(owner, decodeResourceSeg(resourceId.slice('ext_settings:'.length)));
        }
        if (resourceId.startsWith('state:global:')) {
            return await readGlobalStateSnapshot(owner, decodeResourceSeg(resourceId.slice('state:global:'.length)));
        }
        if (resourceId.startsWith('quick_reply:')) {
            return await readQuickReplySnapshot(owner, decodeResourceSeg(resourceId.slice('quick_reply:'.length)));
        }
        if (resourceId.startsWith('moving_ui:')) {
            return await readMovingUiSnapshot(owner, decodeResourceSeg(resourceId.slice('moving_ui:'.length)));
        }
        if (resourceId.startsWith('skill:')) {
            const { scope, skillName, relPath } = parseSkillResourceId(resourceId);
            return await readUserSkillFileSnapshot(owner, scope, skillName, relPath);
        }
        if (resourceId.startsWith('theme:')) {
            return await readThemeJsonSnapshot(owner, decodeResourceSeg(resourceId.slice('theme:'.length)));
        }
        if (resourceId.startsWith('theme_css:')) {
            return await readThemeCssSnapshot(owner, decodeResourceSeg(resourceId.slice('theme_css:'.length)));
        }
        if (resourceId === 'admin:config_yaml') {
            return await readAdminConfigSnapshot(ctx);
        }
        throw vfsError('EINVAL', `Unsupported resourceId for readResourceState: ${resourceId}`);
    }

    function computeResultingChatFloorCount(liveLen, encodedChatKey, plannedDeletes, plannedWrites) {
        let count = 0;
        for (let i = 0; i < liveLen; i += 1) {
            if (!plannedDeletes.has(`chat_floor:${encodedChatKey}#${i}`)) {
                count += 1;
            }
        }
        const prefix = `chat_floor:${encodedChatKey}#`;
        for (const writeId of plannedWrites) {
            if (!writeId.startsWith(prefix)) continue;
            const idx = Number(writeId.slice(prefix.length));
            if (Number.isInteger(idx) && idx >= liveLen) {
                count += 1;
            }
        }
        return count;
    }

    async function preflightResourceState({
        resourceId,
        action,
        nextValue,
        plannedDeletes = new Set(),
        plannedWrites = new Set(),
    } = {}) {
        const id = String(resourceId || '');

        if (action === 'write') {
            if (id.startsWith('char_rename:')) {
                const newAvatar = decodeResourceSeg(id.slice('char_rename:'.length));
                const targetAvatar = typeof nextValue?.avatar === 'string' ? nextValue.avatar : '';
                if (!targetAvatar) {
                    return { status: 'conflict', reason: `Invalid character rename revert target for ${id}` };
                }
                if (!characterExists(owner, newAvatar)) {
                    return { status: 'conflict', reason: `Cannot revert character rename because "${newAvatar}" no longer exists` };
                }
                if (targetAvatar !== newAvatar && characterExists(owner, targetAvatar)) {
                    return { status: 'conflict', reason: `Cannot revert character rename because "${targetAvatar}" already exists` };
                }
                return;
            }
            if (id.startsWith('chat_rename:')) {
                const dstChatKey = decodeResourceSeg(id.slice('chat_rename:'.length));
                const targetChatKey = typeof nextValue?.chatKey === 'string' ? nextValue.chatKey : '';
                if (!targetChatKey) {
                    return { status: 'conflict', reason: `Invalid chat rename revert target for ${id}` };
                }
                const dstTarget = parseChatKey(dstChatKey);
                if (hasActiveChatGeneration(owner, dstTarget)) {
                    return { status: 'conflict', reason: `Cannot revert chat rename on "${dstChatKey}" while a main-chat generation is active` };
                }
                if (!(await getChat(owner, dstTarget))) {
                    return { status: 'conflict', reason: `Cannot revert chat rename because "${dstChatKey}" no longer exists` };
                }
                if (targetChatKey !== dstChatKey && await getChat(owner, parseChatKey(targetChatKey))) {
                    return { status: 'conflict', reason: `Cannot revert chat rename because "${targetChatKey}" already exists` };
                }
                return;
            }
            if (id.startsWith('trash_delete:')) {
                const tokenId = decodeResourceSeg(id.slice('trash_delete:'.length));
                const status = await getTrashEntryStatus(owner, tokenId);
                if (!status.active) {
                    return { status: 'conflict', reason: `Trash entry "${tokenId}" is no longer available to restore` };
                }
                return;
            }
            if (id.startsWith('card:')) {
                const avatar = decodeResourceSeg(id.slice('card:'.length));
                if (!characterExists(owner, avatar)) {
                    return { status: 'conflict', reason: `Cannot revert character card because character "${avatar}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('card_avatar:')) {
                const avatar = decodeResourceSeg(id.slice('card_avatar:'.length));
                const parentCardId = `card:${encodeResourceSeg(avatar)}`;
                if (!characterExists(owner, avatar) && !plannedWrites.has(parentCardId)) {
                    return { status: 'conflict', reason: `Cannot revert character avatar because character "${avatar}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('card_app_file:') || id.startsWith('card_app_bin:')) {
                const prefix = id.startsWith('card_app_bin:') ? 'card_app_bin:' : 'card_app_file:';
                const [avatar] = splitTwoEncoded(id.slice(prefix.length), '#', id);
                const parentCardId = `card:${encodeResourceSeg(avatar)}`;
                if (!characterExists(owner, avatar) && !plannedWrites.has(parentCardId)) {
                    return { status: 'conflict', reason: `Cannot revert CardApp file because character "${avatar}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('group:')) {
                return;
            }
            if (id.startsWith('bound_preset:')) {
                const [avatar] = splitTwoEncoded(id.slice('bound_preset:'.length), '#', id);
                if (!characterExists(owner, avatar)) {
                    return { status: 'conflict', reason: `Cannot revert bound preset because character "${avatar}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('bound_preset_state:')) {
                const [avatar, presetName] = splitThreeEncoded(id.slice('bound_preset_state:'.length), '#', id);
                if (!characterExists(owner, avatar)) {
                    return { status: 'conflict', reason: `Cannot revert bound preset state because character "${avatar}" no longer exists` };
                }
                const parentId = `bound_preset:${encodeResourceSeg(avatar)}#${encodeResourceSeg(presetName)}`;
                if (!(await readBoundPresetSnapshot(owner, avatar, presetName)).existed && !plannedWrites.has(parentId)) {
                    return { status: 'conflict', reason: `Cannot revert bound preset state because bound preset "${presetName}" no longer exists on ${avatar}` };
                }
                return;
            }
            if (id.startsWith('state:character:')) {
                const [avatar] = splitTwoEncoded(id.slice('state:character:'.length), '#', id);
                if (!characterExists(owner, avatar)) {
                    return { status: 'conflict', reason: `Cannot revert character state because character "${avatar}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('state:preset:')) {
                const rest = id.slice('state:preset:'.length);
                const colonIdx = rest.indexOf(':');
                if (colonIdx <= 0) throw vfsError('EINVAL', `Malformed composite ResourceId: ${id}`);
                const apiId = decodeResourceSeg(rest.slice(0, colonIdx));
                const [name] = splitTwoEncoded(rest.slice(colonIdx + 1), '#', id);
                const parentId = `preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(name)}`;
                if (!(await readGlobalPresetSnapshot(owner, apiId, name)).existed && !plannedWrites.has(parentId)) {
                    return { status: 'conflict', reason: `Cannot revert preset state because preset "${apiId}/${name}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('wb_entry:')) {
                const [bookName] = splitTwoEncoded(id.slice('wb_entry:'.length), '#', id);
                const parentId = `wb_meta:${encodeResourceSeg(bookName)}`;
                if (!(await readWorldBookMetaSnapshot(owner, bookName)).existed && !plannedWrites.has(parentId)) {
                    return { status: 'conflict', reason: `Cannot revert worldbook entry because worldbook "${bookName}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('chat_meta:')) {
                const chatKey = decodeResourceSeg(id.slice('chat_meta:'.length));
                if (!(await getChat(owner, parseChatKey(chatKey)))) {
                    return { status: 'conflict', reason: `Cannot revert chat metadata because chat "${chatKey}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('chat_floor:')) {
                const [chatKey, idxStr] = splitTwoEncoded(id.slice('chat_floor:'.length), '#', id);
                const idx = Number(idxStr);
                const target = parseChatKey(chatKey);
                if (hasActiveChatGeneration(owner, target)) {
                    return { status: 'conflict', reason: `Cannot revert chat floor #${idx} while a main-chat generation is active` };
                }
                const liveChat = await getChat(owner, target);
                if (!liveChat || !Array.isArray(liveChat.body)) {
                    return { status: 'conflict', reason: `Cannot revert chat floor #${idx} because chat "${chatKey}" no longer exists` };
                }
                if (!Number.isInteger(idx) || idx < 0) {
                    return { status: 'conflict', reason: `Invalid chat floor index #${idx}` };
                }
                const liveLen = liveChat.body.length;
                const encodedChatKey = encodeResourceSeg(chatKey);
                for (let prev = 0; prev < idx; prev += 1) {
                    const prevId = `chat_floor:${encodedChatKey}#${prev}`;
                    if (plannedDeletes.has(prevId) || (prev >= liveLen && !plannedWrites.has(prevId))) {
                        return {
                            status: 'conflict',
                            reason: `Refusing to revert-restore non-contiguous chat floor #${idx} because floor #${prev} is missing (chat length ${liveLen})`,
                        };
                    }
                }
                return;
            }
            if (id.startsWith('state:chat:')) {
                const [chatKey, ns] = splitTwoEncoded(id.slice('state:chat:'.length), '#', id);
                const target = parseChatKey(chatKey);
                if (!(await getChat(owner, target))) {
                    return { status: 'conflict', reason: `Cannot revert chat state because chat "${chatKey}" no longer exists` };
                }
                const floorLog = await getChatState(owner, target, `${ns}__floor_log`);
                if (floorLog != null && !plannedDeletes.has(`floor_state:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(ns)}`)) {
                    return { status: 'conflict', reason: `Namespace "${ns}" is managed by floor-state; refusing to overwrite plain chat state` };
                }
                return;
            }
            if (id.startsWith('floor_state_log:')) {
                const [chatKey] = splitTwoEncoded(id.slice('floor_state_log:'.length), '#', id);
                const liveChat = await getChat(owner, parseChatKey(chatKey));
                if (!liveChat) {
                    return { status: 'conflict', reason: `Cannot revert floor-state log because chat "${chatKey}" no longer exists` };
                }
                return;
            }
            if (id.startsWith('floor_state:') || id.startsWith('mg_node:') || id.startsWith('mg_edges:')) {
                const chatKey = id.startsWith('mg_edges:')
                    ? decodeResourceSeg(id.slice('mg_edges:'.length))
                    : splitTwoEncoded(id.slice(id.indexOf(':') + 1), '#', id)[0];
                const target = parseChatKey(chatKey);
                const liveChat = await getChat(owner, target);
                if (!liveChat || !Array.isArray(liveChat.body)) {
                    return { status: 'conflict', reason: `Cannot revert floor-bound state because chat "${chatKey}" no longer exists` };
                }
                const encodedChatKey = encodeResourceSeg(chatKey);
                if (computeResultingChatFloorCount(liveChat.body.length, encodedChatKey, plannedDeletes, plannedWrites) < 1) {
                    return { status: 'conflict', reason: `Cannot revert floor-bound state on "${chatKey}" without at least one chat floor` };
                }
                return;
            }
            if (id.startsWith('skill:')) {
                const { scope, skillName, relPath } = parseSkillResourceId(id);
                if (relPath !== 'SKILL.md') {
                    const scopeEncoded = encodeScopePath(scope);
                    const rootId = `skill:${encodeResourceSeg(scopeEncoded)}:${encodeResourceSeg(skillName)}/${encodeResourceSeg('SKILL.md')}`;
                    if (!(await readUserSkillFileSnapshot(owner, scope, skillName, 'SKILL.md')).existed && !plannedWrites.has(rootId)) {
                        return { status: 'conflict', reason: `Cannot revert skill file "${relPath}" because skill "${skillName}" no longer exists` };
                    }
                }
                return;
            }
            if (id.startsWith('theme_css:')) {
                const themeName = decodeResourceSeg(id.slice('theme_css:'.length));
                const parentId = `theme:${encodeResourceSeg(themeName)}`;
                if (!(await readThemeJsonSnapshot(owner, themeName)).existed && !plannedWrites.has(parentId)) {
                    return { status: 'conflict', reason: `Cannot revert theme CSS because user theme "${themeName}" no longer exists` };
                }
                return;
            }
            return;
        }

        if (action !== 'delete') return;

        if (id === 'admin:config_yaml') {
            return { status: 'conflict', reason: 'Cannot revert-delete server config.yaml via VFS' };
        }
        if (id.startsWith('trash_delete:')) {
            return { status: 'conflict', reason: `Unsupported delete revert for trash_delete resource: ${id}` };
        }
        if (id.startsWith('bound_preset:')) {
            const [avatar, presetName] = splitTwoEncoded(id.slice('bound_preset:'.length), '#', id);
            if (!characterExists(owner, avatar)) {
                return { status: 'conflict', reason: `Cannot revert-delete bound preset because character "${avatar}" no longer exists` };
            }
            const allStates = await listBoundPresetStateNamespacesForAvatar(owner, avatar, presetName);
            const survivingStates = allStates.filter(ns =>
                !plannedDeletes.has(`bound_preset_state:${encodeResourceSeg(avatar)}#${encodeResourceSeg(presetName)}#${encodeResourceSeg(ns)}`),
            );
            if (survivingStates.length > 0) {
                return {
                    status: 'conflict',
                    reason: `Refusing to revert-delete bound preset "${presetName}" on ${avatar} because surviving state namespaces remain: ${survivingStates.join(', ')}`,
                };
            }
            return;
        }
        if (id.startsWith('preset:')) {
            const [apiId, name] = splitTwoEncoded(id.slice('preset:'.length), ':', id);
            const { stateNamespaces, skillNames } = await inspectGlobalPresetSurvivingChildren(owner, apiId, name);
            const survivingStates = stateNamespaces.filter(ns =>
                !plannedDeletes.has(`state:preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(name)}#${encodeResourceSeg(ns)}`),
            );
            const scopeEncoded = encodeScopePath({ kind: 'preset', name });
            const survivingSkills = skillNames.filter(skillName =>
                !plannedDeletes.has(`skill:${encodeResourceSeg(scopeEncoded)}:${encodeResourceSeg(skillName)}/${encodeResourceSeg('SKILL.md')}`),
            );
            if (survivingStates.length > 0 || survivingSkills.length > 0) {
                return {
                    status: 'conflict',
                    reason: `Refusing to revert-delete preset ${apiId}/${name} because surviving child resources remain`,
                };
            }
            return;
        }
        if (id.startsWith('wb_meta:')) {
            const bookName = decodeResourceSeg(id.slice('wb_meta:'.length));
            const allEntryIds = await listWorldBookEntryIds(owner, bookName);
            const survivingEntryIds = allEntryIds.filter(uidKey =>
                !plannedDeletes.has(`wb_entry:${encodeResourceSeg(bookName)}#${uidKey}`),
            );
            if (survivingEntryIds.length > 0) {
                return {
                    status: 'conflict',
                    reason: `Refusing to revert-delete worldbook "${bookName}" because surviving entries remain: ${survivingEntryIds.join(', ')}`,
                };
            }
            return;
        }
        if (id.startsWith('chat_meta:')) {
            const chatKey = decodeResourceSeg(id.slice('chat_meta:'.length));
            const target = parseChatKey(chatKey);
            if (hasActiveChatGeneration(owner, target)) {
                return { status: 'conflict', reason: `Cannot revert-delete chat "${chatKey}" while a main-chat generation is active` };
            }
            const liveChat = await getChat(owner, target);
            const liveLen = Array.isArray(liveChat?.body) ? liveChat.body.length : 0;
            const encodedChatKey = encodeResourceSeg(chatKey);
            for (let idx = 0; idx < liveLen; idx += 1) {
                if (!plannedDeletes.has(`chat_floor:${encodedChatKey}#${idx}`)) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete chat "${chatKey}" because surviving floor #${idx} remains`,
                    };
                }
            }
            return;
        }
        if (id.startsWith('chat_floor:')) {
            const [chatKey, idxStr] = splitTwoEncoded(id.slice('chat_floor:'.length), '#', id);
            const idx = Number(idxStr);
            const target = parseChatKey(chatKey);
            if (hasActiveChatGeneration(owner, target)) {
                return { status: 'conflict', reason: `Cannot revert-delete chat floor #${idx} while a main-chat generation is active` };
            }
            const liveChat = await getChat(owner, target);
            const liveLen = Array.isArray(liveChat?.body) ? liveChat.body.length : 0;
            if (!Number.isInteger(idx) || idx < 0 || idx >= liveLen) {
                return {
                    status: 'conflict',
                    reason: `Refusing to revert-delete chat floor #${idx} outside live chat length ${liveLen}`,
                };
            }
            const encodedChatKey = encodeResourceSeg(chatKey);
            for (let later = idx + 1; later < liveLen; later += 1) {
                if (!plannedDeletes.has(`chat_floor:${encodedChatKey}#${later}`)) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete non-tail chat floor #${idx} because later floors exist (chat length ${liveLen})`,
                    };
                }
            }
            return;
        }
        if (id.startsWith('state:chat:')) {
            const [chatKey, ns] = splitTwoEncoded(id.slice('state:chat:'.length), '#', id);
            const target = parseChatKey(chatKey);
            const floorLog = await getChatState(owner, target, `${ns}__floor_log`);
            if (floorLog != null && !plannedDeletes.has(`floor_state:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(ns)}`)) {
                return { status: 'conflict', reason: `Namespace "${ns}" is managed by floor-state; refusing to delete plain chat state` };
            }
            return;
        }
        if (id.startsWith('mg_node:') || id.startsWith('mg_edges:')) {
            const chatKey = id.startsWith('mg_edges:')
                ? decodeResourceSeg(id.slice('mg_edges:'.length))
                : splitTwoEncoded(id.slice('mg_node:'.length), '#', id)[0];
            const target = parseChatKey(chatKey);
            const liveChat = await getChat(owner, target);
            if (!liveChat || !Array.isArray(liveChat.body)) {
                return { status: 'conflict', reason: `Cannot revert memory-graph resource because chat "${chatKey}" no longer exists` };
            }
            const encodedChatKey = encodeResourceSeg(chatKey);
            if (plannedDeletes.has(`chat_meta:${encodedChatKey}`)) {
                return;
            }
            if (computeResultingChatFloorCount(liveChat.body.length, encodedChatKey, plannedDeletes, plannedWrites) < 1) {
                return { status: 'conflict', reason: `Cannot revert memory-graph resource on "${chatKey}" without at least one chat floor` };
            }
            return;
        }
        if (id.startsWith('skill:')) {
            const { scope, skillName, relPath } = parseSkillResourceId(id);
            if (relPath === 'SKILL.md') {
                const auxFiles = await listUserSkillAuxFiles(owner, scope, skillName);
                const scopeEncoded = encodeScopePath(scope);
                const survivingAux = auxFiles.filter(aux =>
                    !plannedDeletes.has(`skill:${encodeResourceSeg(scopeEncoded)}:${encodeResourceSeg(skillName)}/${encodeResourceSeg(aux)}`),
                );
                if (survivingAux.length > 0) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete skill "${skillName}" because surviving auxiliary files remain: ${survivingAux.join(', ')}`,
                    };
                }
            }
        }
    }

    async function applyResourceState({ resourceId, action, nextValue } = {}) {
        readCache.clear();
        try {
            return await applyResourceStateInner({ resourceId, action, nextValue });
        } finally {
            readCache.clear();
        }
    }

    async function applyResourceStateInner({ resourceId, action, nextValue } = {}) {
        const id = String(resourceId || '');
        const opts = { skipLedger: true, skipGate: true };
        const isDelete = action === 'delete';

        if (id.startsWith('trash_delete:')) {
            if (isDelete) throw vfsError('EINVAL', `Unsupported delete revert for trash_delete resource: ${id}`);
            const tokenId = decodeResourceSeg(id.slice('trash_delete:'.length));
            await ctx.beforeSettingsWrite?.();
            const restored = await restoreTrashEntry(owner, tokenId, { syncGate: false });
            const settingsChanged = Array.isArray(restored?.settingsDelta?.operations)
                && restored.settingsDelta.operations.length > 0;
            if (typeof ctx.onMutated === 'function') {
                if (restored?.kind === 'character') {
                    await ctx.onMutated({
                        domain: 'character',
                        target: '*',
                        action: 'create',
                        ...(settingsChanged ? { settingsChanged: true } : {}),
                    });
                    if (Array.isArray(restored.updatedGroups) && restored.updatedGroups.length > 0) {
                        await ctx.onMutated({ domain: 'group', target: '*', action: 'write' });
                    }
                } else if (restored?.kind === 'chat' || restored?.kind === 'group_chat') {
                    await ctx.onMutated({
                        domain: 'chat',
                        target: '*',
                        action: 'create',
                        ...(settingsChanged ? { settingsChanged: true } : {}),
                    });
                    if (restored.kind === 'group_chat' || (Array.isArray(restored.updatedGroups) && restored.updatedGroups.length > 0)) {
                        await ctx.onMutated({ domain: 'group', target: '*', action: 'write' });
                    }
                } else if (restored?.kind === 'group') {
                    await ctx.onMutated({
                        domain: 'group',
                        target: '*',
                        action: 'create',
                        ...(settingsChanged ? { settingsChanged: true } : {}),
                    });
                }
            }
            return;
        }
        if (id.startsWith('card:')) {
            const avatar = decodeResourceSeg(id.slice('card:'.length));
            if (isDelete) await deleteCharacterForRevert(ctx, avatar, opts);
            else await writeCharacterCardDirect(ctx, avatar, nextValue, opts);
            return;
        }
        if (id.startsWith('card_avatar:')) {
            const avatar = decodeResourceSeg(id.slice('card_avatar:'.length));
            if (isDelete) throw vfsError('EINVAL', `Cannot revert-delete character avatar image directly: ${id}`);
            await writeCharacterAvatarDirect(ctx, avatar, nextValue, opts);
            return;
        }
        if (id.startsWith('asset_font:')) {
            const fontId = decodeResourceSeg(id.slice('asset_font:'.length));
            if (isDelete) await deleteAssetFontDirect(ctx, fontId, opts);
            else await restoreAssetFontFromSnapshot(ctx, fontId, nextValue, opts);
            return;
        }
        if (id.startsWith('asset_file:')) {
            const [bucket, relPath] = splitTwoEncoded(id.slice('asset_file:'.length), '#', id);
            if (isDelete) await deleteAssetFileDirect(ctx, bucket, relPath, opts);
            else await writeAssetFileDirect(ctx, bucket, relPath, nextValue, opts);
            return;
        }
        if (id.startsWith('char_rename:')) {
            if (isDelete) throw vfsError('EINVAL', `Unsupported delete revert for char_rename resource: ${id}`);
            const newAvatar = decodeResourceSeg(id.slice('char_rename:'.length));
            const targetAvatar = typeof nextValue?.avatar === 'string' ? nextValue.avatar : '';
            if (!targetAvatar) throw vfsError('EINVAL', `Missing revert target avatar for ${id}`);
            await renameCharacterDirect(ctx, newAvatar, targetAvatar, opts);
            return;
        }
        if (id.startsWith('chat_rename:')) {
            if (isDelete) throw vfsError('EINVAL', `Unsupported delete revert for chat_rename resource: ${id}`);
            const dstChatKey = decodeResourceSeg(id.slice('chat_rename:'.length));
            const targetChatKey = typeof nextValue?.chatKey === 'string' ? nextValue.chatKey : '';
            if (!targetChatKey) throw vfsError('EINVAL', `Missing revert target chatKey for ${id}`);
            await renameChatForRevert(ctx, dstChatKey, targetChatKey, opts);
            return;
        }
        if (id.startsWith('card_app_file:')) {
            const [avatar, relPath] = splitTwoEncoded(id.slice('card_app_file:'.length), '#', id);
            if (isDelete) await deleteCardAppFileDirect(ctx, avatar, relPath, opts);
            else await writeCardAppFileDirect(ctx, avatar, relPath, nextValue, opts);
            return;
        }
        if (id.startsWith('card_app_bin:')) {
            const [avatar, relPath] = splitTwoEncoded(id.slice('card_app_bin:'.length), '#', id);
            if (isDelete) await deleteCardAppFileDirect(ctx, avatar, relPath, { ...opts, binary: true });
            else await writeCardAppFileDirect(ctx, avatar, relPath, nextValue, { ...opts, binary: true });
            return;
        }
        if (id === 'settings:world_info_char_lore') {
            await writeCharLoreDirect(ctx, isDelete ? [] : nextValue, opts);
            return;
        }
        if (id.startsWith('bound_preset:')) {
            const [avatar, presetName] = splitTwoEncoded(id.slice('bound_preset:'.length), '#', id);
            if (isDelete) {
                const survivingStates = await listBoundPresetStateNamespacesForAvatar(owner, avatar, presetName);
                if (survivingStates.length > 0) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete bound preset "${presetName}" on ${avatar} because surviving state namespaces remain: ${survivingStates.join(', ')}`,
                    };
                }
                await deleteBoundPresetDirect(ctx, avatar, presetName, { ...opts, cascadeStates: false });
            } else {
                await writeBoundPresetDirect(ctx, avatar, presetName, nextValue, opts);
            }
            return;
        }
        if (id.startsWith('bound_preset_state:')) {
            const [avatar, presetName, namespace] = splitThreeEncoded(id.slice('bound_preset_state:'.length), '#', id);
            if (isDelete) await deleteBoundPresetStateDirect(ctx, avatar, presetName, namespace, opts);
            else await writeBoundPresetStateDirect(ctx, avatar, presetName, namespace, nextValue, opts);
            return;
        }
        if (id.startsWith('state:character:')) {
            const [avatar, namespace] = splitTwoEncoded(id.slice('state:character:'.length), '#', id);
            if (isDelete) await deleteCharacterStateDirect(ctx, avatar, namespace, opts);
            else await writeCharacterStateDirect(ctx, avatar, namespace, nextValue, opts);
            return;
        }
        if (id.startsWith('preset:')) {
            const [apiId, name] = splitTwoEncoded(id.slice('preset:'.length), ':', id);
            if (isDelete) {
                const { stateNamespaces, skillNames } = await inspectGlobalPresetSurvivingChildren(owner, apiId, name);
                if (stateNamespaces.length > 0 || skillNames.length > 0) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete preset ${apiId}/${name} because surviving child resources remain`,
                    };
                }
                await deleteGlobalPresetDirect(ctx, apiId, name, opts);
            } else {
                await writeGlobalPresetDirect(ctx, apiId, name, nextValue, opts);
            }
            return;
        }
        if (id.startsWith('state:preset:')) {
            const rest = id.slice('state:preset:'.length);
            const colonIdx = rest.indexOf(':');
            if (colonIdx <= 0) throw vfsError('EINVAL', `Malformed composite ResourceId: ${id}`);
            const apiId = decodeResourceSeg(rest.slice(0, colonIdx));
            const [name, namespace] = splitTwoEncoded(rest.slice(colonIdx + 1), '#', id);
            if (isDelete) await deleteGlobalPresetStateDirect(ctx, apiId, name, namespace, opts);
            else await writeGlobalPresetStateDirect(ctx, apiId, name, namespace, nextValue, opts);
            return;
        }
        if (id.startsWith('wb_meta:')) {
            const bookName = decodeResourceSeg(id.slice('wb_meta:'.length));
            if (isDelete) {
                const survivingEntryIds = await listWorldBookEntryIds(owner, bookName);
                if (survivingEntryIds.length > 0) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete worldbook "${bookName}" because surviving entries remain: ${survivingEntryIds.join(', ')}`,
                    };
                }
                await deleteWorldBookDirect(ctx, bookName, opts);
            } else {
                await writeWorldBookMetaDirect(ctx, bookName, nextValue, opts);
            }
            return;
        }
        if (id.startsWith('wb_entry:')) {
            const [bookName, uidStr] = splitTwoEncoded(id.slice('wb_entry:'.length), '#', id);
            const uid = Number(uidStr);
            if (isDelete) await deleteWorldBookEntryDirect(ctx, bookName, uid, opts);
            else await writeWorldBookEntryDirect(ctx, bookName, uid, nextValue, opts);
            return;
        }
        if (id.startsWith('chat_meta:')) {
            const chatKey = decodeResourceSeg(id.slice('chat_meta:'.length));
            const target = parseChatKey(chatKey);
            if (isDelete) {
                const liveChat = await getChat(owner, target);
                const liveLen = Array.isArray(liveChat?.body) ? liveChat.body.length : 0;
                if (liveLen > 0) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete chat "${chatKey}" because ${liveLen} surviving floor(s) remain`,
                    };
                }
                await deleteChatForRevert(ctx, target, chatKey, opts);
            } else {
                await writeChatMetadataDirect(ctx, target, chatKey, nextValue, { ...opts, allowCreate: true });
            }
            return;
        }
        if (id.startsWith('group:')) {
            const groupId = decodeResourceSeg(id.slice('group:'.length));
            if (isDelete) await deleteGroupDirectRaw(ctx, groupId, opts);
            else await writeGroupMetadataDirect(ctx, groupId, nextValue, { ...opts, allowCreate: true });
            return;
        }
        if (id.startsWith('comfy_workflow:')) {
            const name = decodeResourceSeg(id.slice('comfy_workflow:'.length));
            if (isDelete) await deleteComfyWorkflowDirect(ctx, name, opts);
            else await writeComfyWorkflowDirect(ctx, name, nextValue, opts);
            return;
        }
        if (id.startsWith('chat_floor:')) {
            const [chatKey, idxStr] = splitTwoEncoded(id.slice('chat_floor:'.length), '#', id);
            const idx = Number(idxStr);
            const target = parseChatKey(chatKey);
            if (isDelete) {
                const liveChat = await getChat(owner, target);
                const liveLen = Array.isArray(liveChat?.body) ? liveChat.body.length : 0;
                if (idx !== liveLen - 1) {
                    return {
                        status: 'conflict',
                        reason: `Refusing to revert-delete non-tail chat floor #${idx} because later floors exist (chat length ${liveLen})`,
                    };
                }
                await deleteChatFloorDirect(ctx, target, chatKey, idx, opts);
            } else {
                await writeChatFloorDirect(ctx, target, chatKey, idx, nextValue, opts);
            }
            return;
        }
        if (id.startsWith('state:chat:')) {
            const [chatKey, ns] = splitTwoEncoded(id.slice('state:chat:'.length), '#', id);
            if (isDelete) await deletePlainChatStateDirect(ctx, parseChatKey(chatKey), chatKey, ns, opts);
            else await writePlainChatStateDirect(ctx, parseChatKey(chatKey), chatKey, ns, nextValue, opts);
            return;
        }
        if (id.startsWith('floor_state:')) {
            const [chatKey, ns] = splitTwoEncoded(id.slice('floor_state:'.length), '#', id);
            if (isDelete) await deleteFloorStateDirect(ctx, parseChatKey(chatKey), chatKey, ns, opts);
            else await writeFloorStateDirect(ctx, parseChatKey(chatKey), chatKey, ns, nextValue, opts);
            return;
        }
        if (id.startsWith('floor_state_log:')) {
            const [chatKey, ns] = splitTwoEncoded(id.slice('floor_state_log:'.length), '#', id);
            if (isDelete) await deleteFloorStateLogDirect(ctx, parseChatKey(chatKey), chatKey, ns, opts);
            else await writeFloorStateLogDirect(ctx, parseChatKey(chatKey), chatKey, ns, nextValue, opts);
            return;
        }
        if (id.startsWith('mg_node:')) {
            const [chatKey, nodeId] = splitTwoEncoded(id.slice('mg_node:'.length), '#', id);
            if (isDelete) await deleteMgNodeDirect(ctx, parseChatKey(chatKey), chatKey, nodeId, opts);
            else await writeMgNodeDirect(ctx, parseChatKey(chatKey), chatKey, nodeId, nextValue, opts);
            return;
        }
        if (id.startsWith('mg_edges:')) {
            const chatKey = decodeResourceSeg(id.slice('mg_edges:'.length));
            const target = parseChatKey(chatKey);
            if (isDelete) {
                await deleteMgStoreIfEmptyDirect(ctx, target, chatKey, opts);
            } else {
                await writeMgEdgesDirect(ctx, target, chatKey, nextValue, opts);
            }
            return;
        }
        if (id.startsWith('settings:')) {
            await writeSettingsSliceDirect(ctx, id.slice('settings:'.length), nextValue, opts);
            return;
        }
        if (id.startsWith('ext_settings:')) {
            const extKey = decodeResourceSeg(id.slice('ext_settings:'.length));
            if (isDelete) await deleteExtensionSettingsDirect(ctx, extKey, opts);
            else await writeExtensionSettingsDirect(ctx, extKey, nextValue, opts);
            return;
        }
        if (id.startsWith('state:global:')) {
            const ns = decodeResourceSeg(id.slice('state:global:'.length));
            if (isDelete) await deleteGlobalStateDirect(ctx, ns, opts);
            else await writeGlobalStateDirect(ctx, ns, nextValue, opts);
            return;
        }
        if (id.startsWith('quick_reply:')) {
            const name = decodeResourceSeg(id.slice('quick_reply:'.length));
            if (isDelete) await deleteQuickReplyDirect(ctx, name, opts);
            else await writeQuickReplyDirect(ctx, name, nextValue, opts);
            return;
        }
        if (id.startsWith('moving_ui:')) {
            const name = decodeResourceSeg(id.slice('moving_ui:'.length));
            if (isDelete) await deleteMovingUiDirect(ctx, name, opts);
            else await writeMovingUiDirect(ctx, name, nextValue, opts);
            return;
        }
        if (id.startsWith('skill:')) {
            const { scope, skillName, relPath } = parseSkillResourceId(id);
            if (isDelete) {
                if (relPath === 'SKILL.md') {
                    const auxFiles = await listUserSkillAuxFiles(owner, scope, skillName);
                    if (auxFiles.length > 0) {
                        return {
                            status: 'conflict',
                            reason: `Refusing to revert-delete skill "${skillName}" because surviving auxiliary files remain: ${auxFiles.join(', ')}`,
                        };
                    }
                }
                await deleteUserSkillFileDirect(ctx, scope, skillName, relPath, opts);
            } else {
                await writeUserSkillFileDirect(ctx, scope, skillName, relPath, nextValue, opts);
            }
            return;
        }
        if (id.startsWith('theme:')) {
            const name = decodeResourceSeg(id.slice('theme:'.length));
            if (isDelete) await deleteThemeDirect(ctx, name, opts);
            else await writeThemeJsonDirect(ctx, name, nextValue, opts);
            return;
        }
        if (id.startsWith('theme_css:')) {
            const name = decodeResourceSeg(id.slice('theme_css:'.length));
            if (isDelete) await clearThemeCssDirect(ctx, name, opts);
            else await writeThemeCssDirect(ctx, name, nextValue, opts);
            return;
        }
        if (id === 'admin:config_yaml') {
            if (isDelete) throw vfsError('EINVAL', 'Cannot revert-delete server config.yaml via VFS');
            await writeAdminConfigDirect(ctx, nextValue, { skipLedger: true });
            return;
        }
        throw vfsError('EINVAL', `Unsupported resourceId for applyResourceState: ${id}`);
    }

    // ────────────────────────── IFileSystem Implementation ──────────────────────────

    const vfs = {
        resolvePath(base, target) {
            return resolveVfsPath(base, target);
        },

        getAllPaths() {
            const scratchPaths = scratch.getAllPaths()
                .filter(p => p !== '/')
                .map(p => `/scratch${p}`);
            const attachmentPaths = ctx.attachments
                .filter(e => e?.virtualName)
                .map(e => `/attachments/${e.virtualName}`);
            const rootPaths = ROOT_ENTRIES.map(e => `/${e.name}`);
            if (canAccessAdminRuntime(ctx)) {
                rootPaths.push('/admin');
            }
            return ['/', ...rootPaths, ...attachmentPaths, ...scratchPaths];
        },

        async lstat(p) {
            const resolvedParentPath = await resolveSymlinks(p, { followFinal: false });
            const st = await lstatNoFollow(resolvedParentPath);
            if (st.identity !== undefined) return st;
            return { ...st, identity: `luker-vfs:${resolvedParentPath}` };
        },

        async stat(p) {
            const resolved = await resolveSymlinks(p, { followFinal: true });
            const st = await lstatNoFollow(resolved);
            if (st.identity !== undefined) return st;
            return { ...st, identity: `luker-vfs:${resolved}` };
        },

        async exists(p) {
            try {
                await vfs.stat(p);
                return true;
            } catch {
                return false;
            }
        },

        async readlink(p) {
            const resolvedParentPath = await resolveSymlinks(p, { followFinal: false });
            return await readlinkNoFollow(resolvedParentPath);
        },

        async realpath(p) {
            const resolved = await resolveSymlinks(p, { followFinal: true });
            await lstatNoFollow(resolved);
            return resolved;
        },

        async readFileBuffer(p) {
            const resolved = await resolveSymlinks(p, { followFinal: true });
            return await readFileBufferResolved(resolved);
        },

        async readFileBytes(p) {
            const buf = await vfs.readFileBuffer(p);
            return encodeByteString(buf);
        },

        async readFile(p, options) {
            const buf = await vfs.readFileBuffer(p);
            return decodeContentWithEncoding(buf, options);
        },

        async writeFile(p, content, options) {
            content = unpackEncodedString(content, options);
            if (typeof assertWriteQuota === 'function') {
                const incomingBytes = (content instanceof Uint8Array || Buffer.isBuffer(content))
                    ? content.byteLength
                    : Buffer.byteLength(String(content ?? ''), 'utf8');
                await assertWriteQuota(incomingBytes);
            }
            const preResolved = await resolveSymlinks(p, { followFinal: true, allowMissingFinal: true });
            const preSegs = splitVfsPath(preResolved);
            if (preSegs[0] === 'scratch') {
                if (preSegs.length === 1) throw vfsError('EISDIR', 'Is a directory: /scratch');
                await scratch.writeFile(toScratchSubPath(preSegs.slice(1)), content, options);
                return;
            }
            return await withOwnerVfsWriteLock(owner, async () => {
                const resolved = await resolveSymlinks(p, { followFinal: true, allowMissingFinal: true });
                const segs = splitVfsPath(resolved);
                if (segs.length === 0) throw vfsError('EISDIR', 'Cannot write to root directory /');
                if (segs.length === 1 && segs[0] === 'env.json') {
                    throw vfsError('EROFS', 'Read-only session environment: /env.json');
                }
                if (segs[0] === 'scratch') {
                    if (segs.length === 1) throw vfsError('EISDIR', 'Is a directory: /scratch');
                    await scratch.writeFile(toScratchSubPath(segs.slice(1)), content, options);
                    return;
                }
                const mount = mounts[segs[0]];
                if (!mount) throw vfsError('EROFS', `Cannot write outside mounted roots: ${resolved}`);
                assertActiveTurnForMutation(segs[0]);
                readCache.clear();
                try {
                    return await mount.writeFile(segs.slice(1), content, options);
                } finally {
                    readCache.clear();
                }
            });
        },

        async appendFile(p, content, options) {
            content = unpackEncodedString(content, options);
            if (typeof assertWriteQuota === 'function') {
                const incomingBytes = (content instanceof Uint8Array || Buffer.isBuffer(content))
                    ? content.byteLength
                    : Buffer.byteLength(String(content ?? ''), 'utf8');
                await assertWriteQuota(incomingBytes);
            }
            const preResolved = await resolveSymlinks(p, { followFinal: true, allowMissingFinal: true });
            const preSegs = splitVfsPath(preResolved);
            if (preSegs[0] === 'scratch') {
                if (preSegs.length === 1) throw vfsError('EISDIR', 'Is a directory: /scratch');
                await scratch.appendFile(toScratchSubPath(preSegs.slice(1)), content, options);
                return;
            }
            await withOwnerVfsWriteLock(owner, async () => {
                const resolved = await resolveSymlinks(p, { followFinal: true, allowMissingFinal: true });
                const segs = splitVfsPath(resolved);
                if (segs[0] === 'scratch') {
                    if (segs.length === 1) throw vfsError('EISDIR', 'Is a directory: /scratch');
                    await scratch.appendFile(toScratchSubPath(segs.slice(1)), content, options);
                    return;
                }
                let existing = new Uint8Array();
                try {
                    existing = await vfs.readFileBuffer(resolved);
                } catch (err) {
                    if (!isEnoentError(err)) throw err;
                }
                await vfs.writeFile(resolved, Buffer.concat([existing, toUint8Array(content, options)]));
            });
        },

        async mkdir(p, options = {}) {
            if (typeof assertWriteQuota === 'function') {
                await assertWriteQuota(0);
            }
            const resolved = await resolveSymlinks(p, { followFinal: true, allowMissingFinal: true });
            const segs = splitVfsPath(resolved);
            if (segs.length === 0) {
                if (options.recursive) return;
                throw vfsError('EEXIST', 'Directory already exists: /');
            }
            if (segs[0] === 'scratch') {
                if (segs.length === 1) {
                    if (options.recursive) return;
                    throw vfsError('EEXIST', 'Directory already exists: /scratch');
                }
                await scratch.mkdir(toScratchSubPath(segs.slice(1)), options);
                return;
            }
            const mount = mounts[segs[0]];
            if (mount && typeof mount.mkdir === 'function') {
                assertActiveTurnForMutation(segs[0]);
                await mount.mkdir(segs.slice(1), options);
                return;
            }
            if (options.recursive) {
                try {
                    const st = await lstatNoFollow(resolved);
                    if (st.isDirectory) return;
                } catch {
                    // fall through to EROFS
                }
            }
            throw vfsError('EROFS', `Cannot create directory: ${resolved}`);
        },

        async createExclusive(p, options) {
            if (typeof assertWriteQuota === 'function') {
                await assertWriteQuota(0);
            }
            const resolved = await resolveSymlinks(p, { followFinal: false, allowMissingFinal: true });
            const segs = splitVfsPath(resolved);
            if (segs[0] === 'scratch' && segs.length > 1) {
                await scratch.createExclusive(toScratchSubPath(segs.slice(1)), options);
                return;
            }
            throw vfsError('EROFS', `createExclusive is only supported under /scratch: ${resolved}`);
        },

        async readdirWithFileTypes(p) {
            const resolved = await resolveSymlinks(p, { followFinal: true });
            const segs = splitVfsPath(resolved);
            if (segs.length === 0) {
                const entries = ROOT_ENTRIES.map(e => makeDirent(e.name, e.kind));
                if (canAccessAdminRuntime(ctx)) {
                    entries.push(makeDirent('admin', 'directory'));
                }
                return entries;
            }
            if (segs[0] === 'scratch') {
                return await scratch.readdirWithFileTypes(toScratchSubPath(segs.slice(1)));
            }
            const mount = mounts[segs[0]];
            if (!mount) throw vfsError('ENOENT', `No such directory: ${resolved}`);
            return await mount.readdir(segs.slice(1));
        },

        async readdir(p) {
            const entries = await vfs.readdirWithFileTypes(p);
            return entries.map(e => e.name);
        },

        async rm(p, options = {}) {
            const preResolved = await resolveSymlinks(p, { followFinal: false, allowMissingFinal: Boolean(options.force) });
            const preSegs = splitVfsPath(preResolved);
            if (preSegs[0] === 'scratch') {
                if (preSegs.length === 1) throw vfsError('EROFS', 'Cannot remove /scratch mount root');
                await scratch.rm(toScratchSubPath(preSegs.slice(1)), options);
                return;
            }
            await withOwnerVfsWriteLock(owner, async () => {
                const resolved = await resolveSymlinks(p, { followFinal: false, allowMissingFinal: Boolean(options.force) });
                const segs = splitVfsPath(resolved);
                if (segs.length === 0) throw vfsError('EROFS', 'Cannot remove root /');
                if (segs.length === 1 && segs[0] === 'env.json') {
                    throw vfsError('EROFS', 'Cannot remove virtual read-only /env.json');
                }
                if (segs.length === 1 && segs[0] === 'tmp') {
                    throw vfsError('EROFS', 'Cannot remove root symlink /tmp');
                }
                if (segs[0] === 'scratch') {
                    if (segs.length === 1) throw vfsError('EROFS', 'Cannot remove /scratch mount root');
                    await scratch.rm(toScratchSubPath(segs.slice(1)), options);
                    return;
                }
                const mount = mounts[segs[0]];
                if (!mount) {
                    if (options.force) return;
                    throw vfsError('ENOENT', `No such file or directory: ${resolved}`);
                }
                assertActiveTurnForMutation(segs[0]);
                readCache.clear();
                try {
                    await mount.rm(segs.slice(1), options);
                } catch (err) {
                    if (options.force && isEnoentError(err)) return;
                    throw err;
                } finally {
                    readCache.clear();
                }
            });
        },

        async cp(src, dest, options = {}) {
            const resolvedSrc = await resolveSymlinks(src, { followFinal: true });
            const resolvedDest = await resolveSymlinks(dest, { followFinal: true, allowMissingFinal: true });
            const st = await lstatNoFollow(resolvedSrc);
            if (resolvedDest === resolvedSrc) {
                throw vfsError('EINVAL', `Cannot copy '${src}' to itself`);
            }
            if (st.isDirectory) {
                if (!options.recursive) {
                    throw vfsError('EISDIR', `Cannot copy directory without recursive flag: ${src}`);
                }
                if (resolvedSrc === '/' || resolvedDest.startsWith(`${resolvedSrc}/`)) {
                    throw vfsError('EINVAL', `Cannot copy directory '${src}' into itself '${dest}'`);
                }
                await vfs.mkdir(resolvedDest, { recursive: true });
                const children = await vfs.readdir(resolvedSrc);
                for (const name of children) {
                    await vfs.cp(`${resolvedSrc}/${name}`, `${resolvedDest}/${name}`, options);
                }
                return;
            }
            const buf = await vfs.readFileBuffer(resolvedSrc);
            await vfs.writeFile(resolvedDest, buf);
        },

        async mv(src, dest) {
            const preSrc = await resolveSymlinks(src, { followFinal: false });
            const preDest = await resolveSymlinks(dest, { followFinal: true, allowMissingFinal: true });
            const preSrcSegs = splitVfsPath(preSrc);
            const preDstSegs = splitVfsPath(preDest);
            if (preSrcSegs[0] === 'scratch' && preDstSegs[0] === 'scratch' && preSrcSegs.length > 1 && preDstSegs.length > 1) {
                await lstatNoFollow(preSrc);
                if (preSrc === preDest) return;
                await scratch.mv(toScratchSubPath(preSrcSegs.slice(1)), toScratchSubPath(preDstSegs.slice(1)));
                return;
            }

            await withOwnerVfsWriteLock(owner, async () => {
                const resolvedSrc = await resolveSymlinks(src, { followFinal: false });
                const resolvedDest = await resolveSymlinks(dest, { followFinal: true, allowMissingFinal: true });
                const srcStat = await lstatNoFollow(resolvedSrc);
                if (resolvedSrc === resolvedDest) {
                    return;
                }

                const srcSegs = splitVfsPath(resolvedSrc);
                const dstSegs = splitVfsPath(resolvedDest);

                if (srcSegs[0] === 'scratch' && dstSegs[0] === 'scratch' && srcSegs.length > 1 && dstSegs.length > 1) {
                    await scratch.mv(toScratchSubPath(srcSegs.slice(1)), toScratchSubPath(dstSegs.slice(1)));
                    return;
                }

                if (srcStat.isSymbolicLink && srcSegs[0] !== 'scratch') {
                    throw vfsError('EROFS', `Cannot move virtual symlink: ${src}`);
                }

                if (srcSegs.length >= 1 && srcSegs[0] === dstSegs[0]) {
                    const mount = mounts[srcSegs[0]];
                    if (mount && typeof mount.mv === 'function') {
                        assertActiveTurnForMutation(srcSegs[0]);
                        readCache.clear();
                        try {
                            const handled = await mount.mv(srcSegs.slice(1), dstSegs.slice(1));
                            if (handled) return;
                        } finally {
                            readCache.clear();
                        }
                    }
                }

                if (srcStat.isDirectory) {
                    throw vfsError('EISDIR', `Cannot move directory across VFS mounts: ${src}`);
                }
                if (srcSegs[0] !== 'scratch') {
                    if (srcSegs.length === 1 && (srcSegs[0] === 'env.json' || srcSegs[0] === 'tmp')) {
                        throw vfsError('EROFS', `Cannot move read-only root entry: ${src}`);
                    }
                    const srcMount = mounts[srcSegs[0]];
                    if (!srcMount || typeof srcMount.assertCanRemoveFile !== 'function') {
                        throw vfsError('EROFS', `Cannot move read-only VFS resource: ${src}`);
                    }
                    assertActiveTurnForMutation(srcSegs[0]);
                    await srcMount.assertCanRemoveFile(srcSegs.slice(1));
                } else if (srcSegs.length <= 1) {
                    throw vfsError('EROFS', 'Cannot move /scratch mount root');
                }
                if (dstSegs.length >= 1 && dstSegs[0] !== 'scratch') {
                    assertActiveTurnForMutation(dstSegs[0]);
                }

                const buf = await vfs.readFileBuffer(resolvedSrc);
                await vfs.writeFile(resolvedDest, buf);
                await vfs.rm(resolvedSrc);
            });
        },

        async chmod(p, mode) {
            const resolved = await resolveSymlinks(p, { followFinal: true });
            const segs = splitVfsPath(resolved);
            if (segs[0] === 'scratch' && segs.length > 1) {
                await scratch.chmod(toScratchSubPath(segs.slice(1)), mode);
                return;
            }
            throw vfsError('EROFS', `chmod is only supported under /scratch: ${resolved}`);
        },

        async symlink(target, linkPath) {
            const resolved = await resolveSymlinks(linkPath, { followFinal: false, allowMissingFinal: true });
            const segs = splitVfsPath(resolved);
            if (segs[0] === 'scratch' && segs.length > 1) {
                let effectiveTarget = String(target ?? '');
                if (effectiveTarget.startsWith('/')) {
                    const targetSegs = splitVfsPath(effectiveTarget);
                    if (targetSegs[0] === 'scratch' || targetSegs[0] === 'tmp') {
                        const canonicalTarget = targetSegs.length > 1
                            ? `/scratch/${targetSegs.slice(1).join('/')}`
                            : '/scratch';
                        effectiveTarget = path.posix.relative(dirnameVfs(resolved), canonicalTarget) || '.';
                    }
                }
                await scratch.symlink(effectiveTarget, toScratchSubPath(segs.slice(1)));
                return;
            }
            throw vfsError('EROFS', `symlink is only supported under /scratch: ${resolved}`);
        },

        async link(existingPath, newPath) {
            const resolvedSrc = await resolveSymlinks(existingPath, { followFinal: true });
            const resolvedDst = await resolveSymlinks(newPath, { followFinal: false, allowMissingFinal: true });
            const srcSegs = splitVfsPath(resolvedSrc);
            const dstSegs = splitVfsPath(resolvedDst);
            if (srcSegs[0] === 'scratch' && dstSegs[0] === 'scratch' && srcSegs.length > 1 && dstSegs.length > 1) {
                await scratch.link(toScratchSubPath(srcSegs.slice(1)), toScratchSubPath(dstSegs.slice(1)));
                return;
            }
            throw vfsError('EROFS', `hard link is only supported within /scratch: ${resolvedDst}`);
        },

        async utimes(p, atime, mtime) {
            const resolved = await resolveSymlinks(p, { followFinal: true });
            const segs = splitVfsPath(resolved);
            if (segs[0] === 'scratch' && segs.length > 1) {
                await scratch.utimes(toScratchSubPath(segs.slice(1)), atime, mtime);
                return;
            }
            await lstatNoFollow(resolved);
        },

        // ────────────────────────── TurnLedger & Concurrency Helpers ──────────────────────────

        async withReadCacheScope(fn) {
            return await readCache.withScope(fn);
        },

        async withPersistentWriteLock(rawPath, fn) {
            const preResolved = await resolveSymlinks(rawPath, { followFinal: true, allowMissingFinal: true });
            const preSegs = splitVfsPath(preResolved);
            if (preSegs[0] === 'scratch') {
                return await fn();
            }
            return await withOwnerVfsWriteLock(owner, async () => {
                readCache.clear();
                try {
                    return await fn();
                } finally {
                    readCache.clear();
                }
            });
        },

        readResourceState,
        preflightResourceState,
        applyResourceState,
        async applyRevertedResource(resourceDescriptor, status, nextValue) {
            const resourceId = typeof resourceDescriptor === 'string'
                ? resourceDescriptor
                : resourceDescriptor?.resourceId;
            await applyResourceState({
                resourceId,
                action: status,
                nextValue,
            });
        },
    };

    return vfs;
}
