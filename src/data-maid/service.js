import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import mime from 'mime-types';
import { getSettingsBackupFilePrefix } from '../settings/service.js';
import { CHAT_BACKUPS_PREFIX } from '../chats/backups.js';
import { invalidateRecentChatIndex } from '../chats/recent-index.js';
import { parseChatBackupFileName, parseSettingsBackupFileName } from '../backup-prune.js';
import { isPathUnderParent, tryParse } from '../util.js';
import { extractLocalMediaPaths, resolveUserImagePath } from '../media-references.js';
import { SETTINGS_FILE } from '../constants.js';
import {
    getChatRepo,
    getGroupRepo,
    getNamedDocRepo,
    getPresetRepo,
    getSettingsRepo,
    getStorageEngine,
    isStorageInitialized,
} from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { UnreadableResourceError } from '../storage/errors.js';
import { readPresetInventory } from '../storage/preset-inventory.js';
import { PRESET_FOLDER_BY_API_ID } from '../storage/repositories/preset-repo.js';
import { SIDECAR_EXT, SIDECAR_INFIX, parseSidecarFilename } from '../storage/engines/sidecar-naming.js';
import { TRANSIENT_MEDIA_DIRECTORY } from '../transient-sessions.js';

const sha256 = str => crypto.createHash('sha256').update(str).digest('hex');
const isEnoent = error => error?.code === 'ENOENT';

function useDbRepos() {
    return isStorageInitialized() && getStorageEngine().kind !== 'fs';
}

function normalizeMtime(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
}

/**
 * Matches character `.state.<ns>.json` and chat/preset `.luker-state.<ns>.json` sidecars.
 * @param {string} name
 * @returns {boolean}
 */
export function isStateSidecarFile(name) {
    return typeof name === 'string'
        && name.endsWith(SIDECAR_EXT)
        && (name.includes('.state.') || name.includes(SIDECAR_INFIX));
}

/**
 * Serializes a chat record as UTF-8 JSONL lines matching on-disk format.
 * @param {{ header?: object, body?: object[] }} chat
 * @returns {string}
 */
export function serializeChatToJsonl(chat) {
    const lines = [JSON.stringify(chat?.header ?? {})];
    if (Array.isArray(chat?.body)) {
        for (const message of chat.body) {
            lines.push(JSON.stringify(message));
        }
    }
    return `${lines.join('\n')}\n`;
}

async function statIfExists(filePath) {
    if (!filePath) return null;
    try {
        return await fsPromises.stat(filePath);
    } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
    }
}

async function readdirIfExists(dirPath) {
    if (!dirPath) return [];
    try {
        return await fsPromises.readdir(dirPath, { withFileTypes: true });
    } catch (error) {
        if (isEnoent(error)) return [];
        throw error;
    }
}

async function readFileIfExists(filePath) {
    if (!filePath) return null;
    try {
        return await fsPromises.readFile(filePath, 'utf-8');
    } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
    }
}

async function unlinkIfExists(filePath) {
    try {
        await fsPromises.unlink(filePath);
        return true;
    } catch (error) {
        if (isEnoent(error)) return false;
        throw error;
    }
}

function hashReportEntry(entry) {
    if (typeof entry === 'string') {
        return sha256(entry);
    }
    if (entry && entry.kind === 'file' && typeof entry.path === 'string') {
        return sha256(entry.path);
    }
    if (entry && entry.kind === 'db-chat') {
        const identity = entry.isGroup
            ? `db-chat:group:${entry.charDir || ''}:${entry.groupId || ''}:${entry.name}`
            : `db-chat:solo:${entry.charDir}/${entry.name}`;
        return sha256(identity);
    }
    throw new TypeError(`Unsupported Data Maid report entry: ${typeof entry}`);
}

