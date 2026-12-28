import path from 'node:path';

import { invalidateAllCharacterCaches } from '../../characters/cache.js';
import { invalidateThumbnail } from '../../media/thumbnails.js';
import { invalidateSkillMemoryIndex } from '../../skills/index-invalidation.js';

/**
 * @typedef {{ handle: string, displayName: string, userRoot: string, directories: Record<string, string>, getEngine?: () => object, selfCallback?: () => ({ scheme: string, port: number, baseUrls: string[] }) | null, getCurrentProfile: () => Promise<{enabled?: boolean, admin?: boolean}|null> }} SyncOwner
 * @typedef {{ beforeSnapshot?: (owner: SyncOwner) => unknown, afterReconcile?: (owner: SyncOwner, report: object) => unknown }} SyncHooks
 */

/** @type {Set<SyncHooks>} */
const HOOKS = new Set();

/** @type {Map<string, { seq: number, lastCategories: string[] }>} */
const LIVE_RECONCILE_STATE = new Map();

const KNOWN_OTHER_PREFIXES = [
    ['skills/', 'skills'],
    ['assets/', 'assets'],
    ['user/files/', 'user-files'],
    ['user/fonts/', 'fonts'],
    ['user/workflows/', 'comfy-workflows'],
    ['user/images/', 'user-images'],
    ['vectors/', 'vectors'],
    ['image-metadata.json', 'image-metadata'],
    ['stats.json', 'stats'],
    ['secrets.json', 'secrets'],
];

const SETTINGS_PREFIXES = [
    'settings.json',
    'OpenAI Settings/',
    'NovelAI Settings/',
    'KoboldAI Settings/',
    'TextGen Settings/',
    'instruct/',
    'context/',
    'sysprompt/',
    'reasoning/',
    'themes/',
    'movingUI/',
    'QuickReplies/',
    'backgrounds/',
    'extensions/',
];

function directoryRelativePrefix(root, targetDir, fallback) {
    if (typeof root === 'string' && typeof targetDir === 'string') {
        const rel = path.relative(root, targetDir).split(path.sep).join('/');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            return rel.endsWith('/') ? rel : `${rel}/`;
        }
    }
    return fallback;
}

function matchesPrefix(normalizedPath, prefix) {
    return prefix.endsWith('/') ? normalizedPath.startsWith(prefix) : normalizedPath === prefix;
}

function classifyReconcileCategories(owner, touched) {
    const root = owner?.directories?.root ?? owner?.userRoot;
    const dirs = owner?.directories ?? {};
    const characterPrefixes = [
        directoryRelativePrefix(root, dirs.characters, 'characters/'),
        directoryRelativePrefix(root, dirs.avatars, 'User Avatars/'),
        directoryRelativePrefix(root, dirs.cardApps, 'card-apps/'),
        directoryRelativePrefix(root, dirs.worlds, 'worlds/'),
    ];
    const groupPrefix = directoryRelativePrefix(root, dirs.groups, 'groups/');
    const globalStatesPrefix = directoryRelativePrefix(root, dirs.states, 'states/');
    const chatPrefixes = [
        directoryRelativePrefix(root, dirs.chats, 'chats/'),
        directoryRelativePrefix(root, dirs.groupChats, 'group chats/'),
    ];
    const settingsPrefixes = [
        ...SETTINGS_PREFIXES,
        directoryRelativePrefix(root, dirs.openAI_Settings, 'OpenAI Settings/'),
        directoryRelativePrefix(root, dirs.novelAI_Settings, 'NovelAI Settings/'),
        directoryRelativePrefix(root, dirs.koboldAI_Settings, 'KoboldAI Settings/'),
        directoryRelativePrefix(root, dirs.textGen_Settings, 'TextGen Settings/'),
        directoryRelativePrefix(root, dirs.instruct, 'instruct/'),
        directoryRelativePrefix(root, dirs.context, 'context/'),
        directoryRelativePrefix(root, dirs.sysprompt, 'sysprompt/'),
        directoryRelativePrefix(root, dirs.reasoning, 'reasoning/'),
        directoryRelativePrefix(root, dirs.themes, 'themes/'),
        directoryRelativePrefix(root, dirs.movingUI, 'movingUI/'),
        directoryRelativePrefix(root, dirs.quickreplies, 'QuickReplies/'),
        directoryRelativePrefix(root, dirs.backgrounds, 'backgrounds/'),
        directoryRelativePrefix(root, dirs.extensions, 'extensions/'),
    ];

    const categories = new Set();
    let hasUnknown = false;

    for (const relPath of touched) {
        if (typeof relPath !== 'string' || !relPath) continue;
        const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (characterPrefixes.some(prefix => matchesPrefix(normalized, prefix))) {
            categories.add('characters');
        } else if (matchesPrefix(normalized, groupPrefix)) {
            categories.add('groups');
        } else if (chatPrefixes.some(prefix => matchesPrefix(normalized, prefix))) {
            categories.add('chats');
        } else if (matchesPrefix(normalized, globalStatesPrefix) || matchesPrefix(normalized, 'states/')) {
            categories.add('global-states');
        } else if (settingsPrefixes.some(prefix => matchesPrefix(normalized, prefix))) {
            categories.add('settings');
        } else {
            const other = KNOWN_OTHER_PREFIXES.find(([prefix]) => matchesPrefix(normalized, prefix));
            if (other) {
                categories.add(other[1]);
            } else {
                hasUnknown = true;
            }
        }
    }

    if (hasUnknown) {
        return ['all'];
    }
    return [...categories];
}

