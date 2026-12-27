import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { Transform } from 'node:stream';

import { PUBLIC_DIRECTORIES, SETTINGS_FILE } from '../constants.js';
import { appendExtensionDirectoryToArchive } from '../git/safe-git-archive.js';
import { SECRETS_FILE } from '../secrets/manager.js';
import { ENGINE_DUMP_ENTRY, ENGINE_META_ENTRY } from '../storage/engine-backup-entries.js';
import { getStorageEngine } from '../storage/index.js';
import {
    classifyBackupDirEntry,
    classifySkillDirEntry,
    hasAnyEngineCategory,
    selectionToEngineCategories,
} from '../storage/migration/selection-mapping.js';
import { isStagingEntryName } from '../sync/staging.js';
import { generateTimestamp, hasGitMetadataSegment } from '../util.js';
import { USER_BACKUP_SELECTION_DEFAULTS } from './config.js';
import { getUserDirectories } from './directories.js';

/**
 * Normalizes a backup category selection object.
 * @param {Record<string, boolean|string|number>|null|undefined} selectionInput Selection payload from the client
 * @returns {Record<string, boolean>} Normalized selection
 */
export function normalizeUserBackupSelection(selectionInput) {
    const normalized = { ...USER_BACKUP_SELECTION_DEFAULTS };

    if (!selectionInput || typeof selectionInput !== 'object') {
        return normalized;
    }

    for (const key of Object.keys(normalized)) {
        if (!(key in selectionInput)) {
            continue;
        }

        const value = selectionInput[key];
        if (typeof value === 'boolean') {
            normalized[key] = value;
            continue;
        }

        if (typeof value === 'number') {
            normalized[key] = value !== 0;
            continue;
        }

        if (typeof value === 'string') {
            const lowered = value.trim().toLowerCase();
            if (['true', '1', 'yes', 'on'].includes(lowered)) {
                normalized[key] = true;
            } else if (['false', '0', 'no', 'off'].includes(lowered)) {
                normalized[key] = false;
            }
        }
    }

    return normalized;
}

/**
 * Gets selected backup target files and directories for a user.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {Record<string, boolean>} selection Selection object
 * @param {{ includeGlobalExtensions?: boolean }} [options] Additional target options
 * @returns {{ files: string[], directories: string[], filteredDirectories: { directory: string, match: (relPosixPath: string) => boolean, allMatched: boolean }[] }} Backup targets
 */
export function getUserBackupTargets(directories, selection, options = {}) {
    const includeGlobalExtensions = options?.includeGlobalExtensions === true;
    const selectedFiles = new Set();
    const selectedDirectories = new Set();
    /** @type {{ directory: string, match: (relPosixPath: string) => boolean, allMatched: boolean }[]} */
    const filteredDirectories = [];

    if (selection.settings) {
        selectedFiles.add(path.join(directories.root, SETTINGS_FILE));
        selectedDirectories.add(directories.states);
    }

    if (directories.backups && (selection.chats || selection.settings || selection.secrets)) {
        filteredDirectories.push({
            directory: directories.backups,
            match: (relPosixPath) => Boolean(selection[classifyBackupDirEntry(relPosixPath)]),
            allMatched: Boolean(selection.chats && selection.settings && selection.secrets),
        });
    }

    if (directories.root && (selection.settings || selection.presets || selection.characters)) {
        filteredDirectories.push({
            directory: path.join(directories.root, 'skills'),
            match: (relPosixPath) => Boolean(selection[classifySkillDirEntry(relPosixPath)]),
            allMatched: Boolean(selection.settings && selection.presets && selection.characters),
        });
    }

    if (selection.secrets) {
        selectedFiles.add(path.join(directories.root, SECRETS_FILE));
    }

    if (selection.characters) {
        selectedDirectories.add(directories.characters);
        selectedDirectories.add(directories.avatars);
        selectedDirectories.add(directories.backgrounds);
        selectedDirectories.add(directories.cardApps || path.join(directories.root, 'card-apps'));
    }

    if (selection.chats) {
        selectedDirectories.add(directories.chats);
        selectedDirectories.add(directories.groups);
        selectedDirectories.add(directories.groupChats);
        selectedFiles.add(path.join(directories.root, 'stats.json'));
    }

    if (selection.lorebooks) {
        selectedDirectories.add(directories.worlds);
    }

    if (selection.presets) {
        selectedDirectories.add(directories.novelAI_Settings);
        selectedDirectories.add(directories.koboldAI_Settings);
        selectedDirectories.add(directories.openAI_Settings);
        selectedDirectories.add(directories.textGen_Settings);
        selectedDirectories.add(directories.instruct);
        selectedDirectories.add(directories.context);
        selectedDirectories.add(directories.quickreplies);
        selectedDirectories.add(directories.themes);
        if (directories.fonts) {
            selectedDirectories.add(directories.fonts);
        }
        selectedDirectories.add(directories.movingUI);
        selectedDirectories.add(directories.sysprompt);
        selectedDirectories.add(directories.reasoning);
    }

    if (selection.assets) {
        selectedDirectories.add(directories.assets);
        selectedDirectories.add(directories.files);
        selectedDirectories.add(directories.userImages);
        selectedDirectories.add(directories.comfyWorkflows);
        selectedFiles.add(path.join(directories.root, 'image-metadata.json'));
    }

    if (selection.extensions) {
        selectedDirectories.add(directories.extensions);
    }

    if (selection.globalExtensions && includeGlobalExtensions) {
        selectedDirectories.add(PUBLIC_DIRECTORIES.globalExtensions);
    }

    if (selection.vectors) {
        selectedDirectories.add(directories.vectors);
    }

    return {
        files: [...selectedFiles],
        directories: [...selectedDirectories],
        filteredDirectories,
    };
}