function normalizeTokenTarget(entry) {
    if (typeof entry === 'string') {
        return { kind: 'file', path: entry };
    }
    if (entry && entry.kind === 'file' && typeof entry.path === 'string') {
        return { kind: 'file', path: entry.path };
    }
    if (entry && entry.kind === 'db-chat') {
        return {
            kind: 'db-chat',
            charDir: entry.charDir,
            name: entry.name,
            isGroup: Boolean(entry.isGroup),
            groupId: entry.groupId,
            size: entry.size,
            mtime: entry.mtime,
        };
    }
    throw new TypeError(`Unsupported Data Maid report entry: ${typeof entry}`);
}

function isUserChatJsonlFile(directories, filePath) {
    if (path.extname(filePath) !== '.jsonl') {
        return false;
    }
    const inSoloChats = Boolean(directories?.chats && isPathUnderParent(directories.chats, filePath));
    const inGroupChats = Boolean(directories?.groupChats && isPathUnderParent(directories.groupChats, filePath));
    return inSoloChats || inGroupChats;
}

async function removeChatSidecars(rootDir, chatFilePath) {
    const chatDir = path.dirname(chatFilePath);
    const chatName = path.basename(chatFilePath, '.jsonl');
    const dirents = await readdirIfExists(chatDir);
    for (const dirent of dirents) {
        if (!dirent.isFile()) continue;
        const namespace = parseSidecarFilename(dirent.name, chatName);
        if (!namespace) continue;
        const sidecarPath = path.join(chatDir, dirent.name);
        if (!isPathUnderParent(rootDir, sidecarPath)) {
            console.warn('[Data Maid] Attempted deletion of a sidecar outside of the user directory:', sidecarPath);
            continue;
        }
        await unlinkIfExists(sidecarPath);
    }
}

/**
 * @typedef {object} DataMaidDbChatEntry
 * @property {'db-chat'} kind
 * @property {string} charDir
 * @property {string} name
 * @property {boolean} isGroup
 * @property {string} [groupId]
 * @property {number} size
 * @property {number} mtime
 */

/**
 * @typedef {object} DataMaidFileEntry
 * @property {'file'} kind
 * @property {string} path
 */

/**
 * @typedef {string | DataMaidFileEntry | DataMaidDbChatEntry} DataMaidRawEntry
 */

/**
 * @typedef {object} DataMaidRawReport
 * @property {DataMaidRawEntry[]} images
 * @property {DataMaidRawEntry[]} files
 * @property {DataMaidRawEntry[]} chats
 * @property {DataMaidRawEntry[]} groupChats
 * @property {DataMaidRawEntry[]} avatarThumbnails
 * @property {DataMaidRawEntry[]} backgroundThumbnails
 * @property {DataMaidRawEntry[]} personaThumbnails
 * @property {DataMaidRawEntry[]} chatBackups
 * @property {DataMaidRawEntry[]} settingsBackups
 */

/**
 * @typedef {object} DataMaidSanitizedRecord
 * @property {string} name
 * @property {string} hash
 * @property {string} [parent]
 * @property {number} [size]
 * @property {number} [mtime]
 * @property {string} [backupGroup]
 * @property {string} [backupTimestamp]
 */

/**
 * @typedef {object} DataMaidSanitizedReport
 * @property {DataMaidSanitizedRecord[]} images
 * @property {DataMaidSanitizedRecord[]} files
 * @property {DataMaidSanitizedRecord[]} chats
 * @property {DataMaidSanitizedRecord[]} groupChats
 * @property {DataMaidSanitizedRecord[]} avatarThumbnails
 * @property {DataMaidSanitizedRecord[]} backgroundThumbnails
 * @property {DataMaidSanitizedRecord[]} personaThumbnails
 * @property {DataMaidSanitizedRecord[]} chatBackups
 * @property {DataMaidSanitizedRecord[]} settingsBackups
 */

/**
 * @typedef {object} DataMaidTokenEntry
 * @property {string} handle
 * @property {Map<string, DataMaidFileEntry | DataMaidDbChatEntry>} entries
 */

