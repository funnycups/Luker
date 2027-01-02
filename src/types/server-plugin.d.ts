import type { Request, RequestHandler, Router } from 'express';

/**
 * Validated metadata exported by a server plugin via `export const info`.
 */
export interface ServerPluginInfo {
    /** Unique plugin identifier matching `/^[a-z0-9_-]+$/`. Used in `/api/plugins/${id}`. */
    id: string;
    /** Human-readable display name. */
    name: string;
    /** Short summary of the plugin's purpose. */
    description: string;
}

/**
 * Contract exported by a server plugin entry module (CJS or ESM).
 */
export interface ServerPluginModule {
    info: ServerPluginInfo;
    /**
     * Initializes the plugin. Awaited to completion before checking `router.stack.length > 0`
     * and mounting `/api/plugins/${info.id}`.
     */
    init: (router: Router, context: ServerPluginContext) => void | Promise<void>;
    /** Optional shutdown cleanup hook called independently via `Promise.allSettled`. */
    exit?: () => void | Promise<void>;
}

/**
 * Sanitized user profile returned by `context.users`. Never includes `password` or `salt`.
 */
export interface PublicUserProfile {
    handle: string;
    name: string;
    created: number;
    enabled: boolean;
    admin: boolean;
}

/**
 * Per-user directory paths matching `UserDirectoryList`.
 */
export interface PluginUserDirectories {
    root: string;
    thumbnails: string;
    thumbnailsBg: string;
    thumbnailsAvatar: string;
    thumbnailsPersona: string;
    worlds: string;
    user: string;
    avatars: string;
    userImages: string;
    groups: string;
    groupChats: string;
    chats: string;
    characters: string;
    backgrounds: string;
    novelAI_Settings: string;
    koboldAI_Settings: string;
    openAI_Settings: string;
    textGen_Settings: string;
    themes: string;
    movingUI: string;
    extensions: string;
    instruct: string;
    context: string;
    quickreplies: string;
    assets: string;
    comfyWorkflows: string;
    files: string;
    fonts: string;
    vectors: string;
    backups: string;
    sysprompt: string;
    reasoning: string;
    cardApps: string;
    states: string;
}

/**
 * User owner context accepted by `chats`, `characters`, `trash`, `worldInfo`, `presets`,
 * `themes`, `settings`, `groups`, and `storage`.
 */
export interface PluginUserOwner {
    handle: string;
    directories?: Partial<PluginUserDirectories> | null;
    profile?: PublicUserProfile;
}

/**
 * User owner context requiring a resolved user `directories.root`, accepted by
 * `secrets`, `skills.forOwner`, and `sync.runGatedWrite`.
 */
export interface PluginRootUserOwner {
    handle?: string | null;
    directories: Partial<PluginUserDirectories> & { root: string };
    profile?: PublicUserProfile;
}

/**
 * Owner object or bare user handle accepted by `context.storage.*` methods.
 */
export type PluginOwnerOrHandle = PluginUserOwner | string;

/**
 * Active storage backend identifier.
 */
export type ServerPluginStorageMode = 'fs' | 'sqlite' | 'mysql' | 'postgres';

/**
 * Frozen runtime capability flags exposed on `context.host.capabilities`.
 */
export interface ServerPluginHostCapabilities {
    readonly hasWasm: boolean;
    readonly isMobileRuntime: boolean;
    readonly accountsEnabled: boolean;
}

/**
 * Frozen host identity, version, path, and runtime state descriptor (`context.host`).
 */
export interface ServerPluginHostDescriptor {
    readonly apiVersion: 1;
    readonly name: 'luker';
    readonly version: string;
    readonly compatVersion: string;
    readonly packageName: string | null;
    readonly gitRevision: string | null;
    readonly gitBranch: string | null;
    readonly isDocker: boolean;
    readonly isNpmPackage: boolean;
    readonly serverDirectory: string;
    readonly dataRoot: string | null;
    readonly storageMode: ServerPluginStorageMode | null;
    isReadOnly(): boolean;
    readonly capabilities: ServerPluginHostCapabilities;
}

/**
 * Frozen metadata for the currently initializing plugin (`context.plugin`).
 */
export interface ServerPluginMetadata {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly mountPath: string;
    /** Persistent physical directory path for this plugin, independent of mobile load-path aliases. */
    readonly dir: string | null;
}

/**
 * Read-only accessor for `config.yaml` and environment overrides (`context.config`).
 */
export interface ServerPluginConfigApi {
    get(key: string, defaultValue: number, typeConverter: 'number'): number;
    get(key: string, defaultValue: number | null | undefined, typeConverter: 'number'): number | null;
    get(key: string, defaultValue: boolean | null | undefined, typeConverter: 'boolean'): boolean;
    get<T = unknown>(key: string, defaultValue?: T, typeConverter?: null): T;
    get(key: string, defaultValue?: unknown, typeConverter?: 'number' | 'boolean' | null): unknown;
}

/**
 * Payload emitted with `EVENT_NAMES.SERVER_STARTED`.
 */
export interface ServerPluginStartedEvent {
    url: URL;
}

/**
 * Known server event names to listener argument tuples.
 */
export interface ServerPluginEventMap {
    'server-started': [ServerPluginStartedEvent];
}

/**
 * Frozen map of known server lifecycle event names.
 */
export interface ServerPluginEventNames {
    readonly SERVER_STARTED: 'server-started';
}

/**
 * Read/subscribe view of Luker's server event emitter (`context.events`).
 * Does not expose `emit` or `removeAllListeners`.
 */
export interface ServerPluginEventsApi {
    readonly EVENT_NAMES: ServerPluginEventNames;
    on<K extends keyof ServerPluginEventMap>(eventName: K, listener: (...args: ServerPluginEventMap[K]) => void): this;
    on(eventName: string | symbol, listener: (...args: unknown[]) => void): this;
    once<K extends keyof ServerPluginEventMap>(eventName: K, listener: (...args: ServerPluginEventMap[K]) => void): this;
    once(eventName: string | symbol, listener: (...args: unknown[]) => void): this;
    off<K extends keyof ServerPluginEventMap>(eventName: K, listener: (...args: ServerPluginEventMap[K]) => void): this;
    off(eventName: string | symbol, listener: (...args: unknown[]) => void): this;
}

/**
 * Sanitized user owner returned by `context.users.fromRequest(req)`.
 */
export interface ServerPluginResolvedRequestUser {
    handle: string;
    directories: PluginUserDirectories;
    profile: PublicUserProfile;
}

/**
 * Sanitized user owner returned by `context.users.byHandle(handle)`.
 */
export interface ServerPluginResolvedHandleUser {
    handle: string;
    directories: PluginUserDirectories | null;
    profile: PublicUserProfile;
}

/**
 * Sanitized user lookup and authorization helpers (`context.users`).
 */
export interface ServerPluginUsersApi {
    readonly accountsEnabled: boolean;
    fromRequest(
        req: Request | { user?: { profile?: unknown; directories?: unknown } } | null | undefined,
    ): ServerPluginResolvedRequestUser | null;
    byHandle(handle: string): Promise<ServerPluginResolvedHandleUser | null>;
    listHandles(): Promise<string[]>;
    readonly requireAdmin: RequestHandler;
}

/**
 * RFC 6902 JSON Patch operation.
 */
export interface JsonPatchOperation {
    op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test' | string;
    path: string;
    value?: unknown;
    from?: string;
}

export declare class ChatIntegrityConflictError extends Error {
    code: 'integrity';
    status: 409;
    currentIntegrity: string;
    expectedIntegrity: string;
    constructor(details?: { currentIntegrity?: string; expectedIntegrity?: string; message?: string });
}

export declare class ChatPatchValidationError extends Error {
    status: 400;
    constructor(message?: string);
}

export declare class ChatPatchConflictError extends Error {
    status: 409;
    constructor(message?: string);
}

export declare class ChatValidationError extends Error {
    code: string;
    status: number;
    constructor(code: string, status?: number);
}

/**
 * Error constructors and classifiers exposed at `context.chats.errors`.
 */
export interface ServerPluginChatsErrors {
    readonly ChatIntegrityConflictError: typeof ChatIntegrityConflictError;
    readonly ChatPatchValidationError: typeof ChatPatchValidationError;
    readonly ChatPatchConflictError: typeof ChatPatchConflictError;
    readonly ChatValidationError: typeof ChatValidationError;
    readonly classifyChatPatchError: (error: unknown) => ChatPatchConflictError | ChatPatchValidationError | null;
}

/**
 * Target descriptor identifying a character or group chat.
 */
export interface PluginChatTarget {
    isGroup?: boolean;
    is_group?: boolean;
    charDir?: string;
    char_dir?: string;
    avatarUrl?: string;
    avatar_url?: string;
    groupId?: string;
    id?: string;
    name?: string;
    fileName?: string;
    file_name?: string;
    file?: string;
    chatfile?: string;
    parentGroupId?: string;
    group?: string;
}

export interface ResolvedChatTarget {
    handle: string;
    isGroup: boolean;
    charDir: string;
    name: string;
    groupId: string | undefined;
    repoOptions: { isGroup: boolean; groupId?: string };
    logicalFilePath: string;
    backupName: string;
    indexOverrides: { avatar?: string; group?: string };
}

