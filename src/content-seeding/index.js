import fs from 'node:fs';
import path from 'node:path';

import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { serverDirectory } from '../server-directory.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { getNamedDocRepo, getPresetRepo, getSettingsRepo, getWorldInfoRepo } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { color, getConfigValue, setPermissionsSync } from '../util.js';

const contentDirectory = path.join(serverDirectory, 'default/content');
const scaffoldDirectory = path.join(serverDirectory, 'default/scaffold');
const contentIndexPath = path.join(contentDirectory, 'index.json');
const scaffoldIndexPath = path.join(scaffoldDirectory, 'index.json');

/**
 * @typedef {Object} ContentItem
 * @property {string} filename
 * @property {string} type
 * @property {string} [name]
 * @property {string|null} [folder]
 */

/**
 * @typedef {string} ContentType
 * @enum {string}
 */
export const CONTENT_TYPES = {
    SETTINGS: 'settings',
    CHARACTER: 'character',
    SPRITES: 'sprites',
    BACKGROUND: 'background',
    WORLD: 'world',
    AVATAR: 'avatar',
    THEME: 'theme',
    WORKFLOW: 'workflow',
    KOBOLD_PRESET: 'kobold_preset',
    OPENAI_PRESET: 'openai_preset',
    NOVEL_PRESET: 'novel_preset',
    TEXTGEN_PRESET: 'textgen_preset',
    INSTRUCT: 'instruct',
    CONTEXT: 'context',
    MOVING_UI: 'moving_ui',
    QUICK_REPLIES: 'quick_replies',
    SYSPROMPT: 'sysprompt',
    REASONING: 'reasoning',
    ERROR_PAGE: 'error_page',
    STYLESHEET: 'stylesheet',
};

/**
 * @enum {string}
 */
export const CONTENT_SCOPE = {
    USER: 'user',
    GLOBAL: 'global',
};

/**
 * Gets the scope of a content type.
 * @param {CONTENT_TYPES} type Content type
 * @returns {CONTENT_SCOPE} Resolved content scope
 */
function getScopeByType(type) {
    const globalTypes = [
        CONTENT_TYPES.ERROR_PAGE,
        CONTENT_TYPES.STYLESHEET,
    ];
    return globalTypes.includes(type) ? CONTENT_SCOPE.GLOBAL : CONTENT_SCOPE.USER;
}

/**
 * Gets the default presets from the content directory.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns {object[]} Array of default presets
 */
export function getDefaultPresets(directories) {
    try {
        const contentIndex = getContentIndex(CONTENT_SCOPE.USER);
        const presets = [];

        for (const contentItem of contentIndex) {
            if (contentItem.type.endsWith('_preset') || ['instruct', 'context', 'sysprompt', 'reasoning'].includes(contentItem.type)) {
                contentItem.name = path.parse(contentItem.filename).name;
                contentItem.folder = getUserTargetByType(contentItem.type, directories);
                presets.push(contentItem);
            }
        }

        return presets;
    } catch (err) {
        console.warn('Failed to get default presets', err);
        return [];
    }
}

/**
 * Gets a default JSON file from the content directory.
 * @param {string} filename Name of the file to get
 * @returns {object | null} JSON object or null if the file doesn't exist
 */
export function getDefaultPresetFile(filename) {
    try {
        const contentPath = path.join(contentDirectory, filename);

        if (!fs.existsSync(contentPath)) {
            return null;
        }

        const fileContent = fs.readFileSync(contentPath, 'utf8');
        return JSON.parse(fileContent);
    } catch (err) {
        console.warn(`Failed to get default file ${filename}`, err);
        return null;
    }
}

