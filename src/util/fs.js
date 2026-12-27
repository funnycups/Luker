import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import mime from 'mime-types';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { MEDIA_REQUEST_TYPE } from '../constants.js';
import { getConfigValue } from './config.js';
import { isPathUnderParent } from './paths.js';

/**
 * Ensures a directory exists, creating it if necessary.
 * @param {string} dirPath Path to the directory
 * @returns {boolean} True if the directory exists or was created, false on error
 */
export function ensureDirectory(dirPath) {
    try {
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
        } else if (!fs.statSync(dirPath).isDirectory()) {
            console.warn(`ensureDirectory: Path ${dirPath} exists and is not a directory.`);
            return false;
        }
        return true;
    } catch (error) {
        console.error(`ensureDirectory: Failed to prepare directory ${dirPath}`, error);
        return false;
    }
}

/**
 * Remove old backups with the given prefix from a specified directory.
 * @param {string} directory The root directory to remove backups from.
 * @param {string} prefix File prefix to filter backups by.
 * @param {number?} limit Maximum number of backups to keep. If null, the limit is determined by the `backups.common.numberOfBackups` config value.
 */
export function removeOldBackups(directory, prefix, limit = null) {
    const MAX_BACKUPS = limit ?? Number(getConfigValue('backups.common.numberOfBackups', 50, 'number'));

    // A negative or non-numeric limit means "keep everything". Guard against it here
    // as well, so a bad config value can never wipe the backup directory.
    if (!Number.isFinite(MAX_BACKUPS) || MAX_BACKUPS < 0) {
        return;
    }

    // Backup file names embed a zero-padded YYYYMMDD-HHmmss timestamp, so sorting
    // by that suffix is equivalent to sorting by creation time. This avoids a
    // statSync call per file on every single backup write.
    // The strict pattern guarantees this function can never delete a file that is not
    // a timestamped backup of this exact prefix, even if callers pass a short prefix.
    const backupPattern = new RegExp(`^${escapeRegExp(prefix)}.*\\d{8}-\\d{6}\\.(?:json|jsonl)$`);
    const files = fs.readdirSync(directory).filter(f => backupPattern.test(f));
    if (files.length > MAX_BACKUPS) {
        files.sort((a, b) => getBackupTimestamp(b).localeCompare(getBackupTimestamp(a), 'en'));

        for (const file of files.slice(MAX_BACKUPS)) {
            try {
                fs.unlinkSync(path.join(directory, file));
            } catch (error) {
                console.error(`Failed to remove old backup ${file}:`, error.message);
            }
        }
    }
}

/**
 * Escapes a string so it can be embedded in a regular expression as a literal.
 * @param {string} value Raw string
 * @returns {string} Escaped string
 */
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extracts the sortable timestamp suffix from a backup file name.
 * @param {string} fileName Backup file name
 * @returns {string} Timestamp (YYYYMMDD-HHmmss) or the file name if it cannot be parsed
 */
function getBackupTimestamp(fileName) {
    const match = fileName.match(/(\d{8}-\d{6})(?:\.[^.]+)?$/);
    return match ? match[1] : fileName;
}

/**
 * Get a list of images in a directory.
 * @param {string} directoryPath Path to the directory containing the images
 * @param {'name' | 'date'} sortBy Sort images by name or date
 * @param {number} type Bitwise flag representing media types to include
 * @returns {string[]} List of image file names
 */
