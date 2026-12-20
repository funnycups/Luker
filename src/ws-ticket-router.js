/**
 * WS upgrade ticket store + Express router.
 *
 * The WebSocket upgrade itself is the auth boundary, but native browser
 * `WebSocket` does not let JavaScript set custom headers, and many
 * environments strip the `Authorization` header from the upgrade request
 * (iOS WebView, frpc / cloudflared, some nginx setups). We therefore mint
 * a one-shot ticket on the HTTP path (where Basic Auth + cookieSession +
 * login + CSRF all gate access) and validate it on upgrade via
 * `Sec-WebSocket-Protocol`, which browsers DO let JS set via
 * `new WebSocket(url, protocols)` and which transparent proxies do not
 * mangle.
 *
 * Tickets: 32-byte random hex (256-bit), 30-second TTL, single-use.
 * Storage is in-process — Luker is single-process, so no shared store
 * needed.
 */

import crypto from 'node:crypto';
import express from 'express';

const TICKET_TTL_MS = 30_000;
const TICKET_CLEANUP_INTERVAL_MS = 60_000;
export const TICKET_PROTOCOL_PREFIX = 'luker-ws-ticket.';

/**
 * Create an isolated WS ticket store paired with its Express router and
 * single-use verification function.
 *
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.cleanupIntervalMs]
 * @returns {{ wsTicketRouter: import('express').Router, verifyWsTicket: (ticket: string) => { user_handle: string } }}
 */
export function createWsTicketRouter({
    now = () => Date.now(),
    ttlMs = TICKET_TTL_MS,
    cleanupIntervalMs = TICKET_CLEANUP_INTERVAL_MS,
} = {}) {
    /** @type {Map<string, { createdAt: number, userHandle: string }>} */
    const tickets = new Map();

    function mintTicket(userHandle = '') {
        const ticket = crypto.randomBytes(32).toString('hex');
        tickets.set(ticket, { createdAt: now(), userHandle: String(userHandle || '') });
        return ticket;
    }

    /**
     * Verify AND consume a ticket for the ws-delivery layer. Returns the
     * caller's `{user_handle}` so delivery can authorize per-job subscriptions.
     * Throws on invalid, expired, or already-consumed tickets. The stored
     * handle is populated by `wsTicketRouter` from `req.user.profile.handle`
     * (the router runs after full auth middleware, so the identity is trusted).
     *
     * @param {string} ticket
     * @returns {{ user_handle: string }}
     */
    function verifyTicket(ticket) {
        if (typeof ticket !== 'string' || !ticket) {
            throw new Error('missing ticket');
        }
        const entry = tickets.get(ticket);
        if (!entry) {
            throw new Error('invalid ticket');
        }
        tickets.delete(ticket);
        if (now() - entry.createdAt > ttlMs) {
            throw new Error('expired ticket');
        }
        return { user_handle: entry.userHandle };
    }

    setInterval(() => {
        const currentTime = now();
        for (const [t, entry] of tickets) {
            if (currentTime - entry.createdAt > ttlMs) tickets.delete(t);
        }
    }, cleanupIntervalMs).unref();

    /**
     * Express router exposing `POST /api/ws-ticket`. Mount AFTER basicAuth +
     * cookieSession + setUserData + requireLogin + CSRF so that only fully
     * authenticated callers can mint a ticket.
     */
    const router = express.Router();

    router.post('/', (req, res) => {
        const userHandle = req?.user?.profile?.handle || '';
        const ticket = mintTicket(userHandle);
        res.json({ ticket });
    });

    return {
        wsTicketRouter: router,
        verifyWsTicket: verifyTicket,
    };
}

const defaultWsTickets = createWsTicketRouter();

export const wsTicketRouter = defaultWsTickets.wsTicketRouter;
export const verifyWsTicket = defaultWsTickets.verifyWsTicket;
