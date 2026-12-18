import path from 'node:path';
import fs from 'node:fs';
import http2 from 'node:http2';
import process from 'node:process';
import { Readable } from 'node:stream';
import { Buffer } from 'node:buffer';
import { promises as dnsPromise } from 'node:dns';
import os from 'node:os';
import crypto from 'node:crypto';
import readline from 'node:readline';

import yaml from 'yaml';
import { sync as commandExistsSync } from 'command-exists';
import _ from 'lodash';
import yauzl from 'yauzl';
import mime from 'mime-types';
import { CheckRepoActions, default as simpleGit } from 'simple-git';
import chalk from 'chalk';
import bytes from 'bytes';
import isDocker from 'is-docker';
import ipaddr from 'ipaddr.js';
import { LOG_LEVELS, CHAT_COMPLETION_SOURCES, MEDIA_REQUEST_TYPE } from './constants.js';
import { serverDirectory } from './server-directory.js';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { isFirefox } from './express-common.js';
import { checkForUpdates, detectNpmGlobalPrefix, resolveGitRemoteAndDefaultBranch } from './updater.js';
import { compareSemver } from './semver.js';
import { parseNpmDevVersion } from '../public/scripts/util/version-display.js';

/**
 * Parsed config object.
 */
let CACHED_CONFIG = null;
let CONFIG_PATH = null;

/**
 * Converts a configuration key to an environment variable key.
 * @param {string} key Configuration key
 * @returns {string} Environment variable key
 * @example keyToEnv('extensions.models.speechToText') // 'SILLYTAVERN_EXTENSIONS_MODELS_SPEECHTOTEXT'
 */
export const keyToEnv = (key) => 'SILLYTAVERN_' + String(key).toUpperCase().replace(/\./g, '_');

/**
 * Converts a configuration key to a Luker-prefixed environment variable key.
 * @param {string} key Configuration key
 * @returns {string} Environment variable key
 * @example keyToLukerEnv('disableUpdateCheck') // 'LUKER_DISABLEUPDATECHECK'
 */
export const keyToLukerEnv = (key) => 'LUKER_' + String(key).toUpperCase().replace(/\./g, '_');

/**
 * Upper-cases a key and splits camelCase word boundaries into underscores.
 * @param {string} key Configuration key
 * @returns {string} Snake-case environment variable suffix
 */
const toSnakeCaseEnv = (key) => String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/\./g, '_');

/**
 * Returns every environment variable name accepted for a configuration key,
 * in precedence order. Both the compact spelling and a snake_case spelling
 * that splits camelCase word boundaries are accepted, under the LUKER_ and
 * SILLYTAVERN_ prefixes; the LUKER_ forms win when more than one name is set.
 * @param {string} key Configuration key
 * @returns {string[]} Accepted environment variable names
 * @example getConfigEnvKeys('disableUpdateCheck')
 * // ['LUKER_DISABLEUPDATECHECK', 'LUKER_DISABLE_UPDATE_CHECK', 'SILLYTAVERN_DISABLEUPDATECHECK', 'SILLYTAVERN_DISABLE_UPDATE_CHECK']
 */
export function getConfigEnvKeys(key) {
    return [...new Set([
        keyToLukerEnv(key),
        `LUKER_${toSnakeCaseEnv(key)}`,
        keyToEnv(key),
        `SILLYTAVERN_${toSnakeCaseEnv(key)}`,
    ])];
}

/**
 * Set the config file path.
 * @param {string} configFilePath Path to the config file
 */
export function setConfigFilePath(configFilePath) {
    if (CONFIG_PATH !== null) {
        console.error(color.red('Config file path already set. Please restart the server to change the config file path.'));
    }
    CONFIG_PATH = path.resolve(configFilePath);
}

/**
 * Returns the resolved config file path.
 * @returns {string|null} Absolute config path
 */
export function getConfigFilePath() {
    return CONFIG_PATH;
}

/**
 * Returns the config object from the config.yaml file.
 * @returns {object} Config object
 */
export function getConfig() {
    if (CONFIG_PATH === null) {
        console.trace();
        console.error(color.red('No config file path set. Please set the config file path using setConfigFilePath().'));
        process.exit(1);
    }
    if (CACHED_CONFIG) {
        return CACHED_CONFIG;
    }
    if (!fs.existsSync(CONFIG_PATH)) {
        console.error(color.red('No config file found. Please create a config.yaml file. The default config file can be found in the /default folder.'));
        console.error(color.red('The program will now exit.'));
        process.exit(1);
    }

    try {
        const config = yaml.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        CACHED_CONFIG = config;
        return config;
    } catch (error) {
        console.error(color.red('FATAL: Failed to read config.yaml. Please check the file for syntax errors.'));
        console.error(error.message);
        process.exit(1);
    }
}

/**
 * Returns the value for the given key from the config object.
 * Environment variables are checked first, under both the SILLYTAVERN_ and
 * LUKER_ prefixes; the LUKER_ forms win when more than one is set. Both the
 * compact spelling and a snake_case spelling that splits camelCase word
 * boundaries are accepted, so `disableUpdateCheck` can be set as
 * LUKER_DISABLEUPDATECHECK or LUKER_DISABLE_UPDATE_CHECK.
 * @param {string} key - Key to get from the config object
 * @param {any} defaultValue - Default value to return if the key is not found
 * @param {'number'|'boolean'|null} typeConverter - Type to convert the value to
 * @returns {any} Value for the given key
 */
export function getConfigValue(key, defaultValue = null, typeConverter = null) {
    function _getValue() {
        for (const envKey of getConfigEnvKeys(key)) {
            if (envKey in process.env) {
                const needsJsonParse = defaultValue && typeof defaultValue === 'object';
                const envValue = process.env[envKey];
                return needsJsonParse ? (tryParse(envValue) ?? defaultValue) : envValue;
            }
        }
        const config = getConfig();
        return _.get(config, key, defaultValue);
    }

    const value = _getValue();
    switch (typeConverter) {
        case 'number':
            return isNaN(parseFloat(value)) ? defaultValue : parseFloat(value);
        case 'boolean':
            return toBoolean(value);
        default:
            return value;
    }
}

/**
 * Encodes the Basic Auth header value for the given user and password.
 * @param {string} auth username:password
 * @returns {string} Basic Auth header value
 */
export function getBasicAuthHeader(auth) {
    const encoded = Buffer.from(`${auth}`).toString('base64');
    return `Basic ${encoded}`;
}

export function isUpdateCheckDisabled() {
    return getConfigValue('disableUpdateCheck', false, 'boolean');
}

const SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Normalizes a git revision string, shortening full 40-char SHAs to the
 * 9-char short revision length used by git in this repository.
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeGitRevision(raw) {
    const trimmed = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
    if (!trimmed) {
        return null;
    }
    return /^[0-9a-f]{40}$/i.test(trimmed) ? trimmed.slice(0, 9) : trimmed;
}

/**
 * Picks the highest SemVer tag from `git tag --points-at HEAD` output.
 * @param {string} rawTagList
 * @returns {string | null}
 */
