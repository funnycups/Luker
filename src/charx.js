import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import _ from 'lodash';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { normalizeZipEntryPath, ensureDirectory } from './util.js';
import {
    DEFAULT_MAX_ZIP_ENTRY_BYTES,
    ZIP_METADATA_MAX_BYTES,
    extractFileFromZipBuffer,
    readZipStreamToBuffer,
    streamZipEntries,
    streamZipEntryToFile,
} from './util/zip.js';
import { DEFAULT_AVATAR_PATH, IMPORT_IMAGE_EXTENSIONS } from './constants.js';

const CHARX_STAGED_STORE = Symbol('charxStagedStore');

/**
 * Disk-backed asset map returned by `CharXParser.parse()` so large CharX image
 * archives stream directly to temporary files one entry at a time instead of
 * holding every extracted asset in process RAM simultaneously.
 *
 * Implements `Map`'s read interface on demand for callers that inspect entries,
 * while `persistCharXAssets` copies staged files directly into place and deletes
 * the staging directory in a `finally` block.
 */
class StagedCharXAssetsMap extends Map {
    /** @type {string} */
    #stagingDir;
    /** @type {Map<string, string>} */
    #stagedPaths;
    #cleanedUp = false;

    /**
     * @param {string} stagingDir
     * @param {Map<string, string>} stagedPaths
     */
    constructor(stagingDir, stagedPaths) {
        super();
        this.#stagingDir = stagingDir;
        this.#stagedPaths = stagedPaths;
        this[CHARX_STAGED_STORE] = {
            getFilePath: (zipPath) => this.#stagedPaths.get(zipPath),
            cleanup: () => this.cleanup(),
        };
    }

    get size() {
        return this.#stagedPaths.size;
    }

    has(key) {
        return this.#stagedPaths.has(key);
    }

    get(key) {
        const filePath = this.#stagedPaths.get(key);
        if (!filePath || this.#cleanedUp) {
            return undefined;
        }
        return fs.readFileSync(filePath);
    }

    keys() {
        return this.#stagedPaths.keys();
    }

    * entries() {
        if (this.#cleanedUp) {
            return;
        }
        for (const key of this.#stagedPaths.keys()) {
            const buf = this.get(key);
            if (buf !== undefined) {
                yield /** @type {[string, Buffer]} */ ([key, buf]);
            }
        }
    }

    * values() {
        for (const [, buf] of this.entries()) {
            yield buf;
        }
    }

    [Symbol.iterator]() {
        return this.entries();
    }

    forEach(callbackfn, thisArg) {
        for (const [key, buf] of this.entries()) {
            callbackfn.call(thisArg, buf, key, this);
        }
    }

    cleanup() {
        if (this.#cleanedUp) {
            return;
        }
        this.#cleanedUp = true;
        this.#stagedPaths.clear();
        fs.rmSync(this.#stagingDir, { recursive: true, force: true });
    }
}

/**
 * Atomically copies a staged file into `destPath` without loading its contents
 * into the Node.js heap.
 * @param {string} stagedPath
 * @param {string} destPath
 */
function copyStagedFileAtomicSync(stagedPath, destPath) {
    const tmpPath = path.join(
        path.dirname(destPath),
        `.charx-tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`,
    );
    try {
        fs.copyFileSync(stagedPath, tmpPath);
        fs.renameSync(tmpPath, destPath);
    } catch (err) {
        fs.rmSync(tmpPath, { force: true });
        throw err;
    }
}

// 'embeded://' is intentional - RisuAI exports use this misspelling
const CHARX_EMBEDDED_URI_PREFIXES = ['embeded://', 'embedded://', '__asset:'];
const CHARX_IMAGE_EXTENSIONS = IMPORT_IMAGE_EXTENSIONS;
const CHARX_SPRITE_TYPES = new Set(['emotion', 'expression']);
const CHARX_BACKGROUND_TYPES = new Set(['background']);

// ZIP local file header signature: PK\x03\x04
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4B, 0x03, 0x04]);

/**
 * Find ZIP data start in buffer (handles SFX/self-extracting archives).
 * @param {Buffer} buffer
 * @returns {Buffer} Buffer starting at ZIP signature, or original if not found
 */
function findZipStart(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const index = buf.indexOf(ZIP_SIGNATURE);
    if (index > 0) {
        return buf.slice(index);
    }
    return buf;
}

