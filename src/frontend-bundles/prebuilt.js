import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LEGACY_VENDOR_FILES = Object.freeze([
    'lib.core.bundle.js',
    'lib.optional.bundle.js',
    'codemirror.bundle.js',
]);

export const ASSET_MANIFEST_FILENAME = 'asset-manifest.json';

const REQUIRED_BUNDLE_KEYS = Object.freeze([
    'libCore',
    'libOptional',
    'codemirror',
    'appInit',
    'appCore',
    'faviconTheme',
]);

/**
 * Checks whether a manifest entry filename is a flat basename without directory segments.
 * @param {unknown} name
 * @returns {name is string}
 */
function isFlatFilename(name) {
    return typeof name === 'string'
        && name.length > 0
        && !name.includes('/')
        && !name.includes('\\')
        && path.basename(name) === name
        && name !== '.'
        && name !== '..';
}

/**
 * Extracts the flat bundle filename from an `/_assets/<filename>` URL or plain flat filename.
 * @param {unknown} value
 * @returns {string | null}
 */
function extractBundleFilename(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return null;
    }
    const stripped = value.startsWith('/_assets/') ? value.slice('/_assets/'.length) : value;
    return isFlatFilename(stripped) ? stripped : null;
}

/**
 * Validates that a frontend bundle output directory contains a complete, flat,
 * schema-valid `asset-manifest.json`, all three legacy compatibility wrappers,
 * and every emitted file referenced by the manifest.
 * @param {string} dir
 * @returns {{ valid: boolean, manifest?: object, missing?: string[], error?: string }}
 */
