// SPDX-License-Identifier: AGPL-3.0-or-later
// Authenticated same-origin Express routes for Sign in with ChatGPT.

import express from 'express';
import {
    ChatGPTAuthError,
    completeChatGPTLogin,
    disconnectChatGPT,
    getChatGPTStatus,
    listChatGPTModels,
    startChatGPTLogin,
    switchChatGPTAccount,
} from './runtime.js';

function firstHeaderToken(value) {
    if (typeof value !== 'string') return '';
    return value.split(',', 1)[0].trim();
}

function parseForwardedField(forwardedHeader, key) {
    if (typeof forwardedHeader !== 'string') return '';
    const firstEntry = forwardedHeader.split(',', 1)[0];
    const match = new RegExp(`(?:^|;)\\s*${key}=(?:"([^"]+)"|([^;\\s]+))`, 'i').exec(firstEntry);
    return (match?.[1] || match?.[2] || '').trim();
}

function resolveExpectedOrigins(req) {
    const headers = req?.headers ?? {};
    const directProto = req?.socket?.encrypted ? 'https:' : 'http:';
    const rawForwardedProto = firstHeaderToken(headers['x-forwarded-proto']) || parseForwardedField(headers.forwarded, 'proto');
    const forwardedProto = rawForwardedProto === 'https' ? 'https:' : (rawForwardedProto === 'http' ? 'http:' : '');

    const rawHosts = [
        firstHeaderToken(headers.host),
        firstHeaderToken(headers['x-forwarded-host']),
        parseForwardedField(headers.forwarded, 'host'),
    ].filter(Boolean);

    const protos = new Set([directProto]);
    if (forwardedProto) protos.add(forwardedProto);

    const origins = new Set();
    for (const rawHost of rawHosts) {
        const trimmed = rawHost.toLowerCase();
        if (/[\s/@?#\\]/.test(trimmed)) continue;
        for (const proto of protos) {
            try {
                const parsed = new URL(`${proto}//${trimmed}`);
                origins.add(parsed.origin);
            } catch {
                // Ignore malformed candidate host header.
            }
        }
    }
    return origins;
}

/**
 * Verify the request belongs to an authenticated Luker user and is same-origin
 * (supporting both direct loopback and personal self-hosted deployments behind
 * a reverse proxy while rejecting cross-site browser requests).
 *
 * @param {any} req
 * @returns {boolean}
 */
export function isAuthorizedPlanRequest(req) {
    if (!req?.user?.directories?.root || !req?.user?.profile?.handle) return false;

    const headers = req.headers ?? {};
    const fetchSite = headers['sec-fetch-site'];
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return false;
    }

    if (headers.origin) {
        let parsedOrigin;
        try {
            parsedOrigin = new URL(headers.origin);
        } catch {
            return false;
        }
        const expectedOrigins = resolveExpectedOrigins(req);
        if (!expectedOrigins.has(parsedOrigin.origin)) {
            return false;
        }
    }

    return true;
}

/**
 * Create the ChatGPT auth router and models handler with injectable runtime
 * operations for deterministic testing.
 *
 * @param {{
 *   getStatus?: typeof getChatGPTStatus,
 *   startLogin?: typeof startChatGPTLogin,
 *   completeLogin?: typeof completeChatGPTLogin,
 *   switchAccount?: typeof switchChatGPTAccount,
 *   disconnect?: typeof disconnectChatGPT,
 *   listModels?: typeof listChatGPTModels,
 * }} [deps]
 */
export function createChatGPTRoutes(deps = {}) {
    const getStatus = deps.getStatus ?? getChatGPTStatus;
    const startLogin = deps.startLogin ?? startChatGPTLogin;
    const completeLogin = deps.completeLogin ?? completeChatGPTLogin;
    const switchAccount = deps.switchAccount ?? switchChatGPTAccount;
    const disconnect = deps.disconnect ?? disconnectChatGPT;
    const listModels = deps.listModels ?? listChatGPTModels;

    function authorizedAction(action) {
        return async (req, res) => {
            res.set('Cache-Control', 'no-store');
            if (!isAuthorizedPlanRequest(req)) {
                return res.status(403).json({
                    error: 'ChatGPT plan request rejected: sign in to Luker from the same origin.',
                });
            }
            try {
                return res.json(await action(req));
            } catch (error) {
                const safe = error instanceof ChatGPTAuthError && error.status >= 400 && error.status < 600;
                return res.status(safe ? error.status : 502).json({
                    error: safe
                        ? error.message
                        : 'Could not connect to ChatGPT. Check your network or sign in again.',
                });
            }
        };
    }

    const router = express.Router();
    router.post('/status', authorizedAction(req => getStatus(req.user)));
    router.post('/login', authorizedAction(req => startLogin(req.user, {
        newAccount: req.body?.newAccount === true,
        accountId: typeof req.body?.accountId === 'string' ? req.body.accountId : '',
    })));
    router.post('/complete', authorizedAction(req => completeLogin(
        req.user,
        typeof req.body?.callbackUrl === 'string' ? req.body.callbackUrl : '',
    )));
    router.post('/switch', authorizedAction(req => switchAccount(
        req.user,
        typeof req.body?.accountId === 'string' ? req.body.accountId : '',
    )));
    router.post('/logout', authorizedAction(req => disconnect(req.user)));

    const sendChatGPTModels = authorizedAction(async req => ({ data: await listModels(req.user) }));

    return { router, sendChatGPTModels };
}

const defaultRoutes = createChatGPTRoutes();
export const router = defaultRoutes.router;
export const sendChatGPTModels = defaultRoutes.sendChatGPTModels;