/**
 * @typedef {Object} CharXAsset
 * @property {string} type - Asset type (emotion, expression, background, etc.)
 * @property {string} name - Asset name from metadata
 * @property {string} ext - File extension (lowercase, no dot)
 * @property {string} zipPath - Normalized path within the ZIP archive
 * @property {number} order - Original index in assets array
 * @property {string} [storageCategory] - 'sprite' | 'background' | 'misc' (set by mapCharXAssetsForStorage)
 * @property {string} [baseName] - Normalized filename base (set by mapCharXAssetsForStorage)
 */

/**
 * @typedef {Object} CharXParseResult
 * @property {Object} card - Parsed card.json (CCv2 or CCv3 spec)
 * @property {string|Buffer} avatar - Avatar image buffer or DEFAULT_AVATAR_PATH
 * @property {CharXAsset[]} auxiliaryAssets - Assets mapped for storage
 * @property {Map<string, Buffer>} extractedBuffers - Map of zipPath to extracted buffer
 */

export class CharXParser {
    #data;

    /**
     * @param {ArrayBuffer|Buffer} data
     */
    constructor(data) {
        // Handle SFX (self-extracting) ZIP archives by finding the actual ZIP start
        this.#data = findZipStart(Buffer.isBuffer(data) ? data : Buffer.from(data));
    }

    /**
     * Parse the CharX archive and extract card data and assets.
     * @returns {Promise<CharXParseResult>}
     */
    async parse() {
        console.info('Importing from CharX');
        const cardBuffer = await extractFileFromZipBuffer(this.#data, 'card.json', {
            maxEntryBytes: ZIP_METADATA_MAX_BYTES,
        });

        if (!cardBuffer) {
            throw new Error('Failed to extract card.json from CharX file');
        }

        const card = JSON.parse(cardBuffer.toString());

        if (card.spec === undefined) {
            throw new Error('Invalid CharX card file: missing spec field');
        }

        const embeddedAssets = this.collectCharXAssets(card);
        const iconAsset = this.pickCharXIconAsset(embeddedAssets);
        const auxiliaryAssets = this.mapCharXAssetsForStorage(embeddedAssets);

        const iconZipPath = iconAsset?.zipPath || null;
        /** @type {Set<string>} */
        const auxZipPaths = new Set();
        for (const asset of auxiliaryAssets) {
            if (asset?.zipPath) {
                auxZipPaths.add(asset.zipPath);
            }
        }

        if (!iconZipPath && auxZipPaths.size === 0) {
            return { card, avatar: DEFAULT_AVATAR_PATH, auxiliaryAssets, extractedBuffers: new Map() };
        }

        const remainingTargets = new Set(auxZipPaths);
        if (iconZipPath) {
            remainingTargets.add(iconZipPath);
        }

        /** @type {string | null} */
        let stagingDir = null;
        /** @type {Map<string, string>} */
        const stagedPaths = new Map();
        /** @type {string|Buffer} */
        let avatar = DEFAULT_AVATAR_PATH;
        let stagedIndex = 0;

