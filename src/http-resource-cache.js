import crypto from 'node:crypto';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/**
 * `no-cache` requires validation before each reuse; `max-age=1` is the
 * positive freshness bound Chromium needs in order to retain the entry.
 */
export const PRIVATE_REVALIDATE_CACHE_CONTROL = 'private, no-cache, max-age=1';

/**
 * Derives a stable account discriminator for private HTTP validators without
 * relying on `Vary: Cookie` (which breaks on session-touch cookie refreshes).
 * @param {import('express').Request} request
 * @returns {string}
 */
export function getRequestAccountScope(request) {
    const handle = String(request?.user?.profile?.handle || '').trim();
    if (handle) {
        return `handle:${handle}`;
    }
    const root = String(request?.user?.directories?.root || '').trim();
    if (root) {
        return `root:${root}`;
    }
    return '';
}

/**
 * Computes a deterministic strong ETag scoped to the authenticated account and
 * file stat so account switches never collide on identical file size/mtime.
 * @param {object} params
 * @param {string} params.accountScope
 * @param {number} params.mtimeMs
 * @param {number} params.size
 * @param {string} [params.discriminator]
 * @returns {string}
 */
export function buildPrivateFileEtag({ accountScope, mtimeMs, size, discriminator = '' }) {
    const key = [
        String(accountScope || ''),
        String(mtimeMs),
        String(size),
        String(discriminator || ''),
    ].join('|');
    const digest = crypto.createHash('sha256').update(key).digest('base64url');
    return `"pf1-${digest}"`;
}

function derivedRepresentationKey(account, resource) {
    return `repr:${account}\0${resource}`;
}

function derivedValidatorKey(account, resource) {
    return `etag:${account}\0${resource}`;
}

function computePrivateEtag({ account, resource, text }) {
    const accountStr = String(account);
    const resourceStr = String(resource);
    const textStr = String(text);
    const digest = crypto.createHash('sha256')
        .update(String(Buffer.byteLength(accountStr)))
        .update('\0')
        .update(accountStr)
        .update('\0')
        .update(String(Buffer.byteLength(resourceStr)))
        .update('\0')
        .update(resourceStr)
        .update('\0')
        .update(textStr)
        .digest('hex');
    return `W/"${digest}"`;
}

function getAccountMismatchResponse(request, response, { account, resource }) {
    const authenticated = String(request.user?.profile?.handle || '');
    const requested = String(request.query?.account || '');
    if (!authenticated || requested !== authenticated || account !== authenticated) {
        return sendResourceReadError(response, {
            code: 'forbidden',
            resource,
            detail: 'Resource account does not match the authenticated account.',
            status: 403,
        });
    }
    return null;
}

/**
 * Builds the private, revalidated representation shared by account-scoped GET resources.
 *
 * The validator is derived from the current bytes and the account. It is a
 * representation identifier, not a stored revision.
 */
export function createPrivateRepresentation({ account, resource, text, contentType = JSON_CONTENT_TYPE }) {
    const accountStr = String(account);
    const resourceStr = String(resource);
    const textStr = String(text);
    return {
        account: accountStr,
        resource: resourceStr,
        text: textStr,
        contentType,
        etag: computePrivateEtag({ account: accountStr, resource: resourceStr, text: textStr }),
    };
}

/**
 * Sends a representation only to its authenticated account and lets Express
 * answer matching conditional requests with 304.
 */
export function sendPrivateRepresentation(request, response, representation) {
    const forbidden = getAccountMismatchResponse(request, response, representation);
    if (forbidden) {
        return forbidden;
    }

    response.set('Cache-Control', PRIVATE_REVALIDATE_CACHE_CONTROL);
    response.set('Content-Type', representation.contentType);
    response.set('ETag', representation.etag);
    return response.send(representation.text);
}

/**
 * Resolves only the lightweight private ETag validator for a JSON resource,
 * caching the short validator string on `cacheEntry.derived` without retaining
 * the serialized JSON body in memory.
 */
