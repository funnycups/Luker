import { promises as fsPromises } from 'node:fs';

import writeFileAtomic from 'write-file-atomic';
import yaml from 'yaml';

import { validateConfigSafety } from '../../../config-safety.js';
import { withConfigWriteLock } from '../../../config-write-queue.js';
import { assertWritable } from '../../../storage/read-only-mode.js';
import { getConfigFilePath, getConfigValue, reloadConfigCache } from '../../../util.js';
import {
    makeDirStat,
    makeDirent,
    makeFileStat,
    recordVfsMutation,
    toUtf8String,
    vfsError,
} from '../path-utils.js';

/**
 * Checks whether the current VFS owner holds single-user or administrator
 * privileges for server-level diagnostics and runtime configuration.
 *
 * @param {object} ctx
 * @returns {boolean}
 */
export function canAccessAdminRuntime(ctx) {
    const multiUserEnabled = ctx?.enableUserAccounts !== undefined
        ? Boolean(ctx.enableUserAccounts)
        : Boolean(getConfigValue('enableUserAccounts', false, 'boolean'));
    return !multiUserEnabled || Boolean(ctx?.owner?.isAdmin);
}

export function assertAdminRuntimeAccess(ctx, targetLabel = 'Admin runtime resource') {
    if (!canAccessAdminRuntime(ctx)) {
        throw vfsError('EACCES', `${targetLabel} requires administrator privileges when user accounts are enabled`);
    }
}

function resolveConfigPath(ctx) {
    const configured = typeof ctx?.configPath === 'string' && ctx.configPath.trim()
        ? ctx.configPath.trim()
        : getConfigFilePath();
    if (!configured) {
        throw vfsError('ENOENT', 'Server config.yaml path is not initialized');
    }
    return configured;
}

export async function readAdminConfigSnapshot(ctx) {
    assertAdminRuntimeAccess(ctx, '/admin/config.yaml');
    const configPath = resolveConfigPath(ctx);
    try {
        const text = await fsPromises.readFile(configPath, 'utf8');
        return { existed: true, kind: 'text', value: text };
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { existed: false, kind: 'text', value: null };
        }
        throw err;
    }
}

export async function writeAdminConfigDirect(ctx, rawContent, { skipLedger = false } = {}) {
    assertAdminRuntimeAccess(ctx, '/admin/config.yaml');
    assertWritable();
    const text = toUtf8String(rawContent);
    if (!text.trim()) {
        throw vfsError('EINVAL', 'config.yaml content must not be empty');
    }

    let parsed;
    try {
        parsed = yaml.parse(text);
    } catch (err) {
        throw vfsError('EINVAL', `Invalid YAML in /admin/config.yaml: ${err?.message || err}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw vfsError('EINVAL', '/admin/config.yaml root must be a YAML mapping');
    }

    const { codes, errors } = validateConfigSafety(parsed);
    if (codes.length > 0) {
        throw vfsError('EINVAL', errors.join(' '));
    }

    const configPath = resolveConfigPath(ctx);
    let beforeSnapshot;
    let afterSnapshot;

    await withConfigWriteLock(async () => {
        beforeSnapshot = await readAdminConfigSnapshot(ctx);
        await writeFileAtomic(configPath, text, { encoding: 'utf8' });
        if (!ctx?.configPath) {
            reloadConfigCache();
        }
        afterSnapshot = { existed: true, kind: 'text', value: text };
    });

    await recordVfsMutation(ctx, {
        resourceId: 'admin:config_yaml',
        path: '/admin/config.yaml',
        label: 'Server Config (config.yaml)',
        kind: 'text',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'admin_config',
            target: 'config.yaml',
            action: 'write',
        },
        skipLedger,
    });
}

export function createAdminMount(ctx) {
    return {
        async lstat(segs) {
            assertAdminRuntimeAccess(ctx, `/admin/${segs.join('/')}`);
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1 && segs[0] === 'config.yaml') {
                const configPath = resolveConfigPath(ctx);
                let st;
                try {
                    st = await fsPromises.stat(configPath);
                } catch (err) {
                    if (err?.code === 'ENOENT') {
                        throw vfsError('ENOENT', 'Server config.yaml not found');
                    }
                    throw err;
                }
                return makeFileStat(st.size, st.mtime);
            }
            throw vfsError('ENOENT', `Not found: /admin/${segs.join('/')}`);
        },

        async readdir(segs) {
            assertAdminRuntimeAccess(ctx, `/admin/${segs.join('/')}`);
            if (segs.length === 0) {
                const configPath = resolveConfigPath(ctx);
                try {
                    await fsPromises.stat(configPath);
                    return [makeDirent('config.yaml', 'file')];
                } catch (err) {
                    if (err?.code === 'ENOENT') return [];
                    throw err;
                }
            }
            throw vfsError('ENOTDIR', `Not a directory: /admin/${segs.join('/')}`);
        },

        async readFile(segs) {
            assertAdminRuntimeAccess(ctx, `/admin/${segs.join('/')}`);
            if (segs.length === 1 && segs[0] === 'config.yaml') {
                const snap = await readAdminConfigSnapshot(ctx);
                if (!snap.existed) throw vfsError('ENOENT', 'Server config.yaml not found');
                return snap.value;
            }
            throw vfsError('ENOENT', `File not found: /admin/${segs.join('/')}`);
        },

        async writeFile(segs, content) {
            assertAdminRuntimeAccess(ctx, `/admin/${segs.join('/')}`);
            if (segs.length === 1 && segs[0] === 'config.yaml') {
                await writeAdminConfigDirect(ctx, content);
                return;
            }
            throw vfsError('EROFS', `Cannot write to /admin/${segs.join('/')}`);
        },

        async rm(segs) {
            assertAdminRuntimeAccess(ctx, `/admin/${segs.join('/')}`);
            throw vfsError('EROFS', `Cannot remove /admin/${segs.join('/')}`);
        },
    };
}
