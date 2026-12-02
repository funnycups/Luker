/**
 * Orders Data Maid backup items newest-first: `mtime` descending, tie-breaking
 * by server-parsed `backupTimestamp` descending and then `name` descending.
 *
 * @param {{ mtime?: number, backupTimestamp?: string, name?: string }} a First item
 * @param {{ mtime?: number, backupTimestamp?: string, name?: string }} b Second item
 * @returns {number} Comparator result
 */
export function compareDataMaidBackupsNewestFirst(a, b) {
    const mtimeDiff = (Number(b.mtime) || 0) - (Number(a.mtime) || 0);
    if (mtimeDiff !== 0) {
        return mtimeDiff;
    }
    const tsA = typeof a.backupTimestamp === 'string' ? a.backupTimestamp : '';
    const tsB = typeof b.backupTimestamp === 'string' ? b.backupTimestamp : '';
    if (tsA !== tsB) {
        return tsB.localeCompare(tsA);
    }
    return String(b.name || '').localeCompare(String(a.name || ''));
}

/**
 * Selects all older duplicate backup items from a Data Maid category list,
 * keeping the newest 1 item per `backupGroup`. Items without `backupGroup`
 * are ignored and never selected for removal.
 *
 * @template {{ mtime?: number, size?: number, backupGroup?: string, backupTimestamp?: string, name?: string }} T
 * @param {T[]} items Current items in the category
 * @returns {{ olderItems: T[], freedBytes: number }} Items eligible for deletion and total bytes to free
 */
export function selectOlderBackupItems(items) {
    if (!Array.isArray(items) || items.length === 0) {
        return { olderItems: [], freedBytes: 0 };
    }

    /** @type {Map<string, T[]>} */
    const byGroup = new Map();
    for (const item of items) {
        if (!item?.backupGroup) {
            continue;
        }
        let group = byGroup.get(item.backupGroup);
        if (!group) {
            group = [];
            byGroup.set(item.backupGroup, group);
        }
        group.push(item);
    }

    /** @type {T[]} */
    const olderItems = [];
    for (const groupItems of byGroup.values()) {
        if (groupItems.length <= 1) {
            continue;
        }
        groupItems.sort(compareDataMaidBackupsNewestFirst);
        olderItems.push(...groupItems.slice(1));
    }

    olderItems.sort(compareDataMaidBackupsNewestFirst);
    const freedBytes = olderItems.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    return { olderItems, freedBytes };
}