function selectHighestSemverTag(rawTagList) {
    const candidates = String(rawTagList || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(tag => SEMVER_TAG_RE.test(tag));
    if (candidates.length === 0) {
        return null;
    }
    candidates.sort((a, b) => compareSemver(b, a));
    return candidates[0];
}

/**
 * Reads optional git metadata injected at container build time via environment
 * variables when `.git` is unavailable. Full 40-char SHAs are normalized to
 * the 9-char short revision length used by git in this repository.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {{ gitRevision: string | null, gitBranch: string | null }}
 */
export function resolveEnvGitMetadata(env = process.env) {
    const gitRevision = normalizeGitRevision(env?.LUKER_GIT_REVISION || '');
    const gitBranch = String(env?.LUKER_GIT_BRANCH || '').trim() || null;
    return { gitRevision, gitBranch };
}

/**
 * Reads baked `.luker-build-meta.json` produced by packaged builds when `.git`
 * is unavailable. Full 40-char SHAs are normalized to 9 chars.
 * @param {string} [dir=serverDirectory]
 * @returns {{ gitRevision: string | null, gitBranch: string | null }}
 */
export function resolveBuildMetadata(dir = serverDirectory) {
    if (!dir) {
        return { gitRevision: null, gitBranch: null };
    }
    try {
        const metaPath = path.join(dir, '.luker-build-meta.json');
        if (!fs.existsSync(metaPath)) {
            return { gitRevision: null, gitBranch: null };
        }
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const gitRevision = typeof parsed?.gitRevision === 'string'
            ? normalizeGitRevision(parsed.gitRevision)
            : null;
        const gitBranch = typeof parsed?.gitBranch === 'string'
            ? (parsed.gitBranch.trim() || null)
            : null;
        return { gitRevision, gitBranch };
    } catch {
        return { gitRevision: null, gitBranch: null };
    }
}

/**
 * Returns the version of the running instance. Get the version from package.json and git metadata.
 * Also returns the agent string for the Horde API.
 * `pkgVersion` keeps the SillyTavern contract third-party code reads from /version: it is the
 * SillyTavern compatibility version, not the fork version. The fork version is `lukerVersion`.
 * Performs only local reads; use checkRemoteVersion() for the upstream tag comparison.
 * Does not read config.yaml, so it is safe to call before setConfigFilePath(), e.g. from webpack.config.js.
 * @param {{ baseDir?: string, env?: NodeJS.ProcessEnv, isDockerRuntime?: boolean }} [options]
 * @returns {Promise<{agent: string, compatAgent: string, stCompatVersion: string, pkgVersion: string, lukerVersion: string, packageName: string | null, gitRevision: string | null, gitBranch: string | null, commitDate: string | null, isDocker: boolean, isNpmPackage: boolean, isGitRepo: boolean, gitTag: string | null, defaultBranch: string | null, gitManageable: boolean, deploymentKind: 'docker' | 'git' | 'npm' | 'packaged'}>} Version info object
 */
export async function getVersion({ baseDir = serverDirectory, env = process.env, isDockerRuntime = isDocker() } = {}) {
    let lukerVersion = 'UNKNOWN';
    let packageName = null;
    let gitRevision = null;
    let gitBranch = null;
    let commitDate = null;
    let isGitRepo = false;
    let gitTag = null;
    let defaultBranch = null;

    try {
        const pkgJson = JSON.parse(fs.readFileSync(path.join(baseDir, 'package.json'), 'utf8'));
        lukerVersion = pkgJson.version;
        packageName = typeof pkgJson.name === 'string' ? pkgJson.name : null;
        if (commandExistsSync('git')) {
            const git = simpleGit({ baseDir });
            try {
                isGitRepo = await git.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
                if (!isGitRepo && await git.checkIsRepo(CheckRepoActions.TREE)) {
                    const toplevel = String(await git.revparse(['--show-toplevel']) || '').trim();
                    if (toplevel && fs.realpathSync(toplevel) === fs.realpathSync(baseDir)) {
                        isGitRepo = true;
                    }
                }
            } catch {
                isGitRepo = false;
            }

            if (isGitRepo) {
                try {
                    gitRevision = (await git.revparse(['--short', 'HEAD'])).trim() || null;
                    try {
                        const headRef = (await git.raw(['symbolic-ref', 'HEAD'])).trim();
                        gitBranch = headRef.startsWith('refs/heads/')
                            ? (headRef.slice('refs/heads/'.length) || 'HEAD')
                            : (headRef || 'HEAD');
                    } catch {
                        gitBranch = gitRevision ? 'HEAD' : null;
                    }
                    commitDate = gitRevision ? await git.show(['-s', '--format=%ci', gitRevision]) : null;
                } catch {
                    // Unborn HEAD or missing commit metadata. Continue with partial git identity.
                }

                try {
                    const rawTags = await git.raw(['tag', '--points-at', 'HEAD']);
                    gitTag = selectHighestSemverTag(rawTags);
                } catch {
                    gitTag = null;
                }

                try {
                    const resolvedGit = await resolveGitRemoteAndDefaultBranch(git, {
                        currentBranch: gitBranch,
                        repositoryField: pkgJson?.repository,
                    });
                    defaultBranch = resolvedGit.defaultBranch;
                } catch {
                    defaultBranch = 'release';
                }
            }
        }
    } catch {
        // suppress exception
    }

    if (!gitRevision || !gitBranch) {
        const envMeta = resolveEnvGitMetadata(env);
        if (!gitRevision) gitRevision = envMeta.gitRevision;
        if (!gitBranch) gitBranch = envMeta.gitBranch;
    }

    if (!isGitRepo && (!gitRevision || !gitBranch)) {
        const buildMeta = resolveBuildMetadata(baseDir);
        if (!gitRevision) gitRevision = buildMeta.gitRevision;
        if (!gitBranch) gitBranch = buildMeta.gitBranch;
    }

    if (!isGitRepo && (!gitRevision || !gitBranch)) {
        const devMeta = parseNpmDevVersion(lukerVersion);
        if (devMeta) {
            if (!gitRevision) gitRevision = normalizeGitRevision(devMeta.sha);
            if (!gitBranch) gitBranch = 'dev';
        }
    }

    const stCompatVersion = String(env?.LUKER_ST_COMPAT_VERSION || '1.19.1').trim() || '1.19.1';
    const agent = `Luker:${lukerVersion}:Cohee#1207`;
    const compatAgent = `Luker:${stCompatVersion}:Cohee#1207`;
    const isNpmPackage = !isDockerRuntime
        && !isGitRepo
        && (Boolean(detectNpmGlobalPrefix(baseDir, packageName)) || globalThis.FORCE_GLOBAL_MODE === true);
    const gitManageable = !isDockerRuntime && isGitRepo;
    const deploymentKind = isDockerRuntime
        ? 'docker'
        : isGitRepo
            ? 'git'
            : isNpmPackage
                ? 'npm'
                : 'packaged';

    return {
        agent,
        compatAgent,
        stCompatVersion,
        pkgVersion: stCompatVersion,
        lukerVersion,
        packageName,
        gitRevision,
        gitBranch,
        commitDate: commitDate?.trim() ?? null,
        isDocker: isDockerRuntime,
        isNpmPackage,
        isGitRepo,
        gitTag,
        defaultBranch,
        gitManageable,
        deploymentKind,
    };
}

/**
 * Checks the newest published release and determines if an update is available.
 * Returns immediately, without touching the network, when the check is disabled via
 * the disableUpdateCheck configuration key or its LUKER_ / SILLYTAVERN_ environment
 * override. A failed probe resolves to a failure marker instead of rejecting.
 * @param {{ includePrerelease?: boolean, ring?: 'release' | 'prerelease' | 'dev' }} [options]
 * @returns {Promise<{isLatest: boolean, updateCheckDisabled?: boolean, updateCheckFailed?: boolean, updateCheckError?: string, tagName?: string, htmlUrl?: string}>} Update info
 */
export async function checkRemoteVersion({ includePrerelease = false, ring = undefined } = {}) {
    if (isUpdateCheckDisabled()) {
        return { isLatest: true, updateCheckDisabled: true };
    }

    const versionInfo = await getVersion();
    const resolvedRing = ring ?? (includePrerelease ? 'prerelease' : 'release');
    const result = await checkForUpdates({
        ring: resolvedRing,
        manual: false,
        versionInfo,
        updateCheckDisabled: false,
    });

    if (result.updateCheckDisabled) {
        return { isLatest: true, updateCheckDisabled: true };
    }

    if (result.updateCheckFailed) {
        return {
            isLatest: true,
            updateCheckFailed: true,
            updateCheckError: result.updateCheckError,
        };
    }

    if (!result.target?.tagName) {
        return { isLatest: result.isLatest };
    }

    return {
        isLatest: result.isLatest,
        tagName: result.target.tagName,
        ...(result.target.htmlUrl ? { htmlUrl: result.target.htmlUrl } : {}),
    };
}

/**
 * Clears the config cache and reloads it from disk.
 * @returns {object} Config object
 */
export function reloadConfigCache() {
    CACHED_CONFIG = null;
    return getConfig();
}

/**
 * Delays the current async function by the given amount of milliseconds.
 * @param {number} ms Milliseconds to wait
 * @returns {Promise<void>} Promise that resolves after the given amount of milliseconds
 */
export function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retains pending work outside the timer so draining cancels its native handle first.
 * @template {(...args: any[]) => any} T
 * @param {T} callback Work to invoke
 * @param {number} interval Throttle interval in milliseconds
 * @returns {{run: (...args: Parameters<T>) => ReturnType<T>, flush: () => ReturnType<T> | undefined}}
 */
export function createDrainingThrottle(callback, interval) {
    /** @type {Parameters<T> | undefined} */
    let pending;
    const invoke = (...args) => {
        pending = undefined;
        return callback(...args);
    };
    const throttled = _.throttle(invoke, interval, { leading: true, trailing: true });
    return {
        run: (...args) => {
            pending = args;
            return throttled(...args);
        },
        flush: () => {
            throttled.cancel();
            if (pending) return invoke(...pending);
        },
        cancel: () => {
            pending = undefined;
            throttled.cancel();
        },
    };
}

/**
 * Generates a random hex string of the given length.
 * @param {number} length String length
 * @returns {string} Random hex string
 * @example getHexString(8) // 'a1b2c3d4'
 */
export function getHexString(length) {
    const chars = '0123456789abcdef';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += chars[Math.floor(Math.random() * chars.length)];
    }
    return result;
}

/**
 * Formats a byte size into a human-readable string with units
 * @param {number} numBytes - The size in bytes to format
 * @returns {string} The formatted string (e.g., "1.5 MB")
 */
export function formatBytes(numBytes) {
    return bytes.format(numBytes) ?? '';
}

/**
 * Extracts a file with given extension from an ArrayBuffer containing a ZIP archive.
 * @param {ArrayBufferLike} archiveBuffer Buffer containing a ZIP archive
 * @param {string} fileExtension File extension to look for
 * @returns {Promise<Buffer|null>} Buffer containing the extracted file. Null if the file was not found.
 */
export async function extractFileFromZipBuffer(archiveBuffer, fileExtension) {
    return await new Promise((resolve) => {
        try {
            yauzl.fromBuffer(Buffer.from(archiveBuffer), { lazyEntries: true }, (err, zipfile) => {
                if (err) {
                    console.warn(`Error opening ZIP file: ${err.message}`);
                    return resolve(null);
                }

                zipfile.readEntry();

                zipfile.on('entry', (entry) => {
                    if (entry.fileName.endsWith(fileExtension) && !entry.fileName.startsWith('__MACOSX')) {
                        zipfile.openReadStream(entry, (err, readStream) => {
                            if (err) {
                                console.warn(`Error opening read stream: ${err.message}`);
                                return zipfile.readEntry();
                            } else {
                                const chunks = [];
                                readStream.on('data', (chunk) => {
                                    chunks.push(chunk);
                                });

                                readStream.on('end', () => {
                                    const buffer = Buffer.concat(chunks);
                                    resolve(buffer);
                                    zipfile.readEntry(); // Continue to the next entry
                                });

                                readStream.on('error', (err) => {
                                    console.warn(`Error reading stream: ${err.message}`);
                                    zipfile.readEntry();
                                });
                            }
                        });
                    } else {
                        zipfile.readEntry();
                    }
                });

                zipfile.on('error', (err) => {
                    console.warn('ZIP processing error', err);
                    resolve(null);
                });

                zipfile.on('end', () => resolve(null));
            });
        } catch (error) {
            console.warn('Failed to process ZIP buffer', error);
            resolve(null);
        }
    });
}

