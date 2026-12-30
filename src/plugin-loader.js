import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

import express from 'express';
import { simpleGit as git, CheckRepoActions } from 'simple-git';
import { canFallbackToBuiltinGit, createHardenedSimpleGitOptions, noSymlinkFs, shouldUseSystemGit } from './git/client.js';
import { getGitRemoteConfig, prepareGitRemoteUrl } from './git/remote-access.js';
import { buildProxyEnvForUrl } from './request-proxy.js';
import {
    gitHttpClient as http,
} from './git/http-client.js';
import {
    cloneWithIsomorphicRetry as cloneRepoWithIsomorphicRetry,
    compactSystemGitRepo,
    hasIsomorphicGitUnpushedCommits,
    hasSystemGitLocalCommitsAhead,
    hasSystemGitTrackedChanges,
    inspectSystemGitCompactionNeed,
    isGitUpdateConflictError,
    listServerRefsWithCandidates as listServerRefsFromRemote,
    needsIsomorphicGitCompaction,
    parseLsRemoteSha,
    rebuildShallowWithIsomorphic,
    shallowUpdateSystemGitRepo,
} from './git/shallow-repo.js';
import { createHostDescriptor, createPluginContext } from './plugin-context.js';
import { getConfigValue, color } from './util.js';

const getConfiguredGitBackend = () => getConfigValue('git.backend', 'auto');

/** @type {Promise<typeof import('isomorphic-git').default> | null} */
let isomorphicGitPromise = null;

async function loadIsomorphicGit() {
    if (!isomorphicGitPromise) {
        isomorphicGitPromise = import('isomorphic-git')
            .then((mod) => mod.default ?? mod)
            .catch((error) => {
                isomorphicGitPromise = null;
                throw error;
            });
    }
    return isomorphicGitPromise;
}

function createPluginGit(baseDir) {
    return git(createHardenedSimpleGitOptions({
        ...(baseDir ? { baseDir } : {}),
        config: getGitRemoteConfig(),
    }));
}

async function preparePluginRemoteGit(pluginRepo, rawRemoteUrl) {
    const preparedUrl = await prepareGitRemoteUrl(rawRemoteUrl);
    if (preparedUrl !== rawRemoteUrl) {
        await pluginRepo.remote(['set-url', 'origin', preparedUrl]);
    }
    const proxyEnv = await buildProxyEnvForUrl(preparedUrl);
    return { remoteGit: proxyEnv ? pluginRepo.env(proxyEnv) : pluginRepo, preparedUrl };
}

const enableServerPlugins = !!getConfigValue('enableServerPlugins', false, 'boolean');
const enableServerPluginsAutoUpdate = !!getConfigValue('enableServerPluginsAutoUpdate', true, 'boolean');

/**
 * Map of loaded plugins.
 * @type {Map<string, any>}
 */
const loadedPlugins = new Map();

/**
 * @param {string} name
 * @returns {string}
 */
export function sanitizeServerPluginFolderName(name) {
    const base = String(name || '')
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 96);

    return base || 'server-plugin';
}

/**
 * @param {string} pluginUrl
 * @returns {string}
 */
