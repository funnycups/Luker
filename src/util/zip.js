import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import sanitize from 'sanitize-filename';
import yauzl from 'yauzl';
import { IMPORT_IMAGE_EXTENSIONS } from '../constants.js';
import { isPathUnderParent } from './paths.js';

// downstream-limit(hardware): V8 single-string and JSON.parse memory ceiling for in-memory ZIP metadata buffers
export const ZIP_METADATA_MAX_BYTES = 64 * 1024 * 1024;
// downstream-limit(hardware): V8 heap allocation ceiling for single in-memory ZIP entry buffer accumulation
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
// downstream-limit(hardware): V8 heap allocation ceiling for total buffered ZIP extraction in legacy RAM APIs
export const DEFAULT_MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;

// downstream-limit(protocol): ISO BMFF ftyp box + raster image magic headers fit within the first 32 bytes
const IMAGE_MAGIC_PROBE_BYTES = 32;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const GIF87A_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89A_MAGIC = Buffer.from('GIF89a', 'ascii');
const AVIF_MAJOR_BRANDS = new Set(['avif', 'avis', 'mif1', 'msf1']);
const AVIF_COMPAT_BRANDS = new Set(['avif', 'avis']);

/**
 * Converts a Buffer, ArrayBuffer, or ArrayBufferView into an exact-slice Buffer
 * without exposing unrelated backing-pool bytes.
 * @param {ArrayBufferLike | ArrayBufferView} input
 * @returns {Buffer}
 */
function toExactZipBuffer(input) {
    if (Buffer.isBuffer(input)) {
        return input;
    }
    if (ArrayBuffer.isView(input)) {
        return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    }
    return Buffer.from(input);
}

/**
 * Creates a structured ZIP extraction error.
 * @param {string} code
 * @param {string} message
 * @param {number} [statusCode]
 * @returns {Error & { code: string, status?: number, statusCode?: number }}
 */
function createZipError(code, message, statusCode) {
    const err = /** @type {Error & { code: string, status?: number, statusCode?: number }} */ (new Error(message));
    err.code = code;
    if (typeof statusCode === 'number') {
        err.status = statusCode;
        err.statusCode = statusCode;
    }
    return err;
}

/**
 * Resolves a positive finite byte ceiling, or `Infinity` when explicitly disabled.
 * @param {number | null | undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function resolveByteLimit(value, fallback) {
    if (value === undefined) {
        return fallback;
    }
    if (value === null || value === Infinity) {
        return Infinity;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new RangeError(`Invalid byte limit: ${value}`);
    }
    return value;
}

/**
 * Checks whether a header buffer starts with a supported raster image signature
 * matching `IMPORT_IMAGE_EXTENSIONS` (PNG/APNG, JPEG/JFIF, GIF, WebP, BMP, AVIF).
 * @param {Buffer} header Leading bytes of a candidate image stream
 * @returns {boolean}
 */
