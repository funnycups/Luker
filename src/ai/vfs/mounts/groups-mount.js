import { deleteGroupAtomic } from '../../../chats/service.js';
import {
    createGroup,
    deleteGroup,
    editGroup,
    getGroup,
    listGroups,
} from '../../../groups/service.js';
import { pinTrashEntry } from '../../../trash/service.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    parseJsonWrite,
    recordVfsMutation,
    stripJsonSuffix,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

export async function readGroupMetadataSnapshot(owner, groupId) {
    const group = await getGroup(owner, groupId);
    if (!group) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(group) };
}

export async function writeGroupMetadataDirect(ctx, groupId, nextGroup, {
    vfsPath = `/groups/by-id/${groupId}.json`,
    allowCreate = false,
    skipLedger = false,
    skipGate = false,
} = {}) {
    if (!isPlainObject(nextGroup)) {
        throw vfsError('EINVAL', `Group metadata must be a JSON object: ${vfsPath}`);
    }
    const beforeSnapshot = await readGroupMetadataSnapshot(ctx.owner, groupId);
    if (!beforeSnapshot.existed && !allowCreate) {
        throw vfsError('ENOENT', `Group not found: ${groupId}`);
    }

    const normalized = beforeSnapshot.existed
        ? { ...cloneJson(nextGroup), id: groupId }
        : {
            name: 'New Group',
            members: [],
            allow_self_responses: false,
            activation_strategy: 0,
            generation_mode: 0,
            disabled_members: [],
            chat_id: groupId,
            chats: [groupId],
            auto_mode_delay: 5,
            generation_mode_join_prefix: '',
            generation_mode_join_suffix: '',
            ...cloneJson(nextGroup),
            id: groupId,
        };

    await withVfsPersistentWrite(ctx.owner, async () => {
        await editGroup(ctx.owner, normalized, { syncGate: false });
    }, { skipGate });

    const afterSnapshot = await readGroupMetadataSnapshot(ctx.owner, groupId);
    await recordVfsMutation(ctx, {
        resourceId: `group:${encodeResourceSeg(groupId)}`,
        path: vfsPath,
        label: `Group ${normalized.name || groupId}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'group', target: groupId, action: beforeSnapshot.existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function createNewGroupDirect(ctx, nextGroup, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextGroup)) {
        throw vfsError('EINVAL', 'Group metadata must be a JSON object: /groups/by-id/new.json');
    }
    let created;
    await withVfsPersistentWrite(ctx.owner, async () => {
        created = await createGroup(ctx.owner, cloneJson(nextGroup), { syncGate: false });
    }, { skipGate });

    const groupId = String(created.id);
    const vfsPath = `/groups/by-id/${groupId}.json`;
    const afterSnapshot = await readGroupMetadataSnapshot(ctx.owner, groupId);
    await recordVfsMutation(ctx, {
        resourceId: `group:${encodeResourceSeg(groupId)}`,
        path: vfsPath,
        label: `Group ${created.name || groupId}`,
        kind: 'json',
        beforeSnapshot: { existed: false, kind: 'json', value: null },
        afterSnapshot,
        event: { domain: 'group', target: groupId, action: 'create' },
        skipLedger,
    });
    return { canonicalPath: vfsPath, id: groupId };
}

export async function deleteGroupTrashBacked(ctx, groupId) {
    const beforeSnapshot = await readGroupMetadataSnapshot(ctx.owner, groupId);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Group not found: /groups/by-id/${groupId}.json`);
    }
    await ctx.beforeSettingsWrite?.();
    let result;
    await withVfsPersistentWrite(ctx.owner, async () => {
        result = await deleteGroupAtomic(ctx.owner, {
            groupId,
            undoable: true,
            syncGate: false,
        });
    });

    const tokenId = result?.undoToken || null;
    const settingsChanged = Array.isArray(result?.settingsDelta?.operations) && result.settingsDelta.operations.length > 0;
    if (tokenId && ctx.turnLedger && ctx.turnId) {
        await pinTrashEntry(ctx.owner, tokenId);
        await recordVfsMutation(ctx, {
            resourceId: `trash_delete:${encodeResourceSeg(tokenId)}`,
            path: `/groups/by-id/${groupId}.json`,
            label: `Delete Group ${beforeSnapshot.value?.name || groupId}`,
            kind: 'json',
            beforeSnapshot: {
                existed: true,
                kind: 'json',
                value: { tokenId, kind: 'group', groupId },
            },
            afterSnapshot: { existed: false, kind: 'json', value: null },
            event: {
                domain: 'group',
                target: groupId,
                action: 'delete',
                ...(settingsChanged ? { settingsChanged: true } : {}),
            },
        });
    } else if (typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'group',
            target: groupId,
            action: 'delete',
            ...(settingsChanged ? { settingsChanged: true } : {}),
        });
    }
    return result;
}

