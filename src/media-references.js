import path from 'node:path';
import { decode } from 'html-entities';

import { isPathUnderParent } from './util.js';

// Format-agnostic: any local image a chat can render must appear as this
// path prefix somewhere in the raw JSONL (message body HTML, extra.*,
// metadata, or HTML comments authored by extensions).
// Quoted occurrences (JSON string values or escaped `\"` inside one) treat
// spaces as part of the filename until the closing quote; unquoted matches
// stop at whitespace or markup characters. The negative lookbehind keeps
// `/user/images/...` substrings of external URLs out of the results.
const LOCAL_IMAGE_PATTERN = /(?:(?<=["'])\/user\/images\/[^\\"']+)|(?<![\w./-])\/user\/images\/[^\s"'<>\\]+/g;
// Double-quoted and unquoted paths can also contain an apostrophe (`Jeanne d'Arc`).
const APOSTROPHE_IMAGE_PATTERN = /(?:(?<=")\/user\/images\/[^\\"]+)|(?<![\w./-])\/user\/images\/[^\s"<>\\]+/g;
const TRAILING_PUNCTUATION_PATTERN = /[),;!?>]+$/;

/**
 * Extracts unique client-relative media paths from raw chat text.
 * @param {string} rawText Raw JSONL content (or any text containing references)
 * @returns {string[]} Client-relative paths starting with /user/images/
 */
export function extractLocalMediaPaths(rawText) {
    if (typeof rawText !== 'string' || !rawText) {
        return [];
    }
    const found = new Set();
    const matches = [...rawText.matchAll(LOCAL_IMAGE_PATTERN), ...rawText.matchAll(APOSTROPHE_IMAGE_PATTERN)];
    for (const match of new Set(matches.map(x => x[0]))) {
        const text = match.replace(TRAILING_PUNCTUATION_PATTERN, '');
        // Markup escapes `&` and quotes in the path, plain fields do not.
        for (let candidate of new Set([text, decode(text)])) {
            try {
                candidate = decodeURIComponent(candidate);
            } catch { /* keep the raw form when it is not valid percent-encoding */ }
            if (!candidate.startsWith('/user/images/')) {
                continue;
            }
            found.add(candidate);
        }
    }
    return [...found];
}

/**
 * Resolves a client-relative path to its absolute disk path, refusing
 * anything that escapes the user's images directory.
 * @param {string} userRoot Absolute user root directory
 * @param {string} clientPath Client-relative path (e.g. /user/images/x/y.png)
 * @returns {string|null}
 */
export function resolveUserImagePath(userRoot, clientPath) {
    if (typeof clientPath !== 'string' || !clientPath.startsWith('/user/images/')) {
        return null;
    }
    const diskPath = path.normalize(path.join(userRoot, clientPath));
    if (!isPathUnderParent(path.join(userRoot, 'user', 'images'), diskPath)) {
        return null;
    }
    return diskPath;
}
