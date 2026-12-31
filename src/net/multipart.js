// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';

function escapeMultipartQuotedString(raw) {
    return String(raw || '').replace(/[\r\n]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Synchronously encode an RFC 7578 `multipart/form-data` request payload
 * into a replayable `Buffer` and `content-type` header.
 *
 * @param {Array<
 *   | { name: string, value: string }
 *   | { name: string, buffer: Buffer | Uint8Array, filename: string, contentType?: string }
 * >} parts
 * @returns {{ body: Buffer, headers: { 'content-type': string } }}
 */
export function encodeMultipartFormData(parts) {
    const boundary = `----LukerFormBoundary${crypto.randomBytes(16).toString('hex')}`;
    /** @type {Buffer[]} */
    const chunks = [];
    const crlf = Buffer.from('\r\n', 'utf8');

    for (const part of parts) {
        const safeName = escapeMultipartQuotedString(part.name);
        if ('buffer' in part) {
            const safeFilename = escapeMultipartQuotedString(part.filename || 'blob');
            const contentType = String(part.contentType || 'application/octet-stream').replace(/[\r\n]/g, '');
            const header = `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${safeFilename}"\r\nContent-Type: ${contentType}\r\n\r\n`;
            chunks.push(Buffer.from(header, 'utf8'));
            chunks.push(Buffer.isBuffer(part.buffer) ? part.buffer : Buffer.from(part.buffer));
            chunks.push(crlf);
        } else {
            const header = `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n`;
            chunks.push(Buffer.from(header, 'utf8'));
            chunks.push(Buffer.from(String(part.value ?? ''), 'utf8'));
            chunks.push(crlf);
        }
    }

    chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
    return {
        body: Buffer.concat(chunks),
        headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
        },
    };
}