/**
 * @typedef {Object} FsSink Filesystem sink: copy file into `target`.
 * @property {'fs'} kind
 * @property {string} target Target directory.
 *
 * @typedef {Object} RepoSink Repo sink: parse the file as JSON and hand off to `save`.
 * @property {'repo'} kind
 * @property {string} label Repo descriptor used in log messages (e.g. "WorldInfoRepo").
 * @property {() => Promise<boolean>} exists True when a doc with the same basename already lives in the Repo.
 * @property {(json: object, basename: string) => Promise<void>} save Persists the parsed JSON under `basename`.
 *
 * @typedef {Object} UnknownSink Sentinel: type has no defined target.
 * @property {'none'} kind
 *
 * @typedef {FsSink | RepoSink | UnknownSink} ContentSink
 */

/**
 * Resolves a content item to its persistence sink for a single user.
 * @param {string} type Content type from CONTENT_TYPES
 * @param {string} basename Basename of the content file (no extension)
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} handle User handle (last path segment of directories.root)
 * @returns {ContentSink}
 */
function resolveContentSink(type, basename, directories, handle) {
    switch (type) {
        case CONTENT_TYPES.SETTINGS:
            return {
                kind: 'repo',
                label: 'SettingsRepo',
                exists: async () => (await getSettingsRepo().read(handle)).exists
                    || Boolean(directories?.root && fs.existsSync(path.join(directories.root, 'settings.json'))),
                save: async (json) => getSettingsRepo().save(handle, json),
            };
        case CONTENT_TYPES.WORLD:
            return {
                kind: 'repo',
                label: 'WorldInfoRepo',
                exists: async () => (await getWorldInfoRepo().read(handle, basename)).exists,
                save: async (json, name) => getWorldInfoRepo().save(handle, name, json),
            };
        case CONTENT_TYPES.THEME:
            return {
                kind: 'repo',
                label: 'NamedDocRepo[themes]',
                exists: async () => (await getNamedDocRepo().read(handle, 'themes', basename)).exists,
                save: async (json, name) => getNamedDocRepo().save(handle, 'themes', name, json),
            };
        case CONTENT_TYPES.MOVING_UI:
            return {
                kind: 'repo',
                label: 'NamedDocRepo[movingUI]',
                exists: async () => (await getNamedDocRepo().read(handle, 'movingUI', basename)).exists,
                save: async (json, name) => getNamedDocRepo().save(handle, 'movingUI', name, json),
            };
        case CONTENT_TYPES.QUICK_REPLIES:
            return {
                kind: 'repo',
                label: 'NamedDocRepo[quickReplies]',
                exists: async () => (await getNamedDocRepo().read(handle, 'quickReplies', basename)).exists,
                save: async (json, name) => getNamedDocRepo().save(handle, 'quickReplies', name, json),
            };
        case CONTENT_TYPES.KOBOLD_PRESET:
            return {
                kind: 'repo',
                label: 'PresetRepo[kobold]',
                exists: async () => getPresetRepo().exists(handle, 'kobold', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'kobold', name, json),
            };
        case CONTENT_TYPES.OPENAI_PRESET:
            return {
                kind: 'repo',
                label: 'PresetRepo[openai]',
                exists: async () => getPresetRepo().exists(handle, 'openai', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'openai', name, json),
            };
        case CONTENT_TYPES.NOVEL_PRESET:
            return {
                kind: 'repo',
                label: 'PresetRepo[novel]',
                exists: async () => getPresetRepo().exists(handle, 'novel', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'novel', name, json),
            };
        case CONTENT_TYPES.TEXTGEN_PRESET:
            return {
                kind: 'repo',
                label: 'PresetRepo[textgenerationwebui]',
                exists: async () => getPresetRepo().exists(handle, 'textgenerationwebui', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'textgenerationwebui', name, json),
            };
        case CONTENT_TYPES.INSTRUCT:
            return {
                kind: 'repo',
                label: 'PresetRepo[instruct]',
                exists: async () => getPresetRepo().exists(handle, 'instruct', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'instruct', name, json),
            };
        case CONTENT_TYPES.CONTEXT:
            return {
                kind: 'repo',
                label: 'PresetRepo[context]',
                exists: async () => getPresetRepo().exists(handle, 'context', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'context', name, json),
            };
        case CONTENT_TYPES.SYSPROMPT:
            return {
                kind: 'repo',
                label: 'PresetRepo[sysprompt]',
                exists: async () => getPresetRepo().exists(handle, 'sysprompt', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'sysprompt', name, json),
            };
        case CONTENT_TYPES.REASONING:
            return {
                kind: 'repo',
                label: 'PresetRepo[reasoning]',
                exists: async () => getPresetRepo().exists(handle, 'reasoning', basename),
                save: async (json, name) => getPresetRepo().save(handle, 'reasoning', name, json),
            };
        default: {
            const target = getUserTargetByType(type, directories);
            if (!target) return { kind: 'none' };
            return { kind: 'fs', target };
        }
    }
}