/**
 * Service for detecting, previewing, and permanently deleting loose user data.
 */
export class DataMaidService {
    /**
     * @type {Map<string, DataMaidTokenEntry>}
     */
    static TOKENS = new Map();

    static clearTokensForHandle(handle) {
        for (const [token, entry] of this.TOKENS.entries()) {
            if (entry.handle === handle) {
                this.TOKENS.delete(token);
            }
        }
    }

    /**
     * @param {string} handle
     * @param {import('../users.js').UserDirectoryList} directories
     */
    constructor(handle, directories) {
        this.handle = handle;
        this.directories = directories;
    }

    /**
     * Generates a report of loose user data using a single-pass reference snapshot.
     * In FS/uninitialized mode, entries are returned as raw file-path strings.
     * In DB mode, orphan solo and group chats are returned as `db-chat` descriptors.
     * @returns {Promise<DataMaidRawReport>}
     */
    async generateReport() {
        const snapshot = await this.#collectReferenceSnapshot();

        return {
            images: await this.#collectImages(snapshot.knownImageFullPaths),
            files: await this.#collectFiles(snapshot.knownFileFullPaths),
            chats: snapshot.orphanChats,
            groupChats: snapshot.orphanGroupChats,
            avatarThumbnails: await this.#collectThumbnails(snapshot.knownAvatars, this.directories.thumbnailsAvatar),
            backgroundThumbnails: await this.#collectDirectoryThumbnails(this.directories.backgrounds, this.directories.thumbnailsBg),
            personaThumbnails: await this.#collectDirectoryThumbnails(this.directories.avatars, this.directories.thumbnailsPersona),
            chatBackups: await this.#collectBackupsByPrefix(CHAT_BACKUPS_PREFIX),
            settingsBackups: await this.#collectBackupsByPrefix(getSettingsBackupFilePrefix(this.handle)),
        };
    }

    /**
     * Collects all active media/file/chat references and orphan chats in a single pass.
     */
    async #collectReferenceSnapshot() {
        const knownImageFullPaths = new Set();
        const knownFileFullPaths = new Set();
        const knownChatFolders = new Set();
        const knownGroupChats = new Set();
        const knownAvatars = new Set();
        /** @type {DataMaidRawEntry[]} */
        const orphanChats = [];
        /** @type {DataMaidRawEntry[]} */
        const orphanGroupChats = [];

        const addImageRef = (image) => {
            if (typeof image !== 'string' || !image) return;
            if (image.startsWith('http') || image.startsWith('data:')) return;
            knownImageFullPaths.add(path.normalize(path.join(this.directories.root, image)));
            // Uploaded image paths are stored URL-encoded, the files on disk are not
            try {
                const decodedImage = decodeURIComponent(image);
                if (decodedImage !== image) {
                    knownImageFullPaths.add(path.normalize(path.join(this.directories.root, decodedImage)));
                }
            } catch {
                // Not a valid encoded path, the as-is variant is enough
            }
        };

        const addFileRef = (fileUrl) => {
            if (typeof fileUrl !== 'string' || !fileUrl) return;
            knownFileFullPaths.add(path.normalize(path.join(this.directories.root, fileUrl)));
        };

        const collectFromText = (rawText) => {
            if (typeof rawText !== 'string' || !rawText) return;
            for (const clientPath of extractLocalMediaPaths(rawText)) {
                const diskPath = resolveUserImagePath(this.directories.root, clientPath);
                if (diskPath) {
                    knownImageFullPaths.add(diskPath);
                }
            }
        };

        const processMetadata = (meta) => {
            if (!meta || typeof meta !== 'object') return;
            if (Array.isArray(meta.chat_backgrounds)) {
                for (const background of meta.chat_backgrounds) {
                    addImageRef(background);
                }
            }
            if (Array.isArray(meta.attachments)) {
                for (const attachment of meta.attachments) {
                    addFileRef(attachment?.url);
                }
            }
        };

