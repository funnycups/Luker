import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from './json-utils.js';
import { resolveWorldIdentityKey } from './world-reference-coordination.js';

/**
 * Collects present world settings containers (`world_info_settings.world_info` and legacy `world_info`).
 * @param {Record<string, any>} liveSettings
 * @returns {Array<{ basePath: string, container: Record<string, any> }>}
 */
export function getWorldSettingsContainers(liveSettings) {
    const containers = [];
    if (isPlainRecord(liveSettings?.world_info_settings?.world_info)) {
        containers.push({
            basePath: '/world_info_settings/world_info',
            container: liveSettings.world_info_settings.world_info,
        });
    }
    if (isPlainRecord(liveSettings?.world_info)) {
        containers.push({
            basePath: '/world_info',
            container: liveSettings.world_info,
        });
    }
    return containers;
}

/**
 * Normalizes an iterable of world names into a trimmed non-empty string Set.
 * @param {Iterable<string> | null | undefined} worldNames
 * @returns {Set<string>}
 */
function normalizeWorldNameSet(worldNames) {
    const result = new Set();
    if (!worldNames || typeof worldNames[Symbol.iterator] !== 'function') {
        return result;
    }
    for (const raw of worldNames) {
        if (typeof raw !== 'string') {
            continue;
        }
        const trimmed = raw.trim();
        if (trimmed) {
            result.add(trimmed);
        }
    }
    return result;
}

/**
 * Builds RFC 6902 cleanup patches, exact reversible RFC 6902 rollback patches,
 * and a list of cleared reference descriptors for matching world names across
 * `world_info_settings.world_info`, `world_info`, `power_user.persona_description_lorebook`,
 * and `power_user.persona_descriptions.*.lorebook`.
 *
 * @param {Record<string, any> | null | undefined} settings
 * @param {Iterable<string>} worldNames
 * @returns {{
 *   patchOps: Array<{ op: 'add' | 'replace' | 'remove', path: string, value?: any }>,
 *   rollbackOps: Array<{ op: 'add' | 'replace' | 'remove', path: string, value?: any }>,
 *   cleared: Array<{ path: string, value: any }>,
 * }}
 */