        try {
            if (auxZipPaths.size > 0) {
                stagingDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'luker-charx-'));
            }

            await streamZipEntries(this.#data, async (entry, openReadStream) => {
                if (entry.fileName.endsWith('/')) {
                    return;
                }
                const normalizedEntry = normalizeZipEntryPath(entry.fileName);
                if (!normalizedEntry || !remainingTargets.has(normalizedEntry)) {
                    return;
                }

                const needIcon = iconZipPath === normalizedEntry;
                const needAux = auxZipPaths.has(normalizedEntry);

                if (needIcon) {
                    const readStream = await openReadStream();
                    try {
                        const iconBuffer = await readZipStreamToBuffer(readStream, {
                            maxBytes: DEFAULT_MAX_ZIP_ENTRY_BYTES,
                            label: normalizedEntry,
                            requireImageMagic: true,
                        });
                        avatar = iconBuffer;
                        if (needAux && stagingDir) {
                            const stagedPath = path.join(stagingDir, `asset-${stagedIndex++}`);
                            await fs.promises.writeFile(stagedPath, iconBuffer);
                            stagedPaths.set(normalizedEntry, stagedPath);
                        }
                    } catch (err) {
                        if (err?.code === 'ZIP_INVALID_IMAGE') {
                            console.warn(`CharX: Icon asset "${normalizedEntry}" is not a valid image, using default avatar.`);
                        } else {
                            throw err;
                        }
                    }
                } else if (needAux && stagingDir) {
                    const stagedPath = path.join(stagingDir, `asset-${stagedIndex++}`);
                    const readStream = await openReadStream();
                    try {
                        await streamZipEntryToFile(readStream, stagedPath, {
                            requireImageMagic: true,
                            tempDir: stagingDir,
                            label: normalizedEntry,
                        });
                        stagedPaths.set(normalizedEntry, stagedPath);
                    } catch (err) {
                        if (err?.code === 'ZIP_INVALID_IMAGE') {
                            console.warn(`CharX: Asset "${normalizedEntry}" is not a valid image, skipping.`);
                        } else {
                            throw err;
                        }
                    }
                }

                remainingTargets.delete(normalizedEntry);
                if (remainingTargets.size === 0) {
                    return false;
                }
            });
        } catch (err) {
            if (stagingDir) {
                await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
            }
            throw err;
        }

        const extractedBuffers = stagingDir
            ? new StagedCharXAssetsMap(stagingDir, stagedPaths)
            : new Map();

        return { card, avatar, auxiliaryAssets, extractedBuffers };
    }

    getEmbeddedZipPathFromUri(uri) {
        if (typeof uri !== 'string') {
            return null;
        }

        const trimmed = uri.trim();
        if (!trimmed) {
            return null;
        }

        const lower = trimmed.toLowerCase();
        for (const prefix of CHARX_EMBEDDED_URI_PREFIXES) {
            if (lower.startsWith(prefix)) {
                const rawPath = trimmed.slice(prefix.length);
                return normalizeZipEntryPath(rawPath);
            }
        }

        return null;
    }

    /**
     * Normalize extension string: lowercase, strip leading dot.
     * @param {string} ext
     * @returns {string}
     */
    normalizeExtString(ext) {
        if (typeof ext !== 'string') return '';
        return ext.trim().toLowerCase().replace(/^\./, '');
    }

    /**
     * Strip trailing image extension from asset name if present.
     * Handles cases like "image.png" with ext "png" → "image" (avoids "image.png.png")
     * @param {string} name - Asset name that may contain extension
     * @param {string} expectedExt - The expected extension (lowercase, no dot)
     * @returns {string} Name with trailing extension stripped if it matched
     */
    stripTrailingImageExtension(name, expectedExt) {
        if (!name || !expectedExt) return name;
        const lower = name.toLowerCase();
        // Check if name ends with the expected extension
        if (lower.endsWith(`.${expectedExt}`)) {
            return name.slice(0, -(expectedExt.length + 1));
        }
        // Also check for any known image extension at the end
        for (const ext of CHARX_IMAGE_EXTENSIONS) {
            if (lower.endsWith(`.${ext}`)) {
                return name.slice(0, -(ext.length + 1));
            }
        }
        return name;
    }

    deriveCharXAssetExtension(assetExt, zipPath) {
        const metaExt = this.normalizeExtString(assetExt);
        const pathExt = this.normalizeExtString(path.extname(zipPath || ''));
        return metaExt || pathExt;
    }

    collectCharXAssets(card) {
        const assets = _.get(card, 'data.assets');
        if (!Array.isArray(assets)) {
            return [];
        }

        return assets.map((asset, index) => {
            if (!asset) {
                return null;
            }

            const zipPath = this.getEmbeddedZipPathFromUri(asset.uri);
            if (!zipPath) {
                return null;
            }

            const ext = this.deriveCharXAssetExtension(asset.ext, zipPath);
            const type = typeof asset.type === 'string' ? asset.type.toLowerCase() : '';
            const name = typeof asset.name === 'string' ? asset.name : '';

            return {
                type,
                name,
                ext,
                zipPath,
                order: index,
            };
        }).filter(Boolean);
    }

    pickCharXIconAsset(assets) {
        const iconAssets = assets.filter(asset => asset.type === 'icon' && CHARX_IMAGE_EXTENSIONS.has(asset.ext) && asset.zipPath);
        if (iconAssets.length === 0) {
            return null;
        }

        const mainIcon = iconAssets.find(asset => asset.name?.toLowerCase() === 'main');
        return mainIcon || iconAssets[0];
    }

    /**
     * Normalize asset name for filesystem storage.
     * @param {string} name - Original asset name
     * @param {string} fallback - Fallback name if normalization fails
     * @param {boolean} useHyphens - Use hyphens instead of underscores (for sprites)
     * @returns {string} Normalized filename base (without extension)
     */
    getCharXAssetBaseName(name, fallback, useHyphens = false) {
        const cleaned = (String(name ?? '').trim() || '');
        if (!cleaned) {
            return fallback.toLowerCase();
        }

        const separator = useHyphens ? '-' : '_';
        // Preserve Unicode letters and digits while collapsing punctuation runs to separator
        const base = cleaned
            .normalize('NFC')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, separator)
            .replace(new RegExp(`^${separator}|${separator}$`, 'g'), '');

        if (!base) {
            return fallback.toLowerCase();
        }

        const sanitized = sanitize(base);
        return (sanitized || fallback).toLowerCase();
    }

    mapCharXAssetsForStorage(assets) {
        const mapped = assets.reduce((acc, asset) => {
            if (!asset?.zipPath) {
                return acc;
            }

            const ext = (asset.ext || '').toLowerCase();
            if (!CHARX_IMAGE_EXTENSIONS.has(ext)) {
                return acc;
            }

            if (asset.type === 'icon' || asset.type === 'user_icon') {
                return acc;
            }

            let storageCategory;
            if (CHARX_SPRITE_TYPES.has(asset.type)) {
                storageCategory = 'sprite';
            } else if (CHARX_BACKGROUND_TYPES.has(asset.type)) {
                storageCategory = 'background';
            } else {
                storageCategory = 'misc';
            }

            // Use hyphens for sprites so ST's expression label extraction works correctly
            // (sprites.js extracts label via regex that splits on dash or dot)
            const useHyphens = storageCategory === 'sprite';
            // Strip trailing extension from name if present (e.g., "image.png" with ext "png")
            const nameWithoutExt = this.stripTrailingImageExtension(asset.name, ext);
            acc.push({
                ...asset,
                ext,
                storageCategory,
                baseName: this.getCharXAssetBaseName(nameWithoutExt, `${storageCategory}-${asset.order ?? 0}`, useHyphens),
            });

            return acc;
        }, []);
        return this.numberEqualBaseNames(mapped);
    }

    /**
     * Disambiguates colliding normalized base names with numeric suffixes (e.g. joy-1.png)
     * and drops duplicate references to the same archive entry under the same target key.
     * @param {CharXAsset[]} assets - Mapped assets
     * @returns {CharXAsset[]} Deduplicated assets with unique storage keys
     */
    numberEqualBaseNames(assets) {
        // Misc assets only replace each other when the extension is the same too.
        const toKey = ({ storageCategory, ext }, name) => `${storageCategory}/${name}${storageCategory === 'misc' ? `.${ext}` : ''}`;
        const usedKeys = new Set(assets.map(asset => toKey(asset, asset.baseName)));
        /** @type {Map<string, number>} */
        const nextNumbers = new Map();
        /** @type {Set<string>} */
        const seenFileKeys = new Set();
        /** @type {CharXAsset[]} */
        const result = [];
        for (const asset of assets) {
            const { baseName, storageCategory } = asset;
            const key = toKey(asset, baseName);
            const fileKey = `${key}/${asset.zipPath}`;
            if (seenFileKeys.has(fileKey)) {
                continue;
            }
            seenFileKeys.add(fileKey);
            let number = nextNumbers.get(key) ?? 0;
            if (number > 0) {
                const separator = storageCategory === 'sprite' ? '-' : '_';
                while (usedKeys.has(toKey(asset, `${baseName}${separator}${number}`))) number++;
                asset.baseName = `${baseName}${separator}${number}`;
                usedKeys.add(toKey(asset, asset.baseName));
            }
            nextNumbers.set(key, number + 1);
            result.push(asset);
        }
        return result;
    }
}