export function resolveJsonResourceValidator({ account, resource, value, cacheEntry = null }) {
    const normalizedAccount = String(account || '');
    const normalizedResource = String(resource);
    if (cacheEntry?.derived instanceof Map) {
        const existingRepr = cacheEntry.derived.get(derivedRepresentationKey(normalizedAccount, normalizedResource));
        if (existingRepr?.etag) {
            return existingRepr.etag;
        }
        const validatorKey = derivedValidatorKey(normalizedAccount, normalizedResource);
        const cachedEtag = cacheEntry.derived.get(validatorKey);
        if (typeof cachedEtag === 'string' && cachedEtag) {
            return cachedEtag;
        }
        const etag = computePrivateEtag({
            account: normalizedAccount,
            resource: normalizedResource,
            text: JSON.stringify(value),
        });
        cacheEntry.derived.set(validatorKey, etag);
        return etag;
    }
    return computePrivateEtag({
        account: normalizedAccount,
        resource: normalizedResource,
        text: JSON.stringify(value),
    });
}

/**
 * Resolves a serialized JSON representation, reusing a fingerprint-bound cache
 * entry when available so unchanged resources avoid repeat serialization and
 * digest computation.
 */
export function resolveJsonResourceRepresentation({ account, resource, value, cacheEntry = null }) {
    const normalizedAccount = String(account || '');
    const normalizedResource = String(resource);
    if (cacheEntry?.derived instanceof Map) {
        const derivedKey = derivedRepresentationKey(normalizedAccount, normalizedResource);
        const cached = cacheEntry.derived.get(derivedKey);
        if (cached) {
            return cached;
        }
        const created = createPrivateRepresentation({
            account: normalizedAccount,
            resource: normalizedResource,
            text: JSON.stringify(value),
            contentType: JSON_CONTENT_TYPE,
        });
        cacheEntry.derived.set(derivedKey, created);
        return created;
    }
    return createPrivateRepresentation({
        account: normalizedAccount,
        resource: normalizedResource,
        text: JSON.stringify(value),
        contentType: JSON_CONTENT_TYPE,
    });
}

/**
 * Serializes a JSON value as an account-scoped private representation.
 *
 * Pass `retainText: false` for sub-fields of large documents whose validators
 * are computed separately: 304 revalidations return without serializing, and
 * 200 responses serialize transiently instead of pinning duplicate copies of
 * the payload inside `cacheEntry.derived`.
 */
export function sendJsonResource(request, response, { resource, value, cacheEntry = null, retainText = true }) {
    const account = String(request.user?.profile?.handle || '');
    const normalizedResource = String(resource);
    if (retainText) {
        const representation = resolveJsonResourceRepresentation({
            account,
            resource: normalizedResource,
            value,
            cacheEntry,
        });
        return sendPrivateRepresentation(request, response, representation);
    }

    const forbidden = getAccountMismatchResponse(request, response, { account, resource: normalizedResource });
    if (forbidden) {
        return forbidden;
    }

    const etag = resolveJsonResourceValidator({
        account,
        resource: normalizedResource,
        value,
        cacheEntry,
    });

    response.set('Cache-Control', PRIVATE_REVALIDATE_CACHE_CONTROL);
    response.set('ETag', etag);

    if (request.fresh) {
        return response.status(304).end();
    }

    response.set('Content-Type', JSON_CONTENT_TYPE);
    const cachedRepr = cacheEntry?.derived instanceof Map
        ? cacheEntry.derived.get(derivedRepresentationKey(account, normalizedResource))
        : null;
    const text = cachedRepr?.text ?? JSON.stringify(value);
    return response.send(text);
}

/**
 * Sends a non-cacheable resource failure with a stable machine-readable code.
 */
export function sendResourceReadError(response, { code, resource, detail, status = 400 }) {
    response.set('Cache-Control', 'no-store');
    return response.status(status).send({
        code,
        resource,
        ...(detail ? { detail } : {}),
    });
}