        const processMessages = (messages) => {
            if (!Array.isArray(messages)) return;
            // Attachments of a swipe that is not selected are stored only in its swipe_info.
            const extras = messages.flatMap(message => [
                message?.extra,
                ...(Array.isArray(message?.swipe_info) ? message.swipe_info.map(swipe => swipe?.extra) : []),
            ]);
            for (const extra of extras) {
                if (!extra || typeof extra !== 'object') continue;
                addImageRef(extra.image);
                addImageRef(extra.video);
                if (Array.isArray(extra.image_swipes)) {
                    for (const swipe of extra.image_swipes) {
                        addImageRef(swipe);
                    }
                }
                if (Array.isArray(extra.media)) {
                    for (const media of extra.media) {
                        addImageRef(media?.url);
                    }
                }
                addFileRef(extra.file?.url);
                if (Array.isArray(extra.files)) {
                    for (const file of extra.files) {
                        addFileRef(file?.url);
                    }
                }
            }
        };

        const processGroupData = (groupData, sourceName) => {
            if (!groupData || typeof groupData !== 'object') return;
            if (groupData.chat_id) {
                knownGroupChats.add(groupData.chat_id);
            }
            if (Array.isArray(groupData.chats)) {
                for (const chat of groupData.chats) {
                    knownGroupChats.add(chat);
                }
            }
            if (groupData.chat_metadata) {
                console.warn(`Found group chat metadata in group definition ${sourceName} - this is deprecated behavior.`);
                processMetadata(groupData.chat_metadata);
            }
            if (groupData.past_metadata && typeof groupData.past_metadata === 'object') {
                console.warn(`Found group past chat metadata in group definition ${sourceName} - this is deprecated behavior.`);
                for (const pastMeta of Object.values(groupData.past_metadata)) {
                    processMetadata(pastMeta);
                }
            }
        };

        const processSettings = (settings) => {
            const ext = settings?.extension_settings;
            if (!ext || typeof ext !== 'object') return;
            if (Array.isArray(ext.attachments)) {
                for (const file of ext.attachments) {
                    addFileRef(file?.url);
                }
            }
            if (ext.character_attachments && typeof ext.character_attachments === 'object') {
                for (const files of Object.values(ext.character_attachments)) {
                    if (!Array.isArray(files)) continue;
                    for (const file of files) {
                        addFileRef(file?.url);
                    }
                }
            }
        };

        // Characters and FS-only character state sidecars are filesystem-backed in all modes.
        const characterEntries = await readdirIfExists(this.directories.characters);
        for (const entry of characterEntries) {
            if (!entry.isFile()) continue;
            knownAvatars.add(entry.name);
            if (path.extname(entry.name).toLowerCase() === '.png') {
                knownChatFolders.add(entry.name.replace(/\.png$/i, ''));
            }
            if (isStateSidecarFile(entry.name)) {
                const raw = await readFileIfExists(path.join(this.directories.characters, entry.name));
                collectFromText(raw);
            }
        }