/**
 * Seeds content from a content index into a per-content-item sink.
 * @param {ContentItem[]} contentIndex Content index
 * @param {string} contentLogPath Path to the content log file
 * @param {(contentItem: ContentItem) => ContentSink} resolveSink Sink resolver
 * @param {string[]} [forceCategories] List of categories to force check
 * @returns {Promise<boolean>} Whether any content was added
 */
async function seedContent(contentIndex, contentLogPath, resolveSink, forceCategories) {
    assertWritable();
    let anyContentAdded = false;
    const contentLog = getContentLog(contentLogPath);

    for (const contentItem of contentIndex) {
        if (contentLog.includes(contentItem.filename) && !forceCategories?.includes(contentItem.type)) {
            continue;
        }

        if (!contentItem.folder) {
            console.warn(`Content file ${contentItem.filename} has no parent folder`);
            continue;
        }

        const contentPath = path.join(contentItem.folder, contentItem.filename);

        if (!fs.existsSync(contentPath)) {
            console.warn(`Content file ${contentItem.filename} is missing`);
            continue;
        }

        const sink = resolveSink(contentItem);

        if (sink.kind === 'none') {
            console.warn(`Content file ${contentItem.filename} has unknown type ${contentItem.type}`);
            continue;
        }

        if (sink.kind === 'repo') {
            if (typeof sink.exists === 'function' && await sink.exists()) {
                console.info(`Content file ${contentItem.filename} already present in ${sink.label}; skipping`);
                if (!contentLog.includes(contentItem.filename)) {
                    contentLog.push(contentItem.filename);
                }
                continue;
            }
            let json;
            try {
                const raw = fs.readFileSync(contentPath, 'utf8');
                json = JSON.parse(raw);
            } catch (parseErr) {
                console.warn(`Content file ${contentItem.filename} is not valid JSON; skipping`, parseErr);
                continue;
            }
            const basename = path.parse(contentItem.filename).name;
            try {
                await sink.save(json, basename);
            } catch (saveErr) {
                if (saveErr instanceof StorageReadOnlyError) throw saveErr;
                console.warn(`Failed to seed ${contentItem.filename} via ${sink.label}`, saveErr);
                continue;
            }
            contentLog.push(contentItem.filename);
            console.info(`Content file ${contentItem.filename} seeded via ${sink.label}`);
            anyContentAdded = true;
            continue;
        }

        const contentTarget = sink.target;
        const basePath = path.parse(contentItem.filename).base;
        const targetPath = path.join(contentTarget, basePath);
        contentLog.push(contentItem.filename);

        if (fs.existsSync(targetPath)) {
            console.warn(`Content file ${contentItem.filename} already exists in ${contentTarget}`);
            continue;
        }

        fs.mkdirSync(contentTarget, { recursive: true });
        fs.cpSync(contentPath, targetPath, { recursive: true, force: false });
        setPermissionsSync(targetPath);
        console.info(`Content file ${contentItem.filename} copied to ${contentTarget}`);
        anyContentAdded = true;
    }

    writeFileAtomicSync(contentLogPath, contentLog.join('\n'));
    return anyContentAdded;
}

