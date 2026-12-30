// SPDX-License-Identifier: AGPL-3.0-or-later
import express from 'express';
import {
    disconnectChatGPT,
    getChatGPTStatus,
    listChatGPTModels,
    LoginError,
    startChatGPTLogin,
} from './runtime.js';

const localPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

// This is a personal, local client. Don't allow LAN access or trust forwarded
// addresses, even when Luker itself is configured to accept remote connections.
export function isLocalPlanRequest(req) {
    if (!localPeers.has(req.socket?.remoteAddress) || !req.user?.directories?.root) return false;
    const headers = req.headers ?? {};
    if (headers.forwarded || headers['x-forwarded-for'] || headers['x-forwarded-host'] || headers['x-real-ip']) return false;
    try {
        const protocol = req.socket.encrypted ? 'https:' : 'http:';
        const server = new URL(protocol + '//' + headers.host);
        if (!localHosts.has(server.hostname) || server.host !== headers.host?.toLowerCase()) return false;
        if (headers.origin && headers.origin !== server.origin) return false;
        return !headers['sec-fetch-site'] || ['same-origin', 'none'].includes(headers['sec-fetch-site']);
    } catch {
        return false;
    }
}

function localAction(action) {
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!isLocalPlanRequest(req)) return res.status(403).json({ error: 'ChatGPT plan access is available only on this device.' });
        try {
            return res.json(await action(req));
        } catch (err) {
            const safe = err instanceof LoginError && err.status >= 400 && err.status < 600;
            return res.status(safe ? err.status : 502).json({ error: safe ? err.message : 'Could not connect to ChatGPT. Check your network or sign in again.' });
        }
    };
}

export const router = express.Router();
router.post('/status', localAction(req => getChatGPTStatus(req.user)));
router.post('/login', localAction(req => startChatGPTLogin(req.user, {
    newAccount: req.body?.newAccount === true,
    accountId: typeof req.body?.accountId === 'string' ? req.body.accountId : '',
})));
router.post('/logout', localAction(req => disconnectChatGPT(req.user)));

export const sendChatGPTModels = localAction(async req => ({ data: await listChatGPTModels(req.user) }));
