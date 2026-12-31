import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import rawFetch from '../net/fetch.js';
import ipaddr from 'ipaddr.js';
import storage from 'node-persist';

import { guardAbortedFetch } from '../net/abort.js';
import {
    createDisconnectAbortController,
    destroyResponseBody,
    isAbortError,
} from '../net/read-response-body.js';
import { getUntrustedRequestAgent } from '../private-request-filter.js';
import { getAllUserHandles, getPasswordHash, toKey } from '../users.js';
import { forwardFetchResponse, getConfigValue } from '../util.js';

const fetch = guardAbortedFetch(rawFetch);

// downstream-limit(protocol): bounds manual HTTP 3xx redirect hops on CORS proxy requests to prevent redirect loops
const MAX_CORS_PROXY_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function timingSafeStringEqual(a, b) {
    const hashA = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
    const hashB = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function normalizeIpLiteral(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const stripped = raw.trim().replace(/^\[|\]$/g, '').split('%')[0];
    if (!stripped || !ipaddr.isValid(stripped)) {
        return null;
    }
    let parsed = ipaddr.parse(stripped);
    if (parsed.kind() === 'ipv6' && parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
        parsed = parsed.toIPv4Address();
    }
    return parsed;
}

function getServerListenPort(req) {
    const localPort = req?.socket?.localPort;
    if (Number.isInteger(localPort) && localPort > 0 && localPort <= 65535) {
        return String(localPort);
    }
    const configuredPort = globalThis.COMMAND_LINE_ARGS?.port ?? getConfigValue('port', 8000, 'number');
    return String(configuredPort);
}

function isLoopbackOrLocalTarget(hostname, req) {
    const cleanHost = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (cleanHost === 'localhost' || cleanHost.endsWith('.localhost')) {
        return true;
    }

    const targetIp = normalizeIpLiteral(hostname);
    if (!targetIp) {
        return false;
    }

    const range = targetIp.range();
    if (range === 'loopback' || range === 'unspecified') {
        return true;
    }

    const localIp = normalizeIpLiteral(req?.socket?.localAddress);
    if (localIp && targetIp.kind() === localIp.kind() && targetIp.toString() === localIp.toString()) {
        return true;
    }

    return false;
}

function isCircularProxyTarget(parsedTarget, req) {
    const targetPort = parsedTarget.port || (parsedTarget.protocol === 'https:' ? '443' : '80');
    const serverPort = getServerListenPort(req);
    if (targetPort !== serverPort) {
        return false;
    }
    return isLoopbackOrLocalTarget(parsedTarget.hostname, req);
}

async function shouldStripAuthorizationHeader(rawAuth) {
    if (typeof rawAuth !== 'string') {
        return false;
    }
    const trimmed = rawAuth.trim();
    if (!trimmed) {
        return false;
    }
    if (/^Bearer\s+lkr_/i.test(trimmed)) {
        return true;
    }

    const basicAuthEnabled = Boolean(
        globalThis.COMMAND_LINE_ARGS?.basicAuthMode ?? getConfigValue('basicAuthMode', false, 'boolean'),
    );
    if (!basicAuthEnabled) {
        return false;
    }

    const basicMatch = /^Basic\s+(\S+)$/i.exec(trimmed);
    if (!basicMatch) {
        return false;
    }

    let decoded;
    try {
        decoded = Buffer.from(basicMatch[1], 'base64').toString('utf8');
    } catch {
        return false;
    }
    const colonIdx = decoded.indexOf(':');
    if (colonIdx < 0) {
        return false;
    }
    const username = decoded.slice(0, colonIdx);
    const password = decoded.slice(colonIdx + 1);

    const perUserBasicAuth = Boolean(getConfigValue('perUserBasicAuth', false, 'boolean'));
    const enableAccounts = Boolean(getConfigValue('enableUserAccounts', false, 'boolean'));
    if (perUserBasicAuth && enableAccounts) {
        try {
            const handles = await getAllUserHandles();
            for (const handle of handles) {
                if (!timingSafeStringEqual(username, handle)) {
                    continue;
                }
                const user = await storage.getItem(toKey(handle));
                if (user?.enabled && user?.password && user?.salt) {
                    const candidateHash = getPasswordHash(password, user.salt);
                    if (timingSafeStringEqual(candidateHash, user.password)) {
                        return true;
                    }
                }
            }
        } catch {
            return false;
        }
        return false;
    }

    const configuredUser = getConfigValue('basicAuthUser.username', 'user');
    const configuredPass = getConfigValue('basicAuthUser.password', 'password');
    return timingSafeStringEqual(username, configuredUser)
        && timingSafeStringEqual(password, configuredPass);
}

/**
 * Middleware to proxy requests to a different domain
 * @param {import('express').Request} req Express request object
 * @param {import('express').Response} res Express response object
 */
export default async function corsProxyMiddleware(req, res) {
    const url = req.params.url;

    let parsedTarget;
    try {
        parsedTarget = new URL(url);
    } catch {
        return res.status(400).send('Invalid proxy target URL');
    }

    if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
        return res.status(400).send('Only http and https URLs are allowed');
    }

    if (isCircularProxyTarget(parsedTarget, req)) {
        return res.status(400).send('Circular requests are not allowed');
    }

    const { signal, cleanup } = createDisconnectAbortController(res);
    try {
        const headers = JSON.parse(JSON.stringify(req.headers));
        const headersToRemove = [
            'proxy-authorization',
            'x-csrf-token', 'host', 'referer', 'origin', 'cookie',
            'x-forwarded-for', 'x-forwarded-protocol', 'x-forwarded-proto',
            'x-forwarded-host', 'x-real-ip', 'sec-fetch-mode',
            'sec-fetch-site', 'sec-fetch-dest',
        ];
        for (const header of headersToRemove) {
            delete headers[header];
        }
        if (await shouldStripAuthorizationHeader(headers.authorization)) {
            delete headers.authorization;
        }

        // Force a set of encodings that the outbound Fetch transport can transparently decompress.
        headers['accept-encoding'] = 'gzip, deflate, br';

        const bodyMethods = new Set(['POST', 'PUT', 'PATCH']);
        const initialOrigin = parsedTarget.origin;
        let currentMethod = String(req.method || 'GET').toUpperCase();
        let currentBody = bodyMethods.has(currentMethod) && req.body !== undefined
            ? JSON.stringify(req.body)
            : undefined;

        let upstreamResponse = null;
        const crossOriginSensitiveHeaders = [
            'authorization',
            'proxy-authorization',
            'cookie',
            'x-api-key',
            'api-key',
            'apikey',
            'x-goog-api-key',
            'xi-api-key',
            'x-api-access-key',
        ];
        const bodyEntityHeaders = [
            'content-encoding',
            'content-language',
            'content-length',
            'content-location',
            'content-type',
            'transfer-encoding',
        ];
        for (let hop = 0; ; hop++) {
            const crossOriginHop = hop > 0 && parsedTarget.origin !== initialOrigin;
            if (crossOriginHop) {
                for (const key of Object.keys(headers)) {
                    if (crossOriginSensitiveHeaders.includes(key.toLowerCase())) {
                        delete headers[key];
                    }
                }
            }

            /** @type {RequestInit & { agent?: any }} */
            const fetchOptions = {
                method: currentMethod,
                headers,
                body: currentBody,
                redirect: 'manual',
                signal,
            };
            if (crossOriginHop) {
                const untrustedAgent = getUntrustedRequestAgent();
                if (untrustedAgent) {
                    fetchOptions.agent = untrustedAgent;
                }
            }

            const hopResponse = await fetch(parsedTarget.toString(), fetchOptions);
            if (!REDIRECT_STATUS_CODES.has(hopResponse.status)) {
                upstreamResponse = hopResponse;
                break;
            }

            const location = hopResponse.headers.get('location');
            if (!location) {
                upstreamResponse = hopResponse;
                break;
            }

            destroyResponseBody(hopResponse);
            if (hop >= MAX_CORS_PROXY_REDIRECTS) {
                return res.status(502).send('Too many redirects');
            }

            let nextTarget;
            try {
                nextTarget = new URL(location, parsedTarget);
            } catch {
                return res.status(400).send('Invalid proxy redirect target URL');
            }
            if (nextTarget.protocol !== 'http:' && nextTarget.protocol !== 'https:') {
                return res.status(400).send('Only http and https URLs are allowed');
            }
            if (isCircularProxyTarget(nextTarget, req)) {
                return res.status(400).send('Circular requests are not allowed');
            }

            if (
                (hopResponse.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD')
                || ((hopResponse.status === 301 || hopResponse.status === 302) && currentMethod === 'POST')
            ) {
                currentMethod = 'GET';
                currentBody = undefined;
                for (const key of Object.keys(headers)) {
                    if (bodyEntityHeaders.includes(key.toLowerCase())) {
                        delete headers[key];
                    }
                }
            }

            parsedTarget = nextTarget;
        }

        await forwardFetchResponse(upstreamResponse, res);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                return res.status(499).end();
            }
            return;
        }
        console.error('Error in CORS proxy middleware:', error);
        if (!res.headersSent) {
            return res.sendStatus(500);
        }
        res.locals.__idempotencyPoisoned = true;
        return res.end();
    } finally {
        cleanup();
    }
}