export function deriveServerPluginFolderName(pluginUrl) {
    const normalized = String(pluginUrl || '')
        .trim()
        .replace(/[?#].*$/, '')
        .replace(/[\\/]+$/, '');

    const basename = path.posix.basename(normalized).replace(/\.git$/i, '');
    return sanitizeServerPluginFolderName(basename);
}

/**
 * @param {string} pluginsPath
 * @param {string} folderName
 * @returns {string}
 */
export function resolveServerPluginPath(pluginsPath, folderName) {
    const root = path.resolve(pluginsPath);
    const target = path.resolve(path.join(root, folderName));

    if (!(target === root || target.startsWith(root + path.sep))) {
        throw new Error('Resolved plugin path escapes the plugins directory');
    }

    return target;
}

async function getIsomorphicGitAuthor(pluginPath) {
    const isomorphicGit = await loadIsomorphicGit();
    const configuredName = await isomorphicGit.getConfig({
        fs,
        dir: pluginPath,
        path: 'user.name',
    }).catch(() => '');
    const configuredEmail = await isomorphicGit.getConfig({
        fs,
        dir: pluginPath,
        path: 'user.email',
    }).catch(() => '');

    const name = String(configuredName || '').trim() || 'Luker';
    const email = String(configuredEmail || '').trim() || 'noreply@luker.local';
    return { name, email };
}

async function getPluginRemoteUrlWithIsomorphic(pluginPath) {
    try {
        const isomorphicGit = await loadIsomorphicGit();
        return await isomorphicGit.getConfig({
            fs,
            dir: pluginPath,
            path: 'remote.origin.url',
        }) || '';
    } catch {
        return '';
    }
}

async function cloneWithIsomorphic({ pluginUrl, pluginPath }) {
    const isomorphicGit = await loadIsomorphicGit();
    return cloneRepoWithIsomorphicRetry({
        isomorphicGit,
        url: pluginUrl,
        targetPath: pluginPath,
        noTags: true,
    });
}

async function listServerRefsWithCandidates({ remoteUrl, prefix }) {
    const isomorphicGit = await loadIsomorphicGit();
    return listServerRefsFromRemote({
        isomorphicGit,
        remoteUrl,
        prefix,
    });
}

async function getPluginUpdateStatusWithIsomorphic(pluginPath) {
    const isomorphicGit = await loadIsomorphicGit();
    const remoteUrl = await getPluginRemoteUrlWithIsomorphic(pluginPath);
    const currentBranchName = await isomorphicGit.currentBranch({
        fs,
        dir: pluginPath,
        fullname: false,
    });

    const currentCommitHash = await isomorphicGit.resolveRef({
        fs,
        dir: pluginPath,
        ref: 'HEAD',
    }).catch(() => '');

    if (!currentBranchName || !remoteUrl) {
        return {
            isUpToDate: true,
            currentBranchName: currentBranchName || '',
            currentCommitHash,
            remoteUrl,
            resolvedRemoteUrl: remoteUrl,
        };
    }

    const preparedRemoteUrl = await prepareGitRemoteUrl(remoteUrl);
    const targetRef = `refs/heads/${currentBranchName}`;
    const { refs, resolvedUrl } = await listServerRefsWithCandidates({
        remoteUrl: preparedRemoteUrl,
        prefix: targetRef,
    });
    const match = refs.find(ref => ref.ref === targetRef);
    const remoteCommitHash = match ? match.oid : '';

    return {
        isUpToDate: !remoteCommitHash || currentCommitHash === remoteCommitHash,
        currentBranchName,
        currentCommitHash,
        remoteUrl: preparedRemoteUrl,
        resolvedRemoteUrl: resolvedUrl || preparedRemoteUrl,
    };
}

async function getPluginDirtyTrackedCountWithIsomorphic(isomorphicGit, pluginPath) {
    const statusRows = await isomorphicGit.statusMatrix({
        fs,
        dir: pluginPath,
    });
    return statusRows.filter(([, head, workdir, stage]) =>
        Number(head) > 0 && (Number(workdir) !== Number(head) || Number(stage) !== Number(head)),
    ).length;
}

async function updateServerPluginWithIsomorphic(pluginPath) {
    const isomorphicGit = await loadIsomorphicGit();
    const status = await getPluginUpdateStatusWithIsomorphic(pluginPath);
    if (!status.currentBranchName) {
        return status;
    }

    const pullUrl = status.resolvedRemoteUrl || status.remoteUrl;

    if (status.isUpToDate) {
        if (pullUrl && await needsIsomorphicGitCompaction({
            isomorphicGit,
            repoPath: pluginPath,
            currentBranch: status.currentBranchName,
        })) {
            const dirtyTrackedCount = await getPluginDirtyTrackedCountWithIsomorphic(isomorphicGit, pluginPath);
            const hasUnpushed = dirtyTrackedCount === 0
                ? await hasIsomorphicGitUnpushedCommits({
                    isomorphicGit,
                    repoPath: pluginPath,
                    currentBranch: status.currentBranchName,
                })
                : true;
            if (dirtyTrackedCount === 0 && !hasUnpushed) {
                await rebuildShallowWithIsomorphic({
                    isomorphicGit,
                    repoPath: pluginPath,
                    remoteUrl: pullUrl,
                    branch: status.currentBranchName,
                    expectedCommitHash: status.currentCommitHash,
                    compactionOnly: true,
                });
            }
        }
        return status;
    }

    const dirtyTrackedCount = await getPluginDirtyTrackedCountWithIsomorphic(isomorphicGit, pluginPath);
    if (dirtyTrackedCount > 0) {
        const error = new Error(`Plugin repository has ${dirtyTrackedCount} tracked local changes.`);
        // @ts-ignore
        error.statusCode = 409;
        throw error;
    }

    const hasUnpushed = await hasIsomorphicGitUnpushedCommits({
        isomorphicGit,
        repoPath: pluginPath,
        currentBranch: status.currentBranchName,
    });

    let currentCommitHash = '';
    if (!hasUnpushed && pullUrl) {
        try {
            const rebuilt = await rebuildShallowWithIsomorphic({
                isomorphicGit,
                repoPath: pluginPath,
                remoteUrl: pullUrl,
                branch: status.currentBranchName,
            });
            currentCommitHash = rebuilt.currentCommitHash;
        } catch (error) {
            if (isGitUpdateConflictError(error)) {
                // @ts-ignore
                error.statusCode = 409;
            }
            throw error;
        }
    } else {
        const author = await getIsomorphicGitAuthor(pluginPath);
        await isomorphicGit.pull({
            fs: noSymlinkFs,
            http,
            dir: pluginPath,
            remote: 'origin',
            ...(pullUrl ? { url: pullUrl } : {}),
            ref: status.currentBranchName,
            remoteRef: status.currentBranchName,
            singleBranch: true,
            fastForwardOnly: true,
            author,
        });
        currentCommitHash = await isomorphicGit.resolveRef({
            fs,
            dir: pluginPath,
            ref: 'HEAD',
        }).catch(() => '');
    }

    return {
        ...status,
        isUpToDate: false,
        currentCommitHash,
    };
}

/**
 * Updates or compacts a server plugin repository via system git using `ls-remote`,
 * shallow depth-1 fetch, and automatic GC.
 * @param {string} pluginPath
 * @param {string} folderName
 * @returns {Promise<{ remoteUrl: string, currentCommitHash: string, isUpToDate: boolean }>}
 */
async function updateServerPluginWithSystemGit(pluginPath, folderName) {
    const pluginRepo = createPluginGit(pluginPath);
    const isRepo = await pluginRepo.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
    if (!isRepo) {
        const error = new Error(`Directory is not a Git repository at ${folderName}`);
        // @ts-ignore
        error.statusCode = 409;
        throw error;
    }

    const rawRemoteUrl = await getPluginRemoteUrl(pluginPath);
    if (!rawRemoteUrl) {
        const error = new Error(`No git remote detected for ${folderName}`);
        // @ts-ignore
        error.statusCode = 409;
        throw error;
    }

    const { remoteGit, preparedUrl } = await preparePluginRemoteGit(pluginRepo, rawRemoteUrl);
    const currentBranch = String(await pluginRepo.revparse(['--abbrev-ref', 'HEAD'])).trim();
    if (!currentBranch || currentBranch === 'HEAD') {
        const error = new Error(`Plugin repository does not track an upstream branch at ${folderName}`);
        // @ts-ignore
        error.statusCode = 409;
        throw error;
    }

    const upstreamRef = String(await pluginRepo.revparse(['--symbolic-full-name', '@{u}']).catch(() => '')).trim();
    const remoteBranch = upstreamRef.startsWith('refs/remotes/origin/')
        ? upstreamRef.slice('refs/remotes/origin/'.length)
        : currentBranch;

    const currentCommitHash = String(await pluginRepo.revparse(['HEAD'])).trim();
    const lsRemoteOutput = await remoteGit.listRemote(['origin', `refs/heads/${remoteBranch}`]);
    const remoteCommitHash = parseLsRemoteSha(lsRemoteOutput);
    const isUpToDate = !remoteCommitHash || remoteCommitHash === currentCommitHash;

    if (isUpToDate) {
        const compaction = await inspectSystemGitCompactionNeed(pluginRepo, pluginPath, currentBranch, remoteBranch);
        if (compaction.needsCompaction
            && !(await hasSystemGitTrackedChanges(pluginRepo))
            && !(await hasSystemGitLocalCommitsAhead(pluginRepo, remoteBranch))) {
            await compactSystemGitRepo(pluginRepo, remoteGit, {
                currentBranch,
                remoteBranch,
                fetchShallow: compaction.hasLocalHistory,
            });
        }
        return {
            remoteUrl: preparedUrl,
            currentCommitHash,
            isUpToDate: true,
        };
    }

    try {
        await shallowUpdateSystemGitRepo(pluginRepo, remoteGit, {
            currentBranch,
            remoteBranch,
        });
    } catch (error) {
        if (isGitUpdateConflictError(error)) {
            // @ts-ignore
            error.statusCode = 409;
        }
        throw error;
    }

    const latestCommitHash = String(await pluginRepo.revparse(['HEAD'])).trim();
    return {
        remoteUrl: preparedUrl,
        currentCommitHash: latestCommitHash,
        isUpToDate: false,
    };
}

/**
 * @param {string} pluginPath
 * @returns {Promise<string>}
 */
async function getPluginRemoteUrl(pluginPath) {
    try {
        const configuredBackend = getConfiguredGitBackend();
        if (shouldUseSystemGit(configuredBackend)) {
            try {
                const pluginRepo = createPluginGit(pluginPath);
                const isRepo = await pluginRepo.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);

                if (isRepo) {
                    const remotes = await pluginRepo.getRemotes(true);
                    const origin = remotes.find(remote => remote.name === 'origin');
                    return origin?.refs?.fetch || origin?.refs?.push || '';
                }

                return '';
            } catch (error) {
                if (!canFallbackToBuiltinGit(configuredBackend, error)) {
                    return '';
                }
            }
        }

        return await getPluginRemoteUrlWithIsomorphic(pluginPath);
    } catch {
        return '';
    }
}

/**
 * @param {string} pluginPath
 * @returns {{ packageName: string, version: string, description: string }}
 */
function getPluginPackageMetadata(pluginPath) {
    try {
        const packageJsonPath = path.join(pluginPath, 'package.json');
        if (!fs.existsSync(packageJsonPath)) {
            return { packageName: '', version: '', description: '' };
        }

        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        return {
            packageName: String(packageJson?.name || ''),
            version: String(packageJson?.version || ''),
            description: String(packageJson?.description || ''),
        };
    } catch {
        return { packageName: '', version: '', description: '' };
    }
}

/**
 * @param {string} pluginsPath
 * @returns {Promise<Array<{directory: string, path: string, remoteUrl: string, packageName: string, version: string, description: string}>>}
 */
export async function listInstalledServerPlugins(pluginsPath) {
    const root = path.resolve(pluginsPath);

    if (!fs.existsSync(root)) {
        return [];
    }

    const directories = fs.readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .filter(entry => !entry.name.startsWith('.'));

    const plugins = await Promise.all(directories.map(async (entry) => {
        const pluginPath = path.join(root, entry.name);
        const metadata = getPluginPackageMetadata(pluginPath);
        const remoteUrl = await getPluginRemoteUrl(pluginPath);

        return {
            directory: entry.name,
            path: pluginPath,
            remoteUrl,
            ...metadata,
        };
    }));

    plugins.sort((left, right) => left.directory.localeCompare(right.directory));
    return plugins;
}

/**
 * @param {string} pluginsPath
 * @param {string} pluginUrl
 * @returns {Promise<{directory: string, path: string, remoteUrl: string, packageName: string, version: string, description: string}>}
 */
export async function installServerPlugin(pluginsPath, pluginUrl) {
    const remoteUrl = String(pluginUrl || '').trim();

    if (!remoteUrl) {
        const error = new Error('Missing plugin repository URL');
        // @ts-ignore
        error.statusCode = 400;
        throw error;
    }

    const root = path.resolve(pluginsPath);
    fs.mkdirSync(root, { recursive: true });

    const directory = deriveServerPluginFolderName(remoteUrl);
    const targetPath = resolveServerPluginPath(root, directory);

    if (fs.existsSync(targetPath)) {
        const error = new Error(`A plugin directory already exists at ${directory}`);
        // @ts-ignore
        error.statusCode = 409;
        throw error;
    }

    try {
        if (remoteUrl.startsWith('-')) {
            throw Object.assign(new Error('Invalid plugin repository URL'), { statusCode: 400 });
        }
        const preparedUrl = await prepareGitRemoteUrl(remoteUrl);
        const configuredBackend = getConfiguredGitBackend();
        if (!shouldUseSystemGit(configuredBackend)) {
            await cloneWithIsomorphic({
                pluginUrl: preparedUrl,
                pluginPath: targetPath,
            });
        } else {
            try {
                const proxyEnv = await buildProxyEnvForUrl(preparedUrl);
                const sg = git(createHardenedSimpleGitOptions({ config: getGitRemoteConfig() }));
                await (proxyEnv ? sg.env(proxyEnv) : sg).clone(preparedUrl, targetPath, {
                    '--depth': 1,
                    '--no-tags': null,
                    '--config': 'core.symlinks=false',
                });
            } catch (error) {
                if (!canFallbackToBuiltinGit(configuredBackend, error)) {
                    throw error;
                }

                await cloneWithIsomorphic({
                    pluginUrl: preparedUrl,
                    pluginPath: targetPath,
                });
            }
        }

        const metadata = getPluginPackageMetadata(targetPath);
        const resolvedRemoteUrl = await getPluginRemoteUrl(targetPath);

        return {
            directory,
            path: targetPath,
            remoteUrl: resolvedRemoteUrl || remoteUrl,
            ...metadata,
        };
    } catch (error) {
        fs.rmSync(targetPath, { recursive: true, force: true });
        throw error;
    }
}

/**
 * @param {string} pluginsPath
 * @param {string} directory
 * @returns {Promise<{directory: string, path: string, remoteUrl: string, packageName: string, version: string, description: string, currentCommitHash: string, isUpToDate: boolean}>}
 */
export async function updateServerPlugin(pluginsPath, directory) {
    const folderName = sanitizeServerPluginFolderName(directory);

    if (!folderName) {
        const error = new Error('Missing server plugin directory name');
        // @ts-ignore
        error.statusCode = 400;
        throw error;
    }

    const targetPath = resolveServerPluginPath(pluginsPath, folderName);
    if (!fs.existsSync(targetPath)) {
        const error = new Error(`Plugin directory does not exist at ${folderName}`);
        // @ts-ignore
        error.statusCode = 404;
        throw error;
    }

    let remoteUrl = '';
    let currentCommitHash = '';
    let isUpToDate = true;

    const configuredBackend = getConfiguredGitBackend();
    const runIsomorphicPluginUpdate = async () => {
        const result = await updateServerPluginWithIsomorphic(targetPath);
        remoteUrl = String(result.remoteUrl || '').trim();
        currentCommitHash = String(result.currentCommitHash || '').trim();
        isUpToDate = result.isUpToDate;
    };

    if (!shouldUseSystemGit(configuredBackend)) {
        await runIsomorphicPluginUpdate();
    } else {
        try {
            const result = await updateServerPluginWithSystemGit(targetPath, folderName);
            remoteUrl = result.remoteUrl;
            currentCommitHash = result.currentCommitHash;
            isUpToDate = result.isUpToDate;
        } catch (error) {
            if (!canFallbackToBuiltinGit(configuredBackend, error)) {
                throw error;
            }

            await runIsomorphicPluginUpdate();
        }
    }

    const metadata = getPluginPackageMetadata(targetPath);

    return {
        directory: folderName,
        path: targetPath,
        remoteUrl,
        currentCommitHash,
        isUpToDate,
        ...metadata,
    };
}

/**
 * @param {string} pluginsPath
 * @param {string} directory
 * @returns {Promise<{directory: string, path: string}>}
 */
export async function removeServerPlugin(pluginsPath, directory) {
    const folderName = sanitizeServerPluginFolderName(directory);

    if (!folderName) {
        const error = new Error('Missing server plugin directory name');
        // @ts-ignore
        error.statusCode = 400;
        throw error;
    }

    const targetPath = resolveServerPluginPath(pluginsPath, folderName);
    if (!fs.existsSync(targetPath)) {
        const error = new Error(`Plugin directory does not exist at ${folderName}`);
        // @ts-ignore
        error.statusCode = 404;
        throw error;
    }

    await fs.promises.rm(targetPath, { recursive: true, force: true });

    if (fs.existsSync(targetPath)) {
        const error = new Error(`Plugin directory still exists at ${folderName}`);
        // @ts-ignore
        error.statusCode = 409;
        throw error;
    }

    return {
        directory: folderName,
        path: targetPath,
    };
}

/**
 * Determine if a file is a CommonJS module.
 * @param {string} file Path to file
 * @returns {boolean} True if file is a CommonJS module
 */
const isCommonJS = (file) => path.extname(file) === '.js' || path.extname(file) === '.cjs';

/**
 * Determine if a file is an ECMAScript module.
 * @param {string} file Path to file
 * @returns {boolean} True if file is an ECMAScript module
 */
const isESModule = (file) => path.extname(file) === '.mjs';

/**
 * Load and initialize server plugins from a directory if they are enabled.
 * @param {import('express').Express} app Express app
 * @param {string} pluginsPath Path to plugins directory
 * @returns {Promise<Function>} Promise that resolves when all plugins are loaded. Resolves to a "cleanup" function to
 * be called before the server shuts down.
 */
export async function loadPlugins(app, pluginsPath) {
    /** @type {Array<{ id: string, fn: Function }>} */
    const exitEntries = [];
    /** @type {string[]} */
    const batchPluginIds = [];
    let cleanupStarted = false;
    /** @type {Promise<void> | null} */
    let cleanupPromise = null;
    const isCleanupStarted = () => cleanupStarted;

    // Call all plugin exit hooks independently and isolate failures
    const cleanup = () => {
        if (!cleanupPromise) {
            cleanupStarted = true;
            cleanupPromise = (async () => {
                try {
                    const outcomes = await Promise.allSettled(
                        exitEntries.map(async ({ fn }) => await fn()),
                    );
                    outcomes.forEach((outcome, index) => {
                        if (outcome.status === 'rejected') {
                            console.error(`Failed to clean up server plugin '${exitEntries[index].id}':`, outcome.reason);
                        }
                    });
                } finally {
                    for (const id of batchPluginIds) {
                        loadedPlugins.delete(id);
                    }
                }
            })();
        }
        return cleanupPromise;
    };

    try {
        // Server plugins are disabled.
        if (!enableServerPlugins) {
            return cleanup;
        }

        // Plugins directory does not exist.
        if (!fs.existsSync(pluginsPath)) {
            return cleanup;
        }

        // Android stores plugins outside the runtime. Import through its prepared
        // alias so host-relative imports and package lookups retain the host layout.
        const loadPath = process.env.LUKER_SERVER_PLUGINS_LOAD_PATH || pluginsPath;
        if (loadPath !== pluginsPath && fs.realpathSync(loadPath) !== fs.realpathSync(pluginsPath)) {
            throw new Error('Server plugin load path does not refer to the configured plugins directory');
        }

        const files = fs.readdirSync(pluginsPath);

        // No plugins to load.
        if (files.length === 0) {
            return cleanup;
        }

        await updatePlugins(pluginsPath);

        const host = await createHostDescriptor();
        const persistentPluginsRoot = path.resolve(pluginsPath);

        for (const file of files) {
            const pluginFilePath = path.join(loadPath, file);

            try {
                if (fs.statSync(pluginFilePath).isDirectory()) {
                    await loadFromDirectory(
                        app,
                        pluginFilePath,
                        exitEntries,
                        host,
                        batchPluginIds,
                        path.resolve(persistentPluginsRoot, file),
                        isCleanupStarted,
                    );
                    continue;
                }

                // Not a JavaScript file.
                if (!isCommonJS(file) && !isESModule(file)) {
                    continue;
                }

                await loadFromFile(
                    app,
                    pluginFilePath,
                    exitEntries,
                    host,
                    batchPluginIds,
                    persistentPluginsRoot,
                    isCleanupStarted,
                );
            } catch (entryError) {
                console.error(`Failed to inspect plugin entry ${pluginFilePath}:`, entryError);
            }
        }

        if (loadedPlugins.size > 0) {
            console.log(`${loadedPlugins.size} server plugin(s) are currently loaded. Make sure you know exactly what they do, and only install plugins from trusted sources!`);
        }

        return cleanup;
    } catch (error) {
        console.error('Plugin loading failed.', error);
        return cleanup;
    }
}

/**
 * Loads and initializes a plugin from a directory.
 * @param {import('express').Express} app Express app
 * @param {string} pluginDirectoryPath Path to plugin directory
 * @param {Array<{ id: string, fn: Function }>} exitEntries Collected exit entries for this load batch
 * @param {object} host Shared host descriptor
 * @param {string[]} batchPluginIds Plugin IDs registered in this load batch
 * @param {string} pluginDir Persistent physical plugin directory path
 * @param {Function} isCleanupStarted Batch cleanup state predicate
 * @returns {Promise<void>}
 */
async function loadFromDirectory(app, pluginDirectoryPath, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted) {
    const files = fs.readdirSync(pluginDirectoryPath);

    // No plugins to load.
    if (files.length === 0) {
        return;
    }

    // Plugin is an npm package.
    let attemptedPackageMain = null;
    const packageJsonFilePath = path.join(pluginDirectoryPath, 'package.json');
    if (fs.existsSync(packageJsonFilePath)) {
        const result = await loadFromPackage(app, packageJsonFilePath, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted);
        if (result.loaded) {
            return;
        }
        attemptedPackageMain = result.attemptedPath;
    }

    // Plugin is a module file.
    const fileTypes = ['index.js', 'index.cjs', 'index.mjs'];

    for (const fileType of fileTypes) {
        const filePath = path.join(pluginDirectoryPath, fileType);
        if (attemptedPackageMain && path.resolve(filePath) === attemptedPackageMain) {
            continue;
        }
        if (fs.existsSync(filePath)) {
            if (await loadFromFile(app, filePath, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted)) {
                return;
            }
        }
    }
}

/**
 * Loads and initializes a plugin from an npm package.
 * @param {import('express').Express} app Express app
 * @param {string} packageJsonPath Path to package.json file
 * @param {Array<{ id: string, fn: Function }>} exitEntries Collected exit entries for this load batch
 * @param {object} host Shared host descriptor
 * @param {string[]} batchPluginIds Plugin IDs registered in this load batch
 * @param {string} pluginDir Persistent physical plugin directory path
 * @param {Function} isCleanupStarted Batch cleanup state predicate
 * @returns {Promise<{ loaded: boolean, attemptedPath: string | null }>} Load result and resolved main entry path
 */
async function loadFromPackage(app, packageJsonPath, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted) {
    let attemptedPath = null;
    try {
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        if (packageJson.main) {
            const pluginFilePath = path.join(path.dirname(packageJsonPath), packageJson.main);
            attemptedPath = path.resolve(pluginFilePath);
            const loaded = await loadFromFile(app, pluginFilePath, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted);
            return { loaded, attemptedPath };
        }
    } catch (error) {
        console.error(`Failed to load plugin from ${packageJsonPath}: ${error}`);
    }
    return { loaded: false, attemptedPath };
}

/**
 * Loads and initializes a plugin from a file.
 * @param {import('express').Express} app Express app
 * @param {string} pluginFilePath Path to plugin entry file
 * @param {Array<{ id: string, fn: Function }>} exitEntries Collected exit entries for this load batch
 * @param {object} host Shared host descriptor
 * @param {string[]} batchPluginIds Plugin IDs registered in this load batch
 * @param {string} pluginDir Persistent physical plugin directory path
 * @param {Function} isCleanupStarted Batch cleanup state predicate
 * @returns {Promise<boolean>} Promise that resolves to true if plugin was loaded successfully
 */
async function loadFromFile(app, pluginFilePath, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted) {
    try {
        const fileUrl = url.pathToFileURL(pluginFilePath).toString();
        const plugin = await import(fileUrl);
        console.log(`Initializing plugin from ${pluginFilePath}`);
        return await initPlugin(app, plugin, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted);
    } catch (error) {
        console.error(`Failed to load plugin from ${pluginFilePath}: ${error}`);
        return false;
    }
}

/**
 * Check whether a plugin ID is valid (only lowercase alphanumeric, hyphens, and underscores).
 * @param {string} id The plugin ID to check
 * @returns {boolean} True if the plugin ID is valid.
 */
function isValidPluginID(id) {
    return /^[a-z0-9_-]+$/.test(id);
}

/**
 * Initializes a plugin module.
 * @param {import('express').Express} app Express app
 * @param {any} plugin Plugin module
 * @param {Array<{ id: string, fn: Function }>} exitEntries Collected exit entries for this load batch
 * @param {object} host Shared host descriptor
 * @param {string[]} batchPluginIds Plugin IDs registered in this load batch
 * @param {string} pluginDir Persistent physical plugin directory path
 * @param {Function} isCleanupStarted Batch cleanup state predicate
 * @returns {Promise<boolean>} Promise that resolves to true if plugin was initialized successfully
 */
async function initPlugin(app, plugin, exitEntries, host, batchPluginIds, pluginDir, isCleanupStarted) {
    const info = plugin.info || plugin.default?.info;
    if (!info || typeof info !== 'object') {
        console.error('Failed to load plugin module; plugin info not found');
        return false;
    }

    // We don't currently use "name" or "description" but it would be nice to have a UI for listing server plugins, so
    // require them now just to be safe
    for (const field of ['id', 'name', 'description']) {
        if (typeof info[field] !== 'string') {
            console.error(`Failed to load plugin module; plugin info missing field '${field}'`);
            return false;
        }
    }

    const init = plugin.init || plugin.default?.init;
    if (typeof init !== 'function') {
        console.error('Failed to load plugin module; no init function');
        return false;
    }

    const { id } = info;

    if (!isValidPluginID(id)) {
        console.error(`Failed to load plugin module; invalid plugin ID '${id}'`);
        return false;
    }

    if (loadedPlugins.has(id)) {
        console.error(`Failed to load plugin module; plugin ID '${id}' is already in use`);
        return false;
    }

    // Allow the plugin to register API routes under /api/plugins/[plugin ID] via a router
    const router = express.Router();
    /** @type {Function[]} */
    const pluginExitHooks = [];
    let initCompleted = false;
    const context = createPluginContext({
        host,
        pluginInfo: info,
        pluginDir,
        registerExitHook: (fn) => {
            if (!initCompleted) {
                pluginExitHooks.push(fn);
                return;
            }
            if (isCleanupStarted()) {
                throw new Error(`Cannot register onExit hook for server plugin '${id}' after cleanup has started`);
            }
            exitEntries.push({ id, fn });
        },
    });

    try {
        await init(router, context);
    } catch (error) {
        for (const fn of [...pluginExitHooks].reverse()) {
            try {
                await fn();
            } catch (rollbackError) {
                console.error(`Failed to roll back server plugin '${id}':`, rollbackError);
            }
        }
        throw error;
    }

    loadedPlugins.set(id, plugin);
    batchPluginIds.push(id);

    // Add API routes to the app if the plugin registered any
    if (router.stack.length > 0) {
        app.use(`/api/plugins/${id}`, router);
    }

    const exit = plugin.exit || plugin.default?.exit;
    if (typeof exit === 'function') {
        exitEntries.push({ id, fn: exit });
    }
    for (const fn of pluginExitHooks) {
        exitEntries.push({ id, fn });
    }
    initCompleted = true;

    return true;
}

/**
 * Automatically update all git plugins in the ./plugins directory
 * @param {string} pluginsPath Path to plugins directory
 */
async function updatePlugins(pluginsPath) {
    if (!enableServerPluginsAutoUpdate) {
        return;
    }

    const directories = fs.readdirSync(pluginsPath)
        .filter(file => !file.startsWith('.'))
        .filter(file => fs.statSync(path.join(pluginsPath, file)).isDirectory());

    if (directories.length === 0) {
        return;
    }

    console.log(color.blue('Auto-updating server plugins... Set'), color.yellow('enableServerPluginsAutoUpdate: false'), color.blue('in config.yaml to disable this feature.'));

    let pluginsToUpdate = 0;
    const configuredBackend = getConfiguredGitBackend();
    const useSystemGit = shouldUseSystemGit(configuredBackend);

    for (const directory of directories) {
        try {
            const pluginPath = path.join(pluginsPath, directory);
            const runIsomorphicAutoUpdate = async () => {
                if (!fs.existsSync(path.join(pluginPath, '.git'))) {
                    return;
                }

                const result = await updateServerPluginWithIsomorphic(pluginPath);
                if (result.isUpToDate) {
                    return;
                }

                pluginsToUpdate++;
                console.log(`Plugin ${color.green(directory)} updated with isomorphic-git to commit ${color.cyan(result.currentCommitHash)}`);
            };

            if (!useSystemGit) {
                await runIsomorphicAutoUpdate();
                continue;
            }

            try {
                const pluginRepo = createPluginGit(pluginPath);
                const isRepo = await pluginRepo.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
                if (!isRepo) {
                    continue;
                }

                const rawRemoteUrl = await getPluginRemoteUrl(pluginPath);
                if (!rawRemoteUrl) continue;

                const result = await updateServerPluginWithSystemGit(pluginPath, directory);
                if (result.isUpToDate) {
                    continue;
                }

                pluginsToUpdate++;
                console.log(`Plugin ${color.green(directory)} updated to commit ${color.cyan(result.currentCommitHash)}`);
            } catch (error) {
                if (!canFallbackToBuiltinGit(configuredBackend, error)) {
                    throw error;
                }

                await runIsomorphicAutoUpdate();
            }
        } catch (error) {
            console.error(color.red(`Failed to update plugin ${directory}: ${error.message}`));
        }
    }

    if (pluginsToUpdate === 0) {
        console.log('All plugins are up to date.');
    }
}
