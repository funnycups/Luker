import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mime from 'mime-types';
import lukerFetch from './net/fetch-core.js';
import { serverDirectory } from './server-directory.js';
import { getRequestURL, isFileURL, isPathUnderParent } from './util.js';

const ALLOWED_EXTENSIONS = [
    '.wasm',
];

// Patched global fetch that handles local `.wasm` file:// URLs and routes all
// HTTP(S) traffic through Luker's unified zero-WASM HTTP/2 + HTTP/1.1 client
// (preserving global proxy, private-address SSRF policy, and `--jitless` support).
globalThis.fetch = async (/** @type {string | URL | Request} */ request, /** @type {RequestInit | undefined} */ options) => {
    if (!isFileURL(request)) {
        return lukerFetch(request, options);
    }
    const url = getRequestURL(request);
    const filePath = path.resolve(fileURLToPath(url));
    const isUnderServerDirectory = isPathUnderParent(serverDirectory, filePath);
    const segments = filePath.split(path.sep);
    const isUnderNodeModules = segments.includes('node_modules');
    if (!isUnderServerDirectory && !isUnderNodeModules) {
        throw new Error('Requested file path is outside of the server directory.');
    }
    const parsedPath = path.parse(filePath);
    if (!ALLOWED_EXTENSIONS.includes(parsedPath.ext)) {
        throw new Error('Unsupported file extension.');
    }
    const fileName = parsedPath.base;
    const buffer = await fs.promises.readFile(filePath);
    return new Response(buffer, {
        status: 200,
        statusText: 'OK',
        headers: {
            'Content-Type': mime.lookup(fileName) || 'application/octet-stream',
            'Content-Length': buffer.length.toString(),
        },
    });
};