/**
 * Normalizes a ZIP entry path for safe extraction.
 * @param {string} entryName The entry name from the ZIP archive
 * @returns {string|null} Normalized path or null if invalid
 */
export function normalizeZipEntryPath(entryName) {
    if (typeof entryName !== 'string') {
        return null;
    }

    let normalized = entryName.replace(/\\/g, '/').trim();

    if (!normalized) {
        return null;
    }

    normalized = normalized.replace(/^\.\/+/g, '');
    normalized = path.posix.normalize(normalized);

    if (!normalized || normalized === '.' || normalized.startsWith('..')) {
        return null;
    }

    if (normalized.startsWith('/')) {
        normalized = normalized.slice(1);
    }

    return normalized;
}

const LOOKUP_VARIATION_SELECTORS_RE = /[\uFE0E\uFE0F\u{E0100}-\u{E01EF}]/gu;
const LOOKUP_WHITESPACE_RE = /\s+/g;

/**
 * Normalizes a human-readable name for tolerant lookup.
 * Folds invisible differences (emoji/text presentation selectors, runs of
 * any whitespace including NBSP/full-width space/tabs) so a card whose
 * `extensions.world` drifted to "name  with  doubles" still finds the
 * "name with doubles.json" on disk. Exact matches always win over tolerant
 * ones at the callsite, so distinct files with intentionally different
 * spacing keep their own identity.
 * @param {string} value
 * @returns {string}
 */
export function normalizeLookupText(value) {
    const text = String(value ?? '').trim();
    if (!text) {
        return '';
    }

    return text.normalize('NFC')
        .replace(LOOKUP_VARIATION_SELECTORS_RE, '')
        .replace(LOOKUP_WHITESPACE_RE, ' ');
}

/**
 * Finds the best matching candidate for a name lookup.
 * Prefers exact matches, then falls back to variation-selector-insensitive matches.
 * @param {Iterable<string>} candidates
 * @param {string} target
 * @returns {string}
 */
export function findNameMatch(candidates, target) {
    const requested = String(target ?? '').trim();
    if (!requested) {
        return '';
    }

    const names = Array.from(candidates ?? [], value => String(value ?? '').trim()).filter(Boolean);
    const exact = names.find(name => name === requested);
    if (exact) {
        return exact;
    }

    const normalizedRequested = normalizeLookupText(requested);
    if (!normalizedRequested) {
        return '';
    }

    return names.find(name => normalizeLookupText(name) === normalizedRequested) || '';
}

/**
 * Extracts multiple files from an ArrayBuffer containing a ZIP archive.
 * @param {ArrayBufferLike} archiveBuffer Buffer containing a ZIP archive
 * @param {string[]} fileNames Array of file paths to extract
 * @returns {Promise<Map<string, Buffer>>} Map of normalized paths to their extracted buffers
 */
export async function extractFilesFromZipBuffer(archiveBuffer, fileNames) {
    const targets = new Map();

    if (Array.isArray(fileNames)) {
        for (const fileName of fileNames) {
            const normalized = normalizeZipEntryPath(fileName);
            if (normalized && !targets.has(normalized)) {
                targets.set(normalized, true);
            }
        }
    }

    if (targets.size === 0) {
        return new Map();
    }

    return await new Promise((resolve) => {
        const results = new Map();

        try {
            yauzl.fromBuffer(Buffer.from(archiveBuffer), { lazyEntries: true }, (err, zipfile) => {
                if (err) {
                    console.warn(`Error opening ZIP file: ${err.message}`);
                    return resolve(results);
                }

                let finished = false;
                const finalize = () => {
                    if (finished) {
                        return;
                    }
                    finished = true;
                    resolve(results);
                };

                zipfile.readEntry();

                zipfile.on('entry', (entry) => {
                    const normalizedEntry = normalizeZipEntryPath(entry.fileName);
                    if (!normalizedEntry || !targets.has(normalizedEntry)) {
                        return zipfile.readEntry();
                    }

                    zipfile.openReadStream(entry, (streamErr, readStream) => {
                        if (streamErr) {
                            console.warn(`Error opening read stream: ${streamErr.message}`);
                            return zipfile.readEntry();
                        }

                        const chunks = [];
                        readStream.on('data', (chunk) => {
                            chunks.push(chunk);
                        });

                        readStream.on('end', () => {
                            results.set(normalizedEntry, Buffer.concat(chunks));
                            targets.delete(normalizedEntry);

                            if (targets.size === 0) {
                                finalize();
                            } else {
                                zipfile.readEntry();
                            }
                        });

                        readStream.on('error', (streamError) => {
                            console.warn(`Error reading stream: ${streamError.message}`);
                            zipfile.readEntry();
                        });
                    });
                });

                zipfile.on('error', (zipError) => {
                    console.warn('ZIP processing error', zipError);
                    finalize();
                });

                zipfile.on('close', () => {
                    finalize();
                });

                zipfile.on('end', () => {
                    finalize();
                });
            });
        } catch (error) {
            console.warn('Failed to process ZIP buffer', error);
            resolve(results);
        }
    });
}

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
 * Extracts all images from a ZIP archive.
 * @param {string} zipFilePath Path to the ZIP archive
 * @returns {Promise<[string, Buffer][]>} Array of image buffers
 */
export async function getImageBuffers(zipFilePath) {
    return new Promise((resolve, reject) => {
        // Check if the zip file exists
        if (!fs.existsSync(zipFilePath)) {
            reject(new Error('File not found'));
            return;
        }

        const imageBuffers = [];

        yauzl.open(zipFilePath, { lazyEntries: true }, (err, zipfile) => {
            if (err) {
                reject(err);
            } else {
                zipfile.readEntry();
                zipfile.on('entry', (entry) => {
                    const mimeType = mime.lookup(entry.fileName);
                    if (mimeType && mimeType.startsWith('image/') && !entry.fileName.startsWith('__MACOSX')) {
                        zipfile.openReadStream(entry, (err, readStream) => {
                            if (err) {
                                reject(err);
                            } else {
                                const chunks = [];
                                readStream.on('data', (chunk) => {
                                    chunks.push(chunk);
                                });

                                readStream.on('end', () => {
                                    imageBuffers.push([path.parse(entry.fileName).base, Buffer.concat(chunks)]);
                                    zipfile.readEntry(); // Continue to the next entry
                                });
                            }
                        });
                    } else {
                        zipfile.readEntry(); // Continue to the next entry
                    }
                });

                zipfile.on('end', () => {
                    resolve(imageBuffers);
                });

                zipfile.on('error', (err) => {
                    reject(err);
                });
            }
        });
    });
}

/**
 * Gets all chunks of data from the given readable stream.
 * @param {any} readableStream Readable stream to read from
 * @returns {Promise<Buffer[]>} Array of chunks
 */
export async function readAllChunks(readableStream) {
    return new Promise((resolve, reject) => {
        // Consume the readable stream
        const chunks = [];
        readableStream.on('data', (chunk) => {
            chunks.push(chunk);
        });

        readableStream.on('end', () => {
            //console.log('Finished reading the stream.');
            resolve(chunks);
        });

        readableStream.on('error', (error) => {
            console.error('Error while reading the stream:', error);
            reject();
        });
    });
}

/**
 * Creates a precisely-sized ArrayBuffer from a Uint8Array view such as a Node Buffer.
 * This avoids leaking unrelated bytes from the underlying backing store.
 * @param {Uint8Array} view Source byte view
 * @returns {ArrayBuffer} Exact ArrayBuffer slice for the provided view
 */
