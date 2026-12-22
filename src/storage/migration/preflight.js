// Pre-flight check for migrations into MySQL or Postgres: scan every per-user
// name we'd write through a Repo and abort if any exceeds the VARCHAR(128) PK
// limit. MySQL would either truncate or raise ER_DATA_TOO_LONG mid-copy and
// leave the destination half-populated; this check catches the conflict before
// any destination writes happen.
//
// FS and SQLite have no name-length limit, so this is a no-op for them.

import { PRESET_FOLDER_BY_API_ID } from '../repositories/preset-repo.js';

// downstream-limit(storage): MySQL and Postgres schema primary-key VARCHAR(128) columns
const VARCHAR_LIMIT_BYTES = 128;

function bytesOver(name) {
    return Buffer.byteLength(String(name ?? ''), 'utf8');
}

/**
 * @param {object} ctx
 * @param {string} ctx.dstMode  'mysql' | 'postgres' | 'fs' | 'sqlite'
 * @param {object} ctx.sourceRepos  Repos { chat, preset, worldInfo, namedDoc, group }
 * @param {string[]} ctx.handles  User handles to scan
 * @param {string[]} [ctx.namedDocBuckets]  defaults to ['themes', 'movingUI', 'quickReplies', 'globalStates']
 * @param {string[]} [ctx.presetApiIds]  defaults to the keys of PRESET_FOLDER_BY_API_ID
 * @returns {Promise<{ok: true} | {ok: false, offenders: Array<{handle: string, bucket: string, name: string, bytes: number}>}>}
 */
export async function preflightNameLengths(ctx) {
    const { dstMode, sourceRepos, handles } = ctx;
    if (dstMode !== 'mysql' && dstMode !== 'postgres') return { ok: true };

    const namedDocBuckets = ctx.namedDocBuckets ?? ['themes', 'movingUI', 'quickReplies', 'globalStates'];
    const presetApiIds = ctx.presetApiIds ?? Object.keys(PRESET_FOLDER_BY_API_ID);

    const offenders = [];
    const seenOffenderKeys = new Set();
    const record = (handle, bucket, name) => {
        const b = bytesOver(name);
        if (b > VARCHAR_LIMIT_BYTES) {
            const dedupKey = `${handle}\0${bucket}\0${name}`;
            if (!seenOffenderKeys.has(dedupKey)) {
                seenOffenderKeys.add(dedupKey);
                offenders.push({ handle, bucket, name, bytes: b });
            }
        }
    };

    for (const handle of handles) {
        record(handle, 'handle', handle);

        // World
        for (const name of await sourceRepos.worldInfo.listNames(handle)) {
            record(handle, 'world', name);
        }

        // Named-doc buckets
        for (const bucket of namedDocBuckets) {
            const entries = await sourceRepos.namedDoc.list(handle, bucket);
            for (const e of entries) {
                const n = e?.key?.name;
                if (n) record(handle, `named-doc/${bucket}`, n);
            }
        }

        // Group ids
        const groups = await sourceRepos.group.list(handle);
        for (const e of groups) {
            const id = e?.key?.id;
            if (id) record(handle, 'group', id);
        }

        // Presets and preset_states — dedup by physical folder key when possible.
        const seenFolders = new Set();
        const seenStateFolders = new Set();
        for (const apiId of presetApiIds) {
            const entries = await sourceRepos.preset.list(handle, apiId);
            for (const e of entries) {
                const n = e?.key?.name;
                if (n && !seenFolders.has(`${apiId}\0${n}`)) {
                    seenFolders.add(`${apiId}\0${n}`);
                    record(handle, `preset/${apiId}`, n);
                }
            }
            if (typeof sourceRepos.preset.listStateRecords === 'function') {
                const folderKey = PRESET_FOLDER_BY_API_ID[apiId] ?? apiId;
                if (!seenStateFolders.has(folderKey)) {
                    seenStateFolders.add(folderKey);
                    const stateRecords = await sourceRepos.preset.listStateRecords(handle, apiId);
                    for (const sr of stateRecords) {
                        if (sr?.name) record(handle, 'preset_state/name', sr.name);
                        if (sr?.namespace) record(handle, 'preset_state/namespace', sr.namespace);
                    }
                }
            }
        }

        // Chats & chat_states — name, charDir, groupId, and namespace all land in VARCHAR(128) columns.
        const chats = await sourceRepos.chat.listAll(handle);
        for (const e of chats) {
            const k = e?.key;
            if (!k?.name) continue;
            if (k.isGroup) {
                const gid = k.groupId || k.name;
                record(handle, 'chat/group', gid);
                if (k.name !== gid) {
                    record(handle, 'chat/name', k.name);
                }
                if (k.charDir) record(handle, 'chat/charDir', k.charDir);
                if (typeof sourceRepos.chat.listStateNamespaces === 'function') {
                    const namespaces = await sourceRepos.chat.listStateNamespaces(handle, k.charDir ?? '', k.name, { isGroup: true, groupId: gid });
                    for (const ns of namespaces) {
                        record(handle, 'chat_state/namespace', ns);
                    }
                }
            } else {
                record(handle, 'chat/name', k.name);
                if (k.charDir) record(handle, 'chat/charDir', k.charDir);
                if (typeof sourceRepos.chat.listStateNamespaces === 'function') {
                    const namespaces = await sourceRepos.chat.listStateNamespaces(handle, k.charDir, k.name, { isGroup: false });
                    for (const ns of namespaces) {
                        record(handle, 'chat_state/namespace', ns);
                    }
                }
            }
        }
    }

    if (offenders.length === 0) return { ok: true };
    return { ok: false, offenders };
}

export function formatPreflightOffenders(offenders) {
    const lines = [
        `Aborting: ${offenders.length} name(s) exceed the ${VARCHAR_LIMIT_BYTES}-byte VARCHAR PK limit for MySQL/Postgres.`,
        'Rename these entries via the live app before migrating, then re-run:',
        '',
    ];
    for (const o of offenders) {
        lines.push(`  [${o.handle}] ${o.bucket}: ${JSON.stringify(o.name)} (${o.bytes} bytes)`);
    }
    return lines.join('\n');
}