/**
 * Delete existing file with same base name (any extension) before overwriting.
 * Matches ST's sprite upload behavior in sprites.js.
 * @param {string} dirPath - Directory path
 * @param {string} baseName - Base filename without extension
 */
function deleteExistingByBaseName(dirPath, baseName) {
    try {
        const files = fs.readdirSync(dirPath, { withFileTypes: true }).filter(f => f.isFile()).map(f => f.name);
        for (const file of files) {
            if (path.parse(file).name === baseName) {
                fs.unlinkSync(path.join(dirPath, file));
            }
        }
    } catch {
        // Directory doesn't exist yet or other error, that's fine
    }
}

/**
 * Persist extracted CharX assets to appropriate ST directories.
 * Note: Uses sync writes consistent with ST's existing file handling.
 * @param {Array} assets - Mapped assets from CharXParser
 * @param {Map<string, Buffer>} bufferMap - Extracted file buffers
 * @param {Object} directories - User directories object
 * @param {string} characterFolder - Character folder name (sanitized)
 * @returns {{sprites: number, backgrounds: number, misc: number}}
 */
export function persistCharXAssets(assets, bufferMap, directories, characterFolder) {
    /** @type {{sprites: number, backgrounds: number, misc: number}} */
    const summary = { sprites: 0, backgrounds: 0, misc: 0 };
    const stagedStore = bufferMap?.[CHARX_STAGED_STORE] || null;

    try {
        if (!Array.isArray(assets) || assets.length === 0) {
            return summary;
        }

        // Assets live in a folder named after the character, so the name must be usable as a folder name
        if (typeof characterFolder !== 'string' || !characterFolder || sanitize(characterFolder) !== characterFolder) {
            console.warn('CharX: Character name cannot be used as a folder name, skipping auxiliary assets.');
            return summary;
        }

        let spritesPath = null;
        let miscPath = null;

        const ensureSpritesPath = () => {
            if (spritesPath) {
                return spritesPath;
            }
            const candidate = path.join(directories.characters, characterFolder);
            if (!ensureDirectory(candidate)) {
                return null;
            }
            spritesPath = candidate;
            return spritesPath;
        };

        const ensureMiscPath = () => {
            if (miscPath) {
                return miscPath;
            }
            // Use the image gallery path: user/images/{characterName}/
            const candidate = path.join(directories.userImages, characterFolder);
            if (!ensureDirectory(candidate)) {
                return null;
            }
            miscPath = candidate;
            return miscPath;
        };

        const writeAssetFile = (filePath, zipPath) => {
            if (stagedStore) {
                const stagedPath = stagedStore.getFilePath(zipPath);
                if (!stagedPath) {
                    return false;
                }
                copyStagedFileAtomicSync(stagedPath, filePath);
                return true;
            }
            const buffer = bufferMap?.get(zipPath);
            if (!buffer) {
                return false;
            }
            writeFileAtomicSync(filePath, buffer);
            return true;
        };

        for (const asset of assets) {
            if (!asset?.zipPath) {
                continue;
            }
            const hasAsset = stagedStore
                ? Boolean(stagedStore.getFilePath(asset.zipPath))
                : Boolean(bufferMap?.get(asset.zipPath));
            if (!hasAsset) {
                console.warn(`CharX: Asset ${asset.zipPath} missing or unsupported, skipping.`);
                continue;
            }

            try {
                if (asset.storageCategory === 'sprite') {
                    const targetDir = ensureSpritesPath();
                    if (!targetDir) {
                        continue;
                    }
                    // Delete existing sprite with same base name (any extension) - matches sprites.js behavior
                    deleteExistingByBaseName(targetDir, asset.baseName);
                    const filePath = path.join(targetDir, `${asset.baseName}.${asset.ext || 'png'}`);
                    if (writeAssetFile(filePath, asset.zipPath)) {
                        summary.sprites += 1;
                    }
                    continue;
                }

                if (asset.storageCategory === 'background') {
                    // Store in character-specific backgrounds folder: characters/{charName}/backgrounds/
                    const backgroundDir = path.join(directories.characters, characterFolder, 'backgrounds');
                    if (!ensureDirectory(backgroundDir)) {
                        continue;
                    }
                    // Delete existing background with same base name
                    deleteExistingByBaseName(backgroundDir, asset.baseName);
                    const fileName = `${asset.baseName}.${asset.ext || 'png'}`;
                    const filePath = path.join(backgroundDir, fileName);
                    if (writeAssetFile(filePath, asset.zipPath)) {
                        summary.backgrounds += 1;
                    }
                    continue;
                }

                if (asset.storageCategory === 'misc') {
                    const miscDir = ensureMiscPath();
                    if (!miscDir) {
                        continue;
                    }
                    // Overwrite existing misc asset with same name
                    const filePath = path.join(miscDir, `${asset.baseName}.${asset.ext || 'png'}`);
                    if (writeAssetFile(filePath, asset.zipPath)) {
                        summary.misc += 1;
                    }
                }
            } catch (error) {
                console.warn(`CharX: Failed to save asset "${asset.name}": ${error.message}`);
            }
        }

        return summary;
    } finally {
        stagedStore?.cleanup();
    }
}
