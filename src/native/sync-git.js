import { getNativeBinding, hasNativeCapability } from './binding.js';

/**
 * Returns the native C++20 git/sync binding namespace when available, or `null`
 * when running without a compiled native-core binding.
 *
 * @returns {Record<string, any> | null}
 */
export function getNativeGit() {
    if (!hasNativeCapability('git')) {
        return null;
    }
    const binding = getNativeBinding();
    return binding?.git ?? null;
}

/**
 * Returns true when the C++20 native git/sync engine is active.
 *
 * @returns {boolean}
 */
export function hasNativeGit() {
    return getNativeGit() !== null;
}

/**
 * Parses the tree OID from a raw Git commit object body.
 *
 * @param {Buffer | Uint8Array} commitBody
 * @returns {string}
 */
export function parseCommitTreeOid(commitBody) {
    const text = Buffer.isBuffer(commitBody)
        ? commitBody.toString('utf8')
        : Buffer.from(commitBody).toString('utf8');
    const headerEnd = text.indexOf('\n\n');
    const header = headerEnd === -1 ? text : text.slice(0, headerEnd);
    for (const line of header.split('\n')) {
        if (line.startsWith('tree ')) {
            return line.slice('tree '.length).trim();
        }
    }
    throw new Error('Malformed git commit object: missing tree header');
}
