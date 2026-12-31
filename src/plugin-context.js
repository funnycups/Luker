import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_USER } from './constants.js';
import {
    deleteDefaultAiSession,
    getDefaultAiActivePageContext,
    getDefaultAiService,
} from './ai/lazy-default-service.js';
import {
    CharacterDomainError,
    CharacterForbiddenError,
    CharacterInvalidResourceError,
    CharacterNotFoundError,
    CharacterValidationError,
} from './characters/errors.js';
import {
    batchDuplicateCharacters,
    bulkMergeCharacterAttributes,
    createCharacter,
    deleteCharacter,
    deleteCharactersBatch,
    deleteCharacterState,
    duplicateCharacter,
    editCharacter,
    editCharacterAttribute,
    editCharacterAvatar,
    exportCharacter,
    getCharacter,
    getCharacterResourceView,
    getCharacterRuntimeMeta,
    getCharacterSnapshot,
    getCharactersSnapshot,
    getCharacterState,
    getCharacterStateBatch,
    importCharacter,
    listCharacterChats,
    listCharacterStateNamespaces,
    mergeCharacterAttributes,
    patchCharacter,
    patchCharacterState,
    renameCharacter,
    renameCharacterAtomic,
    resolveUniqueCharacterName,
    setCharacterState,
    writeCharacterCard,
} from './characters/service.js';
import {
    ChatIntegrityConflictError,
    ChatPatchConflictError,
    ChatPatchValidationError,
    ChatValidationError,
    classifyChatPatchError,
} from './chats/errors.js';
import {
    appendMessages,
    branchChatAtomic,
    convertSoloChatToGroup,
    deleteChat,
    deleteChatAtomic,
    deleteChatState,
    deleteGroupAtomic,
    exportChat,
    getChat,
    getChatState,
    getChatStateBatch,
    getChatSummary,
    getRecentChats,
    importCharacterChats,
    importGroupChat,
    listChatStateNamespaces,
    listGroupChats,
    mergeChats,
    patchChatState,
    patchMessages,
    patchMetadata,
    renameCharacterChats,
    renameChat,
    renameChatAtomic,
    resolveChatTarget,
    saveChat,
    searchChats,
    setChatState,
    splitChat,
    updateMetadata,
} from './chats/service.js';
import {
    GroupDomainError,
    GroupNotFoundError,
    GroupValidationError,
} from './groups/errors.js';
import {
    createGroup,
    deleteGroup,
    editGroup,
    getGroup,
    getGroupsSnapshot,
    listGroups,
    saveGroupChatAndRegister,
} from './groups/service.js';
import {
    PresetConflictError,
    PresetDomainError,
    PresetNotFoundError,
    PresetValidationError,
} from './presets/errors.js';
import {
    deleteAllPresetStates,
    deletePreset,
    deletePresetsBatch,
    deletePresetState,
    getDefaultPreset,
    getPreset,
    getPresetEnvelope,
    getPresetExtension,
    getPresetState,
    getPresetStatesBatch,
    listPresets,
    listPresetStateNamespaces,
    patchPreset,
    patchPresetState,
    renamePreset,
    renamePresetStates,
    restoreDefaultPreset,
    savePreset,
    setPresetState,
} from './presets/service.js';
import {
    HOST_SECRET_PREFIX,
    SECRET_KEYS,
    SECRETS_FILE,
    SecretManager,
    SecretResolutionError,
    getHostSecretKey,
    parseRequestedSecretId,
    requireRequestSecret,
    resolveRequestSecret,
    resolveSecretValue,
} from './secrets/manager.js';
import { HAS_WASM, IS_MOBILE_RUNTIME } from './runtime-capabilities.js';
import { serverDirectory } from './server-directory.js';
import { EVENT_NAMES, serverEvents } from './server-events.js';
import {
    SettingsDomainError,
    SettingsNotFoundError,
    SettingsValidationError,
} from './settings/errors.js';
import {
    buildSettingsResponse,
    getSettings,
    listSettingsSnapshots,
    loadOrInitializeSettings,
    loadSettingsSnapshot,
    makeSettingsSnapshot,
    patchSettings,
    resetSettings,
    restoreSettingsSnapshot,
    saveSettings,
} from './settings/service.js';
import { tryEnsureBundledSkillsPopulated } from './skills/bundled.js';
import { invalidateSkillMemoryIndex } from './skills/index-invalidation.js';
import { SKILL_REFUSAL_CODES, createSkillRepository } from './skills/repository.js';
import {
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    PatchMissingParentError,
    PatchTestFailedError,
    RestoreDumpInvalidError,
    StorageReadOnlyError,
    UnreadableResourceError,
    UnsafePatchPathError,
    UnsupportedPatchOpError,
} from './storage/errors.js';
import {
    getGroupRepo,
    getNamedDocRepo,
    getPresetRepo,
    getSettingsRepo,
    getStorageEngine,
    getWorldInfoRepo,
    isReadOnly,
    isStorageInitialized,
} from './storage/index.js';
import { assertSafeRepoName } from './storage/name-validation.js';
import { BUCKET_TO_DIR } from './storage/repositories/named-doc-repo.js';
import { PRESET_FOLDER_BY_API_ID } from './storage/repositories/preset-repo.js';
import { runGatedWrite } from './sync/in-progress-gate.js';
import {
    FontDomainError,
    FontImportError,
    FontNotFoundError,
    FontValidationError,
} from './fonts/errors.js';
import {
    deleteFont,
    importRemoteFont,
    listFonts,
    renameFont,
    uploadFont,
} from './fonts/service.js';
import {
    ThemeConflictError,
    ThemeDomainError,
    ThemeNotFoundError,
    ThemeReadOnlyError,
    ThemeValidationError,
} from './themes/errors.js';
import {
    deleteTheme,
    deleteThemesBatch,
    getTheme,
    getThemeDirectory,
    listThemes,
    loadThemesForSettings,
    patchTheme,
    renameTheme,
    saveTheme,
} from './themes/service.js';
import {
    TrashConflictError,
    TrashError,
    TrashNotFoundError,
    TrashValidationError,
} from './trash/errors.js';
import {
    commitTrashEntry,
    purgeUserTrash,
    restoreTrashEntry,
    stageTrashEntry,
    withOptionalSyncGate,
} from './trash/service.js';
import {
    ENABLE_ACCOUNTS,
    getAllEnabledUsers,
    getUserByHandle,
    getUserDirectories,
    requireAdminMiddleware,
} from './users.js';
import { getConfigValue, getVersion } from './util.js';
import {
    WorldInfoBoundError,
    WorldInfoConflictError,
    WorldInfoDomainError,
    WorldInfoNotFoundError,
    WorldInfoValidationError,
} from './worldinfo/errors.js';
import {
    deleteWorldInfo,
    deleteWorldInfoBatch,
    findMatchingWorldInfoFilename,
    getWorldInfo,
    getWorldInfoBatch,
    getWorldInfoListWithMetadata,
    importWorldInfo,
    listWorldInfo,
    listWorldInfoWithMetadata,
    normalizeWorldInfoFile,
    patchWorldInfo,
    renameWorldInfo,
    sanitizeImportedWorldInfoFilename,
    saveWorldInfo,
} from './worldinfo/service.js';

