import { describe, expect, it } from '@jest/globals';
import http from 'node:http';
import express from 'express';

import {
    createWsTicketRouter,
    wsTicketRouter,
    verifyWsTicket,
    TICKET_PROTOCOL_PREFIX,
} from '../src/ws-ticket-router.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

async function dispatchViaServer(app, { method = 'POST', url = '/', headers = {}, body = null }) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
        const bodyStr = body != null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
        const reqHeaders = { ...headers };
        if (bodyStr != null && !reqHeaders['content-type']) {
            reqHeaders['content-type'] = 'application/json';
        }
        if (bodyStr != null) {
            reqHeaders['content-length'] = String(Buffer.byteLength(bodyStr));
        }

        return await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: url,
                method,
                headers: reqHeaders,
            }, (res) => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk.toString()));
                res.on('end', () => {
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body: chunks.join(''),
                    });
                });
            });
            req.on('error', reject);
            if (bodyStr != null) req.write(bodyStr);
            req.end();
        });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

function buildTicketApp(router, userHandle = '') {
    const app = express();
    if (userHandle) {
        app.use((req, _res, next) => {
            req.user = { profile: { handle: userHandle } };
            next();
        });
    }
    app.use('/api/ws-ticket', router);
    return app;
}

async function mintViaHttp(router, userHandle = '') {
    const app = buildTicketApp(router, userHandle);
    const result = await dispatchViaServer(app, {
        url: '/api/ws-ticket',
        method: 'POST',
        body: {},
    });
    expect(result.statusCode).toBe(200);
    const parsed = JSON.parse(result.body);
    return parsed.ticket;
}

// ── Test Suite: TICKET_PROTOCOL_PREFIX ──────────────────────────────────────

describe('TICKET_PROTOCOL_PREFIX', () => {
    it('is the well-known "luker-ws-ticket." prefix consumed by ws-delivery', () => {
        // ws-delivery.js line 8 hard-codes the same literal because it must
        // not depend on this module transitively during the upgrade path. If
        // this value drifts here, ws-delivery will silently stop accepting
        // upgrades. Pin the constant.
        expect(TICKET_PROTOCOL_PREFIX).toBe('luker-ws-ticket.');
    });
});

// ── Test Suite: createWsTicketRouter + verifyWsTicket ───────────────────────

describe('createWsTicketRouter and verifyWsTicket', () => {
    it('mints unique 64-char hex tickets and verifies each once', async () => {
        const { wsTicketRouter: router, verifyWsTicket: verify } = createWsTicketRouter();
        const app = buildTicketApp(router, 'alice');
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;

        try {
            const seen = new Set();
            for (let i = 0; i < 20; i++) {
                const ticket = await new Promise((resolve, reject) => {
                    const req = http.request({
                        hostname: '127.0.0.1',
                        port,
                        path: '/api/ws-ticket',
                        method: 'POST',
                        headers: { 'content-type': 'application/json', 'content-length': '2' },
                    }, (res) => {
                        const chunks = [];
                        res.on('data', chunk => chunks.push(chunk.toString()));
                        res.on('end', () => resolve(JSON.parse(chunks.join('')).ticket));
                    });
                    req.on('error', reject);
                    req.write('{}');
                    req.end();
                });
                expect(ticket).toMatch(/^[0-9a-f]{64}$/);
                seen.add(ticket);
            }
            expect(seen.size).toBe(20);
            for (const ticket of seen) {
                expect(verify(ticket)).toEqual({ user_handle: 'alice' });
                expect(() => verify(ticket)).toThrow(/invalid ticket/);
            }
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });

    it('returns empty user_handle when ticket was minted without an authenticated user profile', async () => {
        const { wsTicketRouter: router, verifyWsTicket: verify } = createWsTicketRouter();
        const ticket = await mintViaHttp(router);
        expect(verify(ticket)).toEqual({ user_handle: '' });
    });

    it('throws on missing, non-string, or unknown ticket', () => {
        const { verifyWsTicket: verify } = createWsTicketRouter();
        expect(() => verify('')).toThrow(/missing ticket/);
        expect(() => verify(/** @type {any} */ (null))).toThrow(/missing ticket/);
        expect(() => verify(/** @type {any} */ (undefined))).toThrow(/missing ticket/);
        expect(() => verify('deadbeef')).toThrow(/invalid ticket/);
    });

    it('throws on expired ticket using injected clock and deletes the ticket on first expiry check', async () => {
        let currentTime = 1_000_000;
        const { wsTicketRouter: router, verifyWsTicket: verify } = createWsTicketRouter({
            now: () => currentTime,
            ttlMs: 30_000,
        });
        const ticket = await mintViaHttp(router, 'alice');

        currentTime += 30_001;
        expect(() => verify(ticket)).toThrow(/expired ticket/);

        // Rewinding the clock proves the expired ticket was deleted on consumption.
        currentTime -= 30_001;
        expect(() => verify(ticket)).toThrow(/invalid ticket/);
    });
});

// ── Test Suite: default /api/ws-ticket router + verifyWsTicket ──────────────

describe('default /api/ws-ticket router', () => {
    it('returns a fresh single-use ticket and preserves caller user_handle across round-trip', async () => {
        const ticket = await mintViaHttp(wsTicketRouter, 'alice');
        expect(ticket).toMatch(/^[0-9a-f]{64}$/);
        expect(verifyWsTicket(ticket)).toEqual({ user_handle: 'alice' });
        expect(() => verifyWsTicket(ticket)).toThrow(/invalid ticket/);
    });
});