/**
 * Seeds content for a user. Repo-backed types route through their Repo so
 * db-mode users see seeded presets, worlds, and themes; binary types use disk.
 * @param {ContentItem[]} contentIndex Content index
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string[]} [forceCategories] List of categories to force check
 * @returns {Promise<boolean>} Whether any content was added
 */
export async function seedContentForUser(contentIndex, directories, forceCategories) {
    if (!fs.existsSync(directories.root)) {
        fs.mkdirSync(directories.root, { recursive: true });
    }

    const contentLogPath = path.join(directories.root, 'content.log');
    const handle = path.basename(directories.root);
    return seedContent(
        contentIndex,
        contentLogPath,
        (item) => resolveContentSink(item.type, path.parse(item.filename).name, directories, handle),
        forceCategories,
    );
}

/**
 * Seeds global content that is not user-specific, such as error pages.
 * @param {ContentItem[]} contentIndex Content index
 * @returns {Promise<boolean>} Whether any content was added
 */
async function seedGlobalContent(contentIndex) {
    const contentLogPath = path.join(globalThis.DATA_ROOT, 'content.log');
    return seedContent(
        contentIndex,
        contentLogPath,
        (item) => {
            const target = getGlobalTargetByType(item.type);
            if (!target) return { kind: 'none' };
            return { kind: 'fs', target };
        },
    );
}

/**
 * Checks for new content and seeds it for all users.
 * @param {import('../users.js').UserDirectoryList[]} directoriesList List of user directories
 * @param {string[]} [forceCategories=[]] List of categories to force check
 * @returns {Promise<void>}
 */
export async function checkForNewContent(directoriesList, forceCategories = []) {
    try {
        const contentCheckSkip = getConfigValue('skipContentCheck', false, 'boolean');
        if (contentCheckSkip && forceCategories?.length === 0) {
            return;
        }

        const userContentIndex = getContentIndex(CONTENT_SCOPE.USER);
        const globalContentIndex = getContentIndex(CONTENT_SCOPE.GLOBAL);
        let anyContentAdded = false;

        const globalSeedResult = await seedGlobalContent(globalContentIndex);
        if (globalSeedResult) {
            anyContentAdded = true;
        }

        for (const directories of directoriesList) {
            const userSeedResult = await seedContentForUser(userContentIndex, directories, forceCategories);

            if (userSeedResult) {
                anyContentAdded = true;
            }
        }

        if (anyContentAdded && !contentCheckSkip && forceCategories?.length === 0) {
            console.info();
            console.info(`${color.blue('If you don\'t want to receive content updates in the future, set')} ${color.yellow('skipContentCheck')} ${color.blue('to true in the config.yaml file.')}`);
            console.info();
        }
    } catch (err) {
        console.error('Content check failed', err);
    }
}

/**
 * Gets combined content index from the content and scaffold directories.
 * @param {CONTENT_SCOPE} [scope=CONTENT_SCOPE.USER] Scope of content to get
 * @returns {ContentItem[]} Array of content index items
 */
function getContentIndex(scope = CONTENT_SCOPE.USER) {
    const result = [];

    if (fs.existsSync(scaffoldIndexPath)) {
        const scaffoldIndexText = fs.readFileSync(scaffoldIndexPath, 'utf8');
        const scaffoldIndex = JSON.parse(scaffoldIndexText);
        if (Array.isArray(scaffoldIndex)) {
            scaffoldIndex.forEach((item) => {
                item.folder = scaffoldDirectory;
                item.scope = getScopeByType(item.type);
            });
            result.push(...scaffoldIndex);
        }
    }

    if (fs.existsSync(contentIndexPath)) {
        const contentIndexText = fs.readFileSync(contentIndexPath, 'utf8');
        const contentIndex = JSON.parse(contentIndexText);
        if (Array.isArray(contentIndex)) {
            contentIndex.forEach((item) => {
                item.folder = contentDirectory;
                item.scope = getScopeByType(item.type);
            });
            result.push(...contentIndex);
        }
    }

    return result.filter((item) => item.scope === scope);
}