export function getArrayBufferSlice(view) {
    if (!(view instanceof Uint8Array)) {
        throw new TypeError('Expected Uint8Array');
    }

    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

function isObject(item) {
    return (item && typeof item === 'object' && !Array.isArray(item));
}

export function deepMerge(target, source) {
    if (!isObject(source)) {
        return source;
    }

    const output = isObject(target) ? Object.assign({}, target) : {};
    Object.keys(source).forEach(key => {
        if (isObject(source[key])) {
            output[key] = deepMerge(target?.[key], source[key]);
        } else {
            Object.assign(output, { [key]: source[key] });
        }
    });
    return output;
}

export const color = chalk;

/**
 * Gets a random UUIDv4 string.
 * @returns {string} A UUIDv4 string
 */
export function uuidv4() {
    // Node v16.7.0+
    if ('crypto' in globalThis && 'randomUUID' in globalThis.crypto) {
        return globalThis.crypto.randomUUID();
    }
    // Node v14.17.0+
    if ('randomUUID' in crypto) {
        return crypto.randomUUID();
    }
    // Very insecure UUID generator, but it's better than nothing.
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

/**
 * Gets a humanized date time string from a given timestamp.
 * @param {number} timestamp Timestamp in milliseconds
 * @returns {string} Humanized date time string in the format `YYYY-MM-DD@HHhMMmSSsMSms`
 */
export function humanizedDateTime(timestamp = Date.now()) {
    const date = new Date(timestamp);
    const dt = {
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate(),
        hour: date.getHours(),
        minute: date.getMinutes(),
        second: date.getSeconds(),
        millisecond: date.getMilliseconds(),
    };
    for (const key in dt) {
        const padLength = key === 'millisecond' ? 3 : 2;
        dt[key] = dt[key].toString().padStart(padLength, '0');
    }
    return `${dt.year}-${dt.month}-${dt.day}@${dt.hour}h${dt.minute}m${dt.second}s${dt.millisecond}ms`;
}

export function tryParse(str) {
    try {
        return JSON.parse(str);
    } catch {
        return undefined;
    }
}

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
 * Returns a name that is unique among the names that exist.
 * @param {string} baseName The name to check.
 * @param {{ (name: string): boolean; }} exists Function to check if name exists.
 * @param {Object} [options] The options.
 * @param {((baseName: string, i: number) => string)|null} [options.nameBuilder=null] Function to build the name.
 *        Starts with the index provided by `startIndex` (default is 1). If not provided, uses "${baseName} (${i})".
 * @param {number} [options.maxTries=1000] The maximum number of tries to find a unique name. Default is 1000.
 * @param {number} [options.startIndex=1] The index to start with when building the name. Default is 1.
 *        When set to 0, the intention is to also check if the basename (without applied index) is free.
 * @returns {string|null} A unique name. Null if no unique name could be found in `maxTries`.
 */
export function getUniqueName(baseName, exists, { nameBuilder = null, maxTries = 1000, startIndex = 1 } = {}) {
    nameBuilder ??= (baseName, i) => i === 0 ? baseName : `${baseName} (${i})`;
    let i = startIndex;
    let name;
    while (i < maxTries + startIndex) {
        name = nameBuilder(baseName, i);
        if (!exists(name)) {
            return name;
        }
        i++;
    }
    return null;
}

/**
 * Provides safe replacements for characters in filenames. Intended for use with sanitize() from the sanitize-filename package.
 * @param {string} char Character to sanitize
 * @returns {string} Safe replacement character
 */
export function sanitizeSafeCharacterReplacements(char) {
    return '_';
}

/**
 * Strip the last file extension from a given file name. If there are multiple extensions, only the last is removed.
 * @param {string} filename The file name to remove the extension from.
 * @returns The file name, sans extension
 */
export function removeFileExtension(filename) {
    return filename.replace(/\.[^.]+$/, '');
}

export function generateTimestamp() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');

    return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}

/**
 * Remove old backups with the given prefix from a specified directory.
 * @param {string} directory The root directory to remove backups from.
 * @param {string} prefix File prefix to filter backups by.
 * @param {number?} limit Maximum number of backups to keep. If null, the limit is determined by the `backups.common.numberOfBackups` config value.
 */
export function removeOldBackups(directory, prefix, limit = null) {
    const MAX_BACKUPS = limit ?? Number(getConfigValue('backups.common.numberOfBackups', 50, 'number'));

    let files = fs.readdirSync(directory).filter(f => f.startsWith(prefix));
    if (files.length > MAX_BACKUPS) {
        files = files.map(f => path.join(directory, f));
        files.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);

        while (files.length > MAX_BACKUPS) {
            const oldest = files.shift();
            if (!oldest) {
                break;
            }

            fs.unlinkSync(oldest);
        }
    }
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
 * Pipe a fetch() response to an Express.js Response, including status code.
 * @param {import('node-fetch').Response} from The Fetch API response to pipe from.
 * @param {import('express').Response} to The Express response to pipe to.
 * @returns {Promise<void>}
 */
export async function forwardFetchResponse(from, to, options = {}) {
    let statusCode = from.status;
    let statusText = from.statusText;

    if (!from.ok) {
        if (options.jsonErrorResponse && !to.headersSent) {
            const errorText = await from.text().catch(() => '');
            console.warn(`Streaming request failed with status ${statusCode} ${statusText}${errorText ? ` ${errorText}` : ''}`);
            const errorJson = tryParse(errorText) ?? { error: true };
            return to.status(500).send(errorJson);
        }
        console.warn(`Streaming request failed with status ${statusCode} ${statusText}`);
    }

    // Avoid sending 401 responses as they reset the client Basic auth.
    // This can produce an interesting artifact as "400 Unauthorized", but it's not out of spec.
    // https://www.rfc-editor.org/rfc/rfc9110.html#name-overview-of-status-codes
    // "The reason phrases listed here are only recommendations -- they can be replaced by local
    //  equivalents or left out altogether without affecting the protocol."
    if (statusCode === 401) {
        statusCode = 400;
    }

    to.statusCode = statusCode;
    to.statusMessage = statusText;

    if (!from.ok) {
        try {
            const rawErrorText = await from.text();
            const detail = rawErrorText || 'Unknown error occurred';

            console.warn(`Streaming request failed with status ${from.status} ${statusText}: ${detail}`);
            to.end(rawErrorText, 'utf-8');
        } catch {
            console.warn(`Streaming request failed with status ${from.status} ${statusText}: Unknown error occurred`);
            to.end();
        }

        return;
    }

    if (from.body && to.socket) {
        from.body.pipe(to);

        to.socket.on('close', function () {
            if (from.body instanceof Readable) from.body.destroy(); // Close the remote stream

            to.end(); // End the Express response
        });

        from.body.on('end', function () {
            console.info('Streaming request finished');
            to.end();
        });
    } else {
        to.end();
    }
}

/**
 * Makes an HTTP/2 request to the specified endpoint.
 *
 * @deprecated Use `node-fetch` if possible.
 * @param {string} endpoint URL to make the request to
 * @param {string} method HTTP method to use
 * @param {string} body Request body
 * @param {object} headers Request headers
 * @returns {Promise<string>} Response body
 */
export function makeHttp2Request(endpoint, method, body, headers) {
    return new Promise((resolve, reject) => {
        try {
            const url = new URL(endpoint);
            const client = http2.connect(url.origin);

            const req = client.request({
                ':method': method,
                ':path': url.pathname,
                ...headers,
            });
            req.setEncoding('utf8');

            req.on('response', (headers) => {
                const status = Number(headers[':status']);

                if (status < 200 || status >= 300) {
                    reject(new Error(`Request failed with status ${status}`));
                }

                let data = '';

                req.on('data', (chunk) => {
                    data += chunk;
                });

                req.on('end', () => {
                    console.debug(data);
                    resolve(data);
                });
            });

            req.on('error', (err) => {
                reject(err);
            });

            if (body) {
                req.write(body);
            }

            req.end();
        } catch (e) {
            reject(e);
        }
    });
}

/**
 * Adds YAML-serialized object to the object.
 * @param {object} obj Object
 * @param {string} yamlString YAML-serialized object
 * @returns
 */
export function mergeObjectWithYaml(obj, yamlString) {
    if (!yamlString) {
        return;
    }

    try {
        const parsedObject = yaml.parse(yamlString);

        if (Array.isArray(parsedObject)) {
            for (const item of parsedObject) {
                if (typeof item === 'object' && item && !Array.isArray(item)) {
                    Object.assign(obj, item);
                }
            }
        } else if (parsedObject && typeof parsedObject === 'object') {
            Object.assign(obj, parsedObject);
        }
    } catch {
        // Do nothing
    }
}

/**
 * Adds a YAML-serialized object to the object, merging one nested object
 * instead of replacing it. Other top-level keys are assigned as usual.
 * Nested values inside the merged object are replaced, not recursively
 * merged.
 * @param {object} obj Object
 * @param {string} yamlString YAML-serialized object
 * @param {string} nestedKey Key whose object value should be merged
 * @returns {void} Nothing
 */
export function mergeNestedObjectWithYaml(obj, yamlString, nestedKey) {
    if (!yamlString || !nestedKey) {
        return;
    }

    try {
        const parsedObject = yaml.parse(yamlString);

        const mergeItem = (item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return;
            }

            const nestedValue = item[nestedKey];
            if (nestedValue && typeof nestedValue === 'object' && !Array.isArray(nestedValue)) {
                if (obj[nestedKey] && typeof obj[nestedKey] === 'object' && !Array.isArray(obj[nestedKey])) {
                    Object.assign(obj[nestedKey], nestedValue);
                } else {
                    obj[nestedKey] = nestedValue;
                }

                const rest = { ...item };
                delete rest[nestedKey];
                Object.assign(obj, rest);
                return;
            }

            Object.assign(obj, item);
        };

        if (Array.isArray(parsedObject)) {
            parsedObject.forEach(mergeItem);
        } else {
            mergeItem(parsedObject);
        }
    } catch {
        // Do nothing
    }
}

/**
 * Removes keys from the object by YAML-serialized array.
 * @param {object} obj Object
 * @param {string} yamlString YAML-serialized array
 * @returns {void} Nothing
 */
export function excludeKeysByYaml(obj, yamlString) {
    if (!yamlString) {
        return;
    }

    try {
        const parsedObject = yaml.parse(yamlString);

        if (Array.isArray(parsedObject)) {
            parsedObject.forEach(key => {
                delete obj[key];
            });
        } else if (typeof parsedObject === 'object') {
            Object.keys(parsedObject).forEach(key => {
                delete obj[key];
            });
        } else if (typeof parsedObject === 'string') {
            delete obj[parsedObject];
        }
    } catch {
        // Do nothing
    }
}

/**
 * Removes trailing slash and /v1 from a string.
 * @param {string} str Input string
 * @returns {string} Trimmed string
 */
export function trimV1(str) {
    return String(str ?? '').replace(/\/$/, '').replace(/\/v1$/, '');
}

/**
 * Tests a model id against a family regex after stripping vendor namespace
 * prefixes (e.g. "moonshotai/kimi-k3", "publishers/google/models/gemini-2.5-pro").
 * The regex is matched against the last "/"-separated segment only, so a
 * caller-provided anchored pattern like /^kimi-k3/ works for both bare and
 * vendor-prefixed ids.
 * @param {string} model Model id (bare or vendor-prefixed)
 * @param {RegExp} familyRegex Anchored regex for the model family
 * @returns {boolean} True when the tail segment matches the family regex
 */
export function modelIdMatchesFamily(model, familyRegex) {
    const tail = String(model ?? '').split('/').pop() ?? '';
    return familyRegex.test(tail);
}

/**
 * Normalizes a user-provided URL to a proper OpenAI-compatible base URL.
 * Handles common mistakes: missing /v1, trailing slash, full endpoint paths.
 *
 * Examples:
 *   https://api.example.com           → https://api.example.com/v1
 *   https://api.example.com/          → https://api.example.com/v1
 *   https://api.example.com/v1        → https://api.example.com/v1
 *   https://api.example.com/v1/       → https://api.example.com/v1
 *   https://api.example.com/v1/chat/completions → https://api.example.com/v1
 *   https://api.example.com/api/v1    → https://api.example.com/api/v1
 *   https://qianfan.baidubce.com/v2/coding → https://qianfan.baidubce.com/v2/coding
 *
 * @deprecated Use `normalizeProviderBaseUrl` from `./util/base-url.js`, which
 * applies the documented base path for each provider.
 * @param {string} str Input URL string
 * @returns {string} Normalized base URL ending with /v1 (or similar versioned path)
 */