export function collectWorldSettingsCleanupPlan(settings, worldNames) {
    const targetNames = normalizeWorldNameSet(worldNames);
    if (!isPlainRecord(settings) || targetNames.size === 0) {
        return { patchOps: [], rollbackOps: [], cleared: [] };
    }

    const patchOps = [];
    const rollbackOps = [];
    const cleared = [];

    const matchesTarget = (candidate) => typeof candidate === 'string' && targetNames.has(candidate.trim());

    for (const { basePath, container } of getWorldSettingsContainers(settings)) {
        if (Array.isArray(container.charLore)) {
            const forwardOps = [];
            const inverseOps = [];
            for (let idx = 0; idx < container.charLore.length; idx++) {
                const entry = container.charLore[idx];
                if (!isPlainRecord(entry) || !Array.isArray(entry.extraBooks)) {
                    continue;
                }
                const kept = [];
                const removed = [];
                for (const book of entry.extraBooks) {
                    if (matchesTarget(book)) {
                        removed.push(book);
                    } else {
                        kept.push(book);
                    }
                }
                if (removed.length === 0) {
                    continue;
                }
                if (kept.length === 0) {
                    const pointer = `${basePath}/charLore/${idx}`;
                    forwardOps.push({ op: 'remove', path: pointer });
                    inverseOps.push({ op: 'add', path: pointer, value: cloneJsonRecord(entry) });
                } else {
                    const pointer = `${basePath}/charLore/${idx}/extraBooks`;
                    forwardOps.push({ op: 'replace', path: pointer, value: cloneJsonRecord(kept) });
                    inverseOps.push({ op: 'replace', path: pointer, value: cloneJsonRecord(entry.extraBooks) });
                }
                for (const book of removed) {
                    cleared.push({ path: `${basePath}/charLore/${idx}/extraBooks`, value: book });
                }
            }
            for (let i = forwardOps.length - 1; i >= 0; i--) {
                patchOps.push(forwardOps[i]);
            }
            rollbackOps.push(...inverseOps);
        }

        for (const arrayField of ['globalSelect', 'pinnedWorlds']) {
            const list = container[arrayField];
            if (!Array.isArray(list)) {
                continue;
            }
            const forwardOps = [];
            const inverseOps = [];
            for (let idx = 0; idx < list.length; idx++) {
                if (!matchesTarget(list[idx])) {
                    continue;
                }
                const pointer = `${basePath}/${arrayField}/${idx}`;
                forwardOps.push({ op: 'remove', path: pointer });
                inverseOps.push({ op: 'add', path: pointer, value: cloneJsonRecord(list[idx]) });
                cleared.push({ path: pointer, value: list[idx] });
            }
            for (let i = forwardOps.length - 1; i >= 0; i--) {
                patchOps.push(forwardOps[i]);
            }
            rollbackOps.push(...inverseOps);
        }
    }

    if (isPlainRecord(settings.power_user)) {
        const globalPersonaLore = settings.power_user.persona_description_lorebook;
        if (matchesTarget(globalPersonaLore)) {
            const pointer = '/power_user/persona_description_lorebook';
            patchOps.push({ op: 'replace', path: pointer, value: '' });
            rollbackOps.push({ op: 'replace', path: pointer, value: globalPersonaLore });
            cleared.push({ path: pointer, value: globalPersonaLore });
        }

        const personaDescriptions = settings.power_user.persona_descriptions;
        if (isPlainRecord(personaDescriptions)) {
            for (const [personaKey, descriptor] of Object.entries(personaDescriptions)) {
                if (isPlainRecord(descriptor) && matchesTarget(descriptor.lorebook)) {
                    const pointer = `/power_user/persona_descriptions/${encodeJsonPointerSegment(personaKey)}/lorebook`;
                    patchOps.push({ op: 'replace', path: pointer, value: '' });
                    rollbackOps.push({ op: 'replace', path: pointer, value: descriptor.lorebook });
                    cleared.push({ path: pointer, value: descriptor.lorebook });
                }
            }
        }
    }

    return { patchOps, rollbackOps, cleared };
}

/**
 * Async identity-aware cleanup planner that returns RFC 6902 patch operations
 * alongside semantic trash rollback rules (`array_item` / `conditional_scalar`)
 * for merge-safe undo across concurrent edits.
 *
 * @param {object} params
 * @param {Record<string, any> | null | undefined} params.liveSettings
 * @param {string | number | null} [params.deletedWorldIdentityKey]
 * @param {Set<string | number> | null} [params.deletedWorldIdentityKeys]
 * @param {Set<string> | null} [params.deletedCharIdentifierSet]
 * @param {(name: string) => Promise<string | null>} params.resolveName
 * @returns {Promise<{ operations: Array<object>, rollbackRules: Array<object> }>}
 */