export const SERVER_PLUGIN_API_VERSION = 1;

const WORLD_INFO_READ_METHODS = [
    'get',
    'read',
    'getVersion',
    'exists',
    'captureIdentity',
    'list',
    'listNames',
    'resolveName',
];
const WORLD_INFO_WRITE_METHODS = ['save', 'delete', 'patch'];

const GROUP_READ_METHODS = ['get', 'list', 'listWithChatStats'];
const GROUP_WRITE_METHODS = ['save', 'delete'];

const PRESET_READ_METHODS = [
    'get',
    'read',
    'exists',
    'getState',
    'getStatesBatch',
    'list',
    'listWithDocs',
    'listStateNamespaces',
    'listStateRecords',
];
const PRESET_WRITE_METHODS = [
    'save',
    'delete',
    'patch',
    'setState',
    'patchState',
    'deleteState',
    'deleteAllStates',
    'renameStates',
];

const SETTINGS_READ_METHODS = ['get', 'read', 'getField', 'getFieldType'];
const SETTINGS_WRITE_METHODS = ['save', 'patch'];

const NAMED_DOC_READ_METHODS = ['get', 'read', 'list', 'listWithDocs'];
const NAMED_DOC_WRITE_METHODS = ['save', 'delete', 'patch'];

const SKILL_READ_METHODS = [
    'list',
    'inspect',
    'get',
    'previewInstall',
    'readFile',
    'listFiles',
    'listFileStats',
    'search',
];
const SKILL_WRITE_METHODS = [
    'install',
    'delete',
    'rename',
    'moveScope',
    'writeFile',
    'editFile',
    'deleteFile',
    'renameFile',
    'deleteScope',
    'renameScope',
    'copyScope',
];

