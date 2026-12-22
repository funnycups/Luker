import path from 'node:path';
import fs from 'node:fs';
import { getIpAddress } from '../express-common.js';
import { color, getConfigValue } from '../util.js';

const enableAccessLog = getConfigValue('logging.enableAccessLog', true, 'boolean');

// downstream-limit(hardware): bounds in-memory known-IP deduplication set against IPv6 rotation DoS
const MAX_KNOWN_IPS = 4096;
const knownIPs = new Set();

function sanitizeUserAgentForLog(raw) {
    return String(raw ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}

export const getAccessLogPath = () => path.join(globalThis.DATA_ROOT, 'access.log');

export function migrateAccessLog() {
    try {
        if (!fs.existsSync('access.log')) {
            return;
        }
        const logPath = getAccessLogPath();
        if (fs.existsSync(logPath)) {
            return;
        }
        fs.renameSync('access.log', logPath);
        console.log(color.yellow('Migrated access.log to new location:'), logPath);
    } catch (e) {
        console.error('Failed to migrate access log:', e);
        console.info('Please move access.log to the data directory manually.');
    }
}

/**
 * Creates middleware for logging access and new connections
 * @returns {import('express').RequestHandler}
 */
export default function accessLoggerMiddleware() {
    return function (req, res, next) {
        const clientIp = getIpAddress(req, true);
        const userAgent = sanitizeUserAgentForLog(req.headers['user-agent']);

        if (!knownIPs.has(clientIp)) {
            if (knownIPs.size >= MAX_KNOWN_IPS) {
                const oldest = knownIPs.values().next().value;
                knownIPs.delete(oldest);
            }
            // Log new connection
            knownIPs.add(clientIp);

            // Write to access log if enabled
            if (enableAccessLog) {
                console.info(color.yellow(`New connection from ${clientIp}; User Agent: ${userAgent}\n`));
                const logPath = getAccessLogPath();
                const timestamp = new Date().toISOString();
                const log = `${timestamp} ${clientIp} ${userAgent}\n`;

                fs.appendFile(logPath, log, (err) => {
                    if (err) {
                        console.error('Failed to write access log:', err);
                    }
                });
            }
        }

        next();
    };
}