export function hasSupportedImageMagic(header) {
    if (!Buffer.isBuffer(header) || header.length < 3) {
        return false;
    }
    // PNG / APNG
    if (header.length >= 8 && header.subarray(0, 8).equals(PNG_MAGIC)) {
        return true;
    }
    // JPEG / JFIF
    if (header[0] === 0xFF && header[1] === 0xD8 && header[2] === 0xFF) {
        return true;
    }
    // GIF87a / GIF89a
    if (header.length >= 6 && (header.subarray(0, 6).equals(GIF87A_MAGIC) || header.subarray(0, 6).equals(GIF89A_MAGIC))) {
        return true;
    }
    // WebP (RIFF....WEBP)
    if (
        header.length >= 12
        && header.toString('ascii', 0, 4) === 'RIFF'
        && header.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return true;
    }
    // BMP (BITMAPFILEHEADER is always at least 14 bytes)
    if (header.length >= 14 && header[0] === 0x42 && header[1] === 0x4D) {
        return true;
    }
    // AVIF (ISO BMFF ftyp box)
    if (header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp') {
        const majorBrand = header.toString('ascii', 8, 12);
        if (AVIF_MAJOR_BRANDS.has(majorBrand)) {
            return true;
        }
        for (let offset = 16; offset + 4 <= header.length; offset += 4) {
            if (AVIF_COMPAT_BRANDS.has(header.toString('ascii', offset, offset + 4))) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Decides whether the accumulated header bytes already determine image validity,
 * or whether more bytes (up to `IMAGE_MAGIC_PROBE_BYTES`) are needed.
 * @param {Buffer} header
 * @param {boolean} isEof
 * @returns {'valid' | 'invalid' | 'need_more'}
 */
function classifyImageMagicHeader(header, isEof) {
    if (hasSupportedImageMagic(header)) {
        return 'valid';
    }
    if (isEof || header.length >= IMAGE_MAGIC_PROBE_BYTES) {
        return 'invalid';
    }
    if (header.length >= 14 && header.toString('ascii', 4, 8) !== 'ftyp') {
        return 'invalid';
    }
    return 'need_more';
}

/**
 * Waits for a writable stream to emit `drain`, rejecting if it errors or closes first.
 * @param {fs.WriteStream} writeStream
 * @param {() => Error | null} getWriteError
 * @returns {Promise<void>}
 */
function waitForDrain(writeStream, getWriteError) {
    return new Promise((resolve, reject) => {
        const existingErr = getWriteError();
        if (existingErr) {
            reject(existingErr);
            return;
        }
        const cleanup = () => {
            writeStream.off('drain', onDrain);
            writeStream.off('error', onError);
            writeStream.off('close', onClose);
        };
        const onDrain = () => {
            cleanup();
            resolve();
        };
        const onError = (err) => {
            cleanup();
            reject(err);
        };
        const onClose = () => {
            cleanup();
            reject(getWriteError() || new Error('Write stream closed before draining'));
        };
        writeStream.once('drain', onDrain);
        writeStream.once('error', onError);
        writeStream.once('close', onClose);
    });
}

/**
 * Ends a writable stream and waits until it finishes and closes on disk.
 * @param {fs.WriteStream} writeStream
 * @param {() => Error | null} getWriteError
 * @returns {Promise<void>}
 */
function finishWriteStream(writeStream, getWriteError) {
    return new Promise((resolve, reject) => {
        const existingErr = getWriteError();
        if (existingErr) {
            reject(existingErr);
            return;
        }
        let finished = false;
        const cleanup = () => {
            writeStream.off('finish', onFinish);
            writeStream.off('close', onClose);
            writeStream.off('error', onError);
        };
        const onFinish = () => {
            finished = true;
            if (writeStream.closed) {
                cleanup();
                resolve();
            }
        };
        const onClose = () => {
            cleanup();
            const err = getWriteError();
            if (err) {
                reject(err);
            } else if (finished) {
                resolve();
            } else {
                reject(new Error('Write stream closed before finishing'));
            }
        };
        const onError = (err) => {
            cleanup();
            reject(err);
        };
        writeStream.once('finish', onFinish);
        writeStream.once('close', onClose);
        writeStream.once('error', onError);
        writeStream.end();
    });
}

/**
 * Closes a yauzl zipfile handle without throwing if it is already closed.
 * @param {yauzl.ZipFile | null | undefined} zipfile
 */
function safeCloseZipfile(zipfile) {
    if (!zipfile) {
        return;
    }
    try {
        zipfile.close();
    } catch {
        // Already closed
    }
}

/**
 * Iterates entries of a ZIP archive (file path or in-memory buffer) strictly one
 * at a time with no total archive size ceiling.
 *
 * Returning `false` from `onEntry` stops traversal early and closes the archive.
 *
 * @param {string | ArrayBufferLike | ArrayBufferView} zipPathOrBuffer
 * @param {(entry: yauzl.Entry, openReadStream: () => Promise<import('node:stream').Readable>) => Promise<boolean | void> | boolean | void} onEntry
 * @param {{ decodeStrings?: boolean }} [options]
 * @returns {Promise<void>}
 */
export async function streamZipEntries(zipPathOrBuffer, onEntry, options = {}) {
    const decodeStrings = options.decodeStrings !== false;
    const yauzlOptions = { lazyEntries: true, autoClose: false, decodeStrings };

    return await new Promise((resolve, reject) => {
        let settled = false;
        /** @type {yauzl.ZipFile | null} */
        let activeZipfile = null;
        /** @type {import('node:stream').Readable | null} */
        let activeStream = null;

        const cleanupActiveStream = () => {
            if (activeStream) {
                const streamToClose = activeStream;
                activeStream = null;
                if (!streamToClose.destroyed) {
                    streamToClose.destroy();
                }
            }
        };

        const settleResolve = () => {
            if (settled) return;
            settled = true;
            cleanupActiveStream();
            safeCloseZipfile(activeZipfile);
            resolve();
        };

        const settleReject = (err) => {
            if (settled) return;
            settled = true;
            cleanupActiveStream();
            safeCloseZipfile(activeZipfile);
            reject(err instanceof Error ? err : new Error(String(err)));
        };

        const onOpen = (openErr, zipfile) => {
            if (openErr) {
                settleReject(openErr);
                return;
            }
            activeZipfile = zipfile;

            zipfile.on('error', (zipErr) => {
                settleReject(zipErr);
            });

            zipfile.on('end', () => {
                settleResolve();
            });

            zipfile.on('entry', (entry) => {
                if (settled) {
                    return;
                }

                const openReadStream = () => new Promise((resolveStream, rejectStream) => {
                    if (settled) {
                        rejectStream(new Error('ZIP archive is closed'));
                        return;
                    }
                    zipfile.openReadStream(entry, (streamErr, readStream) => {
                        if (streamErr) {
                            rejectStream(streamErr);
                            return;
                        }
                        if (settled) {
                            readStream.destroy();
                            rejectStream(new Error('ZIP archive is closed'));
                            return;
                        }
                        activeStream = readStream;
                        readStream.once('close', () => {
                            if (activeStream === readStream) {
                                activeStream = null;
                            }
                        });
                        resolveStream(readStream);
                    });
                });

                Promise.resolve()
                    .then(() => onEntry(entry, openReadStream))
                    .then((keepGoing) => {
                        cleanupActiveStream();
                        if (settled) {
                            return;
                        }
                        if (keepGoing === false) {
                            settleResolve();
                            return;
                        }
                        zipfile.readEntry();
                    })
                    .catch((err) => {
                        settleReject(err);
                    });
            });

            zipfile.readEntry();
        };

        try {
            if (typeof zipPathOrBuffer === 'string') {
                yauzl.open(zipPathOrBuffer, yauzlOptions, onOpen);
            } else {
                yauzl.fromBuffer(toExactZipBuffer(zipPathOrBuffer), yauzlOptions, onOpen);
            }
        } catch (err) {
            settleReject(err);
        }
    });
}

/**
 * Reads a ZIP entry stream into a Buffer while enforcing a streaming byte ceiling
 * and optional image magic header check, destroying the stream immediately on violation.
 *
 * @param {import('node:stream').Readable} readStream
 * @param {{
 *   maxBytes?: number | null,
 *   label?: string,
 *   requireImageMagic?: boolean,
 *   onChunkBytes?: (chunkBytes: number) => void,
 * }} [options]
 * @returns {Promise<Buffer>}
 */
export async function readZipStreamToBuffer(readStream, options = {}) {
    const maxBytes = resolveByteLimit(options.maxBytes, DEFAULT_MAX_ZIP_ENTRY_BYTES);
    const label = options.label || 'entry';
    const requireImageMagic = Boolean(options.requireImageMagic);
    const onChunkBytes = typeof options.onChunkBytes === 'function' ? options.onChunkBytes : null;

    return await new Promise((resolve, reject) => {
        let settled = false;
        let receivedBytes = 0;
        let magicVerified = !requireImageMagic;
        /** @type {Buffer[]} */
        const chunks = [];

        const finishResolve = (buf) => {
            if (settled) return;
            settled = true;
            resolve(buf);
        };

        const finishReject = (err) => {
            if (settled) return;
            settled = true;
            if (!readStream.destroyed) {
                readStream.destroy();
            }
            reject(err instanceof Error ? err : new Error(String(err)));
        };

        readStream.on('data', (chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            receivedBytes += buf.length;
            if (receivedBytes > maxBytes) {
                finishReject(createZipError(
                    'ZIP_ENTRY_TOO_LARGE',
                    `ZIP entry "${label}" exceeds maximum size of ${maxBytes} bytes`,
                    413,
                ));
                return;
            }
            if (onChunkBytes) {
                try {
                    onChunkBytes(buf.length);
                } catch (err) {
                    finishReject(err);
                    return;
                }
            }
            chunks.push(buf);
            if (!magicVerified) {
                const probe = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
                const verdict = classifyImageMagicHeader(probe, false);
                if (verdict === 'valid') {
                    magicVerified = true;
                } else if (verdict === 'invalid') {
                    finishReject(createZipError(
                        'ZIP_INVALID_IMAGE',
                        `ZIP entry "${label}" does not start with a supported image header`,
                        400,
                    ));
                }
            }
        });

        readStream.on('error', (err) => {
            finishReject(err);
        });

        readStream.on('end', () => {
            if (settled) return;
            const buffer = Buffer.concat(chunks);
            if (!magicVerified && classifyImageMagicHeader(buffer, true) !== 'valid') {
                finishReject(createZipError(
                    'ZIP_INVALID_IMAGE',
                    `ZIP entry "${label}" does not start with a supported image header`,
                    400,
                ));
                return;
            }
            finishResolve(buffer);
        });
    });
}

/**
 * Streams a single ZIP entry directly to a temporary sibling file and atomically
 * renames it to `targetPath`. Applies back-pressure with O(1) memory and imposes
 * no total size cap.
 *
 * When `requireImageMagic` is true, the magic header is verified before creating
 * the temporary file so non-image payloads (such as zero-filled bombs) write
 * zero bytes to disk and abort decompression immediately.
 *
 * @param {import('node:stream').Readable} readStream
 * @param {string} targetPath
 * @param {{
 *   requireImageMagic?: boolean,
 *   tempDir?: string,
 *   label?: string,
 *   onBeforeCommit?: () => Promise<void> | void,
 * }} [options]
 * @returns {Promise<number>} Number of bytes written
 */
export async function streamZipEntryToFile(readStream, targetPath, options = {}) {
    const requireImageMagic = Boolean(options.requireImageMagic);
    const tempDir = options.tempDir || path.dirname(targetPath);
    const label = options.label || path.basename(targetPath);
    const onBeforeCommit = typeof options.onBeforeCommit === 'function' ? options.onBeforeCommit : null;

    let tmpPath = '';
    /** @type {fs.WriteStream | null} */
    let writeStream = null;
    /** @type {Error | null} */
    let writeError = null;
    let committed = false;
    let bytesWritten = 0;

    const getWriteError = () => writeError;

    const openTempWriter = () => {
        if (writeStream) {
            return writeStream;
        }
        tmpPath = path.join(tempDir, `.zip-tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
        writeStream = fs.createWriteStream(tmpPath);
        writeStream.on('error', (err) => {
            if (!writeError) {
                writeError = err;
            }
        });
        return writeStream;
    };

    const writeChunk = async (buf) => {
        if (writeError) {
            throw writeError;
        }
        const writer = openTempWriter();
        bytesWritten += buf.length;
        if (!writer.write(buf)) {
            await waitForDrain(writer, getWriteError);
        }
    };

    try {
        let magicVerified = !requireImageMagic;
        /** @type {Buffer[]} */
        const pendingHeaderChunks = [];

        for await (const rawChunk of readStream) {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            if (!magicVerified) {
                pendingHeaderChunks.push(chunk);
                const probe = pendingHeaderChunks.length === 1
                    ? pendingHeaderChunks[0]
                    : Buffer.concat(pendingHeaderChunks);
                const verdict = classifyImageMagicHeader(probe, false);
                if (verdict === 'invalid') {
                    throw createZipError(
                        'ZIP_INVALID_IMAGE',
                        `ZIP entry "${label}" does not start with a supported image header`,
                        400,
                    );
                }
                if (verdict === 'valid') {
                    magicVerified = true;
                    pendingHeaderChunks.length = 0;
                    await writeChunk(probe);
                }
                continue;
            }

            await writeChunk(chunk);
        }

        if (!magicVerified) {
            const probe = pendingHeaderChunks.length === 1
                ? pendingHeaderChunks[0]
                : Buffer.concat(pendingHeaderChunks);
            pendingHeaderChunks.length = 0;
            if (classifyImageMagicHeader(probe, true) !== 'valid') {
                throw createZipError(
                    'ZIP_INVALID_IMAGE',
                    `ZIP entry "${label}" does not start with a supported image header`,
                    400,
                );
            }
            await writeChunk(probe);
        } else if (!writeStream) {
            // Empty non-magic-checked entry: create an empty file atomically.
            openTempWriter();
        }

        if (writeStream) {
            await finishWriteStream(writeStream, getWriteError);
            writeStream = null;
        }

        if (onBeforeCommit) {
            await onBeforeCommit();
        }
        await fs.promises.rename(tmpPath, targetPath);
        committed = true;
        return bytesWritten;
    } finally {
        if (!readStream.destroyed) {
            readStream.destroy();
        }
        if (writeStream) {
            if (!writeStream.closed) {
                writeStream.destroy();
            }
            writeStream = null;
        }
        if (!committed && tmpPath) {
            await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
        }
    }
}

/**
 * Extracts all supported image entries from a ZIP archive directly into `destDir`
 * one entry at a time, validating image file headers and releasing memory after
 * each file without enforcing a total archive size ceiling.
 *
 * @param {string} zipFilePath Path to the ZIP archive
 * @param {string} destDir Destination directory (must already exist)
 * @returns {Promise<{ count: number }>} Number of extracted images
 */
export async function extractImagesToDirectory(zipFilePath, destDir) {
    if (!fs.existsSync(zipFilePath)) {
        throw new Error('File not found');
    }

    const existingEntries = await fs.promises.readdir(destDir, { withFileTypes: true });
    /** @type {Map<string, Set<string>>} */
    const existingByStem = new Map();
    for (const dirent of existingEntries) {
        if (!dirent.isFile()) continue;
        const stem = path.parse(dirent.name).name;
        if (!existingByStem.has(stem)) {
            existingByStem.set(stem, new Set());
        }
        existingByStem.get(stem).add(dirent.name);
    }

    let count = 0;
    await streamZipEntries(zipFilePath, async (entry, openReadStream) => {
        if (entry.fileName.endsWith('/') || entry.fileName.startsWith('__MACOSX')) {
            return;
        }
        const normalized = normalizeZipEntryPath(entry.fileName);
        if (!normalized || normalized.startsWith('__MACOSX/')) {
            return;
        }
        if (!getImportImageExtension(normalized, null)) {
            return;
        }

        const sanitizedName = sanitize(path.posix.basename(normalized));
        if (!sanitizedName || !getImportImageExtension(sanitizedName, null)) {
            return;
        }
        const targetPath = path.join(destDir, sanitizedName);
        if (!isPathUnderParent(destDir, targetPath)) {
            return;
        }

        const readStream = await openReadStream();
        try {
            const stem = path.parse(sanitizedName).name;
            await streamZipEntryToFile(readStream, targetPath, {
                requireImageMagic: true,
                tempDir: destDir,
                label: normalized,
                onBeforeCommit: async () => {
                    const existingFiles = existingByStem.get(stem);
                    if (existingFiles) {
                        for (const existingFile of existingFiles) {
                            if (existingFile !== sanitizedName) {
                                await fs.promises.rm(path.join(destDir, existingFile), { force: true });
                            }
                        }
                        existingFiles.clear();
                    }
                },
            });
            if (!existingByStem.has(stem)) {
                existingByStem.set(stem, new Set());
            }
            existingByStem.get(stem).add(sanitizedName);
            count += 1;
        } catch (err) {
            if (err?.code === 'ZIP_INVALID_IMAGE') {
                console.warn(`Skipped non-image ZIP entry "${normalized}": ${err.message}`);
                return;
            }
            throw err;
        }
    });

    return { count };
}

/**
 * Extracts a file with given extension from an ArrayBuffer containing a ZIP archive.
 * @param {ArrayBufferLike | ArrayBufferView} archiveBuffer Buffer containing a ZIP archive
 * @param {string} fileExtension File extension or suffix to look for
 * @param {{ maxEntryBytes?: number | null, requireImageMagic?: boolean }} [options]
 * @returns {Promise<Buffer|null>} Buffer containing the extracted file. Null if the file was not found.
 */
export async function extractFileFromZipBuffer(archiveBuffer, fileExtension, options = {}) {
    const maxEntryBytes = resolveByteLimit(options.maxEntryBytes, DEFAULT_MAX_ZIP_ENTRY_BYTES);
    const requireImageMagic = Boolean(options.requireImageMagic);
    /** @type {Buffer | null} */
    let matched = null;

    await streamZipEntries(archiveBuffer, async (entry, openReadStream) => {
        if (entry.fileName.endsWith('/')) {
            return;
        }
        if (entry.fileName.endsWith(fileExtension) && !entry.fileName.startsWith('__MACOSX')) {
            if (Number.isFinite(entry.uncompressedSize) && entry.uncompressedSize > maxEntryBytes) {
                throw createZipError(
                    'ZIP_ENTRY_TOO_LARGE',
                    `ZIP entry "${entry.fileName}" exceeds maximum size of ${maxEntryBytes} bytes`,
                    413,
                );
            }
            const readStream = await openReadStream();
            matched = await readZipStreamToBuffer(readStream, {
                maxBytes: maxEntryBytes,
                label: entry.fileName,
                requireImageMagic,
            });
            return false;
        }
    });

    return matched;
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

    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
        return null;
    }

    if (normalized.startsWith('/')) {
        normalized = normalized.slice(1);
    }

    return normalized;
}

/**
 * Gets the extension to store an image from an imported archive with.
 * @param {string} [fileName] File name inside of the archive
 * @param {string?} [fallback='.png'] Extension to use for a name without one
 * @returns {string?} Extension with a leading dot, or null if the file is not a supported image
 */
export function getImportImageExtension(fileName, fallback = '.png') {
    const extension = path.extname(String(fileName ?? '')).toLowerCase();
    if (!extension) {
        return fallback;
    }
    return IMPORT_IMAGE_EXTENSIONS.has(extension.slice(1)) ? extension : null;
}

/**
 * Extracts multiple files from an ArrayBuffer containing a ZIP archive.
 * @param {ArrayBufferLike | ArrayBufferView} archiveBuffer Buffer containing a ZIP archive
 * @param {string[]} fileNames Array of file paths to extract
 * @param {{ maxEntryBytes?: number | null, maxTotalBytes?: number | null }} [options]
 * @returns {Promise<Map<string, Buffer>>} Map of normalized paths to their extracted buffers
 */
export async function extractFilesFromZipBuffer(archiveBuffer, fileNames, options = {}) {
    const maxEntryBytes = resolveByteLimit(options.maxEntryBytes, DEFAULT_MAX_ZIP_ENTRY_BYTES);
    const maxTotalBytes = resolveByteLimit(options.maxTotalBytes, DEFAULT_MAX_ZIP_TOTAL_BYTES);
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

    /** @type {Map<string, Buffer>} */
    const results = new Map();
    let totalBytes = 0;

    await streamZipEntries(archiveBuffer, async (entry, openReadStream) => {
        if (entry.fileName.endsWith('/')) {
            return;
        }
        const normalizedEntry = normalizeZipEntryPath(entry.fileName);
        if (!normalizedEntry || !targets.has(normalizedEntry)) {
            return;
        }
        if (Number.isFinite(entry.uncompressedSize)) {
            if (entry.uncompressedSize > maxEntryBytes) {
                throw createZipError(
                    'ZIP_ENTRY_TOO_LARGE',
                    `ZIP entry "${normalizedEntry}" exceeds maximum size of ${maxEntryBytes} bytes`,
                    413,
                );
            }
            if (totalBytes + entry.uncompressedSize > maxTotalBytes) {
                throw createZipError(
                    'ZIP_TOTAL_TOO_LARGE',
                    `ZIP extraction exceeds maximum total size of ${maxTotalBytes} bytes`,
                    413,
                );
            }
        }

        const readStream = await openReadStream();
        const buffer = await readZipStreamToBuffer(readStream, {
            maxBytes: maxEntryBytes,
            label: normalizedEntry,
            onChunkBytes: (chunkLen) => {
                totalBytes += chunkLen;
                if (totalBytes > maxTotalBytes) {
                    throw createZipError(
                        'ZIP_TOTAL_TOO_LARGE',
                        `ZIP extraction exceeds maximum total size of ${maxTotalBytes} bytes`,
                        413,
                    );
                }
            },
        });

        results.set(normalizedEntry, buffer);
        targets.delete(normalizedEntry);
        if (targets.size === 0) {
            return false;
        }
    });

    return results;
}

/**
 * Extracts all images from a ZIP archive into memory buffers.
 * Prefer `extractImagesToDirectory` when persisting to disk so large packs stay O(1) in RAM.
 * @param {string} zipFilePath Path to the ZIP archive
 * @param {{ maxEntryBytes?: number | null, maxTotalBytes?: number | null }} [options]
 * @returns {Promise<[string, Buffer][]>} Array of image buffers
 */
export async function getImageBuffers(zipFilePath, options = {}) {
    if (!fs.existsSync(zipFilePath)) {
        throw new Error('File not found');
    }

    const maxEntryBytes = resolveByteLimit(options.maxEntryBytes, DEFAULT_MAX_ZIP_ENTRY_BYTES);
    const maxTotalBytes = resolveByteLimit(options.maxTotalBytes, DEFAULT_MAX_ZIP_TOTAL_BYTES);
    /** @type {[string, Buffer][]} */
    const imageBuffers = [];
    let totalBytes = 0;

    await streamZipEntries(zipFilePath, async (entry, openReadStream) => {
        if (entry.fileName.endsWith('/')) {
            return;
        }
        if (!getImportImageExtension(entry.fileName, null) || entry.fileName.startsWith('__MACOSX')) {
            return;
        }
        if (Number.isFinite(entry.uncompressedSize)) {
            if (entry.uncompressedSize > maxEntryBytes) {
                throw createZipError(
                    'ZIP_ENTRY_TOO_LARGE',
                    `ZIP entry "${entry.fileName}" exceeds maximum size of ${maxEntryBytes} bytes`,
                    413,
                );
            }
            if (totalBytes + entry.uncompressedSize > maxTotalBytes) {
                throw createZipError(
                    'ZIP_TOTAL_TOO_LARGE',
                    `ZIP extraction exceeds maximum total size of ${maxTotalBytes} bytes`,
                    413,
                );
            }
        }

        const readStream = await openReadStream();
        const buffer = await readZipStreamToBuffer(readStream, {
            maxBytes: maxEntryBytes,
            label: entry.fileName,
            onChunkBytes: (chunkLen) => {
                totalBytes += chunkLen;
                if (totalBytes > maxTotalBytes) {
                    throw createZipError(
                        'ZIP_TOTAL_TOO_LARGE',
                        `ZIP extraction exceeds maximum total size of ${maxTotalBytes} bytes`,
                        413,
                    );
                }
            },
        });
        imageBuffers.push([path.parse(entry.fileName).base, buffer]);
    });

    return imageBuffers;
}
