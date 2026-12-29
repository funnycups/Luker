import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { createSyncAgents } from '../../net-guard.js';
import { syncError } from '../../errors.js';
import { getConfigValue } from '../../../util.js';
import { redactText, sanitizeUrl } from '../../../util/redact.js';
import { normalizeS3Settings, objectKey } from './layout.js';

let awsS3ModulePromise = null;

function loadAwsS3Module() {
    if (!awsS3ModulePromise) {
        awsS3ModulePromise = import('@aws-sdk/client-s3')
            .then((mod) => mod.default ?? mod)
            .catch((error) => {
                awsS3ModulePromise = null;
                throw error;
            });
    }
    return awsS3ModulePromise;
}

function scrubS3Text(value, settings) {
    let text = redactText(value).replace(/\s+/g, ' ').trim();
    for (const secret of [settings?.secretAccessKey, settings?.accessKeyId]) {
        if (typeof secret === 'string' && secret.length > 0) {
            text = text.replaceAll(secret, '***');
        }
    }
    return text;
}

function collectTransportDetails(error) {
    const details = {};
    const seen = new Set();
    const queue = [error];
    while (queue.length > 0) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        if (!details.proxyUrl && typeof current.proxyUrl === 'string' && current.proxyUrl) {
            details.proxyUrl = sanitizeUrl(current.proxyUrl);
        }
        if (!details.causeCode && typeof current.code === 'string' && current.code) {
            details.causeCode = current.code;
        }
        if (!details.syscall && typeof current.syscall === 'string' && current.syscall) {
            details.syscall = current.syscall;
        }
        if (!details.address && typeof current.address === 'string' && current.address) {
            details.address = current.address;
        }
        if (details.port === undefined && (typeof current.port === 'number' || typeof current.port === 'string') && String(current.port)) {
            details.port = current.port;
        }
        if (!details.hostname && typeof current.hostname === 'string' && current.hostname) {
            details.hostname = current.hostname;
        }
        if (!details.message && typeof current.message === 'string' && current.message.trim()) {
            details.message = current.message;
        }
        if (current.cause && typeof current.cause === 'object') {
            queue.push(current.cause);
        }
        if (Array.isArray(current.errors)) {
            for (const nested of current.errors) {
                if (nested && typeof nested === 'object') queue.push(nested);
            }
        }
    }
    return details;
}

function logS3TransportFailure(operation, rawError, mappedError, settings) {
    const status = mappedError.$metadata?.httpStatusCode;
    if (mappedError.code === 'S3_OBJECT_NOT_FOUND' || mappedError.code === 'PRECONDITION_FAILED') {
        return;
    }
    if (operation === 'HeadObject' && status === 404) {
        return;
    }
    const details = collectTransportDetails(rawError);
    const parts = [
        `[S3] ${operation} failed:`,
        `code=${mappedError.code}`,
        `endpoint=${sanitizeUrl(settings.endpoint)}`,
        `region=${settings.region}`,
        `pathStyle=${settings.forcePathStyle}`,
    ];
    if (status !== undefined) parts.push(`httpStatus=${status}`);
    const awsError = typeof rawError?.Code === 'string' && rawError.Code
        ? rawError.Code
        : (typeof rawError?.name === 'string' && rawError.name !== 'Error' ? rawError.name : '');
    if (awsError) parts.push(`awsError=${scrubS3Text(awsError, settings)}`);
    if (details.proxyUrl) parts.push(`proxy=${scrubS3Text(details.proxyUrl, settings)}`);
    if (details.causeCode && details.causeCode !== mappedError.code) parts.push(`causeCode=${details.causeCode}`);
    if (details.syscall) parts.push(`syscall=${details.syscall}`);
    if (details.address) parts.push(`address=${details.address}`);
    if (details.port !== undefined) parts.push(`port=${details.port}`);
    if (details.hostname) parts.push(`hostname=${scrubS3Text(details.hostname, settings)}`);
    if (details.message) {
        const safeMessage = scrubS3Text(details.message, settings);
        if (safeMessage && safeMessage !== mappedError.code) {
            parts.push(`detail=${JSON.stringify(safeMessage)}`);
        }
    }
    console.warn(parts.join(' '));
}

function safeError(error) {
    const status = error?.$metadata?.httpStatusCode;
    const policy = ['SYNC_PRIVATE_ADDRESS', 'SYNC_DNS_ERROR', 'SYNC_AGENT_DESTROYED'];
    const code = policy.includes(error?.code) ? error.code
        : status === 412 || status === 409 ? 'PRECONDITION_FAILED'
            : error?.name === 'NoSuchKey' && status === 404 ? 'S3_OBJECT_NOT_FOUND'
                : error?.name === 'NoSuchBucket' ? 'BUCKET_NOT_FOUND'
                    : status === 401 || status === 403 ? 'AUTH_FAILED'
                        : status ? 'S3_PROVIDER_ERROR' : 'UNREACHABLE';
    return Object.assign(syncError(code, code), status ? { $metadata: { httpStatusCode: status } } : {});
}