export function validateBundleOutputDir(dir) {
    if (typeof dir !== 'string' || dir.trim().length === 0) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME, ...LEGACY_VENDOR_FILES],
            error: 'Bundle output directory path is empty.',
        };
    }

    const trimmedDir = dir.trim();
    if (!fs.existsSync(trimmedDir) || !fs.statSync(trimmedDir).isDirectory()) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME, ...LEGACY_VENDOR_FILES],
            error: `Bundle output directory does not exist: ${trimmedDir}`,
        };
    }

    const missing = [];
    const manifestPath = path.join(trimmedDir, ASSET_MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
        missing.push(ASSET_MANIFEST_FILENAME);
        for (const legacyFile of LEGACY_VENDOR_FILES) {
            const legacyPath = path.join(trimmedDir, legacyFile);
            if (!fs.existsSync(legacyPath) || !fs.statSync(legacyPath).isFile()) {
                missing.push(legacyFile);
            }
        }
        return {
            valid: false,
            missing,
            error: `Missing ${ASSET_MANIFEST_FILENAME} in ${trimmedDir}`,
        };
    }

    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME],
            error: `Invalid ${ASSET_MANIFEST_FILENAME} in ${trimmedDir}: ${error?.message || String(error)}`,
        };
    }

    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME],
            error: `${ASSET_MANIFEST_FILENAME} must contain a JSON object.`,
        };
    }

    if (manifest.schemaVersion !== 1) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME],
            error: `Unsupported ${ASSET_MANIFEST_FILENAME} schemaVersion: ${String(manifest.schemaVersion)}`,
        };
    }

    if (typeof manifest.staticTreeHash !== 'string' || !/^[0-9a-f]{12}$/.test(manifest.staticTreeHash)) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME],
            error: `Invalid staticTreeHash in ${ASSET_MANIFEST_FILENAME}.`,
        };
    }

    if (!manifest.bundles || typeof manifest.bundles !== 'object' || Array.isArray(manifest.bundles)) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME],
            error: `Missing bundles map in ${ASSET_MANIFEST_FILENAME}.`,
        };
    }

    if (!manifest.facades || typeof manifest.facades !== 'object' || Array.isArray(manifest.facades)) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME],
            error: `Missing facades map in ${ASSET_MANIFEST_FILENAME}.`,
        };
    }

    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
        return {
            valid: false,
            missing: [ASSET_MANIFEST_FILENAME],
            error: `Missing files list in ${ASSET_MANIFEST_FILENAME}.`,
        };
    }

    const manifestFiles = new Set();
    const requiredFiles = new Set(LEGACY_VENDOR_FILES);
    for (const file of manifest.files) {
        if (!isFlatFilename(file)) {
            return {
                valid: false,
                missing: [String(file)],
                error: `Non-flat or invalid filename in ${ASSET_MANIFEST_FILENAME}: ${String(file)}`,
            };
        }
        manifestFiles.add(file);
        requiredFiles.add(file);
    }

    for (const key of REQUIRED_BUNDLE_KEYS) {
        const fileName = extractBundleFilename(manifest.bundles[key]);
        if (!fileName) {
            return {
                valid: false,
                missing: [ASSET_MANIFEST_FILENAME],
                error: `Invalid bundles.${key} entry in ${ASSET_MANIFEST_FILENAME}.`,
            };
        }
        requiredFiles.add(fileName);
    }

    if (manifest.bundles.extensions !== undefined) {
        if (!manifest.bundles.extensions || typeof manifest.bundles.extensions !== 'object' || Array.isArray(manifest.bundles.extensions)) {
            return {
                valid: false,
                missing: [ASSET_MANIFEST_FILENAME],
                error: `Invalid bundles.extensions map in ${ASSET_MANIFEST_FILENAME}.`,
            };
        }
        for (const [extName, value] of Object.entries(manifest.bundles.extensions)) {
            if (typeof value !== 'string' || !value.startsWith('/_assets/')) {
                return {
                    valid: false,
                    missing: [ASSET_MANIFEST_FILENAME],
                    error: `Invalid bundles.extensions.${extName} entry in ${ASSET_MANIFEST_FILENAME}.`,
                };
            }
            const fileName = extractBundleFilename(value);
            if (!fileName || !manifestFiles.has(fileName)) {
                return {
                    valid: false,
                    missing: [ASSET_MANIFEST_FILENAME],
                    error: `Invalid bundles.extensions.${extName} entry in ${ASSET_MANIFEST_FILENAME}.`,
                };
            }
            requiredFiles.add(fileName);
        }
    }

    if (manifest.bundles.styles !== undefined) {
        if (!Array.isArray(manifest.bundles.styles)) {
            return {
                valid: false,
                missing: [ASSET_MANIFEST_FILENAME],
                error: `Invalid bundles.styles list in ${ASSET_MANIFEST_FILENAME}.`,
            };
        }
        for (let idx = 0; idx < manifest.bundles.styles.length; idx += 1) {
            const styleEntry = manifest.bundles.styles[idx];
            if (!styleEntry || typeof styleEntry !== 'object' || Array.isArray(styleEntry)) {
                return {
                    valid: false,
                    missing: [ASSET_MANIFEST_FILENAME],
                    error: `Invalid bundles.styles[${idx}] entry in ${ASSET_MANIFEST_FILENAME}.`,
                };
            }
            if (typeof styleEntry.name !== 'string' || styleEntry.name.trim().length === 0) {
                return {
                    valid: false,
                    missing: [ASSET_MANIFEST_FILENAME],
                    error: `Invalid bundles.styles[${idx}].name entry in ${ASSET_MANIFEST_FILENAME}.`,
                };
            }
            if (typeof styleEntry.url !== 'string'
                || !styleEntry.url.startsWith('/_assets/')
                || !styleEntry.url.endsWith('.css')) {
                return {
                    valid: false,
                    missing: [ASSET_MANIFEST_FILENAME],
                    error: `Invalid bundles.styles[${idx}].url entry in ${ASSET_MANIFEST_FILENAME}.`,
                };
            }
            const fileName = extractBundleFilename(styleEntry.url);
            if (!fileName || !manifestFiles.has(fileName)) {
                return {
                    valid: false,
                    missing: [ASSET_MANIFEST_FILENAME],
                    error: `Invalid bundles.styles[${idx}].url entry in ${ASSET_MANIFEST_FILENAME}.`,
                };
            }
            if (!Array.isArray(styleEntry.sources) || styleEntry.sources.length === 0) {
                return {
                    valid: false,
                    missing: [ASSET_MANIFEST_FILENAME],
                    error: `Invalid bundles.styles[${idx}].sources list in ${ASSET_MANIFEST_FILENAME}.`,
                };
            }
            for (const src of styleEntry.sources) {
                if (typeof src !== 'string'
                    || src.trim().length === 0
                    || src.startsWith('/')
                    || src.includes('\\')
                    || src.includes('\0')
                    || src.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) {
                    return {
                        valid: false,
                        missing: [ASSET_MANIFEST_FILENAME],
                        error: `Invalid bundles.styles[${idx}].sources entry "${String(src)}" in ${ASSET_MANIFEST_FILENAME}.`,
                    };
                }
            }
            requiredFiles.add(fileName);
        }
    }

    for (const fileName of requiredFiles) {
        const absPath = path.join(trimmedDir, fileName);
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
            missing.push(fileName);
        }
    }

    if (missing.length > 0) {
        return {
            valid: false,
            missing,
            error: `Incomplete bundle directory ${trimmedDir}; missing: ${missing.join(', ')}`,
        };
    }

    return { valid: true, manifest };
}