const GLOBAL_STATE_BUCKET = 'globalStates';

const FROZEN_SECRET_KEYS = Object.freeze({ ...SECRET_KEYS });

const STORAGE_ERRORS = Object.freeze({
    ConflictError,
    NotFoundError,
    PatchTestFailedError,
    PatchMissingParentError,
    UnsupportedPatchOpError,
    UnsafePatchPathError,
    StorageReadOnlyError,
    InvalidArgumentError,
    RestoreDumpInvalidError,
    UnreadableResourceError,
});

const CHAT_ERRORS = Object.freeze({
    ChatIntegrityConflictError,
    ChatPatchValidationError,
    ChatPatchConflictError,
    ChatValidationError,
    classifyChatPatchError,
});

const CHARACTER_ERRORS = Object.freeze({
    CharacterDomainError,
    CharacterValidationError,
    CharacterNotFoundError,
    CharacterInvalidResourceError,
    CharacterForbiddenError,
});

const TRASH_ERRORS = Object.freeze({
    TrashError,
    TrashNotFoundError,
    TrashValidationError,
    TrashConflictError,
});

const WORLD_INFO_ERRORS = Object.freeze({
    WorldInfoDomainError,
    WorldInfoValidationError,
    WorldInfoNotFoundError,
    WorldInfoConflictError,
    WorldInfoBoundError,
});

const PRESET_ERRORS = Object.freeze({
    PresetDomainError,
    PresetValidationError,
    PresetNotFoundError,
    PresetConflictError,
});

const THEME_ERRORS = Object.freeze({
    ThemeDomainError,
    ThemeValidationError,
    ThemeNotFoundError,
    ThemeReadOnlyError,
    ThemeConflictError,
});

const FONT_ERRORS = Object.freeze({
    FontDomainError,
    FontValidationError,
    FontNotFoundError,
    FontImportError,
});

const SETTINGS_ERRORS = Object.freeze({
    SettingsDomainError,
    SettingsValidationError,
    SettingsNotFoundError,
});

const GROUP_ERRORS = Object.freeze({
    GroupDomainError,
    GroupValidationError,
    GroupNotFoundError,
});

const CHATS_API = Object.freeze({
    resolveChatTarget,
    getChat,
    getChatSummary,
    searchChats,
    getRecentChats,
    exportChat,
    getChatState,
    getChatStateBatch,
    listChatStateNamespaces,
    saveChat,
    appendMessages,
    patchMessages,
    updateMetadata,
    patchMetadata,
    mergeChats,
    splitChat,
    renameChat,
    renameChatAtomic,
    renameCharacterChats,
    deleteChat,
    deleteChatAtomic,
    deleteGroupAtomic,
    listGroupChats,
    branchChatAtomic,
    convertSoloChatToGroup,
    importCharacterChats,
    importGroupChat,
    patchChatState,
    setChatState,
    deleteChatState,
    errors: CHAT_ERRORS,
});

const CHARACTERS_API = Object.freeze({
    resolveUniqueCharacterName,
    writeCharacterCard,
    getCharactersSnapshot,
    getCharacter,
    getCharacterResourceView,
    getCharacterRuntimeMeta,
    getCharacterSnapshot,
    listCharacterChats,
    getCharacterState,
    getCharacterStateBatch,
    listCharacterStateNamespaces,
    exportCharacter,
    createCharacter,
    renameCharacter,
    renameCharacterAtomic,
    patchCharacter,
    editCharacter,
    editCharacterAvatar,
    editCharacterAttribute,
    mergeCharacterAttributes,
    bulkMergeCharacterAttributes,
    deleteCharacter,
    deleteCharactersBatch,
    duplicateCharacter,
    batchDuplicateCharacters,
    importCharacter,
    setCharacterState,
    patchCharacterState,
    deleteCharacterState,
    errors: CHARACTER_ERRORS,
});