/** Some S3-compatible services accept only an unquoted ETag in If-Match. */
function ifMatchValue(settings, ifMatch) {
    if (!settings.stripIfMatchQuotes || typeof ifMatch !== 'string') return ifMatch;
    return /^".*"$/.test(ifMatch) ? ifMatch.slice(1, -1) : ifMatch;
}

/** A single-attempt SDK transport. Ownership ends at send settlement for PUT,
 * and at stream completion/destruction for GET. No operation holds a state lock. */
export function createS3Client({ owner, settings: input, network }) {
    const settings = normalizeS3Settings(input);
    const agents = createSyncAgents({
        owner, network,
        enableAccounts: getConfigValue('enableUserAccounts', false, 'boolean'),
        allowPrivateAddressesForUsers: getConfigValue('sync.allowPrivateAddressesForUsers', false, 'boolean'),
    });
    let sdk = null;
    const requests = new Set();
    const bodies = new Map();
    let closed = false;
    let closing;
    async function getSdkAndModule() {
        const mod = await loadAwsS3Module();
        if (closed) throw syncError('S3_TRANSPORT_CLOSED', 'S3 transport is closed');
        if (!sdk) {
            sdk = new mod.S3Client({
                endpoint: settings.endpoint, region: settings.region, forcePathStyle: settings.forcePathStyle,
                credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
                maxAttempts: 1, followRegionRedirects: false, requestChecksumCalculation: 'WHEN_REQUIRED',
                requestHandler: { connectionTimeout: 0, requestTimeout: 0, socketTimeout: 0, httpAgent: agents.httpAgent, httpsAgent: agents.httpsAgent },
            });
        }
        return { client: sdk, mod };
    }
    function own(body) {
        if (bodies.has(body)) return bodies.get(body);
        const completion = finished(body, { cleanup: true }).catch(() => {}).finally(() => bodies.delete(body));
        bodies.set(body, completion);
        return completion;
    }
    async function send(buildCommand, source) {
        const controller = new AbortController();
        let sourceError;
        let finishing = false;
        const onError = () => { sourceError = syncError('S3_SOURCE_ERROR', 'S3 upload source failed'); controller.abort(); };
        const onClose = () => { if (!finishing && !source.readableEnded) onError(); };
        // Install before send: SDK does not own errors emitted before its pipe.
        if (source) { source.on('error', onError); source.on('close', onClose); own(source); }
        let settle;
        const settled = new Promise(resolve => { settle = resolve; });
        const request = { controller, settled };
        requests.add(request);
        try {
            if (closed) throw syncError('S3_TRANSPORT_CLOSED', 'S3 transport is closed');
            if (source?.errored || source?.destroyed) throw syncError('S3_SOURCE_ERROR', 'S3 upload source failed');
            const { client, mod } = await getSdkAndModule();
            if (closed) throw syncError('S3_TRANSPORT_CLOSED', 'S3 transport is closed');
            if (sourceError) throw sourceError;
            if (source?.errored || source?.destroyed) throw syncError('S3_SOURCE_ERROR', 'S3 upload source failed');
            const command = buildCommand(mod);
            const operation = command?.constructor?.name?.replace(/Command$/, '') || 'Request';
            try {
                const result = await client.send(command, { abortSignal: controller.signal });
                if (sourceError) throw sourceError;
                return result;
            } catch (error) {
                if (sourceError) throw sourceError;
                if (['S3_TRANSPORT_CLOSED', 'S3_SOURCE_ERROR'].includes(error.code)) throw error;
                const mapped = safeError(error);
                logS3TransportFailure(operation, error, mapped, settings);
                throw mapped;
            }
        } finally {
            if (source) {
                finishing = true;
                source.unpipe();
                const completion = own(source);
                source.destroy();
                await completion;
                source.removeListener('error', onError);
                source.removeListener('close', onClose);
            }
            requests.delete(request);
            settle();
        }
    }
    const target = relativeKey => ({ Bucket: settings.bucket, Key: objectKey(settings, relativeKey) });
    async function read(relativeKey, head) {
        const params = target(relativeKey);
        try {
            const result = await send(mod => head ? new mod.HeadObjectCommand(params) : new mod.GetObjectCommand(params));
            if (!head) {
                own(result.Body);
                if (closed) {
                    const completion = own(result.Body);
                    result.Body.destroy();
                    await completion;
                    throw syncError('S3_TRANSPORT_CLOSED', 'S3 transport is closed');
                }
            }
            return { ...(head ? {} : { body: result.Body }), etag: result.ETag ?? null, size: result.ContentLength ?? null };
        } catch (error) {
            // HEAD's empty 404 is ambiguous. Verify with GET to distinguish a
            // missing object from a missing bucket without treating auth as absence.
            if (error.$metadata?.httpStatusCode === 404) {
                if (head) {
                    const found = await read(relativeKey, false);
                    if (found) { found.body.destroy(); return { etag: found.etag, size: found.size }; }
                    return null;
                }
                if (error.code === 'S3_OBJECT_NOT_FOUND') return null;
            }
            throw error;
        }
    }
    return {
        get: relativeKey => read(relativeKey, false),
        head: relativeKey => read(relativeKey, true),
        async put(relativeKey, body, { ifMatch, ifNoneMatch, contentLength }) {
            if ((!Buffer.isBuffer(body) && !(body instanceof Readable)) || !Number.isSafeInteger(contentLength) || contentLength < 0
                || (Buffer.isBuffer(body) && body.length !== contentLength)
                || (ifNoneMatch !== undefined && ifNoneMatch !== '*') || (ifMatch !== undefined && typeof ifMatch !== 'string')) {
                throw syncError('S3_SETTINGS_INVALID', 'S3_SETTINGS_INVALID');
            }
            const params = { ...target(relativeKey), Body: body, ContentLength: contentLength, IfMatch: ifMatchValue(settings, ifMatch), IfNoneMatch: ifNoneMatch };
            const result = await send(mod => new mod.PutObjectCommand(params), body instanceof Readable ? body : undefined);
            if (!result.ETag) throw syncError('S3_PROVIDER_ERROR', 'S3 response has no ETag');
            return { etag: result.ETag };
        },
        async delete(relativeKey) {
            const params = target(relativeKey);
            await send(mod => new mod.DeleteObjectCommand(params));
        },
        async list(relativePrefix, continuationToken) {
            // List prefixes may end in a separator, unlike object keys.
            if (typeof relativePrefix !== 'string' || (continuationToken !== undefined && typeof continuationToken !== 'string')) {
                throw syncError('S3_SETTINGS_INVALID', 'S3_SETTINGS_INVALID');
            }
            const suffix = relativePrefix.endsWith('/') ? '/' : '';
            const prefix = relativePrefix ? objectKey(settings, relativePrefix.replace(/\/$/, '')) + suffix : settings.prefix ? `${settings.prefix}/` : '';
            const result = await send(mod => new mod.ListObjectsV2Command({ Bucket: settings.bucket, Prefix: prefix, ContinuationToken: continuationToken }));
            const base = settings.prefix ? `${settings.prefix}/` : '';
            return { objects: (result.Contents ?? []).map(item => ({ key: item.Key.slice(base.length), etag: item.ETag ?? null, size: item.Size ?? null })), nextToken: result.NextContinuationToken ?? null };
        },
        close() {
            if (!closing) {
                closed = true;
                for (const request of requests) request.controller.abort();
                for (const body of bodies.keys()) body.destroy();
                agents.destroy();
                sdk?.destroy();
                closing = (async () => {
                    await Promise.all([...requests].map(request => request.settled));
                    await Promise.all([...bodies.values()]);
                })();
            }
            return closing;
        },
    };
}