export function getImages(directoryPath, sortBy = 'name', type = MEDIA_REQUEST_TYPE.IMAGE) {
    const files = fs
        .readdirSync(directoryPath, { withFileTypes: true })
        .filter(dirent => dirent.isFile())
        .map(dirent => dirent.name)
        .filter(file => {
            const fileType = mime.lookup(file);
            if (!fileType) {
                return false;
            }
            if ((type & MEDIA_REQUEST_TYPE.IMAGE) && fileType.startsWith('image/')) {
                return true;
            }
            if ((type & MEDIA_REQUEST_TYPE.VIDEO) && fileType.startsWith('video/')) {
                return true;
            }
            if ((type & MEDIA_REQUEST_TYPE.AUDIO) && fileType.startsWith('audio/')) {
                return true;
            }
            return false;
        });

    switch (sortBy) {
        case 'name':
            return files.sort(Intl.Collator().compare);
        case 'date': {
            const mtimes = new Map();
            for (const file of files) {
                try {
                    mtimes.set(file, fs.statSync(path.join(directoryPath, file)).mtimeMs);
                } catch (err) {
                    if (err?.code !== 'ENOENT') {
                        throw err;
                    }
                    mtimes.set(file, 0);
                }
            }
            return files.sort((a, b) => mtimes.get(a) - mtimes.get(b));
        }
        default:
            return files;
    }
}

/**
 * A 'safe' version of `fs.readFileSync()`. Returns the contents of a file if it exists, falling back to a default value if not.
 * @param {string} filePath Path of the file to be read.
 * @param {Parameters<typeof fs.readFileSync>[1]} options Options object to pass through to `fs.readFileSync()` (default: `{ encoding: 'utf-8' }`).
 * @returns The contents at `filePath` if it exists, or `null` if not.
 */
export function safeReadFileSync(filePath, options = { encoding: 'utf-8' }) {
    if (fs.existsSync(filePath)) return fs.readFileSync(filePath, options);
    return null;
}

/**
 * Sets the permissions of a file or directory to be writable.
 * @param {string} targetPath Path to the file or directory
 */
export function setPermissionsSync(targetPath) {
    /**
     * Appends writable permission to the file mode.
     * @param {string} filePath Path to the file
     * @param {fs.Stats} stats File stats
     */
    function appendWritablePermission(filePath, stats) {
        const currentMode = stats.mode;
        const newMode = currentMode | 0o200;
        if (newMode != currentMode) {
            fs.chmodSync(filePath, newMode);
        }
    }

    try {
        const stats = fs.statSync(targetPath);

        if (stats.isDirectory()) {
            appendWritablePermission(targetPath, stats);
            const files = fs.readdirSync(targetPath);

            files.forEach((file) => {
                setPermissionsSync(path.join(targetPath, file));
            });
        } else {
            appendWritablePermission(targetPath, stats);
        }
    } catch (error) {
        console.error(`Error setting write permissions for ${targetPath}:`, error);
    }
}

/**
 * Writes to a file, creating it's parent directories if needed.
 * @param {string} filePath
 * @param {string} data
 */
export function tryWriteFileSync(filePath, data) {
    const directory = path.dirname(filePath);
    //Ensure the directory exists.
    if (!fs.existsSync(directory)) {
        fs.mkdirSync(directory, { recursive: true });
    }
    writeFileAtomicSync(filePath, data, 'utf8');
}

/**
 * Attempts to read a file as utf8.
 * @param {string} filePath
 * @returns {string|null}
 */
export function tryReadFileSync(filePath) {
    try {
        if (fs.existsSync(filePath)) {
            return fs.readFileSync(filePath, 'utf8');
        }
    } catch (error) {
        console.error(`Error reading ${filePath}: ${error.message}`);
    }
    return null;
}

/**
 * Attempts to delete a file.
 * @param {string} filePath Target file.
 * @returns {boolean} Returns true if the file was found and deleted.
 */
export function tryDeleteFile(filePath) {
    if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.info(`Deleted file: ${filePath}`);
        return true;
    } else {
        console.error(`File not found '${filePath}'`);
        return false;
    }
}

/**
 * Reads the first line of a file asynchronously. The file is closed again when the promise settles, because Windows
 * can't replace a file that is still open.
 * @param {string} filePath Path to the file
 * @returns {Promise<string>} The first line of the file, empty if the file is empty
 */