const TRASH_API = Object.freeze({
    stageTrashEntry(owner, spec, { syncGate = true } = {}) {
        const hasFsMoves = Array.isArray(spec?.fsMoves) && spec.fsMoves.length > 0;
        return withOptionalSyncGate(owner, syncGate, () => stageTrashEntry(owner, spec), { dirty: hasFsMoves });
    },
    restoreTrashEntry,
    commitTrashEntry,
    purgeUserTrash,
    errors: TRASH_ERRORS,
});

const WORLD_INFO_API = Object.freeze({
    normalizeWorldInfoFile,
    sanitizeImportedWorldInfoFilename,
    findMatchingWorldInfoFilename,
    listWorldInfo,
    listWorldInfoWithMetadata,
    getWorldInfoListWithMetadata,
    getWorldInfo,
    getWorldInfoBatch,
    saveWorldInfo,
    patchWorldInfo,
    importWorldInfo,
    renameWorldInfo,
    deleteWorldInfo,
    deleteWorldInfoBatch,
    errors: WORLD_INFO_ERRORS,
});

const PRESETS_API = Object.freeze({
    listPresets,
    getPreset,
    getPresetEnvelope,
    getPresetExtension,
    savePreset,
    patchPreset,
    renamePreset,
    deletePreset,
    deletePresetsBatch,
    getDefaultPreset,
    restoreDefaultPreset,
    getPresetState,
    getPresetStatesBatch,
    setPresetState,
    patchPresetState,
    deletePresetState,
    deleteAllPresetStates,
    renamePresetStates,
    listPresetStateNamespaces,
    errors: PRESET_ERRORS,
});

const THEMES_API = Object.freeze({
    getThemeDirectory,
    listThemes,
    getTheme,
    loadThemesForSettings,
    saveTheme,
    patchTheme,
    renameTheme,
    deleteTheme,
    deleteThemesBatch,
    errors: THEME_ERRORS,
});

const FONTS_API = Object.freeze({
    listFonts,
    uploadFont,
    importRemoteFont,
    renameFont,
    deleteFont,
    errors: FONT_ERRORS,
});

const SETTINGS_API = Object.freeze({
    getSettings,
    loadOrInitializeSettings,
    saveSettings,
    patchSettings,
    resetSettings,
    buildSettingsResponse,
    listSettingsSnapshots,
    makeSettingsSnapshot,
    loadSettingsSnapshot,
    restoreSettingsSnapshot,
    errors: SETTINGS_ERRORS,
});

const GROUPS_API = Object.freeze({
    listGroups,
    getGroupsSnapshot,
    getGroup,
    createGroup,
    editGroup,
    deleteGroup,
    saveGroupChatAndRegister,
    convertSoloChatToGroup,
    deleteGroupAtomic,
    importGroupChat,
    listGroupChats,
    errors: GROUP_ERRORS,
});

const AI_API = Object.freeze({
    async beginTurn(owner, params) {
        return (await getDefaultAiService()).beginTurn(owner, params);
    },
    async listTurns(owner) {
        return (await getDefaultAiService()).listTurns(owner);
    },
    async getTurnSummary(owner, params) {
        return (await getDefaultAiService()).getTurnSummary(owner, params);
    },
    async finalizeTurn(owner, params) {
        return (await getDefaultAiService()).finalizeTurn(owner, params);
    },
    async revertTurn(owner, params) {
        return (await getDefaultAiService()).revertTurn(owner, params);
    },
    async execBash(owner, params) {
        return (await getDefaultAiService()).execBash(owner, params);
    },
    async readFile(owner, params) {
        return (await getDefaultAiService()).readFile(owner, params);
    },
    async editFile(owner, params) {
        return (await getDefaultAiService()).editFile(owner, params);
    },
    async writeFile(owner, params) {
        return (await getDefaultAiService()).writeFile(owner, params);
    },
    async statFile(owner, params) {
        return (await getDefaultAiService()).statFile(owner, params);
    },
    async listDir(owner, params) {
        return (await getDefaultAiService()).listDir(owner, params);
    },
    async moveFile(owner, params) {
        return (await getDefaultAiService()).moveFile(owner, params);
    },
    async mkdir(owner, params) {
        return (await getDefaultAiService()).mkdir(owner, params);
    },
    async removeFile(owner, params) {
        return (await getDefaultAiService()).removeFile(owner, params);
    },
    async readBinary(owner, params) {
        return (await getDefaultAiService()).readBinary(owner, params);
    },
    async writeBinary(owner, params) {
        return (await getDefaultAiService()).writeBinary(owner, params);
    },
    async requestPageAction(owner, params) {
        return (await getDefaultAiService()).requestPageAction(owner, params);
    },
    getActivePageContext(owner, params) {
        return getDefaultAiActivePageContext(owner, params);
    },
    deleteSession(owner, params) {
        return deleteDefaultAiSession(owner, params);
    },
});