export async function deleteGroupDirectRaw(ctx, groupId, { skipLedger = false, skipGate = false } = {}) {
    const beforeSnapshot = await readGroupMetadataSnapshot(ctx.owner, groupId);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Group not found: /groups/by-id/${groupId}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deleteGroup(ctx.owner, groupId, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `group:${encodeResourceSeg(groupId)}`,
        path: `/groups/by-id/${groupId}.json`,
        label: `Group ${beforeSnapshot.value?.name || groupId}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'group', target: groupId, action: 'delete' },
        skipLedger,
    });
}

async function listGroupsCached(ctx) {
    return cachedVfsRead(ctx, 'groups:list', () => listGroups(ctx.owner));
}

async function buildGroupsCatalog(ctx) {
    const groups = await listGroupsCached(ctx);
    return groups.map((g) => ({
        id: String(g?.id || ''),
        name: String(g?.name || ''),
        members: Array.isArray(g?.members) ? g.members : [],
        chat_id: g?.chat_id ?? null,
        chats: Array.isArray(g?.chats) ? g.chats : [],
        fav: Boolean(g?.fav),
    }));
}

export function createGroupsMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1 && segs[0] === 'catalog.json') {
                const catalog = await buildGroupsCatalog(ctx);
                return makeFileStat(Buffer.byteLength(formatJson(catalog), 'utf8'), undefined, 0o444);
            }
            if (segs[0] === 'by-id') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2) {
                    const id = stripJsonSuffix(segs[1]);
                    if (!id) throw vfsError('ENOENT', `Not found: /groups/${segs.join('/')}`);
                    const snap = await cachedVfsRead(ctx, `groups:doc:${id}`, () => readGroupMetadataSnapshot(ctx.owner, id));
                    if (!snap.existed) throw vfsError('ENOENT', `Group not found: /groups/${segs.join('/')}`);
                    return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
                }
            }
            throw vfsError('ENOENT', `Not found: /groups/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                return [
                    makeDirent('catalog.json', 'file'),
                    makeDirent('by-id', 'directory'),
                ];
            }
            if (segs.length === 1 && segs[0] === 'by-id') {
                const groups = await listGroupsCached(ctx);
                return groups
                    .map(g => String(g?.id || '').trim())
                    .filter(Boolean)
                    .sort((a, b) => a.localeCompare(b))
                    .map(id => makeDirent(`${id}.json`, 'file'));
            }
            throw vfsError('ENOTDIR', `Not a directory: /groups/${segs.join('/')}`);
        },

        async readFile(segs) {
            const fullPath = `/groups/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'catalog.json') {
                return formatJson(await buildGroupsCatalog(ctx));
            }
            if (segs.length === 2 && segs[0] === 'by-id') {
                const id = stripJsonSuffix(segs[1]);
                if (!id) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const snap = await cachedVfsRead(ctx, `groups:doc:${id}`, () => readGroupMetadataSnapshot(ctx.owner, id));
                if (!snap.existed) throw vfsError('ENOENT', `Group not found: ${fullPath}`);
                return formatJson(snap.value);
            }
            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/groups/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'catalog.json') {
                throw vfsError('EROFS', `Read-only group catalog: ${fullPath}`);
            }
            if (segs.length === 2 && segs[0] === 'by-id') {
                const stem = stripJsonSuffix(segs[1]);
                if (!stem) throw vfsError('EINVAL', `Group filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                if (stem === 'new') {
                    return await createNewGroupDirect(ctx, parsed);
                }
                await writeGroupMetadataDirect(ctx, stem, parsed, {
                    vfsPath: fullPath,
                    allowCreate: true,
                });
                return;
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/groups/${segs.join('/')}`;
            if (segs.length === 2 && segs[0] === 'by-id' && stripJsonSuffix(segs[1])) {
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs, options = {}) {
            const fullPath = `/groups/${segs.join('/')}`;
            if (segs.length === 2 && segs[0] === 'by-id') {
                const id = stripJsonSuffix(segs[1]);
                if (!id) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                try {
                    await deleteGroupTrashBacked(ctx, id);
                } catch (err) {
                    if (options.force && err?.code === 'ENOENT') return;
                    throw err;
                }
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },
    };
}
