import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { getCharacterMetadataIndex } from './characters/cache.js';
import { ConflictError, InvalidArgumentError } from './storage/errors.js';
import { getAuxiliaryWorldReferences, resolveWorldIdentityKey } from './storage/world-reference-coordination.js';

export function validateBindingPrecondition(condition) {
    if (condition === undefined) return undefined;
    if (!condition || typeof condition.characterVersion !== 'string' || !condition.characterVersion
        || !condition.world || typeof condition.world.name !== 'string' || !condition.world.name.trim()
        || typeof condition.world.version !== 'string' || !condition.world.version) {
        throw new InvalidArgumentError('ifMatch requires characterVersion and world.name/world.version from the original writes');
    }
    return { characterVersion: condition.characterVersion, world: { name: condition.world.name.trim(), version: condition.world.version } };
}

/** Inspect persisted character references inside the coordinated commit scope. */
export async function assertWorldNotBound(charactersDirectory, worldName, exceptAvatar, settings, resolveName, { excludeAvatars, owner } = {}) {
    const targetIdentity = await resolveWorldIdentityKey(resolveName, worldName);
    if (targetIdentity === null) return;
    for (const reference of getAuxiliaryWorldReferences(settings)) {
        if (await resolveWorldIdentityKey(resolveName, reference) === targetIdentity) {
            throw new ConflictError('world_in_use', { name: worldName, reference: 'auxiliary' });
        }
    }

    const excludedNames = new Set();
    if (typeof exceptAvatar === 'string' && exceptAvatar.length > 0) {
        excludedNames.add(exceptAvatar);
    }
    if (excludeAvatars && typeof excludeAvatars !== 'string' && typeof excludeAvatars[Symbol.iterator] === 'function') {
        for (const avatar of excludeAvatars) {
            if (typeof avatar === 'string' && avatar.length > 0) {
                excludedNames.add(avatar);
            }
        }
    }

    const hasDir = typeof charactersDirectory === 'string' && charactersDirectory.length > 0;
    const ownerDir = owner?.directories?.characters;
    const charsDir = hasDir ? charactersDirectory : ownerDir;
    const target = hasDir
        ? (typeof ownerDir === 'string' && ownerDir.length > 0 && path.resolve(ownerDir) === path.resolve(charactersDirectory)
            ? owner
            : charactersDirectory)
        : owner;

    const index = await getCharacterMetadataIndex(target);

    const excludedIdentities = new Set();
    if (excludedNames.size > 0 && typeof charsDir === 'string' && charsDir.length > 0) {
        await Promise.all([...excludedNames].map(async (avatar) => {
            try {
                const stat = await fsPromises.lstat(path.join(charsDir, avatar), { bigint: true });
                excludedIdentities.add(`${stat.dev}:${stat.ino}`);
            } catch (error) {
                if (error?.code !== 'ENOENT') throw error;
            }
        }));
    }

    const isExcludedByInode = async (avatar) => {
        if (excludedIdentities.size === 0) return false;
        try {
            const entryStat = await fsPromises.lstat(path.join(charsDir, avatar), { bigint: true });
            return excludedIdentities.has(`${entryStat.dev}:${entryStat.ino}`);
        } catch (error) {
            if (error?.code === 'ENOENT') return true;
            throw error;
        }
    };

    for (const [avatar, entry] of index) {
        if (excludedNames.has(avatar)) continue;
        if (entry.notCharacterCard) continue;
        if (entry.error) {
            if (await isExcludedByInode(avatar)) continue;
            throw new Error(`Cannot inspect world book binding in character '${avatar}': ${entry.error.message}`, { cause: entry.error });
        }
        if (entry.boundWorld && await resolveWorldIdentityKey(resolveName, entry.boundWorld) === targetIdentity) {
            if (await isExcludedByInode(avatar)) continue;
            throw new ConflictError('world_in_use', { name: worldName, avatar });
        }
        if (Array.isArray(entry.dedicatedPersonaLorebooks)) {
            for (const personaLorebook of entry.dedicatedPersonaLorebooks) {
                if (personaLorebook && await resolveWorldIdentityKey(resolveName, personaLorebook) === targetIdentity) {
                    if (await isExcludedByInode(avatar)) break;
                    throw new ConflictError('world_in_use', { name: worldName, avatar });
                }
            }
        }
    }
}
