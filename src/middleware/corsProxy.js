import fetch from 'node-fetch';
import { getUntrustedRequestAgent } from '../private-request-filter.js';
import { forwardFetchResponse } from '../util.js';

function isCircularProxyTarget(targetUrl, req) {
    try {
        const parsedTarget = new URL(targetUrl);
        const serverUrl = new URL(`${req.protocol}://${req.get('host')}`);
        const normalizeHost = (host) => {
            const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
            if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1') {
                return 'loopback';
            }
            return lower;
        };
        const targetPort = parsedTarget.port || (parsedTarget.protocol === 'https:' ? '443' : '80');
        const serverPort = serverUrl.port || (serverUrl.protocol === 'https:' ? '443' : '80');
        return normalizeHost(parsedTarget.hostname) === normalizeHost(serverUrl.hostname)
            && targetPort === serverPort;
    } catch {
        return true;
    }
}

/**
 * Middleware to proxy requests to a different domain
 * @param {import('express').Request} req Express request object
 * @param {import('express').Response} res Express response object
 */
export default async function corsProxyMiddleware(req, res) {
    const url = req.params.url; // get the url from the request path

    // Disallow circular requests
    if (isCircularProxyTarget(url, req)) {
        return res.status(400).send('Circular requests are not allowed');
    }

    try {
        const headers = JSON.parse(JSON.stringify(req.headers));
        const headersToRemove = [
            'x-csrf-token', 'host', 'referer', 'origin', 'cookie',
            'x-forwarded-for', 'x-forwarded-protocol', 'x-forwarded-proto',
            'x-forwarded-host', 'x-real-ip', 'sec-fetch-mode',
            'sec-fetch-site', 'sec-fetch-dest',
        ];

        headersToRemove.forEach(header => delete headers[header]);

        // Force a set of encodings that node-fetch/undici can transparently decompress.
        // Some origins (e.g. Cloudflare-fronted sites) will respond with zstd when a browser's
        // full Accept-Encoding list is forwarded as-is; undici does not decode zstd, so the raw
        // compressed bytes would otherwise be piped straight through to the client as garbage.
        headers['accept-encoding'] = 'gzip, deflate, br';

        const bodyMethods = ['POST', 'PUT', 'PATCH'];

        const response = await fetch(url, {
            method: req.method,
            headers: headers,
            body: bodyMethods.includes(req.method) ? JSON.stringify(req.body) : undefined,
            agent: getUntrustedRequestAgent(),
        });

        // Copy over relevant response params to the proxy response
        await forwardFetchResponse(response, res);
    } catch (error) {
        console.error('Error in CORS proxy middleware:', error);
        if (!res.headersSent) {
            return res.sendStatus(500);
        }
        res.locals.__idempotencyPoisoned = true;
        return res.end();
    }
}