function sanitizeUserProfile(profile) {
    return {
        handle: profile.handle,
        name: profile.name,
        created: profile.created,
        enabled: Boolean(profile.enabled),
        admin: Boolean(profile.admin),
    };
}

function resolveHandleAndRoot(ownerOrHandle) {
    let rawHandle;
    let explicitRoot;
    if (typeof ownerOrHandle === 'string') {
        rawHandle = ownerOrHandle;
    } else if (ownerOrHandle && typeof ownerOrHandle === 'object' && !Array.isArray(ownerOrHandle)) {
        rawHandle = ownerOrHandle.handle;
        explicitRoot = ownerOrHandle.directories?.root;
    } else {
        throw new TypeError('storage: ownerOrHandle must be a non-empty handle string or an owner object with handle');
    }

    if (typeof rawHandle !== 'string' || !rawHandle.trim()) {
        throw new TypeError('storage: handle must be a non-empty string');
    }
    const handle = rawHandle.trim();

    let userRoot = null;
    if (typeof explicitRoot === 'string' && explicitRoot.trim().length > 0) {
        userRoot = explicitRoot;
    } else if (typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.trim().length > 0) {
        userRoot = getUserDirectories(handle).root;
    }

    return { handle, userRoot };
}

function assertOwnerRoot(owner, domain) {
    const userRoot = owner?.directories?.root;
    if (typeof userRoot !== 'string' || !userRoot.trim()) {
        throw new TypeError(`${domain}: owner.directories.root must be a non-empty string`);
    }
    const handle = typeof owner?.handle === 'string' && owner.handle.trim()
        ? owner.handle.trim()
        : null;
    return { userRoot, handle };
}

function createRepoFacade({ getRepo, readMethods, writeMethods, extra = {} }) {
    const facade = { ...extra };

    for (const method of readMethods) {
        facade[method] = async (ownerOrHandle, ...args) => {
            const { handle } = resolveHandleAndRoot(ownerOrHandle);
            const repo = getRepo();
            return repo[method](handle, ...args);
        };
    }

    for (const method of writeMethods) {
        facade[method] = async (ownerOrHandle, ...args) => {
            const { handle, userRoot } = resolveHandleAndRoot(ownerOrHandle);
            const repo = getRepo();
            if (userRoot) {
                return runGatedWrite({ userRoot, handle }, () => repo[method](handle, ...args));
            }
            return repo[method](handle, ...args);
        };
    }

    return Object.freeze(facade);
}

function resolvePluginStateKey(pluginId, subKey) {
    if (subKey === undefined || subKey === null || subKey === '') {
        return assertSafeRepoName(`plugin.${pluginId}`, { field: 'namespace', extension: '' });
    }
    if (typeof subKey !== 'string') {
        throw new InvalidArgumentError('subKey must be a string');
    }
    const trimmed = subKey.trim();
    if (!trimmed) {
        throw new InvalidArgumentError('subKey must not be empty');
    }
    if (trimmed.startsWith('.') || trimmed.includes('..') || /[/\\\0]/.test(trimmed)) {
        throw new InvalidArgumentError('subKey contains forbidden path characters');
    }
    const safeSubKey = assertSafeRepoName(trimmed, { field: 'subKey', extension: '' });
    return assertSafeRepoName(`plugin.${pluginId}.${safeSubKey}`, { field: 'namespace', extension: '' });
}