/** Attempt-owned keys make cleanup independent of concurrent setup attempts. */
export async function probeConditionalWrites(transport, { stripIfMatchQuotes = false } = {}) {
    const key = `.probe/${randomBytes(16).toString('hex')}`;
    const body = randomBytes(32);
    const options = { contentLength: body.length };
    const unsupported = () => syncError('CONDITIONAL_WRITES_UNSUPPORTED', 'S3 conditional writes are required');
    async function putProbe(condition) {
        try {
            return await transport.put(key, body, { ...options, ...condition });
        } catch (error) {
            const status = error?.$metadata?.httpStatusCode;
            if (status === 400 || status === 501) throw unsupported();
            throw error;
        }
    }
    async function requireRejected(condition) {
        try { await putProbe(condition); } catch (error) {
            if (error.code === 'CONDITIONAL_WRITES_UNSUPPORTED') throw error;
            const status = error?.$metadata?.httpStatusCode;
            if (status === 412 || status === 409) return;
            throw error;
        }
        throw unsupported();
    }
    try {
        const current = await putProbe({ ifNoneMatch: '*' });
        await requireRejected({ ifNoneMatch: '*' });
        await requireRejected({ ifMatch: '"00000000000000000000000000000000"' });
        try { await putProbe({ ifMatch: current.etag }); } catch (error) {
            if (error.code === 'CONDITIONAL_WRITES_UNSUPPORTED') throw error;
            const status = error?.$metadata?.httpStatusCode;
            if (status === 412 || status === 409) {
                if (!stripIfMatchQuotes && /^".*"$/.test(current.etag)) {
                    throw syncError('S3_IF_MATCH_QUOTES_UNSUPPORTED', 'S3 service requires an unquoted If-Match ETag');
                }
                throw unsupported();
            }
            throw error;
        }
    } finally {
        try {
            await transport.delete(key);
        } catch (cleanupError) {
            console.warn(`S3 probe cleanup failed: code=${cleanupError?.code || 'UNKNOWN'}`);
        }
    }
}