/**
 * Enumerates candidate `<hash>/output` subdirectories under `webpackRoot`, validates
 * each via `validateBundleOutputDir`, and returns the valid candidate whose
 * `asset-manifest.json` has the newest `mtimeMs` (breaking ties by directory name descending).
 * @param {string} webpackRoot
 * @returns {{ dir: string | null, manifest: object | null, errors: string[] }}
 */
export function resolveLatestBundleOutputDir(webpackRoot) {
    if (typeof webpackRoot !== 'string' || !fs.existsSync(webpackRoot)) {
        return { dir: null, manifest: null, errors: [] };
    }
    const candidateNames = fs.readdirSync(webpackRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name);
    const validCandidates = [];
    const errors = [];
    for (const name of candidateNames) {
        const dir = path.join(webpackRoot, name, 'output');
        const validation = validateBundleOutputDir(dir);
        if (!validation.valid) {
            errors.push(validation.error);
            continue;
        }
        const mtimeMs = fs.statSync(path.join(dir, ASSET_MANIFEST_FILENAME)).mtimeMs;
        validCandidates.push({ name, dir, manifest: validation.manifest, mtimeMs });
    }
    if (validCandidates.length === 0) {
        return { dir: null, manifest: null, errors };
    }
    validCandidates.sort((a, b) => {
        if (b.mtimeMs !== a.mtimeMs) {
            return b.mtimeMs - a.mtimeMs;
        }
        return a.name < b.name ? 1 : (a.name > b.name ? -1 : 0);
    });
    const latest = validCandidates[0];
    return { dir: latest.dir, manifest: latest.manifest, errors };
}

/**
 * Atomically stages a validated flat bundle output directory into `targetDir`
 * (using hard-links when on the same filesystem so zero duplicate bytes are stored).
 * @param {string} sourceDir
 * @param {string} targetDir
 * @returns {{ dir: string, manifest: object }}
 */
export function stagePrebuiltBundlesDir(sourceDir, targetDir) {
    const sourceValidation = validateBundleOutputDir(sourceDir);
    if (!sourceValidation.valid) {
        throw new Error(`Cannot stage invalid frontend bundles from "${sourceDir}": ${sourceValidation.error}`);
    }

    const resolvedSource = path.resolve(sourceDir);
    const resolvedTarget = path.resolve(targetDir);
    if (resolvedSource === resolvedTarget) {
        return { dir: resolvedTarget, manifest: sourceValidation.manifest };
    }

    const stagingDir = `${resolvedTarget}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.mkdirSync(stagingDir, { recursive: true });
    try {
        for (const entry of fs.readdirSync(resolvedSource, { withFileTypes: true })) {
            const srcFile = path.join(resolvedSource, entry.name);
            if (!fs.statSync(srcFile).isFile()) {
                continue;
            }
            const dstFile = path.join(stagingDir, entry.name);
            try {
                fs.linkSync(srcFile, dstFile);
            } catch (error) {
                if (error?.code === 'EXDEV' || error?.code === 'EPERM' || error?.code === 'ENOTSUP') {
                    fs.copyFileSync(srcFile, dstFile);
                } else {
                    throw error;
                }
            }
        }

        const stagedValidation = validateBundleOutputDir(stagingDir);
        if (!stagedValidation.valid) {
            throw new Error(`Staged pre-built frontend bundles failed validation: ${stagedValidation.error}`);
        }

        fs.rmSync(resolvedTarget, { recursive: true, force: true });
        fs.renameSync(stagingDir, resolvedTarget);
        return { dir: resolvedTarget, manifest: stagedValidation.manifest };
    } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw error;
    }
}
