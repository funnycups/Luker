import ipaddr from 'ipaddr.js';
import { LAN_MIGRATION_PATH_PREFIX } from '../lan-migration.js';
import {
    PAIR_CODE_HEADER,
    PAIR_SHORT_TOKEN_HEADER,
    PEER_SECRET_HEADER,
} from '../sync/session.js';

const PROXY_FORWARDING_HEADERS = new Set([
    'x-forwarded-for',
    'x-real-ip',
    'cf-connecting-ip',
    'forwarded',
]);

const SYNC_HEALTH_PATH_PATTERN = /^\/api\/sync\/v1\/health\/?$/i;
const SYNC_OFFER_PATH_PATTERN = /^\/api\/sync\/v1\/session\/offer\/?$/i;
const SYNC_SESSION_GET_PATH_PATTERN = /^\/api\/sync\/v1\/session\/(?:manifest\/?|object\/[a-f0-9]{40})$/i;
const SYNC_SESSION_POST_PATH_PATTERN = /^\/api\/sync\/v1\/session\/(?:object|ref|notify|close)\/?$/i;
const BEARER_TOKEN_PATTERN = /^Bearer\s+[a-f0-9]{64}$/i;
const LAN_MIGRATION_TRANSFER_PATH_PATTERN = new RegExp(
    `^${LAN_MIGRATION_PATH_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-f0-9]{64}$`,
    'i',
);

const OFFER_CREDENTIAL_HEADERS = new Set([
    PAIR_CODE_HEADER.toLowerCase(),
    PAIR_SHORT_TOKEN_HEADER.toLowerCase(),
    PEER_SECRET_HEADER.toLowerCase(),
]);

function hasProxyForwardingHeader(headers) {
    for (const [key, value] of Object.entries(headers)) {
        if (value !== undefined && PROXY_FORWARDING_HEADERS.has(key.toLowerCase())) {
            return true;
        }
    }
    return false;
}

function getNormalizedHeader(headers, targetName) {
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === targetName) {
            return typeof value === 'string' ? value : '';
        }
    }
    return '';
}

function hasOfferCredentialHeader(headers) {
    for (const [key, value] of Object.entries(headers)) {
        if (OFFER_CREDENTIAL_HEADERS.has(key.toLowerCase()) && typeof value === 'string' && value.trim().length > 0) {
            return true;
        }
    }
    return false;
}

function isAllowedDirectSocketIp(rawAddress) {
    if (typeof rawAddress !== 'string') {
        return false;
    }
    const cleaned = rawAddress.trim().replace(/^::ffff:/i, '');
    if (!cleaned) {
        return false;
    }
    try {
        let parsed = ipaddr.parse(cleaned);
        if (parsed.kind() === 'ipv6' && parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
            parsed = parsed.toIPv4Address();
        }
        if (parsed.kind() === 'ipv4') {
            return ['private', 'carrierGradeNat', 'loopback', 'linkLocal'].includes(parsed.range());
        }
        return ['loopback', 'uniqueLocal', 'linkLocal'].includes(parsed.range());
    } catch {
        return false;
    }
}

/**
 * Returns `true` only for direct (non-proxied) private-LAN, overlay, loopback,
 * or link-local socket connections targeting authenticated LAN-sync protocol routes.
 *
 * @param {import('express').Request | { method?: string, path?: string, originalUrl?: string, headers?: Record<string, unknown>, socket?: { remoteAddress?: string } }} req
 * @returns {boolean} True when IP whitelist and host whitelist may be bypassed
 */
export function isPrivateLanSyncProtocolRequest(req) {
    const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
    if (hasProxyForwardingHeader(headers)) {
        return false;
    }

    if (!isAllowedDirectSocketIp(req?.socket?.remoteAddress)) {
        return false;
    }

    const rawPath = typeof req?.path === 'string'
        ? req.path
        : String(req?.originalUrl || '').split('?')[0];
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(rawPath);
    } catch {
        return false;
    }
    if (/(?:^|\/)\.\.(?:\/|$)/.test(decodedPath) || decodedPath.includes('\\') || decodedPath.includes('\0')) {
        return false;
    }

    const method = String(req?.method || '').toUpperCase();
    if (method === 'GET' && SYNC_HEALTH_PATH_PATTERN.test(decodedPath)) {
        return true;
    }
    if (
        method === 'GET'
        && LAN_MIGRATION_TRANSFER_PATH_PATTERN.test(rawPath)
        && LAN_MIGRATION_TRANSFER_PATH_PATTERN.test(decodedPath)
    ) {
        return true;
    }
    if (method === 'POST' && SYNC_OFFER_PATH_PATTERN.test(decodedPath)) {
        return hasOfferCredentialHeader(headers);
    }
    if (
        (method === 'GET' && SYNC_SESSION_GET_PATH_PATTERN.test(decodedPath))
        || (method === 'POST' && SYNC_SESSION_POST_PATH_PATTERN.test(decodedPath))
    ) {
        return BEARER_TOKEN_PATTERN.test(getNormalizedHeader(headers, 'authorization').trim());
    }
    return false;
}