export interface ChatHeader {
    user_name?: string;
    character_name?: string;
    create_date?: string;
    chat_metadata?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface ChatMessage {
    name?: string;
    is_user?: boolean;
    is_system?: boolean;
    send_date?: number | string;
    mes?: string;
    extra?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface ChatDocument {
    header: ChatHeader;
    body: ChatMessage[];
    integrity: string;
    updatedAt: number;
    createdAt: number;
}

export interface ChatSummaryInfo {
    file_id?: string;
    file_name?: string;
    file_size?: string;
    chat_items?: number;
    is_empty?: boolean;
    mes?: string;
    last_mes?: number | string;
    sort_time?: number;
    chat_metadata?: Record<string, unknown>;
    match?: boolean;
    match_message?: string;
}

export interface ChatSearchResult {
    file_name: string;
    file_size: string;
    message_count: number;
    is_empty?: boolean;
    last_mes: number | string;
    preview_message: string;
    match_message?: string;
    avatar?: string;
    group?: string;
}

export interface RecentChatEntry {
    file_id: string;
    file_name: string;
    file_size: string;
    chat_items: number;
    is_empty?: boolean;
    mes: string;
    last_mes: number | string;
    sort_time: number;
    avatar?: string;
    group?: string;
}

/**
 * Domain service API for character and group chats (`context.chats`).
 */
export interface ServerPluginChatsApi {
    resolveChatTarget(owner: PluginUserOwner, target: PluginChatTarget): ResolvedChatTarget;
    getChat(owner: PluginUserOwner, target: PluginChatTarget): Promise<ChatDocument | null>;
    getChatSummary(owner: PluginUserOwner, target: PluginChatTarget): Promise<ChatSummaryInfo | null>;
    searchChats(
        owner: PluginUserOwner,
        options?: { query?: string; charDir?: string; groupId?: string; all?: boolean; max?: number },
    ): Promise<ChatSearchResult[]>;
    getRecentChats(
        owner: PluginUserOwner,
        options?: {
            pinned?: Array<{ file_name?: string; avatar?: string; group?: string; [key: string]: unknown }>;
            max?: number;
        },
    ): Promise<RecentChatEntry[]>;
    exportChat(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        format: string,
    ): Promise<{ contentType: string; content: string } | null>;
    getChatState(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        namespace: string,
    ): Promise<Record<string, unknown> | null>;
    getChatStateBatch(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        namespaces: string[],
    ): Promise<Record<string, Record<string, unknown> | null>>;
    listChatStateNamespaces(
        owner: PluginUserOwner,
        target: PluginChatTarget,
    ): Promise<string[]>;
    saveChat(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options: {
            chatData: Array<Record<string, unknown>>;
            force?: boolean;
            isNewChat?: boolean;
            checkIntegrity?: boolean;
            allowHeaderless?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{ integrity: string }>;
    appendMessages(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options: {
            messages: Array<Record<string, unknown>>;
            chatMetadata?: Record<string, unknown>;
            integrity?: string;
            force?: boolean;
            incomingGenerationId?: string;
            expectedMessageCount?: number | null;
            expectedTailMessage?: Record<string, unknown> | null;
            syncGate?: boolean;
        },
    ): Promise<{
        appended: number;
        created: boolean;
        skipped?: number;
        matched_existing_generation_id?: boolean;
        integrity: string;
    }>;
    patchMessages(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options: {
            operations: JsonPatchOperation[] | JsonPatchOperation;
            chatMetadata?: Record<string, unknown>;
            integrity?: string;
            force?: boolean;
            incomingGenerationId?: string;
            allowMissing?: boolean;
            allowDocumentPointers?: boolean;
            expectedMessageCount?: number | null;
            syncGate?: boolean;
        },
    ): Promise<{ applied: number; total_messages: number; integrity: string }>;
    updateMetadata(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options: {
            chatMetadata: Record<string, unknown>;
            integrity?: string | null;
            force?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{ updated: true; total_messages: number; created: boolean; integrity: string }>;
    patchMetadata(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options: {
            operations: JsonPatchOperation[] | JsonPatchOperation;
            integrity?: string | null;
            force?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{ applied: number; total_messages: number; created: boolean; integrity: string }>;
    /**
     * Merges ordered slices from one or more chats into a new chat.
     * Throws `QuotaExceededError` (HTTP 413) when the output exceeds the owner's storage quota.
     */
    mergeChats(
        owner: PluginUserOwner,
        options: {
            isGroup?: boolean;
            charDir?: string;
            avatarUrl?: string;
            parentGroupId?: string;
            segments: Array<{ source: string; range?: [number, number] }>;
            targetName: string;
            syncGate?: boolean;
        },
    ): Promise<{ file_name: string }>;
    /**
     * Splits a chat at the given message boundaries into new target chats.
     * Throws `QuotaExceededError` (HTTP 413) when the output exceeds the owner's storage quota.
     */
    splitChat(
        owner: PluginUserOwner,
        options: {
            isGroup?: boolean;
            charDir?: string;
            avatarUrl?: string;
            parentGroupId?: string;
            sourceName: string;
            splitPoints: number[];
            targetNames?: string[] | null;
            syncGate?: boolean;
        },
    ): Promise<{ new_chats: Array<{ file_name: string }> }>;
    renameChat(
        owner: PluginUserOwner,
        options: {
            isGroup?: boolean;
            charDir?: string;
            originalName: string;
            renamedName: string;
            avatar?: string;
            syncGate?: boolean;
        },
    ): Promise<{ sanitizedFileName: string }>;
    renameCharacterChats(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            newName: string;
            previousDisplayName?: string;
            renameChatFiles?: boolean;
            activeChat?: string;
            syncCharacterPointer?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        updatedCount: number;
        renamedFiles: Array<{
            oldBase: string;
            newBase: string;
            oldFileName: string;
            newFileName: string;
        }>;
        failedFiles: Array<{
            file_name: string;
            error: string;
        }>;
        renamedActiveChat: string | null;
    }>;
    deleteChat(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true }>;
    deleteChatAtomic(
        owner: PluginUserOwner,
        options: {
            isGroup?: boolean;
            avatarUrl?: string;
            charDir?: string;
            groupId?: string;
            chatFile: string;
            mediaPaths?: string[];
            deleteLorebook?: string;
            deleteLorebooks?: string[];
            selectFallbackChat?: boolean;
            undoable?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        undoToken: string | null;
        expiresAt: number | null;
        deletedChat: string;
        nextChatFile: string | null;
        updatedGroup: Record<string, unknown> | null;
        deletedMediaPaths: string[];
        deletedLorebook: string | null;
        deletedLorebooks: string[];
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    deleteGroupAtomic(
        owner: PluginUserOwner,
        options: {
            groupId: string;
            undoable?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        undoToken: string | null;
        expiresAt: number | null;
        deletedGroupId: string;
        deletedChats: string[];
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    renameChatAtomic(
        owner: PluginUserOwner,
        options: {
            isGroup?: boolean;
            avatarUrl?: string;
            charDir?: string;
            groupId?: string;
            oldFileName: string;
            newFileName: string;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        sanitizedFileName: string;
        oldFileName: string;
        newFileName: string;
        updatedGroup: Record<string, unknown> | null;
        updatedCharacterChat: string | null;
    }>;
    listGroupChats(
        owner: PluginUserOwner,
        options: { groupId: string },
    ): Promise<ChatSummaryInfo[]>;
    branchChatAtomic(
        owner: PluginUserOwner,
        options: {
            isGroup?: boolean;
            avatarUrl?: string;
            charDir?: string;
            groupId?: string;
            sourceChatFile: string;
            mesId: number;
            swipeId?: number | null;
            targetChatFile?: string;
            mode?: 'branch' | 'checkpoint';
            bookmarkName?: string;
            copySidecars?: false | { mode?: 'exclude_managed' | 'all' | 'none'; excludeSuffixes?: string[] };
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        newChatFile: string;
        updatedGroup: Record<string, unknown> | null;
        sourceIntegrity: string;
        branchIntegrity: string;
        sourceMessageExtra: Record<string, unknown>;
    }>;
    convertSoloChatToGroup(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            chatFile: string;
            groupName?: string;
            members?: string[];
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        group: Record<string, unknown>;
        chatId: string;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    importCharacterChats(
        owner: PluginUserOwner,
        options: {
            charDir?: string;
            avatarUrl?: string;
            characterName?: string;
            userName?: string;
            format: 'json' | 'jsonl';
            rawData: string | Record<string, unknown>;
            syncGate?: boolean;
        },
    ): Promise<{ fileNames: string[] }>;
    importGroupChat(
        owner: PluginUserOwner,
        options: { rawData: string; groupId?: string | null; syncGate?: boolean },
    ): Promise<{ chatName: string; group?: Record<string, unknown> }>;
    patchChatState(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options: {
            namespace: string;
            operations: JsonPatchOperation[] | JsonPatchOperation;
            syncGate?: boolean;
        },
    ): Promise<{ applied: number; created: boolean }>;
    setChatState(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        options: {
            namespace: string;
            data: Record<string, unknown>;
            syncGate?: boolean;
        },
    ): Promise<{ ok: true }>;
    deleteChatState(
        owner: PluginUserOwner,
        target: PluginChatTarget,
        namespace: string,
        options?: { syncGate?: boolean },
    ): Promise<{ deleted: true }>;
    readonly errors: ServerPluginChatsErrors;
}

export declare class CharacterDomainError extends Error {
    code: string | undefined;
    status: number | undefined;
    details: unknown;
    constructor(
        name: string,
        message: string | undefined,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class CharacterValidationError extends CharacterDomainError {
    constructor(
        message: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class CharacterNotFoundError extends CharacterDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

export declare class CharacterInvalidResourceError extends CharacterDomainError {
    constructor(
        message: string,
        options?: { code?: string; details?: unknown },
    );
}

export declare class CharacterForbiddenError extends CharacterDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

/**
 * Error class constructors exposed at `context.characters.errors`.
 */
export interface ServerPluginCharactersErrors {
    readonly CharacterDomainError: typeof CharacterDomainError;
    readonly CharacterValidationError: typeof CharacterValidationError;
    readonly CharacterNotFoundError: typeof CharacterNotFoundError;
    readonly CharacterInvalidResourceError: typeof CharacterInvalidResourceError;
    readonly CharacterForbiddenError: typeof CharacterForbiddenError;
}

export interface PluginCharacterRecord {
    spec?: string;
    spec_version?: string;
    name?: string;
    avatar?: string;
    chat?: string;
    fav?: boolean;
    shallow?: boolean;
    date_added: number;
    create_date?: string;
    date_last_chat: number;
    chat_size: number;
    data_size?: number;
    json_data?: string;
    tags?: string[];
    data?: {
        name?: string;
        description?: string;
        personality?: string;
        scenario?: string;
        first_mes?: string;
        mes_example?: string;
        creator_notes?: string;
        system_prompt?: string;
        post_history_instructions?: string;
        alternate_greetings?: string[];
        character_book?: Record<string, unknown>;
        tags?: string[];
        creator?: string;
        character_version?: string;
        extensions?: Record<string, unknown>;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export interface CharacterResourceViewEntry {
    raw: string;
    view: {
        rawLayout: Array<string | { literal: string } | { path: string }>;
        fields: string[];
        values: Map<string, string>;
    };
    fieldRepresentations: Map<string, unknown>;
    fieldsDirectoryRepresentation: unknown;
}

export interface CharacterRuntimeMeta {
    date_added: number;
    date_last_chat: number;
    chat_size: number;
}

export interface CharacterSnapshot {
    avatar_url: string;
    card: string;
    states: Array<{ namespace: string; data: Record<string, unknown> }>;
}

/**
 * Domain service API for character cards and character state (`context.characters`).
 */
export interface ServerPluginCharactersApi {
    resolveUniqueCharacterName(
        owner: PluginUserOwner,
        baseName: string,
        options?: { excludeInternalName?: string },
    ): Promise<string>;
    writeCharacterCard(
        owner: PluginUserOwner,
        options: {
            inputFile: string | Buffer;
            data: string;
            outputFile?: string;
            crop?: Record<string, unknown>;
            allowMissingInputFallback?: boolean;
            requireExistingOutput?: boolean;
            normalize?: boolean;
            expectedVersion?: string;
            ifMatch?: {
                characterVersion: string;
                world: { name: string; version: string };
            };
            outputFileName?: string;
            syncGate?: boolean;
        },
    ): Promise<{ version: string; outputFileName: string; outputImagePath: string }>;
    getCharactersSnapshot(
        owner: PluginUserOwner,
        options?: { shallow?: boolean },
    ): Promise<PluginCharacterRecord[]>;
    getCharacter(owner: PluginUserOwner, avatarUrl: string): Promise<PluginCharacterRecord>;
    getCharacterResourceView(owner: PluginUserOwner, avatar: string): Promise<CharacterResourceViewEntry>;
    getCharacterRuntimeMeta(owner: PluginUserOwner, avatar: string): Promise<CharacterRuntimeMeta>;
    getCharacterSnapshot(owner: PluginUserOwner, avatarUrl: string): Promise<CharacterSnapshot>;
    listCharacterChats(
        owner: PluginUserOwner,
        avatarUrl: string,
        options: { simple: true; metadata?: boolean },
    ): Promise<Array<{ file_id: string; file_name: string }>>;
    listCharacterChats(
        owner: PluginUserOwner,
        avatarUrl: string,
        options?: { simple?: false; metadata?: boolean },
    ): Promise<ChatSummaryInfo[]>;
    listCharacterChats(
        owner: PluginUserOwner,
        avatarUrl: string,
        options?: { simple?: boolean; metadata?: boolean },
    ): Promise<Array<ChatSummaryInfo | { file_id: string; file_name: string }>>;
    getCharacterState(
        owner: PluginUserOwner,
        avatarUrl: string,
        namespace: string,
    ): Promise<Record<string, unknown> | null>;
    getCharacterStateBatch(
        owner: PluginUserOwner,
        avatarUrl: string,
        namespaces: string[],
    ): Promise<Record<string, Record<string, unknown> | null>>;
    listCharacterStateNamespaces(
        owner: PluginUserOwner,
        options: { avatarUrl: string } | string,
    ): Promise<string[]>;
    exportCharacter(
        owner: PluginUserOwner,
        avatarUrl: string,
        options: {
            format: 'png' | 'json';
            cardSpec?: 'v3' | 'v3-compat' | 'v2';
            includeSkills?: boolean;
        },
    ): Promise<{
        format: 'png' | 'json';
        contentType: string;
        fileName: string;
        buffer?: Buffer;
        json?: string;
        warnings: Array<{ reason: string; name?: string; error?: string }>;
    }>;
    createCharacter(
        owner: PluginUserOwner,
        options: {
            body: Record<string, unknown>;
            avatarFilePath?: string;
            crop?: Record<string, unknown>;
            syncGate?: boolean;
        },
    ): Promise<{ avatarName: string; version: string }>;
    renameCharacter(
        owner: PluginUserOwner,
        options: { avatarUrl: string; newName: string; syncGate?: boolean },
    ): Promise<{ avatar: string }>;
    renameCharacterAtomic(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            newName: string;
            renameChats?: boolean;
            renameSprites?: boolean;
            previousDisplayName?: string;
            renameChatFiles?: boolean;
            activeChat?: string;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        oldAvatar: string;
        newAvatar: string;
        character: PluginCharacterRecord;
        updatedGroups: Array<{
            id: string;
            members: string[];
            disabled_members: string[];
            chats: string[];
            chat_id: string;
        }>;
        settingsDelta: { operations: Array<Record<string, unknown>> };
        renamedSpriteFolder: string | null;
        renamedChatFiles?: Array<{
            oldBase: string;
            newBase: string;
            oldFileName: string;
            newFileName: string;
        }>;
        failedChatFiles?: Array<{ file_name: string; error: string }>;
    }>;
    patchCharacter(
        owner: PluginUserOwner,
        options: { avatarUrl: string; operations: JsonPatchOperation[]; syncGate?: boolean },
    ): Promise<{ ok: true }>;
    editCharacter(
        owner: PluginUserOwner,
        options: {
            body: Record<string, unknown>;
            avatarFilePath?: string;
            crop?: Record<string, unknown>;
            syncGate?: boolean;
        },
    ): Promise<{ version: string }>;
    editCharacterAvatar(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            avatarFilePath: string;
            crop?: Record<string, unknown>;
            syncGate?: boolean;
        },
    ): Promise<{ version: string }>;
    editCharacterAttribute(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            chName: string;
            field: string;
            value: unknown;
            syncGate?: boolean;
        },
    ): Promise<{ version: string }>;
    mergeCharacterAttributes(
        owner: PluginUserOwner,
        options: {
            update: Record<string, unknown>;
            expectedVersion?: string;
            syncGate?: boolean;
        },
    ): Promise<{ version: string }>;
    bulkMergeCharacterAttributes(
        owner: PluginUserOwner,
        options: {
            avatars: string[];
            data: Record<string, unknown>;
            filter?: { path?: string };
            replacePaths?: string[];
            syncGate?: boolean;
        },
    ): Promise<{ updated: string[]; skipped: string[]; failed: string[] }>;
    deleteCharacter(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            deleteChats?: boolean;
            skipAssetCascade?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{ ok: true }>;
    deleteCharactersBatch(
        owner: PluginUserOwner,
        options: {
            avatars: string[];
            deleteChats?: boolean;
            mediaPaths?: string[];
            skipAssetCascade?: boolean;
            deleteLorebooks?: string[];
            onlyIfUnboundLorebooks?: boolean;
            undoable?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        undoToken: string | null;
        expiresAt: number | null;
        deleted: string[];
        deletedChats: Record<string, string[]>;
        deletedMediaPaths: string[];
        updatedGroups: Array<{
            id: string;
            members: string[];
            disabled_members: string[];
            chats: string[];
            chat_id: string;
        }>;
        failed: Array<{ avatar: string; code: string; error: string }>;
        settingsDelta: { operations: Array<Record<string, unknown>> };
    }>;
    duplicateCharacter(
        owner: PluginUserOwner,
        options: { avatarUrl: string; syncGate?: boolean },
    ): Promise<{ path: string }>;
    batchDuplicateCharacters(
        owner: PluginUserOwner,
        options: { avatars: string[]; syncGate?: boolean },
    ): Promise<{
        ok: true;
        created: Array<{
            sourceAvatar: string;
            avatar: string;
            character: PluginCharacterRecord;
        }>;
        failed: Array<{ avatar: string; code: string; error: string }>;
    }>;
    importCharacter(
        owner: PluginUserOwner,
        options: {
            filePath: string;
            format: 'yaml' | 'yml' | 'json' | 'png' | 'charx' | 'byaf' | string;
            preservedName?: string;
            preservedChat?: string;
            userName?: string;
            syncGate?: boolean;
        },
    ): Promise<{ fileName: string }>;
    setCharacterState(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            namespace: string;
            data: Record<string, unknown>;
            syncGate?: boolean;
        },
    ): Promise<{ ok: true }>;
    patchCharacterState(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            namespace: string;
            operations: JsonPatchOperation[];
            syncGate?: boolean;
        },
    ): Promise<{ ok: true; applied: number; created: boolean }>;
    deleteCharacterState(
        owner: PluginUserOwner,
        options: { avatarUrl: string; namespace: string; syncGate?: boolean },
    ): Promise<{ ok: true; deleted: boolean }>;
    readonly errors: ServerPluginCharactersErrors;
}

export declare class ConflictError extends Error {
    code: string;
    details: unknown;
    constructor(code: string, details?: unknown);
}

export declare class NotFoundError extends Error {
    resource: string;
    details: unknown;
    constructor(resource: string, details?: unknown);
}

export declare class PatchTestFailedError extends Error {
    code: 'patch_test_failed';
    path: string;
    constructor(path: string);
}

export declare class PatchMissingParentError extends Error {
    code: 'patch_missing_parent';
    op: string;
    path: string;
    constructor(op: string, path: string);
}

export declare class UnsupportedPatchOpError extends Error {
    code: string;
    op: string;
    constructor(op: string);
}

export declare class UnsafePatchPathError extends UnsupportedPatchOpError {
    code: 'patch_unsafe_path';
    path: string;
    constructor(path: string);
}

export declare class StorageReadOnlyError extends Error {
    code: 'storage_read_only';
    constructor();
}

export declare class InvalidArgumentError extends Error {
    code: 'invalid_argument';
    constructor(message: string);
}

export declare class RestoreDumpInvalidError extends Error {
    code: 'restore_dump_invalid';
    constructor(detail: string);
}

export declare class UnreadableResourceError extends Error {
    code: 'unreadable_resource';
    kind: string;
    details: unknown;
    constructor(kind: string, message: string, details?: unknown);
}

/**
 * Typed storage error constructors exposed at `context.storage.errors`.
 */
export interface ServerPluginStorageErrors {
    readonly ConflictError: typeof ConflictError;
    readonly NotFoundError: typeof NotFoundError;
    readonly PatchTestFailedError: typeof PatchTestFailedError;
    readonly PatchMissingParentError: typeof PatchMissingParentError;
    readonly UnsupportedPatchOpError: typeof UnsupportedPatchOpError;
    readonly UnsafePatchPathError: typeof UnsafePatchPathError;
    readonly StorageReadOnlyError: typeof StorageReadOnlyError;
    readonly InvalidArgumentError: typeof InvalidArgumentError;
    readonly RestoreDumpInvalidError: typeof RestoreDumpInvalidError;
    readonly UnreadableResourceError: typeof UnreadableResourceError;
}

export type StorageReadResult<T = Record<string, unknown>> =
    | { exists: false }
    | { exists: true; valid: false; detail: string }
    | { exists: true; valid: true; value: T; cacheEntry?: unknown };

export type WorldInfoReadResult<T = WorldInfoDocument> =
    | { exists: false }
    | { exists: true; valid: false; canonical?: string; detail?: string }
    | { exists: true; valid: true; canonical?: string; value: T; cacheEntry?: unknown };

export interface WorldInfoDocument {
    entries: Record<string, Record<string, unknown>>;
    name?: string;
    extensions?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface WorldInfoListItem {
    key: { kind: 'world'; handle: string; name: string };
    name: string;
    extensions: Record<string, unknown>;
}

/**
 * Sync-gated facade for `WorldInfoRepo` (`context.storage.worldInfo`).
 */
export interface ServerPluginWorldInfoApi {
    get(ownerOrHandle: PluginOwnerOrHandle, name: string): Promise<WorldInfoDocument | null>;
    read(ownerOrHandle: PluginOwnerOrHandle, name: string): Promise<WorldInfoReadResult>;
    getVersion(ownerOrHandle: PluginOwnerOrHandle, name: string): Promise<string | null>;
    exists(ownerOrHandle: PluginOwnerOrHandle, name: string): Promise<boolean>;
    captureIdentity(ownerOrHandle: PluginOwnerOrHandle): Promise<(name: string) => Promise<string | null>>;
    list(ownerOrHandle: PluginOwnerOrHandle): Promise<WorldInfoListItem[]>;
    listNames(ownerOrHandle: PluginOwnerOrHandle): Promise<string[]>;
    resolveName(ownerOrHandle: PluginOwnerOrHandle, requested: string): Promise<string | null>;
    save(ownerOrHandle: PluginOwnerOrHandle, name: string, doc: WorldInfoDocument): Promise<string | void>;
    delete(
        ownerOrHandle: PluginOwnerOrHandle,
        name: string,
        options?: {
            expectedVersion?: string;
            beforeDelete?: (resolveName: (name: string) => Promise<string | null>) => unknown;
        },
    ): Promise<boolean>;
    patch(
        ownerOrHandle: PluginOwnerOrHandle,
        name: string,
        ops: JsonPatchOperation[],
    ): Promise<WorldInfoDocument>;
}

export interface GroupListItem {
    key: { kind: 'group'; handle: string; id: string };
}

/**
 * Sync-gated facade for `GroupRepo` (`context.storage.groups`).
 */
export interface ServerPluginGroupsApi {
    get(ownerOrHandle: PluginOwnerOrHandle, id: string): Promise<Record<string, unknown> | null>;
    list(ownerOrHandle: PluginOwnerOrHandle): Promise<GroupListItem[]>;
    listWithChatStats(ownerOrHandle: PluginOwnerOrHandle): Promise<Array<Record<string, unknown>>>;
    save(ownerOrHandle: PluginOwnerOrHandle, id: string, doc: Record<string, unknown>): Promise<void>;
    delete(ownerOrHandle: PluginOwnerOrHandle, id: string, options?: { deleteChats?: boolean }): Promise<{ deleted: boolean; chatsDeleted: number }>;
}

export interface PresetFolderMap {
    readonly kobold: 'koboldAI_Settings';
    readonly koboldhorde: 'koboldAI_Settings';
    readonly novel: 'novelAI_Settings';
    readonly textgenerationwebui: 'textGen_Settings';
    readonly openai: 'openAI_Settings';
    readonly instruct: 'instruct';
    readonly context: 'context';
    readonly sysprompt: 'sysprompt';
    readonly reasoning: 'reasoning';
}

export type PresetApiId = keyof PresetFolderMap;

export interface PresetListItem {
    key: { kind: 'preset'; handle: string; dirKey: string; name: string };
}

export interface PresetWithDoc {
    name: string;
    doc: Record<string, unknown>;
}

export interface PresetStateRecordRef {
    name: string;
    namespace: string;
}

/**
 * Sync-gated facade for `PresetRepo` (`context.storage.presets`).
 */
export interface ServerPluginPresetsApi {
    readonly PRESET_FOLDER_BY_API_ID: PresetFolderMap;
    get(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId, name: string): Promise<Record<string, unknown> | null>;
    read(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
    ): Promise<StorageReadResult<Record<string, unknown>>>;
    exists(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId, name: string): Promise<boolean>;
    getState(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
        namespace: string,
    ): Promise<Record<string, unknown> | null>;
    getStatesBatch(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
        namespaces: string[],
    ): Promise<Record<string, Record<string, unknown> | null>>;
    list(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId): Promise<PresetListItem[]>;
    listWithDocs(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId): Promise<PresetWithDoc[]>;
    listStateNamespaces(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId, name: string): Promise<string[]>;
    listStateRecords(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId): Promise<PresetStateRecordRef[]>;
    save(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
        doc: Record<string, unknown>,
    ): Promise<void>;
    delete(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId, name: string): Promise<boolean>;
    patch(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
        ops: JsonPatchOperation[],
    ): Promise<Record<string, unknown>>;
    setState(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
        namespace: string,
        doc: Record<string, unknown>,
    ): Promise<void>;
    patchState(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
        namespace: string,
        patchOps: JsonPatchOperation[],
    ): Promise<{ state: Record<string, unknown>; created: boolean; applied: number }>;
    deleteState(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        name: string,
        namespace: string,
    ): Promise<boolean>;
    deleteAllStates(ownerOrHandle: PluginOwnerOrHandle, apiId: PresetApiId, name: string): Promise<number>;
    renameStates(
        ownerOrHandle: PluginOwnerOrHandle,
        apiId: PresetApiId,
        oldName: string,
        newName: string,
    ): Promise<number>;
}

/**
 * Sync-gated facade for `SettingsRepo` (`context.storage.settings`).
 */
export interface ServerPluginSettingsApi {
    get(ownerOrHandle: PluginOwnerOrHandle): Promise<Record<string, unknown> | null>;
    read(ownerOrHandle: PluginOwnerOrHandle): Promise<StorageReadResult<Record<string, unknown>>>;
    getField(
        ownerOrHandle: PluginOwnerOrHandle,
        pointer: string,
    ): Promise<{ exists: false } | { exists: true; value: unknown; type: string; parentType?: string; cacheEntry?: unknown }>;
    getFieldType(
        ownerOrHandle: PluginOwnerOrHandle,
        pointer: string,
    ): Promise<{ exists: false } | { exists: true; type: string }>;
    save(ownerOrHandle: PluginOwnerOrHandle, doc: Record<string, unknown>): Promise<void>;
    patch(ownerOrHandle: PluginOwnerOrHandle, ops: JsonPatchOperation[]): Promise<Record<string, unknown>>;
}

export interface NamedDocBucketMap {
    readonly themes: 'themes';
    readonly movingUI: 'movingUI';
    readonly quickReplies: 'quickreplies';
    readonly globalStates: 'states';
}

export type NamedDocBucket = keyof NamedDocBucketMap;

export interface NamedDocListItem {
    key: { kind: 'named-doc'; handle: string; bucket: NamedDocBucket; name: string };
}

export interface NamedDocWithBody {
    name: string;
    doc: Record<string, unknown>;
}

/**
 * Sync-gated facade for `NamedDocRepo` (`context.storage.namedDocs`).
 */
export interface ServerPluginNamedDocsApi {
    readonly BUCKET_TO_DIR: NamedDocBucketMap;
    get(
        ownerOrHandle: PluginOwnerOrHandle,
        bucket: NamedDocBucket,
        name: string,
    ): Promise<Record<string, unknown> | null>;
    read(
        ownerOrHandle: PluginOwnerOrHandle,
        bucket: NamedDocBucket,
        name: string,
    ): Promise<StorageReadResult<Record<string, unknown>>>;
    list(ownerOrHandle: PluginOwnerOrHandle, bucket: NamedDocBucket): Promise<NamedDocListItem[]>;
    listWithDocs(ownerOrHandle: PluginOwnerOrHandle, bucket: NamedDocBucket): Promise<NamedDocWithBody[]>;
    save(
        ownerOrHandle: PluginOwnerOrHandle,
        bucket: NamedDocBucket,
        name: string,
        doc: Record<string, unknown>,
    ): Promise<void>;
    delete(
        ownerOrHandle: PluginOwnerOrHandle,
        bucket: NamedDocBucket,
        name: string,
        options?: { strict?: boolean },
    ): Promise<boolean>;
    patch(
        ownerOrHandle: PluginOwnerOrHandle,
        bucket: NamedDocBucket,
        name: string,
        operations: JsonPatchOperation[],
    ): Promise<{ applied: number; created: boolean; state: Record<string, unknown> }>;
}

/**
 * Plugin-scoped state API backed by `globalStates` under `plugin.${id}` and `plugin.${id}.${subKey}`.
 */
export interface ServerPluginPluginStateApi {
    get(ownerOrHandle: PluginOwnerOrHandle, subKey?: string | null): Promise<Record<string, unknown> | null>;
    save(
        ownerOrHandle: PluginOwnerOrHandle,
        doc: Record<string, unknown>,
        subKey?: string | null,
    ): Promise<void>;
    patch(
        ownerOrHandle: PluginOwnerOrHandle,
        operations: JsonPatchOperation[],
        subKey?: string | null,
    ): Promise<{ applied: number; created: boolean; state: Record<string, unknown> }>;
    delete(ownerOrHandle: PluginOwnerOrHandle, subKey?: string | null): Promise<boolean>;
    listKeys(ownerOrHandle: PluginOwnerOrHandle): Promise<string[]>;
}

/**
 * Lazy, sync-gated storage repositories and error classes (`context.storage`).
 */
export interface ServerPluginStorageApi {
    isInitialized(): boolean;
    isReadOnly(): boolean;
    getMode(): ServerPluginStorageMode | null;
    readonly worldInfo: ServerPluginWorldInfoApi;
    readonly groups: ServerPluginGroupsApi;
    readonly presets: ServerPluginPresetsApi;
    readonly settings: ServerPluginSettingsApi;
    readonly namedDocs: ServerPluginNamedDocsApi;
    readonly pluginState: ServerPluginPluginStateApi;
    listGlobalStateNamespaces(ownerOrHandle: PluginOwnerOrHandle): Promise<string[]>;
    readonly errors: ServerPluginStorageErrors;
}

export interface SecretStateEntry {
    id: string;
    value: string;
    label: string;
    active: boolean;
}

export interface ServerPluginSecretKeys {
    readonly _MIGRATED: '_migrated';
    readonly HORDE: 'api_key_horde';
    readonly MANCER: 'api_key_mancer';
    readonly VLLM: 'api_key_vllm';
    readonly APHRODITE: 'api_key_aphrodite';
    readonly TABBY: 'api_key_tabby';
    readonly OPENAI: 'api_key_openai';
    readonly NOVEL: 'api_key_novel';
    readonly CLAUDE: 'api_key_claude';
    readonly DEEPL: 'deepl';
    readonly LIBRE: 'libre';
    readonly LIBRE_URL: 'libre_url';
    readonly LINGVA_URL: 'lingva_url';
    readonly OPENROUTER: 'api_key_openrouter';
    readonly AI21: 'api_key_ai21';
    readonly ONERING_URL: 'oneringtranslator_url';
    readonly DEEPLX_URL: 'deeplx_url';
    readonly MAKERSUITE: 'api_key_makersuite';
    readonly VERTEXAI: 'api_key_vertexai';
    readonly SERPAPI: 'api_key_serpapi';
    readonly TOGETHERAI: 'api_key_togetherai';
    readonly MISTRALAI: 'api_key_mistralai';
    readonly CUSTOM: 'api_key_custom';
    readonly OPENAI_RESPONSES: 'api_key_openai_responses';
    readonly OOBA: 'api_key_ooba';
    readonly INFERMATICAI: 'api_key_infermaticai';
    readonly DREAMGEN: 'api_key_dreamgen';
    readonly NOMICAI: 'api_key_nomicai';
    readonly KOBOLDCPP: 'api_key_koboldcpp';
    readonly LLAMACPP: 'api_key_llamacpp';
    readonly COHERE: 'api_key_cohere';
    readonly JINA: 'api_key_jina';
    readonly PERPLEXITY: 'api_key_perplexity';
    readonly GROQ: 'api_key_groq';
    readonly AZURE_TTS: 'api_key_azure_tts';
    readonly FEATHERLESS: 'api_key_featherless';
    readonly HUGGINGFACE: 'api_key_huggingface';
    readonly STABILITY: 'api_key_stability';
    readonly CUSTOM_OPENAI_TTS: 'api_key_custom_openai_tts';
    readonly CUSTOM_OPENAI_SD: 'api_key_custom_openai_sd';
    readonly TAVILY: 'api_key_tavily';
    readonly CHUTES: 'api_key_chutes';
    readonly ELECTRONHUB: 'api_key_electronhub';
    readonly NANOGPT: 'api_key_nanogpt';
    readonly BFL: 'api_key_bfl';
    readonly COMFY_RUNPOD: 'api_key_comfy_runpod';
    readonly FALAI: 'api_key_falai';
    readonly GENERIC: 'api_key_generic';
    readonly DEEPSEEK: 'api_key_deepseek';
    readonly DEEPSEEK_SEARCH: 'api_key_deepseek_search';
    readonly SERPER: 'api_key_serper';
    readonly BRAVE_SEARCH: 'api_key_brave_search';
    readonly EXA: 'api_key_exa';
    readonly AIMLAPI: 'api_key_aimlapi';
    readonly XAI: 'api_key_xai';
    readonly FIREWORKS: 'api_key_fireworks';
    readonly VERTEXAI_SERVICE_ACCOUNT: 'vertexai_service_account_json';
    readonly MINIMAX: 'api_key_minimax';
    readonly MINIMAX_GROUP_ID: 'minimax_group_id';
    readonly MOONSHOT: 'api_key_moonshot';
    readonly AZURE_OPENAI: 'api_key_azure_openai';
    readonly ZAI: 'api_key_zai';
    readonly ZAI_SEARCH: 'api_key_zai_search';
    readonly SILICONFLOW: 'api_key_siliconflow';
    readonly ELEVENLABS: 'api_key_elevenlabs';
    readonly FISH_AUDIO: 'api_key_fish_audio';
    readonly POLLINATIONS: 'api_key_pollinations';
    readonly VOLCENGINE_APP_ID: 'volcengine_app_id';
    readonly VOLCENGINE_ACCESS_KEY: 'volcengine_access_key';
    readonly WORKERS_AI: 'api_key_workers_ai';
}

export type SecretResolutionErrorCode = 'invalid_secret_id' | 'secret_not_found' | 'secret_missing';

export declare class SecretResolutionError extends Error {
    status: number;
    code: SecretResolutionErrorCode;
    constructor(status?: number, code?: SecretResolutionErrorCode, message?: string);
}

/**
 * Sync-gated, async API for per-user secrets (`context.secrets`).
 */
export interface ServerPluginSecretsApi {
    readonly SECRET_KEYS: ServerPluginSecretKeys;
    readonly HOST_SECRET_PREFIX: 'api_key_host_';
    readonly SecretResolutionError: typeof SecretResolutionError;
    getHostSecretKey(host: string): string;
    parseRequestedSecretId(request?: Request | { body?: Record<string, unknown> }): string;
    resolveSecretValue(params: {
        directories: Partial<PluginUserDirectories> & { root: string };
        key: string;
        secretId?: string | null;
        fallbackKeys?: string[];
        required?: boolean;
        strictSecretId?: boolean;
    }): string;
    resolveRequestSecret(
        request: Request | { user: { directories: Partial<PluginUserDirectories> & { root: string } }; body?: Record<string, unknown> },
        key: string,
        options?: {
            required?: boolean;
            fallbackKeys?: string[];
            secretId?: string | null;
            strictSecretId?: boolean;
        },
    ): string;
    requireRequestSecret(
        key: string,
        options?: {
            fallbackKeys?: string[];
            missingStatus?: number;
        },
    ): RequestHandler;
    read(owner: PluginRootUserOwner, key: string, id?: string | null): Promise<string>;
    write(owner: PluginRootUserOwner, key: string, value: string, label?: string, options?: { activate?: boolean }): Promise<string>;
    delete(owner: PluginRootUserOwner, key: string, id?: string | null): Promise<void>;
    deleteMany(
        owner: PluginRootUserOwner,
        items: ReadonlyArray<{ key: string; id?: string | null }>,
    ): Promise<{ deleted: number; affectedKeys: string[] }>;
    rotate(owner: PluginRootUserOwner, key: string, id: string): Promise<void>;
    rename(owner: PluginRootUserOwner, key: string, id: string, label: string): Promise<void>;
    getState(owner: PluginRootUserOwner): Promise<Record<string, SecretStateEntry[] | null>>;
}

export type SkillOrchPresetMode = 'spec' | 'agenda' | 'loop' | 'director';

export type SkillScope =
    | { kind: 'global' }
    | { kind: 'workbench' }
    | { kind: 'preset'; name: string }
    | { kind: 'orch-preset'; mode: SkillOrchPresetMode; name: string }
    | { kind: 'character'; characterFile: string };

export interface SkillEntry {
    scope: SkillScope;
    name: string;
    description: string;
    license: string | null;
    metadata: {
        author: string | null;
        version: string | null;
        tags: string[];
    };
    installedHash: string;
    fileCount: number;
    totalBytes: number;
    hasScripts: boolean;
    hasBinary: boolean;
    installedAt: string;
}

export interface SkillInstallPayload {
    files: Array<{
        path: string;
        content: string;
        encoding?: 'utf8' | 'utf-8' | 'base64' | string;
    }>;
}

export interface SkillPreviewInstallResult {
    name: string;
    conflict: 'new' | 'same' | 'different';
    incomingHash: string;
    existingHash: string | null;
}

export interface SkillInstallResult {
    action: 'installed' | 'replaced' | 'already_installed' | 'skipped';
    name: string;
}

export interface SkillReadFileResult {
    content: string;
    totalLines: number;
    sha256: string;
}

export interface SkillFileContent {
    path: string;
    buffer: Buffer;
    isBinary: boolean;
}

export interface SkillFileStats {
    relPath: string;
    sizeBytes: number;
    isBinary: boolean;
}

export interface SkillSearchResult {
    hits: Array<{
        path: string;
        lineStart: number;
        lineEnd: number;
        snippet: string;
    }>;
}

export type SkillInspectResult =
    | { status: 'missing'; entry: null }
    | { status: 'corrupt'; entry: null; reason: string }
    | { status: 'valid'; entry: SkillEntry };

export interface ServerPluginSkillRefusalCodes {
    readonly SHA256_MISMATCH: 'sha256_mismatch';
    readonly INSTALLED_HASH_MISMATCH: 'installed_hash_mismatch';
    readonly FILE_EXISTS: 'file_exists';
    readonly SKILL_EXISTS: 'skill_exists';
}

/**
 * Sync-gated skill repository for a single user (`context.skills.forOwner(owner)`).
 * Write methods invalidate the user's skill memory index upon completion.
 */
export interface ServerPluginSkillRepository {
    list(options: { scope: SkillScope | 'all' }): Promise<SkillEntry[]>;
    inspect(name: string, scope: SkillScope): Promise<SkillInspectResult>;
    get(name: string, scope: SkillScope): Promise<SkillEntry | null>;
    previewInstall(options: { scope: SkillScope; payload: SkillInstallPayload }): Promise<SkillPreviewInstallResult>;
    readFile(options: {
        scope: SkillScope;
        name: string;
        path?: string;
        offset?: number;
        limit?: number;
    }): Promise<SkillReadFileResult>;
    listFiles(options: { scope: SkillScope; name: string }): Promise<SkillFileContent[]>;
    listFileStats(options: { scope: SkillScope; name: string }): Promise<SkillFileStats[]>;
    search(options: {
        scope: SkillScope;
        name: string;
        query: string;
        path?: string;
        limit?: number;
        contextLines?: number;
    }): Promise<SkillSearchResult>;
    install(options: {
        scope: SkillScope;
        payload: SkillInstallPayload;
        conflictStrategy?: 'skip' | 'replace';
    }): Promise<SkillInstallResult>;
    delete(
        name: string,
        scope: SkillScope,
        options?: { expectedInstalledHash?: string },
    ): Promise<void>;
    rename(options: { scope: SkillScope; fromName: string; toName: string }): Promise<void>;
    moveScope(options: { name: string; fromScope: SkillScope; toScope: SkillScope }): Promise<void>;
    writeFile(options: {
        scope: SkillScope;
        name: string;
        path: string;
        content: string | Buffer;
        expectedSha256?: string;
        expectAbsent?: boolean;
    }): Promise<{ sha256: string }>;
    editFile(options: {
        scope: SkillScope;
        name: string;
        path: string;
        oldString: string;
        newString: string;
        replaceAll?: boolean;
    }): Promise<{ sha256: string; changesApplied: number }>;
    deleteFile(options: { scope: SkillScope; name: string; path: string }): Promise<{ ok: true }>;
    renameFile(options: {
        scope: SkillScope;
        name: string;
        fromPath: string;
        toPath: string;
    }): Promise<{ ok: true; path: string; sha256: string }>;
    deleteScope(scope: SkillScope): Promise<void>;
    renameScope(
        scope: { kind: 'preset'; name: string } | { kind: 'character'; characterFile: string },
        newName: string,
    ): Promise<void>;
    renameScope(
        scope: { kind: 'orch-preset'; mode: SkillOrchPresetMode; name: string },
        newName: { mode: SkillOrchPresetMode; name: string },
    ): Promise<void>;
    renameScope(
        scope: SkillScope,
        newName: string | { mode: SkillOrchPresetMode; name: string },
    ): Promise<void>;
    copyScope(fromScope: SkillScope, toScope: SkillScope): Promise<void>;
}

/**
 * Per-owner skill repository factory (`context.skills`).
 */
export interface ServerPluginSkillsApi {
    readonly SKILL_REFUSAL_CODES: ServerPluginSkillRefusalCodes;
    forOwner(owner: PluginRootUserOwner): ServerPluginSkillRepository;
}

/**
 * Sync write gate API (`context.sync`).
 */
export interface ServerPluginSyncApi {
    runGatedWrite<T>(
        owner: PluginRootUserOwner,
        fn: () => Promise<T>,
        options?: { dirty?: boolean },
    ): Promise<T>;
}

export declare class TrashError extends Error {
    code: string;
    status: number;
    details: unknown;
    constructor(
        message?: string,
        options?: { name?: string; code?: string; status?: number; details?: unknown },
    );
}

export declare class TrashValidationError extends TrashError {
    constructor(message?: string, options?: { code?: string; details?: unknown });
}

export declare class TrashNotFoundError extends TrashError {
    constructor(message?: string, options?: { code?: string; details?: unknown });
}

export declare class TrashConflictError extends TrashError {
    conflicts: Array<Record<string, unknown>>;
    constructor(
        messageOrOptions?: string | { message?: string; conflicts?: Array<Record<string, unknown>>; code?: string; details?: unknown },
        options?: { conflicts?: Array<Record<string, unknown>>; code?: string; details?: unknown },
    );
}

/**
 * Error constructors exposed at `context.trash.errors`.
 */
export interface ServerPluginTrashErrors {
    readonly TrashError: typeof TrashError;
    readonly TrashNotFoundError: typeof TrashNotFoundError;
    readonly TrashValidationError: typeof TrashValidationError;
    readonly TrashConflictError: typeof TrashConflictError;
}

export type TrashKind =
    | 'character'
    | 'chat'
    | 'group_chat'
    | 'group'
    | 'world_info'
    | 'preset'
    | 'theme'
    | 'quick_reply'
    | 'named_doc';

export interface TrashFsMoveSpec {
    from: string;
    trashRelPath?: string;
    kind?: string;
    conflictCheck?: boolean;
    skillScope?: boolean;
}

export type TrashRepoRecordSpec =
    | {
        kind: 'chat' | 'group_chat';
        isGroup?: boolean;
        charDir?: string;
        name?: string;
        groupId?: string;
        record?: Record<string, unknown>;
        doc?: Record<string, unknown>;
        states?: Record<string, Record<string, unknown>>;
        sidecars?: Record<string, Record<string, unknown>>;
    }
    | {
        kind: 'group';
        id?: string;
        doc?: Record<string, unknown>;
        record?: Record<string, unknown>;
    }
    | {
        kind: 'world_info';
        name: string;
        doc?: Record<string, unknown>;
        record?: Record<string, unknown>;
    }
    | {
        kind: 'preset';
        apiId: PresetApiId;
        name: string;
        doc?: Record<string, unknown>;
        record?: Record<string, unknown>;
        states?: Record<string, Record<string, unknown>>;
        sidecars?: Record<string, Record<string, unknown>>;
    }
    | {
        kind: 'preset_state';
        apiId: PresetApiId;
        name: string;
        states: Record<string, Record<string, unknown>>;
    }
    | {
        kind: 'theme' | 'quick_reply' | 'named_doc' | 'named-doc';
        bucket?: NamedDocBucket;
        name: string;
        doc?: Record<string, unknown>;
        record?: Record<string, unknown>;
    };

export interface TrashGroupMemberRollbackSpec {
    groupId?: string;
    id?: string;
    members?: string[];
    disabled_members?: string[];
    disabledMembers?: string[];
    chats?: string[];
    chat_id?: string;
    chatId?: string;
    replacedChatId?: string;
    replaced_chat_id?: string;
}

export interface TrashCharacterPointerRollbackSpec {
    avatarUrl?: string;
    avatar?: string;
    previousChat: string;
    replacedChat?: string;
}

export type TrashSettingsRollbackRuleSpec =
    | {
        type: 'map_entry';
        path: string;
        key: string;
        value: unknown;
        overwrite?: boolean;
    }
    | {
        type: 'array_item';
        path: string;
        value: unknown;
        index?: number;
        matchBy?: string | string[];
        mergeArrayField?: string;
        mergeValue?: unknown[];
        createIfMissing?: boolean;
    }
    | {
        type: 'conditional_scalar' | 'scalar';
        path: string;
        value: unknown;
        whenAbsentOrEmpty?: boolean;
        whenEquals?: unknown;
        onlyIfParentExists?: boolean;
        condition?: {
            path: string;
            whenEquals?: unknown;
            whenAbsentOrEmpty?: boolean;
        };
    }
    | {
        type?: 'patch';
        op: 'add' | 'replace' | 'remove' | 'test';
        path: string;
        value?: unknown;
    };

export interface TrashStageSpec {
    kind: TrashKind;
    tokenId?: string;
    ttlMs?: number;
    summary?: unknown;
    fsMoves?: TrashFsMoveSpec[];
    repoRecords?: TrashRepoRecordSpec[];
    groupMemberRollback?: TrashGroupMemberRollbackSpec | TrashGroupMemberRollbackSpec[];
    characterPointerRollback?: TrashCharacterPointerRollbackSpec | TrashCharacterPointerRollbackSpec[];
    settingsRollback?: TrashSettingsRollbackRuleSpec[] | { rules: TrashSettingsRollbackRuleSpec[] };
}

export interface TrashStageResult {
    tokenId: string;
    expiresAt: number;
    manifest: Record<string, unknown>;
}

export interface TrashRestoreResult {
    ok: true;
    kind: TrashKind | string;
    restored: {
        fsMoves: Array<{ from: string; kind: string }>;
        repoRecords: Array<Record<string, unknown>>;
    };
    updatedGroups: Array<Record<string, unknown>>;
    updatedCharacters: Array<{ avatar: string; chat: string }>;
    settingsDelta: { operations: JsonPatchOperation[] };
}

export interface TrashCommitResult {
    ok: true;
    alreadyPurged: boolean;
}

/**
 * Short-term recoverable trash and undo service (`context.trash`).
 */
export interface ServerPluginTrashApi {
    stageTrashEntry(
        owner: PluginUserOwner,
        spec: TrashStageSpec,
        options?: { syncGate?: boolean },
    ): Promise<TrashStageResult>;
    restoreTrashEntry(
        owner: PluginUserOwner,
        tokenId: string,
        options?: { syncGate?: boolean },
    ): Promise<TrashRestoreResult>;
    commitTrashEntry(owner: PluginUserOwner, tokenId: string): Promise<TrashCommitResult>;
    purgeUserTrash(
        ownerOrRoot: string | PluginUserOwner | { root?: string; directories?: { root?: string } },
        handle?: string,
    ): Promise<void>;
    readonly errors: ServerPluginTrashErrors;
}

export declare class WorldInfoDomainError extends Error {
    code: string | undefined;
    status: number | undefined;
    details: unknown;
    constructor(
        name: string,
        message: string | undefined,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class WorldInfoValidationError extends WorldInfoDomainError {
    constructor(
        message: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class WorldInfoNotFoundError extends WorldInfoDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

export declare class WorldInfoConflictError extends WorldInfoDomainError {
    constructor(
        message?: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class WorldInfoBoundError extends WorldInfoConflictError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

/**
 * Error constructors exposed at `context.worldInfo.errors`.
 */
export interface ServerPluginWorldInfoErrors {
    readonly WorldInfoDomainError: typeof WorldInfoDomainError;
    readonly WorldInfoValidationError: typeof WorldInfoValidationError;
    readonly WorldInfoNotFoundError: typeof WorldInfoNotFoundError;
    readonly WorldInfoConflictError: typeof WorldInfoConflictError;
    readonly WorldInfoBoundError: typeof WorldInfoBoundError;
}

export interface WorldInfoDirectoryItem {
    file_id: string;
    name: string;
    extensions: Record<string, unknown>;
}

export interface WorldInfoServiceEnvelope {
    exists: boolean;
    valid: boolean;
    canonical: string | null;
    value: WorldInfoDocument | null;
    cacheEntry: unknown;
    detail?: string;
}

export interface WorldInfoActiveChatRef {
    isGroup?: boolean;
    is_group?: boolean;
    chatFile?: string;
    chat_file?: string;
    fileName?: string;
    file_name?: string;
    groupId?: string;
    group_id?: string;
    charDir?: string;
    char_dir?: string;
    avatarUrl?: string;
    avatar_url?: string;
}

/**
 * Domain service API for World Info books (`context.worldInfo`).
 */
export interface ServerPluginWorldInfoServiceApi {
    normalizeWorldInfoFile(file: unknown): { file: unknown; changed: boolean };
    sanitizeImportedWorldInfoFilename(originalName: string): string;
    findMatchingWorldInfoFilename(filenames: string[], worldInfoName: string): string;
    listWorldInfo(
        owner: PluginUserOwner,
        options: { includeMetadata: true },
    ): Promise<WorldInfoDirectoryItem[]>;
    listWorldInfo(
        owner: PluginUserOwner,
        options?: { includeMetadata?: false },
    ): Promise<string[]>;
    listWorldInfo(
        owner: PluginUserOwner,
        options?: { includeMetadata?: boolean },
    ): Promise<string[] | WorldInfoDirectoryItem[]>;
    listWorldInfoWithMetadata(owner: PluginUserOwner): Promise<{
        names: string[];
        items: WorldInfoDirectoryItem[];
    }>;
    getWorldInfoListWithMetadata(owner: PluginUserOwner): Promise<{
        names: string[];
        items: WorldInfoDirectoryItem[];
    }>;
    getWorldInfo(
        owner: PluginUserOwner,
        name: string,
        options: { allowDummy?: boolean; syncGate?: boolean; includeEnvelope: true },
    ): Promise<WorldInfoServiceEnvelope>;
    getWorldInfo(
        owner: PluginUserOwner,
        name: string,
        options?: { allowDummy?: boolean; syncGate?: boolean; includeEnvelope?: false },
    ): Promise<WorldInfoDocument | null>;
    getWorldInfo(
        owner: PluginUserOwner,
        name: string,
        options?: { allowDummy?: boolean; syncGate?: boolean; includeEnvelope?: boolean },
    ): Promise<WorldInfoDocument | WorldInfoServiceEnvelope | null>;
    getWorldInfoBatch(
        owner: PluginUserOwner,
        names: string[],
        options?: { allowDummy?: boolean; syncGate?: boolean },
    ): Promise<Record<string, WorldInfoDocument | null>>;
    saveWorldInfo(
        owner: PluginUserOwner,
        name: string,
        data: WorldInfoDocument,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; name: string; version: string }>;
    patchWorldInfo(
        owner: PluginUserOwner,
        name: string,
        operations: JsonPatchOperation[] | JsonPatchOperation,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; applied: number; name: string; doc: WorldInfoDocument }>;
    importWorldInfo(
        owner: PluginUserOwner,
        params: {
            originalName: string;
            rawContent?: string;
            convertedData?: string;
            syncGate?: boolean;
        },
    ): Promise<{ name: string; version: string }>;
    renameWorldInfo(
        owner: PluginUserOwner,
        params: {
            oldName: string;
            newName: string;
            updateBoundCharacters?: boolean;
            activeChat?: WorldInfoActiveChatRef | null;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        oldName: string;
        newName: string;
        updatedAvatars: string[];
        updatedActiveChat: boolean;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    deleteWorldInfo(
        owner: PluginUserOwner,
        name: string,
        options?: { expectedVersion?: string; onlyIfUnbound?: boolean; syncGate?: boolean },
    ): Promise<{
        ok: true;
        deleted: true;
        name: string;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    deleteWorldInfoBatch(
        owner: PluginUserOwner,
        params: {
            names: string[];
            onlyIfUnbound?: boolean;
            undoable?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        undoToken: string | null;
        expiresAt: number | null;
        deleted: string[];
        failed: Array<{ name: string; code: string; error: string }>;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    readonly errors: ServerPluginWorldInfoErrors;
}

export declare class PresetDomainError extends Error {
    code: string | undefined;
    status: number | undefined;
    details: unknown;
    constructor(
        name: string,
        message: string | undefined,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class PresetValidationError extends PresetDomainError {
    constructor(
        message: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class PresetNotFoundError extends PresetDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

export declare class PresetConflictError extends PresetDomainError {
    constructor(
        message?: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

/**
 * Error constructors exposed at `context.presets.errors`.
 */
export interface ServerPluginPresetsErrors {
    readonly PresetDomainError: typeof PresetDomainError;
    readonly PresetValidationError: typeof PresetValidationError;
    readonly PresetNotFoundError: typeof PresetNotFoundError;
    readonly PresetConflictError: typeof PresetConflictError;
}

export interface PresetServiceEnvelope<T = unknown> {
    exists: boolean;
    valid: boolean;
    resource: string;
    value: T | null;
    cacheEntry: unknown;
    detail?: string;
}

export interface PresetEnvelopePayload {
    core: Record<string, unknown>;
    extensionKeys: Array<{ key: string; etag: string }>;
    hasExtensions: boolean;
}

/**
 * Domain service API for presets, default templates, and preset states (`context.presets`).
 */
export interface ServerPluginPresetsServiceApi {
    listPresets(owner: PluginUserOwner, apiId: PresetApiId): Promise<{ names: string[] }>;
    getPreset(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options: { includeEnvelope: true },
    ): Promise<PresetServiceEnvelope<Record<string, unknown>>>;
    getPreset(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options?: { includeEnvelope?: false },
    ): Promise<Record<string, unknown>>;
    getPreset(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options?: { includeEnvelope?: boolean },
    ): Promise<Record<string, unknown> | PresetServiceEnvelope<Record<string, unknown>>>;
    getPresetEnvelope(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options: { includeEnvelope: true },
    ): Promise<PresetServiceEnvelope<PresetEnvelopePayload>>;
    getPresetEnvelope(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options?: { includeEnvelope?: false },
    ): Promise<PresetEnvelopePayload>;
    getPresetEnvelope(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options?: { includeEnvelope?: boolean },
    ): Promise<PresetEnvelopePayload | PresetServiceEnvelope<PresetEnvelopePayload>>;
    getPresetExtension(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        key: string,
        options: { includeEnvelope: true },
    ): Promise<PresetServiceEnvelope<unknown>>;
    getPresetExtension(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        key: string,
        options?: { includeEnvelope?: false },
    ): Promise<unknown>;
    getPresetExtension(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        key: string,
        options?: { includeEnvelope?: boolean },
    ): Promise<unknown>;
    savePreset(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        preset: Record<string, unknown>,
        options?: { syncGate?: boolean },
    ): Promise<{ name: string }>;
    patchPreset(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        operations: JsonPatchOperation[] | JsonPatchOperation,
        options?: { syncGate?: boolean },
    ): Promise<{ result: 'ok'; applied: number; name: string }>;
    renamePreset(
        owner: PluginUserOwner,
        params: {
            apiId: PresetApiId;
            oldName: string;
            newName: string;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        apiId: PresetApiId;
        oldName: string;
        newName: string;
        renamedStates: number;
        movedSkills: boolean;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    deletePreset(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; apiId: PresetApiId; name: string; deletedSkills: boolean }>;
    deletePresetsBatch(
        owner: PluginUserOwner,
        params: {
            apiId: PresetApiId;
            names: string[];
            undoable?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        apiId: PresetApiId;
        undoToken: string | null;
        expiresAt: number | null;
        deleted: string[];
        failed: Array<{ name: string; code: string; error: string }>;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    getDefaultPreset(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
    ): Promise<{ isDefault: boolean; preset: Record<string, unknown> }>;
    restoreDefaultPreset(
        owner: PluginUserOwner,
        params: { apiId: PresetApiId; name: string; syncGate?: boolean },
    ): Promise<{ ok: true; apiId: PresetApiId; name: string; preset: Record<string, unknown> }>;
    getPresetState(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        namespace: string,
    ): Promise<Record<string, unknown> | null>;
    getPresetStatesBatch(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        namespaces: string[],
    ): Promise<Record<string, Record<string, unknown> | null>>;
    setPresetState(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        namespace: string,
        doc: Record<string, unknown>,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true }>;
    patchPresetState(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        namespace: string,
        operations: JsonPatchOperation[] | JsonPatchOperation,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; applied: number; created: boolean }>;
    deletePresetState(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        namespace: string,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; deleted: boolean }>;
    deleteAllPresetStates(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; deleted: number }>;
    renamePresetStates(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        oldName: string,
        newName: string,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; renamed: number }>;
    listPresetStateNamespaces(
        owner: PluginUserOwner,
        apiId: PresetApiId,
        name: string,
    ): Promise<string[]>;
    readonly errors: ServerPluginPresetsErrors;
}

export declare class ThemeDomainError extends Error {
    code: string | undefined;
    status: number | undefined;
    details: unknown;
    constructor(
        name: string,
        message: string | undefined,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class ThemeValidationError extends ThemeDomainError {
    constructor(
        message: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class ThemeNotFoundError extends ThemeDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

export declare class ThemeReadOnlyError extends ThemeDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

export declare class ThemeConflictError extends ThemeDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

/**
 * Error constructors exposed at `context.themes.errors`.
 */
export interface ServerPluginThemesErrors {
    readonly ThemeDomainError: typeof ThemeDomainError;
    readonly ThemeValidationError: typeof ThemeValidationError;
    readonly ThemeNotFoundError: typeof ThemeNotFoundError;
    readonly ThemeReadOnlyError: typeof ThemeReadOnlyError;
    readonly ThemeConflictError: typeof ThemeConflictError;
}

export declare class FontDomainError extends Error {
    code: string | undefined;
    status: number | undefined;
    details: unknown;
    constructor(name: string, message?: string, options?: { code?: string; status?: number; details?: unknown });
}

export declare class FontValidationError extends FontDomainError {
    constructor(message: string, options?: { code?: string; status?: number; details?: unknown });
}

export declare class FontNotFoundError extends FontDomainError {
    constructor(message?: string, options?: { code?: string; details?: unknown });
}

export declare class FontImportError extends FontDomainError {
    constructor(message: string, options?: { code?: string; status?: number; details?: unknown });
}

/**
 * Error constructors exposed at `context.fonts.errors`.
 */
export interface ServerPluginFontsErrors {
    readonly FontDomainError: typeof FontDomainError;
    readonly FontValidationError: typeof FontValidationError;
    readonly FontNotFoundError: typeof FontNotFoundError;
    readonly FontImportError: typeof FontImportError;
}

export interface FontFaceSourceItem {
    url: string;
    format?: string;
}

export interface SanitizedFontFaceDescriptor {
    src: FontFaceSourceItem[];
    display?: string;
    weight?: string;
    style?: string;
    stretch?: string;
    unicodeRange?: string;
}

export interface CustomFontEntry {
    valid: boolean;
    id: string;
    name: string;
    source: 'local' | 'remote-css' | 'remote-file' | 'unknown';
    family?: string;
    file?: string;
    format?: string;
    cssFormat?: string | null;
    url?: string;
    sizeBytes?: number;
    sourceUrl?: string;
    originalFamily?: string;
    faces?: SanitizedFontFaceDescriptor[];
    createdAt?: number;
    error?: string;
}

/**
 * Domain service API for synced custom local and online fonts (`context.fonts`).
 */
export interface ServerPluginFontsServiceApi {
    listFonts(owner: PluginUserOwner): Promise<CustomFontEntry[]>;
    uploadFont(
        owner: PluginUserOwner,
        payload: { filePath?: string; buffer?: Uint8Array; originalName?: string; name?: string },
        options?: { syncGate?: boolean },
    ): Promise<CustomFontEntry>;
    importRemoteFont(
        owner: PluginUserOwner,
        payload: { url: string; name?: string; signal?: AbortSignal },
        options?: { syncGate?: boolean; fetchImpl?: (...args: unknown[]) => Promise<unknown> },
    ): Promise<{ fonts: CustomFontEntry[] }>;
    renameFont(
        owner: PluginUserOwner,
        id: string,
        name: string,
        options?: { syncGate?: boolean },
    ): Promise<CustomFontEntry>;
    deleteFont(
        owner: PluginUserOwner,
        id: string,
        options?: { syncGate?: boolean },
    ): Promise<{ deleted: true; id: string }>;
    readonly errors: ServerPluginFontsErrors;
}

export interface ThemeDirectoryListing {
    names: string[];
    builtin: string[];
    user: string[];
}

export interface ThemeServiceEnvelope {
    exists: boolean;
    valid: boolean;
    source: 'builtin' | 'user' | null;
    resource: string;
    value: Record<string, unknown> | null;
    cacheEntry: unknown;
    detail?: string;
}

/**
 * Domain service API for built-in and user themes (`context.themes`).
 */
export interface ServerPluginThemesServiceApi {
    getThemeDirectory(owner: PluginUserOwner): Promise<ThemeDirectoryListing>;
    listThemes(owner: PluginUserOwner): Promise<ThemeDirectoryListing>;
    getTheme(
        owner: PluginUserOwner,
        name: string,
        options: { source?: '' | 'builtin' | 'user'; includeEnvelope: true },
    ): Promise<ThemeServiceEnvelope>;
    getTheme(
        owner: PluginUserOwner,
        name: string,
        options?: { source?: '' | 'builtin' | 'user'; includeEnvelope?: false },
    ): Promise<Record<string, unknown>>;
    getTheme(
        owner: PluginUserOwner,
        name: string,
        options?: { source?: '' | 'builtin' | 'user'; includeEnvelope?: boolean },
    ): Promise<Record<string, unknown> | ThemeServiceEnvelope>;
    loadThemesForSettings(
        owner: PluginUserOwner,
        options?: {
            includeContents?: boolean;
            selectedThemeName?: string;
            selectedThemeSource?: 'builtin' | 'user';
        },
    ): Promise<{
        themes: Array<Record<string, unknown>>;
        theme_directory: ThemeDirectoryListing;
    }>;
    saveTheme(
        owner: PluginUserOwner,
        doc: Record<string, unknown> & { name: string },
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; name: string; theme: Record<string, unknown> }>;
    patchTheme(
        owner: PluginUserOwner,
        name: string,
        patch: Record<string, unknown>,
        options?: { source?: 'builtin' | 'user'; syncGate?: boolean },
    ): Promise<{ ok: true; theme: Record<string, unknown> }>;
    renameTheme(
        owner: PluginUserOwner,
        params: {
            oldName: string;
            newName: string;
            source?: 'builtin' | 'user';
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        oldName: string;
        newName: string;
        name: string;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    deleteTheme(
        owner: PluginUserOwner,
        name: string,
        options?: { source?: 'builtin' | 'user'; syncGate?: boolean },
    ): Promise<{ ok: true; name: string }>;
    deleteThemesBatch(
        owner: PluginUserOwner,
        params: {
            names: string[];
            source?: 'builtin' | 'user';
            undoable?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        undoToken: string | null;
        expiresAt: number | null;
        deleted: string[];
        failed: Array<{ name: string; code: string; error: string }>;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    readonly errors: ServerPluginThemesErrors;
}

export declare class SettingsDomainError extends Error {
    code: string | undefined;
    status: number | undefined;
    details: unknown;
    constructor(
        name: string,
        message: string | undefined,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class SettingsValidationError extends SettingsDomainError {
    constructor(
        message: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class SettingsNotFoundError extends SettingsDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

/**
 * Error constructors exposed at `context.settings.errors`.
 */
export interface ServerPluginSettingsErrors {
    readonly SettingsDomainError: typeof SettingsDomainError;
    readonly SettingsValidationError: typeof SettingsValidationError;
    readonly SettingsNotFoundError: typeof SettingsNotFoundError;
}

export interface SettingsSnapshotSummary {
    date: number;
    name: string;
    size: number;
}

export interface SettingsResponsePayload {
    settings: string;
    koboldai_settings: Array<string | null>;
    koboldai_setting_names: string[];
    world_names: string[];
    novelai_settings: Array<string | null>;
    novelai_setting_names: string[];
    openai_settings: Array<string | null>;
    openai_setting_names: string[];
    textgenerationwebui_presets: Array<string | null>;
    textgenerationwebui_preset_names: string[];
    themes: Array<Record<string, unknown>>;
    theme_directory: ThemeDirectoryListing;
    movingUIPresets: Array<Record<string, unknown>>;
    quickReplyPresets: Array<Record<string, unknown>>;
    instruct: Array<Record<string, unknown>>;
    context: Array<Record<string, unknown>>;
    sysprompt: Array<Record<string, unknown>>;
    reasoning: Array<Record<string, unknown>>;
    enable_extensions: boolean;
    enable_extensions_auto_update: boolean;
    enable_accounts: boolean;
    request_compression: {
        enabled: boolean;
        minPayloadSize: number;
        maxPayloadSize: number;
        timeout: number;
    };
}

/**
 * Curated domain service API for user settings and snapshots (`context.settings`).
 */
export interface ServerPluginSettingsServiceApi {
    getSettings(owner: PluginUserOwner): Promise<Record<string, unknown> | null>;
    loadOrInitializeSettings(
        owner: PluginUserOwner,
        options?: { syncGate?: boolean },
    ): Promise<Record<string, unknown>>;
    saveSettings(
        owner: PluginUserOwner,
        doc: Record<string, unknown>,
        options?: { syncGate?: boolean },
    ): Promise<{ result: 'ok' }>;
    patchSettings(
        owner: PluginUserOwner,
        operations: JsonPatchOperation[] | JsonPatchOperation,
        options?: { syncGate?: boolean },
    ): Promise<{ result: 'ok'; applied: number }>;
    resetSettings(
        owner: PluginUserOwner,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true }>;
    buildSettingsResponse(
        owner: PluginUserOwner,
        options?: {
            includePresetContents?: boolean;
            includeQuickReplyPresets?: boolean;
            includeThemeContents?: boolean;
            syncGate?: boolean;
        },
    ): Promise<SettingsResponsePayload>;
    listSettingsSnapshots(owner: PluginUserOwner): Promise<SettingsSnapshotSummary[]>;
    makeSettingsSnapshot(
        owner: PluginUserOwner,
        options?: { syncGate?: boolean },
    ): Promise<void>;
    loadSettingsSnapshot(owner: PluginUserOwner, name: string): Promise<string>;
    restoreSettingsSnapshot(
        owner: PluginUserOwner,
        name: string,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true }>;
    readonly errors: ServerPluginSettingsErrors;
}

export declare class GroupDomainError extends Error {
    code: string | undefined;
    status: number | undefined;
    details: unknown;
    constructor(
        name: string,
        message: string | undefined,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class GroupValidationError extends GroupDomainError {
    constructor(
        message: string,
        options?: { code?: string; status?: number; details?: unknown },
    );
}

export declare class GroupNotFoundError extends GroupDomainError {
    constructor(
        message?: string,
        options?: { code?: string; details?: unknown },
    );
}

/**
 * Error constructors exposed at `context.groups.errors`.
 */
export interface ServerPluginGroupsErrors {
    readonly GroupDomainError: typeof GroupDomainError;
    readonly GroupValidationError: typeof GroupValidationError;
    readonly GroupNotFoundError: typeof GroupNotFoundError;
}

/**
 * Domain service API for groups and group chat registration (`context.groups`).
 */
export interface ServerPluginGroupsServiceApi {
    listGroups(owner: PluginUserOwner): Promise<Array<Record<string, unknown>>>;
    getGroupsSnapshot(owner: PluginUserOwner): Promise<Array<Record<string, unknown>>>;
    getGroup(owner: PluginUserOwner, id: string): Promise<Record<string, unknown> | null>;
    createGroup(
        owner: PluginUserOwner,
        data: Record<string, unknown>,
        options?: { syncGate?: boolean },
    ): Promise<Record<string, unknown>>;
    editGroup(
        owner: PluginUserOwner,
        data: Record<string, unknown> & { id: string },
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true }>;
    deleteGroup(
        owner: PluginUserOwner,
        id: string,
        options?: { syncGate?: boolean },
    ): Promise<{ ok: true; deleted: boolean; chatsDeleted: number }>;
    saveGroupChatAndRegister(
        owner: PluginUserOwner,
        params: {
            id: string;
            chatData: Array<Record<string, unknown>>;
            registerGroupId: string;
            force?: boolean;
            isNewChat?: boolean;
            checkIntegrity?: boolean;
            allowHeaderless?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{ ok: true; integrity: string; group: Record<string, unknown> }>;
    convertSoloChatToGroup(
        owner: PluginUserOwner,
        options: {
            avatarUrl: string;
            chatFile: string;
            groupName?: string;
            members?: string[];
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        group: Record<string, unknown>;
        chatId: string;
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    deleteGroupAtomic(
        owner: PluginUserOwner,
        options: {
            groupId: string;
            undoable?: boolean;
            syncGate?: boolean;
        },
    ): Promise<{
        ok: true;
        undoToken: string | null;
        expiresAt: number | null;
        deletedGroupId: string;
        deletedChats: string[];
        settingsDelta: { operations: JsonPatchOperation[] };
    }>;
    importGroupChat(
        owner: PluginUserOwner,
        options: { rawData: string; groupId?: string | null; syncGate?: boolean },
    ): Promise<{ chatName: string; group?: Record<string, unknown> }>;
    listGroupChats(
        owner: PluginUserOwner,
        options: { groupId: string },
    ): Promise<ChatSummaryInfo[]>;
    readonly errors: ServerPluginGroupsErrors;
}

/**
 * Server-authoritative AI VFS, Turn Ledger, and Page Bridge API (`context.ai`).
 */
export interface ServerPluginAiApi {
    beginTurn(
        owner: PluginUserOwner,
        params?: {
            sessionId?: string;
            turnId?: string;
            tabId?: string | null;
            source?: string;
            attachments?: Array<{
                path: string;
                name?: string;
                mime?: string;
                size?: number;
                kind?: 'image' | 'file';
            }>;
        },
    ): Promise<{
        sessionId: string;
        source: string;
        turnId: string;
        tabId: string | null;
        startedAt: string;
        attachments: Array<{
            path: string;
            vfsPath: string;
            name: string;
            mime: string;
            size: number;
            kind: 'image' | 'file';
        }>;
        capabilities: {
            bashPython: boolean;
        };
    }>;
    listTurns(owner: PluginUserOwner): Promise<{
        turns: Array<{
            turnId: string;
            sessionId: string;
            source: string;
            status: 'in_progress' | 'finalized' | 'partially_reverted' | 'reverted' | string;
            startedAt: string | null;
            updatedAt: string | null;
            finalizedAt: string | null;
            revertedAt: string | null;
            revertedResourceIds: string[];
            changes: Array<{
                resourceId: string;
                path: string;
                label: string;
                action: 'add' | 'modify' | 'delete';
            }>;
        }>;
    }>;
    getTurnSummary(
        owner: PluginUserOwner,
        params: { turnId: string },
    ): Promise<{
        turnId: string;
        sessionId: string;
        source: string;
        status: 'in_progress' | 'finalized' | 'partially_reverted' | 'reverted' | string;
        startedAt: string | null;
        updatedAt: string | null;
        finalizedAt: string | null;
        revertedAt: string | null;
        revertedResourceIds: string[];
        changes: Array<{
            resourceId: string;
            path: string;
            label: string;
            action: 'add' | 'modify' | 'delete';
            unifiedDiff: string;
        }>;
    } | null>;
    finalizeTurn(
        owner: PluginUserOwner,
        params: { sessionId?: string; turnId: string },
    ): Promise<{
        turnId: string;
        changes: Array<{
            resourceId: string;
            path: string;
            label: string;
            action: 'add' | 'modify' | 'delete';
            unifiedDiff: string;
        }>;
    }>;
    revertTurn(
        owner: PluginUserOwner,
        params: { turnId: string; resourceIds?: string[]; tabId?: string | null },
    ): Promise<{
        ok: boolean;
        reverted: string[];
        skippedNoop: string[];
        conflicts: Array<{
            resourceId: string;
            path: string;
            label: string;
            reason: string;
            conflicts?: Array<{ line: number; current: string[]; expected: string[]; target: string[] }>;
        }>;
    }>;
    execBash(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            source?: string;
            callId?: string;
            command: string;
            cwd?: string;
            spill?: boolean;
            signal?: AbortSignal | null;
        },
    ): Promise<{
        exitCode: number;
        stdout: string;
        stderr: string;
        spilledPath?: string;
        totalBytes: number;
        totalLines: number;
        turnId?: string;
    }>;
    readFile(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path: string;
            offset?: number;
            limit?: number;
            signal?: AbortSignal | null;
        },
    ): Promise<{
        path: string;
        offset: number;
        limit: number;
        totalLines: number;
        content: string;
    }>;
    editFile(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            source?: string;
            path: string;
            old_string?: string;
            new_string?: string;
            replace_all?: boolean;
            edits?: Array<{ old_string: string; new_string: string; replace_all?: boolean }>;
            signal?: AbortSignal | null;
        },
    ): Promise<{
        ok: boolean;
        path: string;
        replacements?: number;
        snippetDiff?: string;
        error?: string;
        diagnosis?: Record<string, unknown>;
    }>;
    writeFile(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path: string;
            content?: string;
            delete?: boolean;
            recursive?: boolean;
            force?: boolean;
            signal?: AbortSignal | null;
        },
    ): Promise<{
        ok: boolean;
        path: string;
        action: 'written' | 'deleted';
        canonicalPath?: string;
        uid?: number;
    }>;
    statFile(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path: string;
            signal?: AbortSignal | null;
        },
    ): Promise<{
        path: string;
        kind: 'file' | 'directory' | 'symlink';
        size: number;
        mtime: string | null;
        target?: string;
    }>;
    listDir(
        owner: PluginUserOwner,
        params?: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path?: string;
            recursive?: boolean;
            signal?: AbortSignal | null;
        },
    ): Promise<{
        path: string;
        entries: Array<{
            name: string;
            path: string;
            kind: 'file' | 'directory' | 'symlink';
            target?: string;
        }>;
    }>;
    moveFile(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            src: string;
            dest: string;
            signal?: AbortSignal | null;
        },
    ): Promise<{ ok: boolean; src: string; dest: string }>;
    mkdir(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path: string;
            recursive?: boolean;
            signal?: AbortSignal | null;
        },
    ): Promise<{ ok: boolean; path: string }>;
    removeFile(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path: string;
            recursive?: boolean;
            force?: boolean;
            signal?: AbortSignal | null;
        },
    ): Promise<{ ok: boolean; path: string; action: 'deleted' }>;
    readBinary(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path: string;
            signal?: AbortSignal | null;
        },
    ): Promise<{ path: string; buffer: Buffer; bytes: number; mime: string }>;
    writeBinary(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            turnId?: string | null;
            tabId?: string | null;
            path: string;
            content: Buffer | Uint8Array;
            signal?: AbortSignal | null;
        },
    ): Promise<{
        ok: boolean;
        path: string;
        bytes: number;
        action: 'written';
        canonicalPath?: string;
        uid?: number;
    }>;
    requestPageAction(
        owner: PluginUserOwner,
        params: {
            sessionId?: string;
            tabId?: string | null;
            action: string;
            params?: Record<string, unknown>;
            signal?: AbortSignal | null;
        },
    ): Promise<Record<string, unknown>>;
    getActivePageContext(
        owner: PluginUserOwner,
        params?: { tabId?: string | null },
    ): Record<string, unknown> | null;
    deleteSession(
        owner: PluginUserOwner,
        params: { sessionId: string },
    ): { ok: true; deleted: boolean };
}

/**
 * Frozen host context passed as the second argument to `init(router, context)`.
 */
export interface ServerPluginContext {
    readonly host: ServerPluginHostDescriptor;
    readonly plugin: ServerPluginMetadata;
    readonly onExit: (fn: () => void | Promise<void>) => void;
    readonly config: ServerPluginConfigApi;
    readonly events: ServerPluginEventsApi;
    readonly users: ServerPluginUsersApi;
    readonly chats: ServerPluginChatsApi;
    readonly characters: ServerPluginCharactersApi;
    readonly trash: ServerPluginTrashApi;
    readonly worldInfo: ServerPluginWorldInfoServiceApi;
    readonly presets: ServerPluginPresetsServiceApi;
    readonly themes: ServerPluginThemesServiceApi;
    readonly fonts: ServerPluginFontsServiceApi;
    readonly settings: ServerPluginSettingsServiceApi;
    readonly groups: ServerPluginGroupsServiceApi;
    readonly storage: ServerPluginStorageApi;
    readonly secrets: ServerPluginSecretsApi;
    readonly skills: ServerPluginSkillsApi;
    readonly sync: ServerPluginSyncApi;
    readonly ai: ServerPluginAiApi;
}