function recordLiveReconcileState(owner, report) {
    if (!owner?.handle || !report) {
        return;
    }
    const touched = [
        ...(Array.isArray(report.written) ? report.written : []),
        ...(Array.isArray(report.deleted) ? report.deleted : []),
    ];
    if (touched.length === 0) {
        return;
    }
    const prev = LIVE_RECONCILE_STATE.get(owner.handle);
    const seq = (prev?.seq ?? 0) + 1;
    const lastCategories = classifyReconcileCategories(owner, touched);
    LIVE_RECONCILE_STATE.set(owner.handle, { seq, lastCategories });
}

/**
 * Returns the monotonically increasing live-reconcile counter and normalized
 * categories of the most recent live reconcile for `handle`.
 *
 * @param {string | null | undefined} handle
 * @returns {{ liveReconcileSeq: number, lastReconcileCategories: string[] }}
 */
export function getLiveReconcileState(handle) {
    if (typeof handle !== 'string' || !handle) {
        return { liveReconcileSeq: 0, lastReconcileCategories: [] };
    }
    const state = LIVE_RECONCILE_STATE.get(handle);
    return {
        liveReconcileSeq: state?.seq ?? 0,
        lastReconcileCategories: state ? [...state.lastCategories] : [],
    };
}

/**
 * Resets tracked live-reconcile sequence state (for a single handle or all handles).
 *
 * @param {string} [handle]
 */
export function resetLiveReconcileState(handle) {
    if (typeof handle === 'string' && handle) {
        LIVE_RECONCILE_STATE.delete(handle);
        return;
    }
    LIVE_RECONCILE_STATE.clear();
}

function invalidateDomainCachesAfterReconcile(owner, report) {
    if (!owner?.handle || !report) {
        return;
    }
    const touched = [
        ...(Array.isArray(report.written) ? report.written : []),
        ...(Array.isArray(report.deleted) ? report.deleted : []),
    ];
    if (touched.length === 0) {
        return;
    }

    const root = owner?.directories?.root ?? owner?.userRoot;
    const charactersDir = owner?.directories?.characters
        || (typeof root === 'string' && root ? path.resolve(root, 'characters') : '');
    const charactersPrefix = directoryRelativePrefix(root, owner?.directories?.characters, 'characters/');
    const avatarsPrefix = directoryRelativePrefix(root, owner?.directories?.avatars, 'User Avatars/');
    const backgroundsPrefix = directoryRelativePrefix(root, owner?.directories?.backgrounds, 'backgrounds/');
    const skillsPrefix = 'skills/';

    const characterFilePaths = new Set();
    const characterAvatars = new Set();
    const thumbnailInvalidations = [];
    let skillsTouched = false;

    for (const relPath of touched) {
        if (typeof relPath !== 'string' || !relPath) {
            continue;
        }
        const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (normalized.startsWith(skillsPrefix)) {
            skillsTouched = true;
        }
        if (normalized.startsWith(charactersPrefix)) {
            const suffix = normalized.slice(charactersPrefix.length);
            if (suffix) {
                const avatar = suffix.split('/')[0];
                if (avatar) {
                    characterAvatars.add(avatar);
                    if (!suffix.includes('/')) {
                        thumbnailInvalidations.push(['avatar', avatar]);
                    }
                }
                if (charactersDir) {
                    characterFilePaths.add(path.resolve(charactersDir, ...suffix.split('/')));
                }
            }
        } else if (normalized.startsWith(avatarsPrefix)) {
            const suffix = normalized.slice(avatarsPrefix.length);
            if (suffix && !suffix.includes('/')) {
                thumbnailInvalidations.push(['persona', suffix]);
            }
        } else if (normalized.startsWith(backgroundsPrefix)) {
            const suffix = normalized.slice(backgroundsPrefix.length);
            if (suffix && !suffix.includes('/')) {
                thumbnailInvalidations.push(['bg', suffix]);
            }
        }
    }

    if (characterFilePaths.size > 0 || characterAvatars.size > 0) {
        invalidateAllCharacterCaches(owner.handle, {
            filePaths: characterFilePaths,
            avatars: characterAvatars,
        });
    }
    if (thumbnailInvalidations.length > 0 && owner?.directories) {
        for (const [type, file] of thumbnailInvalidations) {
            invalidateThumbnail(owner.directories, type, file);
        }
    }
    if (skillsTouched) {
        invalidateSkillMemoryIndex(owner.handle);
    }
}

/**
 * Register hooks that run around every sync cycle. `afterReconcile` runs
 * under the shadow and writer locks, so it must not take either.
 *
 * @param {SyncHooks} hooks
 * @returns {() => void} unregisters the hooks
 */
export function registerSyncHooks(hooks) {
    const entry = { ...hooks };
    HOOKS.add(entry);
    return () => { HOOKS.delete(entry); };
}

registerSyncHooks({
    afterReconcile: invalidateDomainCachesAfterReconcile,
});

async function runEach(name, args) {
    for (const hooks of [...HOOKS]) {
        if (typeof hooks[name] !== 'function') continue;
        try {
            await hooks[name](...args);
        } catch (error) {
            console.error('[sync] sync hook failed', error);
        }
    }
}

/**
 * @param {SyncOwner} owner
 */
export function runBeforeSnapshot(owner) {
    return runEach('beforeSnapshot', [owner]);
}

/**
 * @param {SyncOwner} owner
 * @param {object} report
 */
export function runAfterReconcile(owner, report) {
    recordLiveReconcileState(owner, report);
    return runEach('afterReconcile', [owner, report]);
}