        if (useDbRepos()) {
            const groupRepo = getGroupRepo();
            const groupRefs = await groupRepo.list(this.handle);
            for (const ref of Array.isArray(groupRefs) ? groupRefs : []) {
                const groupId = ref?.key?.id;
                if (!groupId) continue;
                const groupData = await groupRepo.get(this.handle, groupId);
                if (!groupData) continue;
                processGroupData(groupData, groupId);
                collectFromText(JSON.stringify(groupData));
            }

            const settingsDoc = await getSettingsRepo().get(this.handle);
            if (settingsDoc) {
                processSettings(settingsDoc);
                collectFromText(JSON.stringify(settingsDoc));
            }

            const globalStateDocs = await getNamedDocRepo().listWithDocs(this.handle, 'globalStates');
            for (const item of Array.isArray(globalStateDocs) ? globalStateDocs : []) {
                if (item?.doc) {
                    collectFromText(JSON.stringify(item.doc));
                }
            }

            const presetRepo = getPresetRepo();
            const seenDirKeys = new Set();
            for (const [apiId, dirKey] of Object.entries(PRESET_FOLDER_BY_API_ID)) {
                if (seenDirKeys.has(dirKey)) continue;
                seenDirKeys.add(dirKey);
                const stateRecords = await presetRepo.listStateRecords(this.handle, apiId);
                for (const record of Array.isArray(stateRecords) ? stateRecords : []) {
                    if (!record?.name || !record?.namespace) continue;
                    try {
                        const stateDoc = await presetRepo.getState(this.handle, apiId, record.name, record.namespace);
                        if (stateDoc) collectFromText(JSON.stringify(stateDoc));
                    } catch (err) {
                        if (!(err instanceof UnreadableResourceError) && err?.code !== 'PRESET_DOCUMENT_INVALID') throw err;
                    }
                }
            }

            const chatRepo = getChatRepo();
            const chatEntries = await chatRepo.listAll(this.handle);
            for (const entry of Array.isArray(chatEntries) ? chatEntries : []) {
                const key = entry?.key;
                if (!key?.name) continue;
                const isGroup = Boolean(key.isGroup);
                const opts = { isGroup, groupId: key.groupId };
                let chat = null;
                try {
                    chat = await chatRepo.get(this.handle, key.charDir, key.name, opts);
                } catch (err) {
                    if (!(err instanceof UnreadableResourceError)) throw err;
                    continue;
                }
                if (!chat) continue;

                const rawJsonl = serializeChatToJsonl(chat);
                processMetadata(chat.header?.chat_metadata);
                processMessages(chat.body);
                collectFromText(rawJsonl);

                const namespaces = await chatRepo.listStateNamespaces(this.handle, key.charDir, key.name, opts);
                for (const ns of Array.isArray(namespaces) ? namespaces : []) {
                    try {
                        const stateDoc = await chatRepo.getState(this.handle, key.charDir, key.name, ns, opts);
                        if (stateDoc) collectFromText(JSON.stringify(stateDoc));
                    } catch (err) {
                        if (!(err instanceof UnreadableResourceError)) throw err;
                    }
                }

                const size = Buffer.byteLength(rawJsonl, 'utf8');
                const mtime = normalizeMtime(chat.updatedAt ?? entry.updatedAt ?? chat.createdAt ?? entry.createdAt);

                if (!isGroup && !knownChatFolders.has(key.charDir)) {
                    orphanChats.push({
                        kind: 'db-chat',
                        charDir: key.charDir,
                        name: key.name,
                        isGroup: false,
                        groupId: undefined,
                        size,
                        mtime,
                    });
                } else if (isGroup) {
                    const groupChatId = key.groupId || key.name;
                    if (!knownGroupChats.has(key.name) && !knownGroupChats.has(groupChatId)) {
                        orphanGroupChats.push({
                            kind: 'db-chat',
                            charDir: '',
                            name: key.name,
                            isGroup: true,
                            groupId: groupChatId,
                            size,
                            mtime,
                        });
                    }
                }
            }
        } else {
            const groupEntries = await readdirIfExists(this.directories.groups);
            for (const file of groupEntries) {
                if (!file.isFile() || path.extname(file.name) !== '.json') continue;
                const raw = await readFileIfExists(path.join(this.directories.groups, file.name));
                if (!raw) continue;
                processGroupData(tryParse(raw), file.name);
                collectFromText(raw);
            }

            const scanChatDirectory = async (dirPath, isGroup, charDir) => {
                const entries = await readdirIfExists(dirPath);
                for (const file of entries) {
                    if (!file.isFile()) continue;
                    const filePath = path.join(dirPath, file.name);
                    if (path.extname(file.name) === '.jsonl') {
                        const raw = await readFileIfExists(filePath);
                        if (raw === null) continue;
                        const parsedLines = raw.split('\n').map(tryParse).filter(Boolean);
                        processMetadata(parsedLines[0]?.chat_metadata);
                        processMessages(parsedLines);
                        collectFromText(raw);

                        if (isGroup) {
                            if (!knownGroupChats.has(path.parse(file.name).name)) {
                                orphanGroupChats.push(filePath);
                            }
                        } else if (!knownChatFolders.has(charDir)) {
                            orphanChats.push(filePath);
                        }
                    } else if (file.name.endsWith('.json')) {
                        const raw = await readFileIfExists(filePath);
                        collectFromText(raw);
                    }
                }
            };

            await scanChatDirectory(this.directories.groupChats, true, '');

            const chatDirectories = await readdirIfExists(this.directories.chats);
            for (const directory of chatDirectories) {
                if (!directory.isDirectory()) continue;
                await scanChatDirectory(path.join(this.directories.chats, directory.name), false, directory.name);
            }

            const scannedPresetDirs = new Set();
            for (const dirKey of Object.values(PRESET_FOLDER_BY_API_ID)) {
                const presetDir = this.directories[dirKey];
                if (!presetDir || scannedPresetDirs.has(presetDir)) continue;
                scannedPresetDirs.add(presetDir);
                const scannedPaths = new Set();
                const presetEntries = await readdirIfExists(presetDir);
                for (const entry of presetEntries) {
                    if (!entry.isFile() || !isStateSidecarFile(entry.name)) continue;
                    const entryPath = path.join(presetDir, entry.name);
                    scannedPaths.add(entryPath);
                    collectFromText(await readFileIfExists(entryPath));
                }
                const inventory = readPresetInventory({ folder: presetDir, dirKey, boundary: this.directories.root });
                for (const item of inventory.entries.values()) {
                    if (item.record.kind !== 'preset-state') continue;
                    if (scannedPaths.has(item.absolutePath)) continue;
                    scannedPaths.add(item.absolutePath);
                    collectFromText(await readFileIfExists(item.absolutePath));
                }
            }

            if (this.directories.root) {
                const settingsRaw = await readFileIfExists(path.join(this.directories.root, SETTINGS_FILE));
                if (settingsRaw !== null) {
                    processSettings(tryParse(settingsRaw));
                    collectFromText(settingsRaw);
                }

                const statesDir = path.join(this.directories.root, 'states');
                const stateEntries = await readdirIfExists(statesDir);
                for (const entry of stateEntries) {
                    if (!entry.isFile() || path.extname(entry.name) !== '.json') continue;
                    const raw = await readFileIfExists(path.join(statesDir, entry.name));
                    collectFromText(raw);
                }
            }
        }

