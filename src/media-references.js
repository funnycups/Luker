import path from 'node:path';
import { decode } from 'html-entities';

import { isPathUnderParent } from './util.js';

// Format-agnostic: any local image a chat can render must appear as this
// path prefix somewhere in the raw JSONL (message body HTML, extra.*,
// metadata, or HTML comments authored by extensions).
// Quoted occurrences (JSON string values or escaped `\"` inside one) treat
// spaces as part of the filename until the closing quote; double-quoted and
// unquoted paths also allow apostrophes (`Jeanne d'Arc`). Each pass runs
// separately so a quoted JSON string starting with a path cannot hide inline
// references later in the same string, and the negative lookbehind keeps
// external URLs and single-quoted attributes out of the unquoted pass.
const DOUBLE_QUOTED_IMAGE_PATTERN = /(?<=")\/user\/images\/[^\\"<>]+/g;
const SINGLE_QUOTED_IMAGE_PATTERN = /(?<=')\/user\/images\/[^\\'<>]+/g;
const UNQUOTED_IMAGE_PATTERN = /(?<![\w./"'-])\/user\/images\/[^\s"<>\\]+/g;
const TRAILING_PUNCTUATION_PATTERN = /[),;!?>]+$/;
const TRAILING_DECODED_PUNCTUATION_PATTERN = /[),;!?>"']+$/;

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
    const rawMatches = new Set();
    for (const pattern of [DOUBLE_QUOTED_IMAGE_PATTERN, SINGLE_QUOTED_IMAGE_PATTERN, UNQUOTED_IMAGE_PATTERN]) {
        for (const match of rawText.matchAll(pattern)) {
            rawMatches.add(match[0]);
        }
    }
    for (const match of rawMatches) {
        const candidates = [match.replace(TRAILING_PUNCTUATION_PATTERN, '')];
        // Markup escapes `&` and quotes in the path; decode before stripping
        // trailing punctuation so terminal entities like `&quot;` stay intact.
        if (match.includes('&')) {
            candidates.push(decode(match).replace(TRAILING_DECODED_PUNCTUATION_PATTERN, ''));
        }
        for (let candidate of new Set(candidates)) {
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