/**
 * Recursively collects regular files under `rootDirectory` whose relative
 * POSIX path satisfies `match`. Symlinks are skipped.
 * @param {string} rootDirectory Absolute directory path
 * @param {(relPosixPath: string) => boolean} match Predicate on relative POSIX path
 * @returns {string[]} Matched absolute file paths
 */
function collectMatchingDirectoryFiles(rootDirectory, match) {
    /** @type {string[]} */
    const matchedFiles = [];
    const walk = (currentDir, relPrefix) => {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink() || isStagingEntryName(entry.name)) {
                continue;
            }
            const fullPath = path.join(currentDir, entry.name);
            const relPosixPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                walk(fullPath, relPosixPath);
            } else if (entry.isFile() && match(relPosixPath)) {
                matchedFiles.push(fullPath);
            }
        }
    };
    walk(rootDirectory, '');
    return matchedFiles;
}

/**
 * Converts an absolute file system path into a stable backup archive path.
 * Paths inside user root remain user-root relative. Paths outside user root
 * (for example global extensions) are stored relative to process cwd.
 * @param {string} rootPath User root path
 * @param {string} targetPath Absolute file or directory path to archive
 * @returns {string} Safe relative archive path
 */
function getBackupArchivePath(rootPath, targetPath) {
    const resolvedRoot = path.resolve(rootPath);
    const resolvedTarget = path.resolve(targetPath);

    const relativeToRoot = path.relative(resolvedRoot, resolvedTarget);
    if (relativeToRoot && !relativeToRoot.startsWith('..') && !path.isAbsolute(relativeToRoot)) {
        return path.posix.normalize(relativeToRoot.split(path.sep).join('/'));
    }

    const relativeToCwd = path.relative(process.cwd(), resolvedTarget);
    if (relativeToCwd && !relativeToCwd.startsWith('..') && !path.isAbsolute(relativeToCwd)) {
        return path.posix.normalize(relativeToCwd.split(path.sep).join('/'));
    }

    return path.posix.normalize(path.basename(resolvedTarget));
}

/**
 * Creates an archive of selected user data.
 * @param {string} handle User handle
 * @param {import('express').Response} response Express response object to write to
 * @param {Record<string, boolean|string|number>} [selectionInput] Backup selection payload
 * @param {{
 *   includeGlobalExtensions?: boolean,
 *   fileName?: string,
 *   onProgress?: (bytesWritten: number) => void,
 *   onComplete?: (bytesWritten: number) => void,
 *   onError?: (error: Error) => void,
 *   onAbort?: (bytesWritten: number) => void,
 *   signal?: AbortSignal | null,
 * }} [options] Additional target options
 * @returns {Promise<void>} Promise that resolves when archive assembly has been queued
 */
