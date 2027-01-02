import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { sync as commandExistsSync } from 'command-exists';

import { sanitizeServerPluginFolderName, resolveServerPluginPath } from './plugin-loader.js';
import { IS_MOBILE_RUNTIME } from './runtime-capabilities.js';

/**
 * @typedef {object} PluginDependencyStatus
 * @property {boolean} hasDependencies
 * @property {string[]} declared
 * @property {string[]} required
 * @property {string[]} optional
 * @property {string[]} missing
 * @property {string[]} missingRequired
 * @property {string[]} missingOptional
 * @property {boolean} needsInstall
 */

/**
 * @param {string} pluginPath
 * @returns {PluginDependencyStatus}
 */
export function getPluginDependencyStatus(pluginPath) {
    const empty = {
        hasDependencies: false,
        declared: [],
        required: [],
        optional: [],
        missing: [],
        missingRequired: [],
        missingOptional: [],
        needsInstall: false,
    };
    try {
        const packageJsonPath = path.join(pluginPath, 'package.json');
        if (!fs.existsSync(packageJsonPath)) {
            return empty;
        }

        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        const optionalSet = new Set(Object.keys(packageJson?.optionalDependencies || {}));
        const optional = [...optionalSet].sort();
        const required = Object.keys(packageJson?.dependencies || {})
            .filter((name) => !optionalSet.has(name))
            .sort();
        const declared = [...required, ...optional].sort();
        if (declared.length === 0) {
            return empty;
        }

        const isMissing = (name) => !fs.existsSync(path.join(pluginPath, 'node_modules', name, 'package.json'));
        const missingRequired = required.filter(isMissing);
        const missingOptional = optional.filter(isMissing);
        const missing = [...missingRequired, ...missingOptional].sort();

        return {
            hasDependencies: true,
            declared,
            required,
            optional,
            missing,
            missingRequired,
            missingOptional,
            needsInstall: missingRequired.length > 0,
        };
    } catch {
        return empty;
    }
}

/**
 * @param {string} pluginPath
 * @returns {Promise<void>}
 */
function installWithNpm(pluginPath) {
    return new Promise((resolve, reject) => {
        const child = spawn('npm', ['install', '--omit=dev', '--ignore-scripts'], { cwd: pluginPath, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`npm install exited with code ${code}: ${stderr.slice(-500)}`));
            }
        });
    });
}

/**
 * @param {string} pluginPath
 * @returns {Promise<void>}
 */
async function installWithArborist(pluginPath) {
    const { default: Arborist } = await import('@npmcli/arborist');
    const cacheRoot = path.join(globalThis.DATA_ROOT || os.tmpdir(), '_cache', 'npm');
    const cache = path.join(cacheRoot, 'cache');
    const tmp = path.join(cacheRoot, 'tmp');
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(tmp, { recursive: true });
    const arborist = new Arborist({ path: pluginPath, cache, tmp, binLinks: false, ignoreScripts: true });
    await arborist.reify({ omit: ['dev'] });
}

/**
 * @param {string} pluginsPath
 * @param {string} directory
 * @param {{ forceManager?: 'arborist' }} [options]
 * @returns {Promise<{ directory: string, path: string, manager: 'npm'|'arborist'|null, installed: boolean }>}
 */
export async function installPluginDependencies(pluginsPath, directory, options = {}) {
    const requestedName = String(directory || '').trim();
    if (!requestedName) {
        const error = new Error('Missing server plugin directory name');
        error.statusCode = 400;
        throw error;
    }

    const folderName = sanitizeServerPluginFolderName(requestedName);

    if (folderName === '.') {
        const error = new Error('Invalid server plugin directory name');
        error.statusCode = 400;
        throw error;
    }

    let targetPath;
    try {
        targetPath = resolveServerPluginPath(pluginsPath, folderName);
    } catch (error) {
        error.statusCode = 400;
        throw error;
    }

    if (!fs.existsSync(targetPath)) {
        const error = new Error(`Plugin directory does not exist at ${folderName}`);
        error.statusCode = 404;
        throw error;
    }

    const status = getPluginDependencyStatus(targetPath);
    if (status.missing.length === 0) {
        return { directory: folderName, path: targetPath, manager: null, installed: false };
    }

    try {
        const useNpm = options.forceManager !== 'arborist' && !IS_MOBILE_RUNTIME && commandExistsSync('npm');
        let manager = 'arborist';
        if (useNpm) {
            try {
                await installWithNpm(targetPath);
                manager = 'npm';
            } catch (error) {
                console.warn(`[Plugin Loader] npm install failed, falling back to arborist: ${error.message}`);
                await installWithArborist(targetPath);
            }
        } else {
            await installWithArborist(targetPath);
        }

        const afterStatus = getPluginDependencyStatus(targetPath);
        const installed = afterStatus.missing.length < status.missing.length;
        return { directory: folderName, path: targetPath, manager, installed };
    } catch (error) {
        const wrapped = new Error(`Failed to install dependencies for ${folderName}: ${error.message}`);
        wrapped.statusCode = 500;
        throw wrapped;
    }
}
