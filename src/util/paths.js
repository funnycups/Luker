import path from 'node:path';

/**
 * Takes a path to a client-accessible file in the data folder and converts it to a relative URL segment that the
 * client can fetch it from. This involves stripping the data root path prefix and always using `/` as the separator.
 * @param {string} root The root directory of the user data folder.
 * @param {string} inputPath The path to be converted.
 * @returns The relative URL path from which the client can access the file.
 */
export function clientRelativePath(root, inputPath) {
    const resolvedRoot = path.resolve(root);
    const resolvedInput = path.resolve(inputPath);
    const relativePath = path.relative(resolvedRoot, resolvedInput);

    if (relativePath === '..' || relativePath.startsWith('..' + path.sep) || path.isAbsolute(relativePath)) {
        throw new Error('Input path does not start with the root directory');
    }

    return relativePath ? '/' + relativePath.split(path.sep).join('/') : '';
}

/**
 * Same as `clientRelativePath`, but encodes `#` and `?`, so that names containing them
 * can be used as a URL without being cut into a fragment or a query string.
 * @param {string} root The root directory of the user data folder.
 * @param {string} inputPath The path to be converted.
 * @returns {string} The relative URL path from which the client can access the file.
 */
export function clientRelativeUrl(root, inputPath) {
    return clientRelativePath(root, inputPath).replace(/[#?]/g, encodeURIComponent);
}

/**
 * Checks if a child path is under a parent path.
 * @param {string} parentPath Parent path
 * @param {string} childPath Child path
 * @returns {boolean} Returns true if the child path is under the parent path, false otherwise
 */
export function isPathUnderParent(parentPath, childPath) {
    const normalizedParent = path.normalize(parentPath);
    const normalizedChild = path.normalize(childPath);

    const relativePath = path.relative(normalizedParent, normalizedChild);

    return relativePath !== '..' && !relativePath.startsWith('..' + path.sep) && !path.isAbsolute(relativePath);
}

const GIT_METADATA_SEGMENT_RE = /^\.git[. ]*$/i;

/**
 * Checks whether a single filename or path segment refers to Git metadata
 * (`.git`, case variants on case-insensitive filesystems, or Windows trailing
 * dot/space forms that normalize to `.git`).
 * @param {string} segment Path segment
 * @returns {boolean}
 */
export function isGitMetadataSegment(segment) {
    return typeof segment === 'string' && GIT_METADATA_SEGMENT_RE.test(segment);
}

/**
 * Checks whether a path contains any `.git` metadata segment (either a `.git`
 * directory segment or a `.git` file/gitdir pointer).
 * @param {string} targetPath Path to inspect
 * @returns {boolean}
 */
export function hasGitMetadataSegment(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath) {
        return false;
    }

    return targetPath.split(/[\\/]+/).some(segment => GIT_METADATA_SEGMENT_RE.test(segment));
}

/**
 * Resolves a requested path under a parent directory and rejects path traversal.
 * Unlike filename sanitizers, this preserves platform-legal characters such as
 * `?` or `:` that can exist on Android/Linux file systems.
 * @param {string} parentPath Parent directory path
 * @param {string} requestedPath Requested relative path
 * @returns {string | null} Absolute resolved path when valid, otherwise null
 */
export function resolvePathWithinParent(parentPath, requestedPath) {
    const relativePath = String(requestedPath ?? '');
    if (!relativePath) {
        return null;
    }

    const normalizedParent = path.resolve(parentPath);
    const resolvedChild = path.resolve(normalizedParent, relativePath);
    return isPathUnderParent(normalizedParent, resolvedChild) ? resolvedChild : null;
}

/**
 * Checks if the given request is a file URL.
 * @param {string | URL | Request} request The request to check
 * @return {boolean} Returns true if the request is a file URL, false otherwise
 */
export function isFileURL(request) {
    if (typeof request === 'string') {
        return request.startsWith('file://');
    }
    if (request instanceof URL) {
        return request.protocol === 'file:';
    }
    if (request instanceof Request) {
        return request.url.startsWith('file://');
    }
    return false;
}

/**
 * Gets the URL from the request.
 * @param {string | URL | Request} request The request to get the URL from
 * @return {string} The URL of the request
 */
export function getRequestURL(request) {
    if (typeof request === 'string') {
        return request;
    }
    if (request instanceof URL) {
        return request.href;
    }
    if (request instanceof Request) {
        return request.url;
    }
    throw new TypeError('Invalid request type');
}