export async function createBackupArchive(handle, response, selectionInput = undefined, options = {}) {
    const directories = getUserDirectories(handle);
    const selection = normalizeUserBackupSelection(selectionInput);
    const targets = getUserBackupTargets(directories, selection, options);

    if (targets.files.length === 0 && targets.directories.length === 0 && targets.filteredDirectories.length === 0) {
        throw new Error('At least one backup category must be selected.');
    }

    const externalSignal = options?.signal ?? null;
    if (externalSignal?.aborted || response.destroyed || response.closed || response.writableEnded) {
        options?.onAbort?.(0);
        if (externalSignal?.aborted && !response.destroyed && !response.writableEnded) {
            if (typeof response.listenerCount === 'function' && response.listenerCount('error') === 0) {
                response.once?.('error', () => {});
            }
            response.destroy(new Error('Backup download cancelled by client.'));
        }
        return;
    }

    console.info('Backup requested for', handle, selection);
    const { default: archiver } = await import('archiver');
    const archive = archiver('zip');
    let bytesWritten = 0;
    let settled = false;
    /** @type {import('node:stream').Readable | null} */
    let activeDumpStream = null;

    const byteCounter = new Transform({
        transform(chunk, _encoding, callback) {
            bytesWritten += chunk.length;
            options?.onProgress?.(bytesWritten);
            callback(null, chunk);
        },
    });

    const detachResponseListeners = () => {
        response.off?.('close', onResponseClose);
        response.off?.('finish', onResponseFinish);
        response.off?.('error', onStreamError);
        externalSignal?.removeEventListener?.('abort', onExternalAbort);
    };

    const teardownStreams = () => {
        archive.unpipe(byteCounter);
        byteCounter.unpipe(response);
        if (activeDumpStream) {
            const dumpToDestroy = activeDumpStream;
            activeDumpStream = null;
            if (!dumpToDestroy.destroyed) {
                dumpToDestroy.destroy();
            }
        }
        const activeEntrySource = archive._task?.source;
        archive.abort();
        if (
            activeEntrySource
            && typeof activeEntrySource.destroy === 'function'
            && !activeEntrySource.destroyed
        ) {
            activeEntrySource.destroy();
        }
        if (!archive.destroyed) {
            archive.destroy();
        }
        if (!byteCounter.destroyed) {
            byteCounter.destroy();
        }
    };

    const destroyResponse = (err) => {
        if (typeof response.listenerCount === 'function' && response.listenerCount('error') === 0) {
            response.once?.('error', () => {});
        }
        response.destroy(err);
    };

    const onResponseFinish = () => {
        detachResponseListeners();
        if (!settled) {
            settled = true;
            options?.onComplete?.(Math.max(bytesWritten, archive.pointer()));
        }
    };

    const onResponseClose = () => {
        detachResponseListeners();
        if (!response.writableFinished) {
            teardownStreams();
            if (!settled) {
                settled = true;
                options?.onAbort?.(bytesWritten);
            }
        }
    };

    const onExternalAbort = () => {
        detachResponseListeners();
        teardownStreams();
        if (!settled) {
            settled = true;
            options?.onAbort?.(bytesWritten);
        }
        if (!response.destroyed && !response.writableEnded) {
            destroyResponse(new Error('Backup download cancelled by client.'));
        }
    };

    const onStreamError = (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        detachResponseListeners();
        const wasSettled = settled;
        if (!settled) {
            settled = true;
            options?.onError?.(error);
        }
        teardownStreams();
        if (wasSettled) {
            return;
        }
        if (!response.headersSent) {
            if (!response.destroyed && !response.writableEnded) {
                response.removeHeader?.('Content-Disposition');
                response.removeHeader?.('Content-Type');
                response.status(500).send({ error: error.message });
            }
        } else if (!response.destroyed && !response.writableEnded) {
            destroyResponse(error);
        }
    };

    archive.on('error', onStreamError);
    byteCounter.on('error', onStreamError);
    response.once?.('error', onStreamError);

    // Log archive size when the source stream has been fully drained.
    // Do not force-close the HTTP response here; the pipe lifecycle handles it.
    archive.on('end', function () {
        console.info(`Archive wrote ${archive.pointer()} bytes`);
    });

    response.once?.('finish', onResponseFinish);
    response.once?.('close', onResponseClose);
    externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });

    const attachmentName = (typeof options?.fileName === 'string' && options.fileName.trim())
        ? path.basename(options.fileName.trim())
        : `${handle}-${generateTimestamp()}.zip`;

    // Set the archive name
    response.attachment(attachmentName);

    // Stream directly through the zero-copy byte counter to the HTTP response.
    // @ts-ignore
    archive.pipe(byteCounter).pipe(response);

    try {
        const manifest = {
            schemaVersion: 1,
            createdAt: new Date().toISOString(),
            handle,
            selection,
        };

        archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });

        // When the storage engine is anything other than `fs`, repo data lives in
        // a database rather than on disk. Skip the engine dump entirely for pure
        // filesystem selections; otherwise capture only the selected categories
        // and record them in `_engine_meta.json` so restores intersect accurately.
        const engine = getStorageEngine();
        if (engine.kind !== 'fs') {
            const engineCategories = selectionToEngineCategories(selection);
            if (hasAnyEngineCategory(engineCategories)) {
                const dumpStream = await engine.dumpUser(handle, { categories: engineCategories });
                if (dumpStream != null) {
                    activeDumpStream = dumpStream;
                    dumpStream.on?.('error', onStreamError);
                    if (settled || externalSignal?.aborted || response.destroyed || response.closed || response.writableEnded) {
                        detachResponseListeners();
                        teardownStreams();
                        if (!settled) {
                            settled = true;
                            options?.onAbort?.(bytesWritten);
                        }
                        if (externalSignal?.aborted && !response.destroyed && !response.writableEnded) {
                            destroyResponse(new Error('Backup download cancelled by client.'));
                        }
                        return;
                    }
                    const engineMeta = {
                        engineKind: engine.kind,
                        schemaVersion: 1,
                        createdAt: new Date().toISOString(),
                        handle,
                        categories: engineCategories,
                    };
                    // _engine_meta.json MUST be appended before _engine_dump.bin so
                    // restoreUserBackupArchive's analyze pass observes the meta entry
                    // first when walking the central directory in order.
                    archive.append(JSON.stringify(engineMeta, null, 2), { name: ENGINE_META_ENTRY });
                    archive.append(dumpStream, { name: ENGINE_DUMP_ENTRY });
                }
            }
        }

        for (const filePath of targets.files) {
            if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
                continue;
            }

            const archivePath = getBackupArchivePath(directories.root, filePath);
            archive.file(filePath, { name: archivePath });
        }

        const extensionDirectories = new Set([
            path.resolve(directories.extensions),
            path.resolve(PUBLIC_DIRECTORIES.globalExtensions),
        ]);

        for (const directoryPath of targets.directories) {
            if (!fs.existsSync(directoryPath) || !fs.statSync(directoryPath).isDirectory()) {
                continue;
            }

            const archivePath = getBackupArchivePath(directories.root, directoryPath);
            if (extensionDirectories.has(path.resolve(directoryPath))) {
                appendExtensionDirectoryToArchive(archive, directoryPath, archivePath);
            } else {
                archive.directory(directoryPath, archivePath, (entry) => {
                    if (settled) {
                        entry.callback = undefined;
                        return entry;
                    }
                    const segments = String(entry.name || '').split(/[\\/]+/);
                    return (hasGitMetadataSegment(entry.name) || segments.some(isStagingEntryName)) ? false : entry;
                });
            }
        }

        for (const { directory, match } of targets.filteredDirectories) {
            if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
                continue;
            }

            for (const filePath of collectMatchingDirectoryFiles(directory, match)) {
                const archivePath = getBackupArchivePath(directories.root, filePath);
                archive.file(filePath, { name: archivePath });
            }
        }

        if (settled || externalSignal?.aborted || response.destroyed || response.closed || response.writableEnded) {
            detachResponseListeners();
            teardownStreams();
            if (!settled) {
                settled = true;
                options?.onAbort?.(bytesWritten);
            }
            if (externalSignal?.aborted && !response.destroyed && !response.writableEnded) {
                destroyResponse(new Error('Backup download cancelled by client.'));
            }
            return;
        }

        void archive.finalize().catch(onStreamError);
    } catch (error) {
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        detachResponseListeners();
        teardownStreams();
        if (!settled) {
            settled = true;
            options?.onError?.(normalizedError);
        }
        if (!response.headersSent) {
            response.removeHeader?.('Content-Disposition');
            response.removeHeader?.('Content-Type');
        } else if (!response.destroyed && !response.writableEnded) {
            destroyResponse(normalizedError);
        }
        throw error;
    }
}