/**
 * Gets content by type and format.
 * @param {string} type Type of content
 * @param {'json'|'string'|'raw'} format Format of content
 * @param {CONTENT_SCOPE} [scope=CONTENT_SCOPE.USER] Scope of content to get
 * @returns {string[]|Buffer[]} Array of content
 */
export function getContentOfType(type, format, scope = CONTENT_SCOPE.USER) {
    const contentIndex = getContentIndex(scope);
    const indexItems = contentIndex.filter((item) => item.type === type && item.folder);
    const files = [];
    for (const item of indexItems) {
        if (!item.folder) {
            continue;
        }
        try {
            const filePath = path.join(item.folder, item.filename);
            const fileContent = fs.readFileSync(filePath);
            switch (format) {
                case 'json':
                    files.push(JSON.parse(fileContent.toString()));
                    break;
                case 'string':
                    files.push(fileContent.toString());
                    break;
                case 'raw':
                    files.push(fileContent);
                    break;
            }
        } catch {
            // Ignore errors
        }
    }
    return files;
}

/**
 * Gets the target directory for the specified asset type.
 * @param {ContentType} type Asset type
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns {string | null} Target directory
 */
export function getUserTargetByType(type, directories) {
    switch (type) {
        case CONTENT_TYPES.SETTINGS:
            return directories.root;
        case CONTENT_TYPES.CHARACTER:
            return directories.characters;
        case CONTENT_TYPES.SPRITES:
            return directories.characters;
        case CONTENT_TYPES.BACKGROUND:
            return directories.backgrounds;
        case CONTENT_TYPES.WORLD:
            return directories.worlds;
        case CONTENT_TYPES.AVATAR:
            return directories.avatars;
        case CONTENT_TYPES.THEME:
            return directories.themes;
        case CONTENT_TYPES.WORKFLOW:
            return directories.comfyWorkflows;
        case CONTENT_TYPES.KOBOLD_PRESET:
            return directories.koboldAI_Settings;
        case CONTENT_TYPES.OPENAI_PRESET:
            return directories.openAI_Settings;
        case CONTENT_TYPES.NOVEL_PRESET:
            return directories.novelAI_Settings;
        case CONTENT_TYPES.TEXTGEN_PRESET:
            return directories.textGen_Settings;
        case CONTENT_TYPES.INSTRUCT:
            return directories.instruct;
        case CONTENT_TYPES.CONTEXT:
            return directories.context;
        case CONTENT_TYPES.MOVING_UI:
            return directories.movingUI;
        case CONTENT_TYPES.QUICK_REPLIES:
            return directories.quickreplies;
        case CONTENT_TYPES.SYSPROMPT:
            return directories.sysprompt;
        case CONTENT_TYPES.REASONING:
            return directories.reasoning;
        default:
            return null;
    }
}

/**
 * Gets the target directory for global content types.
 * @param {CONTENT_TYPES} type Content type
 * @returns {string | null} Target directory
 */
export function getGlobalTargetByType(type) {
    switch (type) {
        case CONTENT_TYPES.ERROR_PAGE:
            return path.join(globalThis.DATA_ROOT, '_errors');
        case CONTENT_TYPES.STYLESHEET:
            return path.join(globalThis.DATA_ROOT, '_css');
        default:
            return null;
    }
}

/**
 * Gets the content log from the content log file.
 * @param {string} contentLogPath Path to the content log file
 * @returns {string[]} Array of content log lines
 */
function getContentLog(contentLogPath) {
    if (!fs.existsSync(contentLogPath)) {
        return [];
    }

    const contentLogText = fs.readFileSync(contentLogPath, 'utf8');
    return contentLogText.split('\n');
}