        return {
            knownImageFullPaths,
            knownFileFullPaths,
            knownAvatars,
            orphanChats,
            orphanGroupChats,
        };
    }

    /**
     * @param {DataMaidRawEntry} entry
     * @param {boolean} withParent
     * @param {(fileName: string) => ({ groupKey: string, timestamp: string } | null)} [backupParser]
     * @returns {Promise<DataMaidSanitizedRecord>}
     */
    async #sanitizeRecord(entry, withParent, backupParser) {
        if (entry && typeof entry === 'object' && entry.kind === 'db-chat') {
            const fileName = entry.name.endsWith('.jsonl') ? entry.name : `${entry.name}.jsonl`;
            return {
                name: fileName,
                hash: hashReportEntry(entry),
                parent: withParent ? (entry.charDir || undefined) : void 0,
                size: entry.size,
                mtime: entry.mtime,
            };
        }

        const filePath = typeof entry === 'string'
            ? entry
            : (entry && typeof entry === 'object' && entry.kind === 'file' && typeof entry.path === 'string' ? entry.path : null);
        if (typeof filePath !== 'string') {
            throw new TypeError(`Unsupported Data Maid report entry: ${typeof entry}`);
        }
        const stat = await statIfExists(filePath);
        const baseName = path.basename(filePath);
        const parsedBackup = typeof backupParser === 'function' ? backupParser(baseName) : null;
        return {
            name: baseName,
            hash: hashReportEntry(filePath),
            parent: withParent ? path.basename(path.dirname(filePath)) : void 0,
            size: stat?.size,
            mtime: stat?.mtimeMs,
            ...(parsedBackup ? { backupGroup: parsedBackup.groupKey, backupTimestamp: parsedBackup.timestamp } : {}),
        };
    }

    /**
     * @param {DataMaidRawReport} report
     * @returns {Promise<DataMaidSanitizedReport>}
     */
    async sanitizeReport(report) {
        const parseSettings = fileName => parseSettingsBackupFileName(fileName, this.handle);
        return {
            images: await Promise.all(report.images.map(i => this.#sanitizeRecord(i, true))),
            files: await Promise.all(report.files.map(i => this.#sanitizeRecord(i, false))),
            chats: await Promise.all(report.chats.map(i => this.#sanitizeRecord(i, true))),
            groupChats: await Promise.all(report.groupChats.map(i => this.#sanitizeRecord(i, false))),
            avatarThumbnails: await Promise.all(report.avatarThumbnails.map(i => this.#sanitizeRecord(i, false))),
            backgroundThumbnails: await Promise.all(report.backgroundThumbnails.map(i => this.#sanitizeRecord(i, false))),
            personaThumbnails: await Promise.all(report.personaThumbnails.map(i => this.#sanitizeRecord(i, false))),
            chatBackups: await Promise.all(report.chatBackups.map(i => this.#sanitizeRecord(i, false, parseChatBackupFileName))),
            settingsBackups: await Promise.all(report.settingsBackups.map(i => this.#sanitizeRecord(i, false, parseSettings))),
        };
    }

    async #collectImages(knownImageFullPaths) {
        const result = [];
        const images = await readdirIfExists(this.directories.userImages);
        for (const dirent of images) {
            if (dirent.name.toLowerCase() === TRANSIENT_MEDIA_DIRECTORY) {
                continue;
            }
            const direntPath = path.normalize(path.join(this.directories.userImages, dirent.name));
            if (dirent.isFile() && !knownImageFullPaths.has(direntPath)) {
                result.push(direntPath);
            }
            if (dirent.isDirectory()) {
                const subdirFiles = await readdirIfExists(direntPath);
                for (const file of subdirFiles) {
                    const subdirFilePath = path.normalize(path.join(direntPath, file.name));
                    if (file.isFile() && !knownImageFullPaths.has(subdirFilePath)) {
                        result.push(subdirFilePath);
                    }
                }
            }
        }
        return result;
    }

    async #collectFiles(knownFileFullPaths) {
        const result = [];
        const files = await readdirIfExists(this.directories.files);
        for (const file of files) {
            const filePath = path.normalize(path.join(this.directories.files, file.name));
            if (file.isFile() && !knownFileFullPaths.has(filePath)) {
                result.push(filePath);
            }
        }
        return result;
    }

    async #collectThumbnails(knownFileNames, thumbnailDir) {
        const result = [];
        const thumbnails = await readdirIfExists(thumbnailDir);
        for (const file of thumbnails) {
            if (file.isFile() && !knownFileNames.has(file.name)) {
                result.push(path.join(thumbnailDir, file.name));
            }
        }
        return result;
    }

    async #collectDirectoryThumbnails(sourceDir, thumbnailDir) {
        const knownFileNames = new Set();
        const entries = await readdirIfExists(sourceDir);
        for (const file of entries) {
            if (file.isFile()) {
                knownFileNames.add(file.name);
            }
        }
        return this.#collectThumbnails(knownFileNames, thumbnailDir);
    }

    async #collectBackupsByPrefix(prefix) {
        const result = [];
        const backups = await readdirIfExists(this.directories.backups);
        for (const file of backups) {
            if (file.isFile() && file.name.startsWith(prefix)) {
                result.push(path.join(this.directories.backups, file.name));
            }
        }
        return result;
    }

    /**
     * Generates a unique cleanup token for a user, replacing any previous token.
     * @param {string} handle
     * @param {DataMaidRawReport} report
     * @returns {string}
     */
    static generateToken(handle, report) {
        for (const [token, entry] of this.TOKENS.entries()) {
            if (entry.handle === handle) {
                this.TOKENS.delete(token);
            }
        }

        const token = crypto.randomBytes(32).toString('hex');
        /** @type {Map<string, DataMaidFileEntry | DataMaidDbChatEntry>} */
        const entries = new Map();
        for (const value of Object.values(report)) {
            if (!Array.isArray(value)) continue;
            for (const item of value) {
                const hash = hashReportEntry(item);
                entries.set(hash, normalizeTokenTarget(item));
            }
        }

        this.TOKENS.set(token, { handle, entries });
        return token;
    }

    /**
     * Reads a file or DB-backed orphan chat referenced by a validated token entry.
     * @param {string} handle
     * @param {import('../users.js').UserDirectoryList} directories
     * @param {DataMaidFileEntry | DataMaidDbChatEntry} entry
     * @returns {Promise<{ status: 200, contentType: string, body: Buffer } | { status: 403 | 404 }>}
     */
    static async viewEntry(handle, directories, entry) {
        if (entry.kind === 'db-chat') {
            const chat = await getChatRepo().get(handle, entry.charDir, entry.name, {
                isGroup: entry.isGroup,
                groupId: entry.groupId,
            });
            if (!chat) {
                return { status: 404 };
            }
            return {
                status: 200,
                contentType: 'text/plain; charset=utf-8',
                body: Buffer.from(serializeChatToJsonl(chat), 'utf8'),
            };
        }

        if (!isPathUnderParent(directories.root, entry.path)) {
            console.warn('[Data Maid] Attempted access to a file outside of the user directory:', entry.path);
            return { status: 403 };
        }

        try {
            const fileBuffer = await fsPromises.readFile(entry.path);
            const mimeType = mime.lookup(entry.path) || 'text/plain';
            return {
                status: 200,
                contentType: mimeType,
                body: fileBuffer,
            };
        } catch (error) {
            if (isEnoent(error)) {
                return { status: 404 };
            }
            throw error;
        }
    }

    /**
     * Permanently deletes the selected token entries.
     * Enforces read-only mode, cascades DB chat states and FS chat sidecars,
     * and invalidates `recentChatIndex` when any chat is deleted.
     * @param {{ handle: string, directories: import('../users.js').UserDirectoryList }} owner
     * @param {DataMaidTokenEntry} tokenEntry
     * @param {string[]} hashes
     * @returns {Promise<void>}
     */
    static async deleteEntries(owner, tokenEntry, hashes) {
        assertWritable();

        let chatDeleted = false;
        for (const hash of hashes) {
            const entry = tokenEntry.entries.get(hash);
            if (!entry) continue;

            if (entry.kind === 'db-chat') {
                await getChatRepo().delete(owner.handle, entry.charDir, entry.name, {
                    isGroup: entry.isGroup,
                    groupId: entry.groupId,
                });
                chatDeleted = true;
                continue;
            }

            if (!isPathUnderParent(owner.directories.root, entry.path)) {
                console.warn('[Data Maid] Attempted deletion of a file outside of the user directory:', entry.path);
                continue;
            }

            await unlinkIfExists(entry.path);
            if (isUserChatJsonlFile(owner.directories, entry.path)) {
                await removeChatSidecars(owner.directories.root, entry.path);
                chatDeleted = true;
            }
        }

        if (chatDeleted) {
            await invalidateRecentChatIndex(owner);
        }
    }
}