function createPluginStateFacade(pluginId, namedDocs) {
    const baseKey = `plugin.${pluginId}`;
    const prefix = `${baseKey}.`;

    return Object.freeze({
        async get(ownerOrHandle, subKey) {
            const key = resolvePluginStateKey(pluginId, subKey);
            return namedDocs.get(ownerOrHandle, GLOBAL_STATE_BUCKET, key);
        },
        async save(ownerOrHandle, doc, subKey) {
            if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
                throw new InvalidArgumentError('pluginState.save: doc must be a non-null plain object');
            }
            const key = resolvePluginStateKey(pluginId, subKey);
            return namedDocs.save(ownerOrHandle, GLOBAL_STATE_BUCKET, key, doc);
        },
        async patch(ownerOrHandle, operations, subKey) {
            const key = resolvePluginStateKey(pluginId, subKey);
            return namedDocs.patch(ownerOrHandle, GLOBAL_STATE_BUCKET, key, operations);
        },
        async delete(ownerOrHandle, subKey) {
            const key = resolvePluginStateKey(pluginId, subKey);
            return namedDocs.delete(ownerOrHandle, GLOBAL_STATE_BUCKET, key);
        },
        async listKeys(ownerOrHandle) {
            const entries = await namedDocs.list(ownerOrHandle, GLOBAL_STATE_BUCKET);
            const keys = [];
            for (const entry of entries) {
                const name = entry?.key?.name;
                if (typeof name !== 'string') continue;
                if (name === baseKey) {
                    keys.push('');
                } else if (name.startsWith(prefix)) {
                    keys.push(name.slice(prefix.length));
                }
            }
            return keys.sort((a, b) => a.localeCompare(b));
        },
    });
}

function buildEmptySecretStateMap() {
    const state = {};
    for (const key of Object.values(SECRET_KEYS)) {
        if (key === SECRET_KEYS._MIGRATED) {
            continue;
        }
        state[key] = null;
    }
    return state;
}

/**
 * Builds the frozen host descriptor passed to server plugins.
 * Dynamic getters defer `DATA_ROOT` and storage inspection until accessed.
 * @returns {Promise<object>} Frozen host descriptor
 */
export async function createHostDescriptor() {
    const versionData = await getVersion();
    const capabilities = Object.freeze({
        hasWasm: HAS_WASM,
        isMobileRuntime: IS_MOBILE_RUNTIME,
        accountsEnabled: ENABLE_ACCOUNTS,
    });

    return Object.freeze({
        apiVersion: SERVER_PLUGIN_API_VERSION,
        name: 'luker',
        version: versionData.lukerVersion,
        compatVersion: versionData.stCompatVersion,
        packageName: versionData.packageName,
        gitRevision: versionData.gitRevision,
        gitBranch: versionData.gitBranch,
        isDocker: Boolean(versionData.isDocker),
        isNpmPackage: Boolean(versionData.isNpmPackage),
        serverDirectory,
        get dataRoot() {
            return (typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.trim().length > 0)
                ? globalThis.DATA_ROOT
                : null;
        },
        get storageMode() {
            return isStorageInitialized() ? getStorageEngine().kind : null;
        },
        isReadOnly() {
            return isReadOnly();
        },
        capabilities,
    });
}

/**
 * Builds the frozen per-plugin context passed as the second argument to `init(router, context)`.
 * Storage repositories are resolved lazily per call so construction succeeds before `initStorage()`.
 * @param {object} options Context construction options
 * @param {object} options.host Frozen host descriptor from `createHostDescriptor()`
 * @param {object} options.pluginInfo Plugin metadata `{ id, name, description }`
 * @param {string|null} [options.pluginDir] Persistent physical plugin directory path
 * @param {Function} [options.registerExitHook] Hook registrar called by `context.onExit(fn)`
 * @returns {object} Frozen plugin host context
 */