export function normalizeOpenAIBaseUrl(str) {
    let url = String(str ?? '').replace(/\/$/, '');
    // Strip known endpoint suffixes that users might paste by mistake
    url = url.replace(/\/(chat\/completions|completions|models|embeddings|moderations|images\/generations)$/, '');
    // If the path doesn't already contain a version segment like /v1, /v2, etc., append /v1.
    // Checking anywhere in the path (not just the end) lets vendors that nest a category
    // after the version — e.g. Baidu Qianfan's /v2/coding — pass through untouched.
    if (!/\/v\d+(?:\/|$)/.test(url)) {
        url += '/v1';
    }
    return url;
}

/**
 * Removes trailing slash from a string.
 * @param {string} str Input string
 * @returns {string} String with trailing slash removed
 */
export function trimTrailingSlash(str) {
    return String(str ?? '').replace(/\/$/, '');
}

/**
 * Simple TTL memory cache.
 */
export class Cache {
    /**
     * @param {number} ttl Time to live in milliseconds
     */
    constructor(ttl) {
        this.cache = new Map();
        this.ttl = ttl;
    }

    /**
     * Gets a value from the cache.
     * @param {string} key Cache key
     */
    get(key) {
        const value = this.cache.get(key);
        if (value?.expiry > Date.now()) {
            return value.value;
        }

        // Cache miss or expired, remove the key
        this.cache.delete(key);
        return null;
    }

    /**
     * Sets a value in the cache.
     * @param {string} key Key
     * @param {object} value Value
     */
    set(key, value) {
        this.cache.set(key, {
            value: value,
            expiry: Date.now() + this.ttl,
        });
    }

    /**
     * Removes a value from the cache.
     * @param {string} key Key
     */
    remove(key) {
        this.cache.delete(key);
    }

    /**
     * Clears the cache.
     */
    clear() {
        this.cache.clear();
    }
}

/**
 * Removes color formatting from a text string.
 * @param {string} text Text with color formatting
 * @returns {string} Text without color formatting
 */
export function removeColorFormatting(text) {
    // ANSI escape codes for colors are usually in the format \x1b[<codes>m
    return text.replace(/\x1b\[\d{1,2}(;\d{1,2})*m/g, '');
}

/**
 * Gets a separator string repeated n times.
 * @param {number} n Number of times to repeat the separator
 * @returns {string} Separator string
 */
export function getSeparator(n) {
    return '='.repeat(n);
}

/**
 * Checks if the string is a valid URL.
 * @param {string} url String to check
 * @returns {boolean} If the URL is valid
 */
export function isValidUrl(url) {
    try {
        new URL(url);
        return true;
    } catch (error) {
        return false;
    }
}

/**
 * removes starting `[` or ending `]` from hostname.
 * @param {string} hostname hostname to use
 * @returns {string} hostname plus the modifications
 */
export function urlHostnameToIPv6(hostname) {
    if (hostname.startsWith('[')) {
        hostname = hostname.slice(1);
    }
    if (hostname.endsWith(']')) {
        hostname = hostname.slice(0, -1);
    }
    return hostname;
}

/**
 * Test if can resolve a dns name.
 * @param {string} name Domain name to use
 * @param {boolean} useIPv6 If use IPv6
 * @param {boolean} useIPv4 If use IPv4
 * @returns Promise<boolean> If the URL is valid
 */
export async function canResolve(name, useIPv6 = true, useIPv4 = true) {
    try {
        let v6Resolved = false;
        let v4Resolved = false;

        if (useIPv6) {
            try {
                await dnsPromise.resolve6(name);
                v6Resolved = true;
            } catch (error) {
                v6Resolved = false;
            }
        }

        if (useIPv4) {
            try {
                await dnsPromise.resolve(name);
                v4Resolved = true;
            } catch (error) {
                v4Resolved = false;
            }
        }

        return v6Resolved || v4Resolved;
    } catch (error) {
        return false;
    }
}

/**
 * Checks the network interfaces to determine the presence of IPv6 and IPv4 addresses.
 *
 * @typedef {object} IPQueryResult
 * @property {boolean} hasIPv6Any - Whether the computer has any IPv6 address, including (`::1`).
 * @property {boolean} hasIPv4Any - Whether the computer has any IPv4 address, including (`127.0.0.1`).
 * @property {boolean} hasIPv6Local - Whether the computer has local IPv6 address (`::1`).
 * @property {boolean} hasIPv4Local - Whether the computer has local IPv4 address (`127.0.0.1`).
 * @returns {Promise<IPQueryResult>} A promise that resolves to an array containing:
 */
export async function getHasIP() {
    let hasIPv6Any = false;
    let hasIPv6Local = false;

    let hasIPv4Any = false;
    let hasIPv4Local = false;

    const interfaces = os.networkInterfaces();

    for (const iface of Object.values(interfaces)) {
        if (iface === undefined) {
            continue;
        }

        for (const info of iface) {
            if (info.family === 'IPv6') {
                hasIPv6Any = true;
                if (info.address === '::1') {
                    hasIPv6Local = true;
                }
            }

            if (info.family === 'IPv4') {
                hasIPv4Any = true;
                if (info.address === '127.0.0.1') {
                    hasIPv4Local = true;
                }
            }
            if (hasIPv6Any && hasIPv4Any && hasIPv6Local && hasIPv4Local) break;
        }
        if (hasIPv6Any && hasIPv4Any && hasIPv6Local && hasIPv4Local) break;
    }

    return { hasIPv6Any, hasIPv4Any, hasIPv6Local, hasIPv4Local };
}

const PHYSICAL_LAN_IFACE_PATTERN = /^(wlan|swlan|ap|softap|wifi|wi-fi|wl[a-z0-9]|eth|en\d|eno|enp|ens|em\d|bridge\d+|以太网|本地连接)/i;
const CELLULAR_WAN_IFACE_PATTERN = /^(rmnet|ccmni|pdp_ip|wwan|wwp|mbim|qmi|seth_lte|clat)/i;
const VIRTUAL_OVERLAY_IFACE_PATTERN = /^(tun|tap|utun|ppp|wg|tailscale|zt|clash|sing|mihomo|flclash|meta|v2ray|nekobox|docker|br-|veth|podman|virbr|vmnet|vboxnet|vethernet|wsl|hyper-v|ham|npcap)/i;
const VIRTUAL_OVERLAY_IFACE_SUBSTRING_PATTERN = /(vethernet|wsl|hyper-v|clash|mihomo|sing-box|tailscale|docker)/i;
const LAN_TIER_ORDER = { lan: 0, private: 1, other: 2, deprioritized: 3 };

/**
 * Parses a dotted-quad IPv4 string into its four integer octets.
 * @param {string} address IPv4 address string
 * @returns {[number, number, number, number] | null} Four octets, or null if invalid
 */
function parseIPv4Octets(address) {
    const parts = String(address).split('.');
    if (parts.length !== 4) {
        return null;
    }
    const octets = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) {
            return null;
        }
        const value = Number(part);
        if (value < 0 || value > 255) {
            return null;
        }
        octets.push(value);
    }
    return /** @type {[number, number, number, number]} */ (octets);
}

/**
 * Checks whether a dotted-quad IPv4 address falls in an RFC 1918 private range.
 * @param {string} address IPv4 address
 * @returns {boolean} True for 10/8, 172.16/12, and 192.168/16
 */
function isRfc1918(address) {
    const octets = parseIPv4Octets(address);
    if (!octets) {
        return false;
    }
    const [a, b] = octets;
    return a === 10
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168);
}

/**
 * Checks whether an IPv4 address falls in 198.18.0.0/15 (benchmarking / synthetic proxy space).
 * @param {string} address IPv4 address
 * @returns {boolean} True when in 198.18.0.0/15
 */
function isBenchmarkRange(address) {
    const octets = parseIPv4Octets(address);
    return Boolean(octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19));
}

/**
 * Checks whether an IPv4 address falls in 100.64.0.0/10 (shared / overlay address space).
 * @param {string} address IPv4 address
 * @returns {boolean} True when in 100.64.0.0/10
 */
function isCgnatRange(address) {
    const octets = parseIPv4Octets(address);
    return Boolean(octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127);
}

/**
 * Checks whether an IPv4 address falls in 10.0.0.0/8.
 * @param {string} address IPv4 address
 * @returns {boolean} True when in 10.0.0.0/8
 */
function isTenNet(address) {
    const octets = parseIPv4Octets(address);
    return Boolean(octets && octets[0] === 10);
}

// IPv4 /30 (2 usable endpoints), /31 (RFC 3021 point-to-point), and /32 (single-host route)
// represent point-to-point or host-only virtual tunnel links rather than broadcast LAN segments.
const POINT_TO_POINT_IPV4_MIN_PREFIX = 30;
const GENERIC_TUNNEL_IFACE_PATTERN = /\b(tun\d*|tap\d*|utun\d*|tunnel)\b/i;

/**
 * Checks whether an interface name identifies a virtual, proxy TUN, container, or overlay adapter.
 * @param {string} iface Interface name
 * @returns {boolean} True when virtual or overlay
 */
function isVirtualOverlayIface(iface) {
    const ifaceName = String(iface || '');
    return VIRTUAL_OVERLAY_IFACE_PATTERN.test(ifaceName)
        || VIRTUAL_OVERLAY_IFACE_SUBSTRING_PATTERN.test(ifaceName)
        || GENERIC_TUNNEL_IFACE_PATTERN.test(ifaceName);
}

