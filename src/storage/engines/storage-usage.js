export const API_PRESET_DIR_KEYS = Object.freeze([
    'openAI_Settings',
    'novelAI_Settings',
    'koboldAI_Settings',
    'textGen_Settings',
]);

export const INSTRUCT_PRESET_DIR_KEYS = Object.freeze([
    'instruct',
    'context',
    'sysprompt',
    'reasoning',
]);

const INSTRUCT_PRESET_DIR_KEY_SET = new Set(INSTRUCT_PRESET_DIR_KEYS);

function toNonNegativeBytes(value) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : 0;
}

function toCount(value) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function toNullableMs(value) {
    if (value === null || value === undefined) return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

function mergeMtimeMs(current, candidate) {
    if (candidate === null) return current;
    if (current === null) return candidate;
    return Math.max(current, candidate);
}

function deepFreeze(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    for (const key of Object.keys(value)) {
        deepFreeze(value[key]);
    }
    return Object.freeze(value);
}

/**
 * Normalizes aggregate row sets from the 9 user-data SQL tables into the
 * deeply frozen `UserStorageUsage` structure shared across SQLite, MySQL, and
 * Postgres engines.
 *
 * Byte counts must be pre-computed in SQL using UTF-8 octet length expressions
 * (`octet_length(doc)` in SQLite, `OCTET_LENGTH(CAST(doc AS CHAR))` in MySQL,
 * `octet_length(doc::text)` in Postgres).
 *
 * @param {object} [rows]
 */
export function buildUserStorageUsage({
    chatRows = [],
    chatStateRows = [],
    worldRow = null,
    presetRows = [],
    presetStateRows = [],
    namedDocRows = [],
    groupRow = null,
    settingsRow = null,
    statsRow = null,
} = {}) {
    const soloMap = new Map();
    const groupChats = { chatCount: 0, sizeBytes: 0, mtimeMs: null };

    for (const row of chatRows) {
        const isGroup = Number(row.is_group) === 1;
        const chatCount = toCount(row.chat_count);
        const sizeBytes = toNonNegativeBytes(row.doc_bytes);
        const mtimeMs = toNullableMs(row.max_updated_at);
        if (isGroup) {
            groupChats.chatCount += chatCount;
            groupChats.sizeBytes += sizeBytes;
            groupChats.mtimeMs = mergeMtimeMs(groupChats.mtimeMs, mtimeMs);
        } else {
            const charDir = String(row.char_dir ?? '');
            const existing = soloMap.get(charDir) ?? { charDir, chatCount: 0, sizeBytes: 0, mtimeMs: null };
            existing.chatCount += chatCount;
            existing.sizeBytes += sizeBytes;
            existing.mtimeMs = mergeMtimeMs(existing.mtimeMs, mtimeMs);
            soloMap.set(charDir, existing);
        }
    }

    for (const row of chatStateRows) {
        const isGroup = Number(row.is_group) === 1;
        const stateBytes = toNonNegativeBytes(row.state_bytes);
        if (stateBytes === 0) continue;
        if (isGroup) {
            groupChats.sizeBytes += stateBytes;
        } else {
            const charDir = String(row.char_dir ?? '');
            const existing = soloMap.get(charDir) ?? { charDir, chatCount: 0, sizeBytes: 0, mtimeMs: null };
            existing.sizeBytes += stateBytes;
            soloMap.set(charDir, existing);
        }
    }

    const soloByCharDir = [...soloMap.values()].sort(
        (a, b) => (b.sizeBytes - a.sizeBytes) || a.charDir.localeCompare(b.charDir),
    );
    const chatsTotalBytes = soloByCharDir.reduce((sum, entry) => sum + entry.sizeBytes, 0) + groupChats.sizeBytes;

    const worlds = {
        count: toCount(worldRow?.cnt),
        sizeBytes: toNonNegativeBytes(worldRow?.doc_bytes),
        mtimeMs: toNullableMs(worldRow?.max_updated_at),
    };

    const apiByDirKey = {};
    const instructByDirKey = {};
    const ensurePresetBucket = (dirKey) => {
        const target = INSTRUCT_PRESET_DIR_KEY_SET.has(dirKey) ? instructByDirKey : apiByDirKey;
        if (!target[dirKey]) {
            target[dirKey] = { count: 0, sizeBytes: 0, mtimeMs: null };
        }
        return target[dirKey];
    };

    for (const row of presetRows) {
        const dirKey = String(row.dir_key ?? '');
        const bucket = ensurePresetBucket(dirKey);
        bucket.count += toCount(row.cnt);
        bucket.sizeBytes += toNonNegativeBytes(row.doc_bytes);
        bucket.mtimeMs = mergeMtimeMs(bucket.mtimeMs, toNullableMs(row.max_updated_at));
    }

    for (const row of presetStateRows) {
        const stateBytes = toNonNegativeBytes(row.state_bytes);
        if (stateBytes === 0) continue;
        const dirKey = String(row.dir_key ?? '');
        const bucket = ensurePresetBucket(dirKey);
        bucket.sizeBytes += stateBytes;
    }

    const summarizePresetMap = (byDirKey) => {
        let count = 0;
        let sizeBytes = 0;
        let mtimeMs = null;
        for (const entry of Object.values(byDirKey)) {
            count += entry.count;
            sizeBytes += entry.sizeBytes;
            mtimeMs = mergeMtimeMs(mtimeMs, entry.mtimeMs);
        }
        return { count, sizeBytes, mtimeMs, byDirKey };
    };

    const apiPresets = summarizePresetMap(apiByDirKey);
    const instructTemplates = summarizePresetMap(instructByDirKey);

    const uiByBucket = {};
    const globalStates = { count: 0, sizeBytes: 0, mtimeMs: null };
    for (const row of namedDocRows) {
        const bucketName = String(row.bucket ?? '');
        const count = toCount(row.cnt);
        const sizeBytes = toNonNegativeBytes(row.doc_bytes);
        const mtimeMs = toNullableMs(row.max_updated_at);
        if (bucketName === 'globalStates') {
            globalStates.count += count;
            globalStates.sizeBytes += sizeBytes;
            globalStates.mtimeMs = mergeMtimeMs(globalStates.mtimeMs, mtimeMs);
        } else {
            const existing = uiByBucket[bucketName] ?? { count: 0, sizeBytes: 0, mtimeMs: null };
            existing.count += count;
            existing.sizeBytes += sizeBytes;
            existing.mtimeMs = mergeMtimeMs(existing.mtimeMs, mtimeMs);
            uiByBucket[bucketName] = existing;
        }
    }

    let uiCount = 0;
    let uiSizeBytes = 0;
    let uiMtimeMs = null;
    for (const entry of Object.values(uiByBucket)) {
        uiCount += entry.count;
        uiSizeBytes += entry.sizeBytes;
        uiMtimeMs = mergeMtimeMs(uiMtimeMs, entry.mtimeMs);
    }
    const uiElements = { count: uiCount, sizeBytes: uiSizeBytes, mtimeMs: uiMtimeMs, byBucket: uiByBucket };

    const mainSettings = settingsRow
        ? {
            exists: true,
            sizeBytes: toNonNegativeBytes(settingsRow.doc_bytes),
            mtimeMs: toNullableMs(settingsRow.updated_at),
        }
        : { exists: false, sizeBytes: 0, mtimeMs: null };

    const groups = {
        count: toCount(groupRow?.cnt),
        sizeBytes: toNonNegativeBytes(groupRow?.doc_bytes),
        mtimeMs: toNullableMs(groupRow?.max_updated_at),
    };

    const stats = statsRow
        ? {
            exists: true,
            sizeBytes: toNonNegativeBytes(statsRow.doc_bytes),
            mtimeMs: toNullableMs(statsRow.updated_at),
        }
        : { exists: false, sizeBytes: 0, mtimeMs: null };

    const totalBytes = chatsTotalBytes
        + worlds.sizeBytes
        + apiPresets.sizeBytes
        + instructTemplates.sizeBytes
        + uiElements.sizeBytes
        + mainSettings.sizeBytes
        + groups.sizeBytes
        + globalStates.sizeBytes
        + stats.sizeBytes;

    return deepFreeze({
        totalBytes,
        chats: {
            totalBytes: chatsTotalBytes,
            soloByCharDir,
            groupChats,
        },
        worlds,
        presets: {
            apiPresets,
            instructTemplates,
            uiElements,
            mainSettings,
        },
        other: {
            groups,
            globalStates,
            stats,
        },
    });
}
