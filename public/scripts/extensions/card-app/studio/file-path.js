/** Encode a filename as a lodash-compatible bracket path without changing it. */
export function cardAppFileEditPath(filePath) {
    return `files[${JSON.stringify(String(filePath))}]`;
}

export function parseCardAppFilePath(opPath) {
    const path = String(opPath || '');
    if (path.startsWith('files[') && path.endsWith(']')) {
        const decoded = JSON.parse(path.slice(6, -1));
        if (typeof decoded !== 'string') {
            throw new Error(`Invalid CardApp file edit path: ${path}`);
        }
        return decoded;
    }
    return path;
}

/**
 * Encode each slash-delimited segment of a CardApp relative file path so nested
 * subdirectories preserve `/` boundaries on wildcard backend routes.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function encodeCardAppFilePath(filePath) {
    return String(filePath).split('/').map(encodeURIComponent).join('/');
}