/**
 * Checks whether an IPv4 CIDR string represents a point-to-point or host-only
 * tunnel prefix (`/30`, `/31`, or `/32`).
 * @param {string | undefined} cidr CIDR notation string
 * @returns {boolean} True when prefix length is 30..32
 */
function isPointToPointIPv4Cidr(cidr) {
    if (typeof cidr !== 'string' || !cidr) {
        return false;
    }
    try {
        const [addr, prefixLength] = ipaddr.parseCIDR(cidr);
        return addr.kind() === 'ipv4' && prefixLength >= POINT_TO_POINT_IPV4_MIN_PREFIX;
    } catch {
        return false;
    }
}

/**
 * Assigns a selection tier to an interface address pair.
 * @param {string} address IPv4 address
 * @param {string} iface Network interface name
 * @param {string} [cidr] Optional CIDR notation for the interface address
 * @returns {'lan' | 'private' | 'other' | 'deprioritized'} Candidate tier
 */
function classifyLanCandidate(address, iface, cidr = undefined) {
    const ifaceName = String(iface || '');
    if (CELLULAR_WAN_IFACE_PATTERN.test(ifaceName)
        || isVirtualOverlayIface(ifaceName)
        || isPointToPointIPv4Cidr(cidr)
        || isBenchmarkRange(address)
        || isCgnatRange(address)) {
        return 'deprioritized';
    }
    if (isRfc1918(address) && PHYSICAL_LAN_IFACE_PATTERN.test(ifaceName)) {
        return 'lan';
    }
    if (isRfc1918(address)) {
        return 'private';
    }
    return 'other';
}

/**
 * Derives an optional CIDR string from an interface address descriptor.
 * @param {os.NetworkInterfaceInfo} info Interface entry
 * @returns {string | undefined} CIDR notation when available and valid
 */
function deriveCandidateCidr(info) {
    if (typeof info?.cidr === 'string' && info.cidr.trim()) {
        return info.cidr.trim();
    }
    if (typeof info?.netmask === 'string') {
        const netmask = info.netmask.trim();
        if (ipaddr.IPv4.isValidFourPartDecimal(netmask)) {
            const prefixLength = ipaddr.IPv4.parse(netmask).prefixLengthFromSubnetMask();
            if (prefixLength !== null) {
                return `${info.address}/${prefixLength}`;
            }
        }
    }
    return undefined;
}

/**
 * Checks whether a value is a concrete IPv4 address rather than a wildcard.
 * @param {string} value Address candidate
 * @returns {boolean} True for a specific dotted-quad address
 */
function isSpecificIPv4(value) {
    const trimmed = String(value || '').trim();
    if (trimmed === '' || trimmed === '0.0.0.0') {
        return false;
    }
    return parseIPv4Octets(trimmed) !== null;
}

/**
 * Lists this host's non-loopback IPv4 addresses ranked by interface tier.
 * Internal and link-local (`169.254.0.0/16`) entries are dropped; physical LAN
 * interfaces sort ahead of generic private, other, and cellular/virtual ones,
 * with non-10/8 addresses preferred over 10/8 within the top two tiers.
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @returns {Array<{ address: string, iface: string, tier: 'lan' | 'private' | 'other' | 'deprioritized', cidr?: string }>} Candidate addresses
 */
export function getLanAddressCandidates(interfaces = os.networkInterfaces()) {
    const candidates = [];
    for (const [iface, addrs] of Object.entries(interfaces ?? {})) {
        if (!addrs) {
            continue;
        }
        for (const info of addrs) {
            const isIPv4 = info?.family === 'IPv4' || info?.family === 4;
            if (!isIPv4 || info.internal) {
                continue;
            }
            if (String(info.address).startsWith('169.254.')) {
                continue;
            }
            const cidr = deriveCandidateCidr(info);
            const tier = classifyLanCandidate(info.address, iface, cidr);
            const entry = { address: info.address, iface, tier };
            if (cidr) {
                entry.cidr = cidr;
            }
            candidates.push(entry);
        }
    }
    candidates.sort((a, b) => {
        const tierDelta = LAN_TIER_ORDER[a.tier] - LAN_TIER_ORDER[b.tier];
        if (tierDelta !== 0) {
            return tierDelta;
        }
        if (a.tier === 'lan' || a.tier === 'private') {
            const tenDelta = Number(isTenNet(a.address)) - Number(isTenNet(b.address));
            if (tenDelta !== 0) {
                return tenDelta;
            }
        }
        if (a.iface !== b.iface) {
            return a.iface < b.iface ? -1 : 1;
        }
        return 0;
    });
    return candidates;
}

/**
 * Checks whether an IPv4 address belongs to an eligible non-cellular local interface
 * for the demand-driven managed LAN listener.
 * @param {string} address Candidate IPv4 address
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @returns {boolean} True when eligible for managed LAN serving
 */