export async function buildWorldSettingsCleanupPlan({
    liveSettings,
    deletedWorldIdentityKey = null,
    deletedWorldIdentityKeys = null,
    deletedCharIdentifierSet = null,
    resolveName,
}) {
    const keySet = deletedWorldIdentityKeys instanceof Set
        ? deletedWorldIdentityKeys
        : (deletedWorldIdentityKey != null ? new Set([deletedWorldIdentityKey]) : new Set());
    const charSet = deletedCharIdentifierSet instanceof Set ? deletedCharIdentifierSet : new Set();

    if (!isPlainRecord(liveSettings) || (keySet.size === 0 && charSet.size === 0)) {
        return { operations: [], rollbackRules: [] };
    }

    const operations = [];
    const rollbackRules = [];

    const isDeletedWorldRef = async (candidate) => {
        if (keySet.size === 0 || typeof candidate !== 'string' || !candidate.trim()) {
            return false;
        }
        const candidateKey = await resolveWorldIdentityKey(resolveName, candidate);
        return candidateKey !== null && keySet.has(candidateKey);
    };

    for (const { basePath, container } of getWorldSettingsContainers(liveSettings)) {
        if (Array.isArray(container.charLore)) {
            const charLoreOps = [];
            const charLoreRollback = [];
            for (let idx = 0; idx < container.charLore.length; idx++) {
                const entry = container.charLore[idx];
                if (isPlainRecord(entry) && charSet.has(entry.name)) {
                    charLoreOps.push({ op: 'remove', path: `${basePath}/charLore/${idx}` });
                    charLoreRollback.push({
                        type: 'array_item',
                        path: `${basePath}/charLore`,
                        index: idx,
                        matchBy: 'name',
                        mergeArrayField: 'extraBooks',
                        value: cloneJsonRecord(entry),
                    });
                    continue;
                }
                if (keySet.size > 0 && isPlainRecord(entry) && Array.isArray(entry.extraBooks)) {
                    const kept = [];
                    const removed = [];
                    for (const book of entry.extraBooks) {
                        if (await isDeletedWorldRef(book)) {
                            removed.push(book);
                        } else {
                            kept.push(book);
                        }
                    }
                    if (removed.length > 0) {
                        if (kept.length === 0) {
                            charLoreOps.push({ op: 'remove', path: `${basePath}/charLore/${idx}` });
                            charLoreRollback.push({
                                type: 'array_item',
                                path: `${basePath}/charLore`,
                                index: idx,
                                matchBy: 'name',
                                mergeArrayField: 'extraBooks',
                                value: cloneJsonRecord(entry),
                            });
                        } else {
                            charLoreOps.push({
                                op: 'replace',
                                path: `${basePath}/charLore/${idx}/extraBooks`,
                                value: cloneJsonRecord(kept),
                            });
                            charLoreRollback.push({
                                type: 'array_item',
                                path: `${basePath}/charLore`,
                                index: idx,
                                matchBy: 'name',
                                mergeArrayField: 'extraBooks',
                                mergeValue: cloneJsonRecord(removed),
                                value: { name: entry.name, extraBooks: cloneJsonRecord(removed) },
                            });
                        }
                    }
                }
            }
            for (let i = charLoreOps.length - 1; i >= 0; i--) {
                operations.push(charLoreOps[i]);
            }
            rollbackRules.push(...charLoreRollback);
        }

        if (keySet.size > 0) {
            for (const arrayField of ['globalSelect', 'pinnedWorlds']) {
                const list = container[arrayField];
                if (!Array.isArray(list)) {
                    continue;
                }
                const matches = [];
                for (let idx = 0; idx < list.length; idx++) {
                    if (await isDeletedWorldRef(list[idx])) {
                        matches.push({ idx, value: list[idx] });
                    }
                }
                for (let i = matches.length - 1; i >= 0; i--) {
                    operations.push({ op: 'remove', path: `${basePath}/${arrayField}/${matches[i].idx}` });
                }
                for (const match of matches) {
                    rollbackRules.push({
                        type: 'array_item',
                        path: `${basePath}/${arrayField}`,
                        index: match.idx,
                        value: cloneJsonRecord(match.value),
                    });
                }
            }
        }
    }

    if (keySet.size > 0 && isPlainRecord(liveSettings.power_user)) {
        const globalPersonaLore = liveSettings.power_user.persona_description_lorebook;
        if (typeof globalPersonaLore === 'string' && await isDeletedWorldRef(globalPersonaLore)) {
            operations.push({ op: 'replace', path: '/power_user/persona_description_lorebook', value: '' });
            rollbackRules.push({
                type: 'conditional_scalar',
                path: '/power_user/persona_description_lorebook',
                value: globalPersonaLore,
                whenAbsentOrEmpty: true,
            });
        }
        const personaDescriptions = liveSettings.power_user.persona_descriptions;
        if (isPlainRecord(personaDescriptions)) {
            for (const [personaKey, descriptor] of Object.entries(personaDescriptions)) {
                if (isPlainRecord(descriptor) && typeof descriptor.lorebook === 'string' && await isDeletedWorldRef(descriptor.lorebook)) {
                    const pointer = `/power_user/persona_descriptions/${encodeJsonPointerSegment(personaKey)}/lorebook`;
                    operations.push({ op: 'replace', path: pointer, value: '' });
                    rollbackRules.push({
                        type: 'conditional_scalar',
                        path: pointer,
                        value: descriptor.lorebook,
                        whenAbsentOrEmpty: true,
                        onlyIfParentExists: true,
                    });
                }
            }
        }
    }

    return { operations, rollbackRules };
}