export async function readFirstLine(filePath) {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const closed = new Promise(resolve => stream.once('close', resolve));
    try {
        for await (const line of readline.createInterface({ input: stream })) {
            return line;
        }
        return '';
    } finally {
        stream.destroy();
        await closed;
    }
}

/**
 * Resolves a file inside a directory to its real location on disk, following links.
 * @param {string} directoryPath Directory the file belongs to. May be a link itself.
 * @param {string} relativePath Path of the file, relative to the directory
 * @returns {{root: string, file: string}?} The real directory and the file path relative to it.
 * Null if the file does not exist, or if its real location is not inside the directory.
 */
export function resolveFileInDirectory(directoryPath, relativePath) {
    try {
        const root = fs.realpathSync(directoryPath);
        const file = fs.realpathSync(path.join(directoryPath, relativePath));
        return isPathUnderParent(root, file) ? { root, file: path.relative(root, file) } : null;
    } catch {
        return null;
    }
}

/**
 * Checks whether a directory tree contains any symbolic link entries.
 * Resolves dirPath first so an operator-symlinked root (e.g. a mounted volume) is permitted.
 * @param {string} dirPath Directory to inspect
 * @returns {boolean} True if any entry inside dirPath is a symbolic link
 */
export function hasSymbolicLinks(dirPath) {
    const rootPath = fs.realpathSync(dirPath);
    const stack = [rootPath];

    while (stack.length > 0) {
        const current = /** @type {string} */ (stack.pop());
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) {
                return true;
            }
            if (entry.isDirectory()) {
                stack.push(path.join(current, entry.name));
            }
        }
    }

    return false;
}

/**
 * Resolves a static asset path inside a third-party extension folder.
 * The extensions root and the top-level extension folder may be operator-created symlinks
 * (such as a mounted volume or a linked development checkout), while symbolic links and
 * dot-prefixed segments (such as `.git` or `.env`) inside the extension folder are rejected
 * without dereferencing their targets.
 * @param {string} directory Extensions root directory
 * @param {string} filePath Request path relative to directory
 * @returns {{ status: 'ok', path: string } | { status: 'forbidden' } | { status: 'missing' }}
 */
export function resolveExtensionFile(directory, filePath) {
    const segments = String(filePath).split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0 || segments.some(s => s.startsWith('.'))) {
        return { status: 'forbidden' };
    }

    const lexicalPath = path.join(directory, ...segments);
    if (!isPathUnderParent(directory, path.resolve(lexicalPath))) {
        return { status: 'forbidden' };
    }

    const extDir = path.join(directory, segments[0]);
    try {
        fs.lstatSync(extDir);
    } catch (error) {
        return error?.code === 'ENOENT' ? { status: 'missing' } : { status: 'forbidden' };
    }

    if (segments.length < 2) {
        return { status: 'forbidden' };
    }

    let extensionRoot;
    try {
        extensionRoot = fs.realpathSync(extDir);
        if (!fs.statSync(extensionRoot).isDirectory()) {
            return { status: 'forbidden' };
        }
    } catch {
        return { status: 'forbidden' };
    }

    let current = extensionRoot;
    for (let i = 1; i < segments.length; i++) {
        current = path.join(current, segments[i]);
        let stat;
        try {
            stat = fs.lstatSync(current);
        } catch (error) {
            return (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
                ? { status: 'missing' }
                : { status: 'forbidden' };
        }

        if (stat.isSymbolicLink()) {
            return { status: 'forbidden' };
        }

        const isLast = i === segments.length - 1;
        if (isLast ? !stat.isFile() : !stat.isDirectory()) {
            return { status: 'forbidden' };
        }
    }

    try {
        const realPath = fs.realpathSync(current);
        if (realPath === extensionRoot || !isPathUnderParent(extensionRoot, realPath)) {
            return { status: 'forbidden' };
        }
        return { status: 'ok', path: realPath };
    } catch {
        return { status: 'forbidden' };
    }
}