export function isManagedLanAddress(address, interfaces = os.networkInterfaces()) {
    const target = String(address || '').trim();
    if (!target || !(isRfc1918(target) || isCgnatRange(target)) || isBenchmarkRange(target)) {
        return false;
    }
    for (const [iface, addrs] of Object.entries(interfaces ?? {})) {
        if (!addrs || CELLULAR_WAN_IFACE_PATTERN.test(iface)) {
            continue;
        }
        for (const info of addrs) {
            const isIPv4 = info?.family === 'IPv4' || info?.family === 4;
            if (isIPv4 && !info.internal && info.address === target) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Checks whether a base URL targets a loopback host (`localhost`, `::1`, or `127.0.0.0/8`).
 * @param {string | null | undefined} value URL string
 * @returns {boolean} True when the URL hostname is loopback
 */
export function isLoopbackBaseUrl(value) {
    if (value == null || String(value).trim() === '') {
        return false;
    }
    let url;
    try {
        url = new URL(String(value).trim());
    } catch {
        return false;
    }
    const hostname = url.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') {
        return true;
    }
    const octets = parseIPv4Octets(hostname);
    return Boolean(octets && octets[0] === 127);
}

/**
 * Builds detailed candidate base URLs a LAN peer could use to reach this server.
 *
 * When `options.managed` is true and the main server is loopback-only, eligible
 * non-cellular private/overlay interface addresses are included, with only Tier 0/1
 * (`lan` / `private`) marked `autoSelect: true`.
 * @param {string} primaryBaseUrl Origin derived from the request
 * @param {{ listen?: boolean, listenAddressIPv4?: string }} [cliArgs] Listen configuration
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @param {{ managed?: boolean }} [options] Candidate selection options
 * @returns {Array<{ url: string, address: string, iface: string, tier: 'lan' | 'private' | 'other' | 'deprioritized', autoSelect: boolean }>} Candidate details
 */
export function buildLanUrlCandidateDetails(primaryBaseUrl, cliArgs = {}, interfaces = os.networkInterfaces(), options = {}) {
    const { managed = false } = options || {};
    if (!cliArgs?.listen && !managed) {
        return [];
    }
    let primary;
    try {
        primary = new URL(String(primaryBaseUrl));
    } catch {
        return [];
    }
    const pinned = String(cliArgs?.listenAddressIPv4 || '').trim();
    const rankedCandidates = getLanAddressCandidates(interfaces);
    if (cliArgs?.listen && isSpecificIPv4(pinned)) {
        const match = rankedCandidates.find(candidate => candidate.address === pinned);
        const matchingIface = match?.iface || '';
        const url = new URL(primary.toString());
        url.hostname = pinned;
        return [{
            url: url.origin,
            address: pinned,
            iface: matchingIface,
            tier: match?.tier ?? classifyLanCandidate(pinned, matchingIface, match?.cidr),
            autoSelect: true,
        }];
    }
    const seen = new Set();
    const details = [];
    for (const candidate of rankedCandidates) {
        if (managed && !cliArgs?.listen && !isManagedLanAddress(candidate.address, interfaces)) {
            continue;
        }
        const url = new URL(primary.toString());
        url.hostname = candidate.address;
        if (seen.has(url.origin)) {
            continue;
        }
        seen.add(url.origin);
        const autoSelect = cliArgs?.listen
            ? (candidate.tier === 'lan' || candidate.tier === 'private' || candidate.tier === 'other')
            : (candidate.tier === 'lan' || candidate.tier === 'private');
        details.push({
            url: url.origin,
            address: candidate.address,
            iface: candidate.iface,
            tier: candidate.tier,
            autoSelect,
        });
    }
    return details;
}

/**
 * Builds the base URLs a LAN peer could use to reach this server.
 *
 * The pairing link derives its address from the request `Host` header, which
 * is the loopback address whenever the app was opened through it (the mobile
 * app does exactly that). When the server listens beyond loopback, this
 * returns the request origin with each reachable interface address
 * substituted, so the UI can offer the address a peer can actually reach.
 *
 * Returns an empty list when the server is loopback-only, because advertising
 * a LAN address the server is not bound to would be wrong.
 * @param {string} primaryBaseUrl Origin derived from the request
 * @param {{ listen?: boolean, listenAddressIPv4?: string }} [cliArgs] Listen configuration
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @returns {string[]} Candidate origins, most likely first
 */
export function buildLanBaseUrlCandidates(primaryBaseUrl, cliArgs = {}, interfaces = os.networkInterfaces()) {
    return buildLanUrlCandidateDetails(primaryBaseUrl, cliArgs, interfaces, { managed: false }).map(detail => detail.url);
}


/**
 * Converts various JavaScript primitives to boolean values.
 * Handles special case for "true"/"false" strings (case-insensitive)
 *
 * @param {any} value - The value to convert to boolean
 * @returns {boolean} - The boolean representation of the value
 */
export function toBoolean(value) {
    // Handle string values case-insensitively
    if (typeof value === 'string') {
        // Trim and convert to lowercase for case-insensitive comparison
        const trimmedLower = value.trim().toLowerCase();

        // Handle explicit "true"/"false" strings
        if (trimmedLower === 'true') return true;
        if (trimmedLower === 'false') return false;
    }

    // Handle all other JavaScript values based on their "truthiness"
    return Boolean(value);
}

/**
 * converts string to boolean accepts 'true' or 'false' else it returns the string put in
 * @param {string|null} str Input string or null
 * @returns {boolean|string|null} boolean else original input string or null if input is
 */
export function stringToBool(str) {
    if (String(str).trim().toLowerCase() === 'true') return true;
    if (String(str).trim().toLowerCase() === 'false') return false;
    return str;
}

/**
 * Setup the minimum log level
 */
export function setupLogLevel() {
    const logLevel = getConfigValue('logging.minLogLevel', LOG_LEVELS.DEBUG, 'number');

    globalThis.console.debug = logLevel <= LOG_LEVELS.DEBUG ? console.debug : () => { };
    globalThis.console.info = logLevel <= LOG_LEVELS.INFO ? console.info : () => { };
    globalThis.console.warn = logLevel <= LOG_LEVELS.WARN ? console.warn : () => { };
    globalThis.console.error = logLevel <= LOG_LEVELS.ERROR ? console.error : () => { };
}

/**
 * MemoryLimitedMap class that limits the memory usage of string values.
 */
export class MemoryLimitedMap {
    /**
     * Creates an instance of MemoryLimitedMap.
     * @param {string} cacheCapacity - Maximum memory usage in human-readable format (e.g., '1 GB').
     */
    constructor(cacheCapacity) {
        this.maxMemory = bytes.parse(cacheCapacity) ?? 0;
        this.currentMemory = 0;
        this.map = new Map();
        this.queue = [];
    }

    /**
     * Estimates the memory usage of a string in bytes.
     * Assumes each character occupies 2 bytes (UTF-16).
     * @param {string} str
     * @returns {number}
     */
    static estimateStringSize(str) {
        return str ? str.length * 2 : 0;
    }

    /**
     * Adds or updates a key-value pair in the map.
     * If adding the new value exceeds the memory limit, evicts oldest entries.
     * @param {string} key
     * @param {string} value
     */
    set(key, value) {
        if (this.maxMemory <= 0) {
            return;
        }

        if (typeof key !== 'string' || typeof value !== 'string') {
            return;
        }

        const newValueSize = MemoryLimitedMap.estimateStringSize(value);

        // If the new value itself exceeds the max memory, reject it
        if (newValueSize > this.maxMemory) {
            return;
        }

        // Check if the key already exists to adjust memory accordingly
        if (this.map.has(key)) {
            const oldValue = this.map.get(key);
            const oldValueSize = MemoryLimitedMap.estimateStringSize(oldValue);
            this.currentMemory -= oldValueSize;
            // Remove the key from its current position in the queue
            const index = this.queue.indexOf(key);
            if (index > -1) {
                this.queue.splice(index, 1);
            }
        }

        // Evict oldest entries until there's enough space
        while (this.currentMemory + newValueSize > this.maxMemory && this.queue.length > 0) {
            const oldestKey = this.queue.shift();
            const oldestValue = this.map.get(oldestKey);
            const oldestValueSize = MemoryLimitedMap.estimateStringSize(oldestValue);
            this.map.delete(oldestKey);
            this.currentMemory -= oldestValueSize;
        }

        // After eviction, check again if there's enough space
        if (this.currentMemory + newValueSize > this.maxMemory) {
            return;
        }

        // Add the new key-value pair
        this.map.set(key, value);
        this.queue.push(key);
        this.currentMemory += newValueSize;
    }

    /**
     * Retrieves the value associated with the given key.
     * @param {string} key
     * @returns {string | undefined}
     */
    get(key) {
        return this.map.get(key);
    }

    /**
     * Checks if the map contains the given key.
     * @param {string} key
     * @returns {boolean}
     */
    has(key) {
        return this.map.has(key);
    }

    /**
     * Deletes the key-value pair associated with the given key.
     * @param {string} key
     * @returns {boolean} - Returns true if the key was found and deleted, else false.
     */
    delete(key) {
        if (!this.map.has(key)) {
            return false;
        }
        const value = this.map.get(key);
        const valueSize = MemoryLimitedMap.estimateStringSize(value);
        this.map.delete(key);
        this.currentMemory -= valueSize;

        // Remove the key from the queue
        const index = this.queue.indexOf(key);
        if (index > -1) {
            this.queue.splice(index, 1);
        }

        return true;
    }

    /**
     * Clears all entries from the map.
     */
    clear() {
        this.map.clear();
        this.queue = [];
        this.currentMemory = 0;
    }

    /**
     * Returns the number of key-value pairs in the map.
     * @returns {number}
     */
    size() {
        return this.map.size;
    }

    /**
     * Returns the current memory usage in bytes.
     * @returns {number}
     */
    totalMemory() {
        return this.currentMemory;
    }

    /**
     * Returns an iterator over the keys in the map.
     * @returns {IterableIterator<string>}
     */
    keys() {
        return this.map.keys();
    }

    /**
     * Returns an iterator over the values in the map.
     * @returns {IterableIterator<string>}
     */
    values() {
        return this.map.values();
    }

    /**
     * Iterates over the map in insertion order.
     * @param {Function} callback - Function to execute for each element.
     */
    forEach(callback) {
        this.map.forEach((value, key) => {
            callback(value, key, this);
        });
    }

    /**
     * Makes the MemoryLimitedMap iterable.
     * @returns {Iterator} - Iterator over [key, value] pairs.
     */
    [Symbol.iterator]() {
        return this.map[Symbol.iterator]();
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
 * Set the title of the terminal window
 * @param {string} title Desired title for the window
 */
export function setWindowTitle(title) {
    if (process.platform === 'win32') {
        process.title = title;
    } else {
        process.stdout.write(`\x1b]2;${title}\x1b\x5c`);
    }
}

/**
 * Parses a JSON string and applies a mutation function to the parsed object.
 * @param {string} jsonString JSON string to parse
 * @param {function(any): void} mutation Mutation function to apply to the parsed JSON object
 * @returns {string} Mutated JSON string
 */
export function mutateJsonString(jsonString, mutation) {
    try {
        const json = JSON.parse(jsonString);
        mutation(json);
        return JSON.stringify(json);
    } catch (error) {
        console.error('Error parsing or mutating JSON:', error);
        return jsonString;
    }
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

/**
 * Flattens and simplifies a JSON schema to be compatible with the strict requirements
 * of Google's Generative AI API.
 * @param {object} schema The JSON schema to process.
 * @param {string} api The API source.
 * @returns {object} The flattened and simplified schema.
 */
export function flattenSchema(schema, api) {
    if (!schema || typeof schema !== 'object') {
        return schema;
    }

    const isGoogleApi = [CHAT_COMPLETION_SOURCES.VERTEXAI, CHAT_COMPLETION_SOURCES.MAKERSUITE].includes(api);
    const flattenedSchema = resolveSchemaReferences(
        schema,
        isGoogleApi ? { dropKeys: ['default', 'additionalProperties', 'exclusiveMinimum', 'propertyNames'] } : {},
    );
    delete flattenedSchema.$schema;
    return flattenedSchema;
}

const GEMINI_FUNCTION_SCHEMA_ALLOWED_FIELDS = new Set([
    'anyOf',
    'default',
    'description',
    'enum',
    'example',
    'format',
    'items',
    'maxItems',
    'maxLength',
    'maxProperties',
    'maximum',
    'minItems',
    'minLength',
    'minProperties',
    'minimum',
    'nullable',
    'pattern',
    'properties',
    'propertyOrdering',
    'required',
    'title',
    'type',
]);

const GEMINI_FUNCTION_SCHEMA_MAX_DEPTH = 64;

function resolveSchemaReferences(schema, { dropKeys = [] } = {}) {
    if (!schema || typeof schema !== 'object') {
        return schema;
    }

    const schemaCopy = structuredClone(schema);
    const droppedKeys = new Set(dropKeys);

    function resolve(obj, definitions = {}, parents = []) {
        if (!obj || typeof obj !== 'object') {
            return obj;
        }
        if (Array.isArray(obj)) {
            return obj.map(item => resolve(item, definitions, parents));
        }

        const localDefinitions = obj.$defs && typeof obj.$defs === 'object' && !Array.isArray(obj.$defs)
            ? { ...definitions, ...obj.$defs }
            : definitions;

        if (obj.$ref?.startsWith('#/$defs/')) {
            const defName = obj.$ref.split('/').pop();
            if (parents.includes(defName)) {
                return {};
            }
            if (localDefinitions[defName]) {
                return resolve(structuredClone(localDefinitions[defName]), localDefinitions, [...parents, defName]);
            }
            return {};
        }

        const result = {};
        for (const key of Object.keys(obj)) {
            if (key === '$defs' || droppedKeys.has(key)) {
                continue;
            }
            result[key] = resolve(obj[key], localDefinitions, parents);
        }

        return result;
    }

    return resolve(schemaCopy);
}

function normalizeGeminiSchemaTypeAndNullable(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return;
    }

    const normalizeType = (value) => {
        switch (String(value || '').trim().toLowerCase()) {
            case 'object':
                return { type: 'OBJECT', nullable: false };
            case 'array':
                return { type: 'ARRAY', nullable: false };
            case 'string':
                return { type: 'STRING', nullable: false };
            case 'integer':
                return { type: 'INTEGER', nullable: false };
            case 'number':
                return { type: 'NUMBER', nullable: false };
            case 'boolean':
                return { type: 'BOOLEAN', nullable: false };
            case 'null':
                return { type: '', nullable: true };
            default:
                return { type: String(value || '').trim(), nullable: false };
        }
    };

    if (typeof schema.type === 'string') {
        const normalized = normalizeType(schema.type);
        if (normalized.nullable) {
            schema.nullable = true;
            delete schema.type;
        } else if (normalized.type) {
            schema.type = normalized.type;
        }
    } else if (Array.isArray(schema.type)) {
        let chosenType = '';
        let nullable = false;

        for (const item of schema.type) {
            const normalized = normalizeType(item);
            if (normalized.nullable) {
                nullable = true;
                continue;
            }
            if (!chosenType && normalized.type) {
                chosenType = normalized.type;
            }
        }

        if (nullable) {
            schema.nullable = true;
        }
        if (chosenType) {
            schema.type = chosenType;
        } else {
            delete schema.type;
        }
    }

    const properties = schema.properties;
    if (!schema.type && properties && typeof properties === 'object' && !Array.isArray(properties) && Object.keys(properties).length > 0) {
        schema.type = 'OBJECT';
    }

    if (!schema.type && schema.items !== undefined) {
        schema.type = 'ARRAY';
    }
}

function cleanGeminiFunctionParametersWithDepth(params, depth = 0) {
    if (params === null || params === undefined) {
        return null;
    }

    if (depth >= GEMINI_FUNCTION_SCHEMA_MAX_DEPTH) {
        return Array.isArray(params) ? [] : {};
    }

    if (Array.isArray(params)) {
        return params.map(item => cleanGeminiFunctionParametersWithDepth(item, depth + 1));
    }

    if (typeof params !== 'object') {
        return params;
    }

    const cleaned = {};
    for (const [key, value] of Object.entries(params)) {
        if (!GEMINI_FUNCTION_SCHEMA_ALLOWED_FIELDS.has(key)) {
            continue;
        }
        cleaned[key] = value;
    }

    normalizeGeminiSchemaTypeAndNullable(cleaned);

    if (cleaned.properties && typeof cleaned.properties === 'object' && !Array.isArray(cleaned.properties)) {
        const properties = {};
        for (const [key, value] of Object.entries(cleaned.properties)) {
            properties[key] = cleanGeminiFunctionParametersWithDepth(value, depth + 1);
        }
        cleaned.properties = properties;
    }

    if (cleaned.items && typeof cleaned.items === 'object' && !Array.isArray(cleaned.items)) {
        cleaned.items = cleanGeminiFunctionParametersWithDepth(cleaned.items, depth + 1);
    } else if (Array.isArray(cleaned.items)) {
        cleaned.items = cleaned.items.length > 0
            ? cleanGeminiFunctionParametersWithDepth(cleaned.items[0], depth + 1)
            : undefined;
    }

    if (Array.isArray(cleaned.anyOf)) {
        cleaned.anyOf = cleaned.anyOf.map(item => cleanGeminiFunctionParametersWithDepth(item, depth + 1));
    }

    normalizeGeminiSchemaTypeAndNullable(cleaned);

    if (Array.isArray(cleaned.required) && cleaned.required.length === 0) {
        delete cleaned.required;
    }

    if (cleaned.items === undefined) {
        delete cleaned.items;
    }

    return cleaned;
}

function hasGeminiParameterProperties(schema) {
    const properties = schema?.properties;
    return Boolean(properties && typeof properties === 'object' && !Array.isArray(properties) && Object.keys(properties).length > 0);
}

/**
 * Converts an OpenAI-style function definition into a Gemini function declaration.
 * @param {object} fn Function definition.
 * @returns {object|null} Gemini-compatible function declaration.
 */
export function buildGeminiFunctionDeclaration(fn) {
    const name = String(fn?.name || '').trim();
    if (!name) {
        return null;
    }

    const declaration = { name };
    const description = String(fn?.description || '').trim();
    if (description) {
        declaration.description = description;
    }

    const resolvedParameters = resolveSchemaReferences(fn?.parameters ?? null);
    const cleanedParameters = cleanGeminiFunctionParametersWithDepth(resolvedParameters, 0);
    if (cleanedParameters && typeof cleanedParameters === 'object' && hasGeminiParameterProperties(cleanedParameters)) {
        declaration.parameters = cleanedParameters;
    }

    return declaration;
}

/**
 * Converts OpenAI tool choice to Gemini functionCallingConfig.
 * @param {any} toolChoice OpenAI-style tool choice.
 * @returns {object|null} Gemini-compatible functionCallingConfig.
 */
export function convertGeminiToolChoice(toolChoice) {
    if (toolChoice === null || toolChoice === undefined) {
        return null;
    }

    if (typeof toolChoice === 'string') {
        switch (toolChoice) {
            case 'none':
                return { mode: 'NONE' };
            case 'required':
                return { mode: 'ANY' };
            case 'auto':
                return { mode: 'AUTO' };
            default:
                return null;
        }
    }

    if (typeof toolChoice === 'object') {
        const selectedName = String(toolChoice?.function?.name || toolChoice?.name || '').trim();
        if (selectedName) {
            return {
                mode: 'ANY',
                allowedFunctionNames: [selectedName],
            };
        }
    }

    return null;
}

function buildClaudeInputSchema(parameters) {
    const resolvedSchema = resolveSchemaReferences(parameters ?? { type: 'object', properties: {} });
    const schema = resolvedSchema && typeof resolvedSchema === 'object' && !Array.isArray(resolvedSchema)
        ? resolvedSchema
        : { type: 'object', properties: {} };

    delete schema.$schema;
    normalizeClaudeSchemaTypes(schema);

    if (!schema.type && schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
        schema.type = 'object';
    }

    if (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
        schema.properties = {};
    }

    if (!Array.isArray(schema.required) || schema.required.length === 0) {
        delete schema.required;
    }

    return schema;
}

function normalizeClaudeSchemaTypes(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return;
    }

    if (!schema.type && schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
        schema.type = 'object';
    }

    if (!schema.type && schema.items !== undefined) {
        schema.type = 'array';
    }

    if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
        for (const value of Object.values(schema.properties)) {
            normalizeClaudeSchemaTypes(value);
        }
    }

    if (schema.items && typeof schema.items === 'object') {
        if (Array.isArray(schema.items)) {
            for (const item of schema.items) {
                normalizeClaudeSchemaTypes(item);
            }
        } else {
            normalizeClaudeSchemaTypes(schema.items);
        }
    }

    for (const key of ['anyOf', 'allOf', 'oneOf']) {
        if (Array.isArray(schema[key])) {
            for (const item of schema[key]) {
                normalizeClaudeSchemaTypes(item);
            }
        }
    }

    if (Array.isArray(schema.required) && schema.required.length === 0) {
        delete schema.required;
    }
}

/**
 * Converts an OpenAI-style function definition into a Claude tool definition.
 * @param {object} fnOrTool Function or tool definition.
 * @returns {object|null} Claude-compatible tool definition.
 */
export function buildClaudeTool(fnOrTool) {
    const fn = fnOrTool?.function && typeof fnOrTool.function === 'object' ? fnOrTool.function : fnOrTool;
    const name = String(fn?.name || '').trim();
    if (!name) {
        return null;
    }

    const tool = {
        name,
        input_schema: buildClaudeInputSchema(fn?.parameters),
    };

    const description = String(fn?.description || '').trim();
    if (description) {
        tool.description = description;
    }

    return tool;
}

/**
 * Converts OpenAI tool choice to Anthropic Claude tool_choice.
 * @param {any} toolChoice OpenAI-style tool choice.
 * @param {boolean|null|undefined} parallelToolCalls Whether parallel tool calls are allowed.
 * @returns {object|null} Claude-compatible tool choice.
 */
export function convertClaudeToolChoice(toolChoice, parallelToolCalls = undefined) {
    let claudeToolChoice = null;

    if (typeof toolChoice === 'string') {
        switch (toolChoice) {
            case 'auto':
                claudeToolChoice = { type: 'auto' };
                break;
            case 'required':
                claudeToolChoice = { type: 'any' };
                break;
            case 'none':
                claudeToolChoice = { type: 'none' };
                break;
        }
    } else if (toolChoice && typeof toolChoice === 'object') {
        const selectedName = String(toolChoice?.function?.name || toolChoice?.name || '').trim();
        if (selectedName) {
            claudeToolChoice = {
                type: 'tool',
                name: selectedName,
            };
        }
    }

    if (parallelToolCalls !== undefined && parallelToolCalls !== null) {
        if (!claudeToolChoice) {
            claudeToolChoice = { type: 'auto' };
        }

        if (claudeToolChoice.type !== 'none') {
            claudeToolChoice.disable_parallel_tool_use = !parallelToolCalls;
        }
    }

    return claudeToolChoice;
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
 * Reads the first line of a file asynchronously.
 * @param {string} filePath Path to the file
 * @returns {Promise<string>} The first line of the file
 */
export function readFirstLine(filePath) {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream });
    return new Promise((resolve, reject) => {
        let resolved = false;
        rl.on('line', line => {
            resolved = true;
            rl.close();
            stream.close();
            resolve(line);
        });

        rl.on('error', error => {
            resolved = true;
            reject(error);
        });

        // Handle empty files
        stream.on('end', () => {
            if (!resolved) {
                resolved = true;
                resolve('');
            }
        });
    });
}

/**
 * If the file is an image, and the request's user agent matches Firefox, then the response's headers are set to invalidate the cache.
 * Without this, Firefox ignores updated images even after a refresh.
 * https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control
 * @param {string} file File path
 * @param {import('express').Request} request Request object
 * @param {import('express').Response} response Response object
 */
export function invalidateFirefoxCache(file, request, response) {
    const mimeType = isFirefox(request) && mime.lookup(file);
    if (mimeType && mimeType.startsWith('image/')) {
        response.setHeader('Cache-Control', 'must-understand, no-store');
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
 * (such as a mounted volume or a linked development checkout), while symbolic links inside
 * the extension folder itself are rejected without dereferencing their targets.
 * @param {string} directory Extensions root directory
 * @param {string} filePath Request path relative to directory
 * @returns {{ status: 'ok', path: string } | { status: 'forbidden' } | { status: 'missing' }}
 */
export function resolveExtensionFile(directory, filePath) {
    const segments = String(filePath).split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0 || segments.some(s => s === '.' || s === '..')) {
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
