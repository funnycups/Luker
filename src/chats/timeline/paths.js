import crypto from 'node:crypto';
import path from 'node:path';

export const TIMELINE_ROOT_DIR_NAME = 'timeline-backups';
export const TIMELINE_TRASH_DIR_NAME = '_trash';
export const POLICY_FALLBACK_FILE_NAME = '_policy.json';

/**
 * 规范化用户宿主信息，兼容 `{ handle, directories: { root } }` 与测试简写结构。
 * @param {object} owner
 * @returns {{ handle: string, userRoot: string }}
 */
export function normalizeOwner(owner) {
    if (!owner || typeof owner !== 'object') {
        throw new TypeError('timeline: owner 必须为非空对象');
    }
    const handle = String(owner.handle || owner.profile?.handle || 'default-user').trim();
    if (!handle) {
        throw new TypeError('timeline: 缺少有效的 owner.handle');
    }
    const rawRoot = owner.directories?.root || owner.userRoot || owner.root || '';
    const userRoot = typeof rawRoot === 'string' && rawRoot.trim() ? path.resolve(rawRoot.trim()) : '';
    if (!userRoot) {
        throw new TypeError('timeline: 缺少有效的用户根目录 owner.directories.root');
    }
    return { handle, userRoot };
}

/**
 * 严格校验目标路径必须位于基准目录之内，防止路径穿越攻击。
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {string}
 */
export function assertPathWithin(baseDir, targetPath) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
    if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(prefix)) {
        throw new Error(`timeline: 检测到越界路径访问 (${targetPath})`);
    }
    if (resolvedTarget === resolvedBase) {
        throw new Error(`timeline: 目标路径不可与基准目录重合 (${targetPath})`);
    }
    return resolvedTarget;
}

/**
 * 将角色目录名或群组 ID 转为安全、可读且防碰撞的文件名段（可读前缀 + 8 位 sha256）。
 * @param {string} rawKey
 * @returns {string}
 */
export function safeKey(rawKey) {
    const input = String(rawKey ?? '').trim();
    if (!input) {
        throw new TypeError('timeline: familyKey 不可为空');
    }
    const hash8 = crypto.createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 8);
    // 仅保留安全可见字符（ASCII 字母数字下划线横杠及常见中文汉字），其余替换为下划线
    const readable = input
        .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 32);
    return readable ? `${readable}_${hash8}` : `k_${hash8}`;
}

/**
 * 构造时间线家族库 ID：`char_<safeKey>` 或 `group_<safeKey>`。
 * @param {{ isGroup?: boolean, familyKey: string }} target
 * @returns {string}
 */
export function makeFamilyId(target) {
    if (!target || typeof target !== 'object') {
        throw new TypeError('timeline: target 不可为空');
    }
    const prefix = target.isGroup ? 'group' : 'char';
    return `${prefix}_${safeKey(target.familyKey)}`;
}

/**
 * 获取用户的时间线备份根目录 `<userRoot>/timeline-backups`。
 * @param {object} owner
 * @returns {string}
 */
export function getTimelineRootDir(owner) {
    const { userRoot } = normalizeOwner(owner);
    return assertPathWithin(userRoot, path.join(userRoot, TIMELINE_ROOT_DIR_NAME));
}

/**
 * 获取时间线软删除回收目录 `<userRoot>/timeline-backups/_trash`。
 * @param {object} owner
 * @returns {string}
 */
export function getTimelineTrashDir(owner) {
    const rootDir = getTimelineRootDir(owner);
    return assertPathWithin(rootDir, path.join(rootDir, TIMELINE_TRASH_DIR_NAME));
}

/**
 * 解析目标角色/群组的独立 SQLite 数据库路径，附带严格越界检查。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string }} target
 * @returns {{ familyId: string, rootDir: string, dbPath: string }}
 */
export function resolveTargetDbPath(owner, target) {
    const rootDir = getTimelineRootDir(owner);
    const familyId = makeFamilyId(target);
    const fileName = `${familyId}.sqlite`;
    if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
        throw new Error(`timeline: 非法的数据库文件名 (${fileName})`);
    }
    const dbPath = assertPathWithin(rootDir, path.join(rootDir, fileName));
    return { familyId, rootDir, dbPath };
}

/**
 * 为软删除生成 `_trash/<base>.<timestamp>.sqlite` 目标路径。
 * @param {object} owner
 * @param {string} dbPath
 * @param {number} [timestamp]
 * @returns {string}
 */
export function resolveTrashDbPath(owner, dbPath, timestamp = Date.now()) {
    const trashDir = getTimelineTrashDir(owner);
    const baseName = path.basename(dbPath, '.sqlite');
    const safeTs = Math.max(0, Math.floor(Number(timestamp) || Date.now()));
    const fileName = `${baseName}.${safeTs}.sqlite`;
    return assertPathWithin(trashDir, path.join(trashDir, fileName));
}

/**
 * 解析降级本地策略文件路径（仅在存储层未初始化的单测环境下使用）。
 * @param {object} owner
 * @returns {string}
 */
export function resolveFallbackPolicyPath(owner) {
    const rootDir = getTimelineRootDir(owner);
    return assertPathWithin(rootDir, path.join(rootDir, POLICY_FALLBACK_FILE_NAME));
}