export function createPluginContext({ host, pluginInfo, pluginDir = null, registerExitHook } = {}) {
    if (!host || typeof host !== 'object') {
        throw new TypeError('createPluginContext: host descriptor is required');
    }
    if (!pluginInfo || typeof pluginInfo.id !== 'string' || !pluginInfo.id.trim()) {
        throw new TypeError('createPluginContext: pluginInfo.id must be a non-empty string');
    }
    if (registerExitHook !== undefined && typeof registerExitHook !== 'function') {
        throw new TypeError('createPluginContext: registerExitHook must be a function');
    }

    const pluginId = pluginInfo.id;

    const plugin = Object.freeze({
        id: pluginId,
        name: typeof pluginInfo.name === 'string' ? pluginInfo.name : '',
        description: typeof pluginInfo.description === 'string' ? pluginInfo.description : '',
        mountPath: `/api/plugins/${pluginId}`,
        dir: typeof pluginDir === 'string' && pluginDir.length > 0 ? pluginDir : null,
    });

    function onExit(fn) {
        if (typeof fn !== 'function') {
            throw new TypeError('onExit: callback must be a function');
        }
        if (typeof registerExitHook === 'function') {
            registerExitHook(fn);
        }
    }

    const config = Object.freeze({
        get(key, defaultValue = null, typeConverter = null) {
            return getConfigValue(key, defaultValue, typeConverter);
        },
    });

    const events = Object.freeze({
        EVENT_NAMES,
        on(eventName, listener) {
            serverEvents.on(eventName, listener);
            return events;
        },
        once(eventName, listener) {
            serverEvents.once(eventName, listener);
            return events;
        },
        off(eventName, listener) {
            serverEvents.off(eventName, listener);
            return events;
        },
    });

    const users = Object.freeze({
        accountsEnabled: ENABLE_ACCOUNTS,
        fromRequest(req) {
            const rawProfile = req?.user?.profile;
            const directories = req?.user?.directories;
            if (
                typeof rawProfile?.handle !== 'string'
                || !rawProfile.handle.trim()
                || !directories
                || typeof directories !== 'object'
                || Array.isArray(directories)
            ) {
                return null;
            }
            return {
                handle: rawProfile.handle,
                directories,
                profile: sanitizeUserProfile(rawProfile),
            };
        },
        async byHandle(handle) {
            const profile = await getUserByHandle(handle);
            if (!profile || profile.enabled === false) {
                return null;
            }
            const hasDataRoot = typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.trim().length > 0;
            return {
                handle: profile.handle,
                directories: hasDataRoot ? getUserDirectories(profile.handle) : null,
                profile,
            };
        },
        async listHandles() {
            if (!ENABLE_ACCOUNTS) {
                return [DEFAULT_USER.handle];
            }
            const enabledUsers = await getAllEnabledUsers();
            return enabledUsers.map(user => user.handle);
        },
        requireAdmin: requireAdminMiddleware,
    });

    const worldInfo = createRepoFacade({
        getRepo: getWorldInfoRepo,
        readMethods: WORLD_INFO_READ_METHODS,
        writeMethods: WORLD_INFO_WRITE_METHODS,
    });
    const groups = createRepoFacade({
        getRepo: getGroupRepo,
        readMethods: GROUP_READ_METHODS,
        writeMethods: GROUP_WRITE_METHODS,
    });
    const presets = createRepoFacade({
        getRepo: getPresetRepo,
        readMethods: PRESET_READ_METHODS,
        writeMethods: PRESET_WRITE_METHODS,
        extra: { PRESET_FOLDER_BY_API_ID },
    });
    const settings = createRepoFacade({
        getRepo: getSettingsRepo,
        readMethods: SETTINGS_READ_METHODS,
        writeMethods: SETTINGS_WRITE_METHODS,
    });
    const namedDocs = createRepoFacade({
        getRepo: getNamedDocRepo,
        readMethods: NAMED_DOC_READ_METHODS,
        writeMethods: NAMED_DOC_WRITE_METHODS,
        extra: { BUCKET_TO_DIR },
    });
    const pluginState = createPluginStateFacade(pluginId, namedDocs);

    const storage = Object.freeze({
        isInitialized() {
            return isStorageInitialized();
        },
        isReadOnly() {
            return isReadOnly();
        },
        getMode() {
            return isStorageInitialized() ? getStorageEngine().kind : null;
        },
        worldInfo,
        groups,
        presets,
        settings,
        namedDocs,
        pluginState,
        async listGlobalStateNamespaces(ownerOrHandle) {
            const entries = await namedDocs.list(ownerOrHandle, GLOBAL_STATE_BUCKET);
            return entries
                .map(entry => entry?.key?.name)
                .filter(name => typeof name === 'string' && name.length > 0)
                .sort();
        },
        errors: STORAGE_ERRORS,
    });

    const secrets = Object.freeze({
        SECRET_KEYS: FROZEN_SECRET_KEYS,
        HOST_SECRET_PREFIX,
        SecretResolutionError,
        getHostSecretKey,
        parseRequestedSecretId,
        resolveSecretValue,
        resolveRequestSecret,
        requireRequestSecret,
        async read(owner, key, id = null) {
            assertOwnerRoot(owner, 'secrets.read');
            return new SecretManager(owner.directories).readSecret(key, id);
        },
        async write(owner, key, value, label = 'Unlabeled', options) {
            const { userRoot, handle } = assertOwnerRoot(owner, 'secrets.write');
            return runGatedWrite({ userRoot, handle }, () => new SecretManager(owner.directories).writeSecret(key, value, label, options));
        },
        async delete(owner, key, id = null) {
            const { userRoot, handle } = assertOwnerRoot(owner, 'secrets.delete');
            return runGatedWrite({ userRoot, handle }, () => new SecretManager(owner.directories).deleteSecret(key, id));
        },
        async deleteMany(owner, items) {
            const { userRoot, handle } = assertOwnerRoot(owner, 'secrets.deleteMany');
            if (!Array.isArray(items)) {
                throw new TypeError('secrets.deleteMany requires an array of { key, id } items.');
            }
            return runGatedWrite({ userRoot, handle }, () => new SecretManager(owner.directories).deleteSecrets(items));
        },
        async rotate(owner, key, id) {
            const { userRoot, handle } = assertOwnerRoot(owner, 'secrets.rotate');
            return runGatedWrite({ userRoot, handle }, () => new SecretManager(owner.directories).rotateSecret(key, id));
        },
        async rename(owner, key, id, label) {
            const { userRoot, handle } = assertOwnerRoot(owner, 'secrets.rename');
            return runGatedWrite({ userRoot, handle }, () => new SecretManager(owner.directories).renameSecret(key, id, label));
        },
        async getState(owner) {
            const { userRoot } = assertOwnerRoot(owner, 'secrets.getState');
            const secretsFilePath = path.join(userRoot, SECRETS_FILE);
            const exists = await fs.promises.access(secretsFilePath).then(() => true, () => false);
            if (!exists) {
                return buildEmptySecretStateMap();
            }
            return new SecretManager(owner.directories).getSecretState();
        },
    });

    const skills = Object.freeze({
        SKILL_REFUSAL_CODES,
        forOwner(owner) {
            const { userRoot, handle } = assertOwnerRoot(owner, 'skills.forOwner');
            const repo = createSkillRepository(userRoot);
            const wrapped = {};

            for (const method of SKILL_READ_METHODS) {
                wrapped[method] = async (...args) => {
                    await tryEnsureBundledSkillsPopulated({ handle, userRoot });
                    return await repo[method](...args);
                };
            }

            for (const method of SKILL_WRITE_METHODS) {
                wrapped[method] = async (...args) => {
                    const result = await runGatedWrite({ userRoot, handle }, () => repo[method](...args));
                    invalidateSkillMemoryIndex(handle);
                    return result;
                };
            }

            return Object.freeze(wrapped);
        },
    });

    const sync = Object.freeze({
        runGatedWrite(owner, fn, options) {
            const { userRoot, handle } = assertOwnerRoot(owner, 'sync.runGatedWrite');
            if (typeof fn !== 'function') {
                throw new TypeError('sync.runGatedWrite: fn must be a function');
            }
            return runGatedWrite({ userRoot, handle }, fn, options);
        },
    });

    return Object.freeze({
        host,
        plugin,
        onExit,
        config,
        events,
        users,
        chats: CHATS_API,
        characters: CHARACTERS_API,
        trash: TRASH_API,
        worldInfo: WORLD_INFO_API,
        presets: PRESETS_API,
        themes: THEMES_API,
        fonts: FONTS_API,
        settings: SETTINGS_API,
        groups: GROUPS_API,
        storage,
        secrets,
        skills,
        sync,
        ai: AI_API,
    });
}
