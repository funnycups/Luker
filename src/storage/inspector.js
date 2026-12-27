import path from 'node:path';
import { promises as fsPromises } from 'node:fs';
import { createReadStream } from 'node:fs';

import {
    SQLITE_ROOT_DB_FILES,
    getDirectorySizeBytes,
    getEffectiveUserQuotaBytes,
} from '../admin-settings.js';
import { getStorageEngine, isStorageInitialized } from './index.js';
import {
    API_PRESET_DIR_KEYS,
    INSTRUCT_PRESET_DIR_KEYS,
} from './engines/storage-usage.js';
import { chatHeaderWithIntegrity } from './engines/chat-record.js';
import { splitWorldDocument } from './engines/doc-partition.js';

const DB_OWNED_OTHER_RELS = new Set(['groups', 'states', 'stats.json']);
const UI_ELEMENT_BUCKETS = Object.freeze(['themes', 'movingUI', 'quickReplies']);
const MAIN_SETTINGS_BACKUP_GLOBS = Object.freeze(['settings.json.backup-*', 'settings.json.presel-backup-*']);

function resolveActiveDbContext(opts = {}) {
    const handle = opts?.handle ?? opts?.user?.handle ?? opts?.target?.handle ?? null;
    const engine = opts?.engine !== undefined
        ? opts.engine
        : (isStorageInitialized() ? getStorageEngine() : null);
    if (!engine || engine.kind === 'fs' || !handle) {
        return null;
    }
    return { engine, handle };
}

function jsonUtf8Bytes(value) {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Storage Inspector — pure library.
 *
 * 提供 taxonomy 常量、敏感文件识别、path 段安全校验、专用 Error 类,
 * 以及 root/category/sub-dir 三层枚举器。后端 endpoint
 * (users-private.js / users-admin.js) 通过 import 消费。
 * 除 walker 部分外无 side effect · 可完整单元测试。
 */

/**
 * 敏感 top-level 文件名。walker 允许作为一个 leaf entry 出现（报 size），
 * 但拒绝任何深入请求。
 */
export const SENSITIVE_ROOT_FILES = new Set([
    'secrets.json',
]);

/**
 * 10 大类顶层 taxonomy · 按用户视角聚合 · 顺序稳定（前端 stacked bar / legend 依赖）。
 * 每个 include 描述该 category 覆盖的物理路径（相对 data/<handle>/）。
 */
export const CATEGORIES = Object.freeze([
    {
        key: 'chats',
        label: 'Chats',
        icon: 'comment',
        colorVar: '--storage-cat-chats',
        includes: [
            { kind: 'dir', rel: 'chats' },
            { kind: 'dir', rel: 'group chats' },
        ],
    },
    {
        key: 'characters',
        label: 'Characters',
        icon: 'user',
        colorVar: '--storage-cat-characters',
        includes: [
            { kind: 'dir', rel: 'characters' },
        ],
    },
    {
        key: 'worlds',
        label: 'Worldbooks',
        icon: 'book',
        colorVar: '--storage-cat-worlds',
        includes: [
            { kind: 'dir', rel: 'worlds' },
        ],
    },
    {
        key: 'images',
        label: 'Images',
        icon: 'image',
        colorVar: '--storage-cat-images',
        includes: [
            { kind: 'dir', rel: 'backgrounds' },
            { kind: 'dir', rel: 'user/images' },
            { kind: 'dir', rel: 'User Avatars' },
        ],
    },
    {
        key: 'attachments',
        label: 'Attachments',
        icon: 'paperclip',
        colorVar: '--storage-cat-attach',
        includes: [
            { kind: 'dir', rel: 'user/files' },
            { kind: 'dir', rel: 'user/workflows' },
        ],
    },
    {
        key: 'presets',
        label: 'Presets & Settings',
        icon: 'sliders',
        colorVar: '--storage-cat-presets',
        includes: [
            { kind: 'dir', rel: 'OpenAI Settings' },
            { kind: 'dir', rel: 'NovelAI Settings' },
            { kind: 'dir', rel: 'KoboldAI Settings' },
            { kind: 'dir', rel: 'TextGen Settings' },
            { kind: 'dir', rel: 'themes' },
            { kind: 'dir', rel: 'movingUI' },
            { kind: 'dir', rel: 'QuickReplies' },
            { kind: 'dir', rel: 'instruct' },
            { kind: 'dir', rel: 'context' },
            { kind: 'dir', rel: 'sysprompt' },
            { kind: 'dir', rel: 'reasoning' },
            { kind: 'file', rel: 'settings.json' },
            { kind: 'glob', rel: 'settings.json.backup-*' },
            { kind: 'glob', rel: 'settings.json.presel-backup-*' },
        ],
    },
    {
        key: 'extensions',
        label: 'Extensions',
        icon: 'puzzle-piece',
        colorVar: '--storage-cat-ext',
        includes: [
            { kind: 'dir', rel: 'extensions' },
        ],
    },
    {
        key: 'vectors',
        label: 'Vector Stores',
        icon: 'brain',
        colorVar: '--storage-cat-vectors',
        includes: [
            { kind: 'dir', rel: 'vectors' },
        ],
    },
    {
        key: 'backups',
        label: 'Backups',
        icon: 'clock-rotate-left',
        colorVar: '--storage-cat-backups',
        includes: [
            { kind: 'dir', rel: 'backups' },
        ],
    },
    {
        key: 'other',
        label: 'Other',
        icon: 'box',
        colorVar: '--storage-cat-other',
        includes: [
            { kind: 'dir', rel: 'groups' },
            { kind: 'dir', rel: 'card-apps' },
            { kind: 'dir', rel: 'states' },
            { kind: 'dir', rel: 'assets' },
            { kind: 'dir', rel: 'thumbnails' },
            { kind: 'file', rel: 'image-metadata.json' },
            { kind: 'file', rel: 'stats.json' },
            { kind: 'file', rel: 'content.log' },
            { kind: 'glob', rel: 'luker-storage.sqlite*' },
            { kind: 'file', rel: 'secrets.json', sensitive: true },
        ],
    },
]);

export const CATEGORY_MAP = Object.freeze(
    Object.fromEntries(CATEGORIES.map(c => [c.key, c])),
);

/**
 * 判断相对 `data/<handle>/` 的路径是否命中敏感文件（secrets.json 家族）。
 * 深入敏感文件的子路径仍算敏感（用于拒绝 drill-down）。
 */
export function isSensitiveRelPath(relPath) {
    if (typeof relPath !== 'string' || relPath.length === 0) return false;
    const top = relPath.split(/[/\\]/)[0];
    return SENSITIVE_ROOT_FILES.has(top);
}

/**
 * 校验 path 段安全 · 拒绝 traversal / abs / 特殊字符。
 * 前端传来的 path 每一段都必须过这个校验。
 * @throws {StorageInspectorError} code=E_INVALID_PATH
 */
export function assertSafeSegment(seg) {
    if (typeof seg !== 'string' || seg.length === 0) {
        throw new StorageInspectorError('E_INVALID_PATH', 'segment must be a non-empty string');
    }
    if (seg.includes('..') || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
        throw new StorageInspectorError('E_INVALID_PATH', `unsafe segment: ${JSON.stringify(seg)}`);
    }
    if (path.isAbsolute(seg)) {
        throw new StorageInspectorError('E_INVALID_PATH', `segment must be relative: ${JSON.stringify(seg)}`);
    }
}

/**
 * Storage Inspector 专用 Error · 带机器可读 code。
 *
 * Codes:
 * - E_INVALID_PATH     — path 结构 / 段字符非法（400）
 * - E_NOT_INSPECTABLE  — 命中敏感文件的深入请求（400）
 * - E_TARGET_NOT_FOUND — target handle 不存在（404）
 * - E_TIMEOUT          — 单类别 walk 超时（warning · 前端行标）
 */
export class StorageInspectorError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'StorageInspectorError';
        this.code = code;
    }
}

// ---------------------------------------------------------------------------
// L2 grouped sub-category definitions.
//
// L1 (顶层) → L2 (category) → L3 (sub 或 file) 的 grouped 分组规则。
// 键 = category key · 值 = 该 category 的 L2 sub-categories 定义。
// simple (worlds / extensions / vectors) 不出现在这里 —— 它们的 L2
// 直接展开单目录 readdir。
//
// Sub 形式:
//   { key, label, rel }                       — 单 dir 或 file
//   { key, label, rels: [...] }               — 多 dir sum
//   { key, label, rel, globs: [...] }         — 单 parent + glob 筛选
//   { key, label, files: [...], globs: [...] } — 顶层 file + glob (main-settings)
// ---------------------------------------------------------------------------
const GROUPED_L2 = Object.freeze({
    images: [
        { key: 'backgrounds',  label: 'Backgrounds',     rel: 'backgrounds' },
        { key: 'user-images',  label: 'Chat Images',     rel: 'user/images' },
        { key: 'user-avatars', label: 'Persona Avatars', rel: 'User Avatars' },
    ],
    attachments: [
        { key: 'files',      label: 'Files',             rel: 'user/files' },
        { key: 'workflows',  label: 'ComfyUI Workflows', rel: 'user/workflows' },
    ],
    presets: [
        { key: 'api-presets',        label: 'API Presets',        rels: ['OpenAI Settings', 'NovelAI Settings', 'KoboldAI Settings', 'TextGen Settings'] },
        { key: 'ui-elements',        label: 'UI Elements',        rels: ['themes', 'movingUI', 'QuickReplies'] },
        { key: 'instruct-templates', label: 'Instruct Templates', rels: ['instruct', 'context', 'sysprompt', 'reasoning'] },
        { key: 'main-settings',      label: 'Main Settings',      files: ['settings.json'], globs: ['settings.json.backup-*', 'settings.json.presel-backup-*'] },
    ],
    backups: [
        { key: 'chat-backups',     label: 'Chat Backups',     rel: 'backups', globs: ['chat_*.jsonl'] },
        { key: 'settings-backups', label: 'Settings Backups', rel: 'backups', globs: ['settings_*.json'] },
    ],
});

/**
 * 通用递归 walk · 返回累积 size + 顶层子项计数。
 * 复用 admin-settings 的 getDirectorySizeBytes 拿总量;childCount 单独
 * readdir 一次浅测。不存在 / 不可读的目录返回 {sizeBytes:0, childCount:0}
 * (与 getDirectorySizeBytes 同容错语义)。
 *
 * @param {string} absPath
 * @returns {Promise<{sizeBytes:number, childCount:number, error?:string}>}
 */
function throwIfAborted(signal) {
    if (signal?.aborted) {
        const err = new Error('Storage inspection aborted');
        err.name = 'AbortError';
        throw err;
    }
}

export async function walkDirSize(absPath, { signal = null } = {}) {
    throwIfAborted(signal);
    try {
        const [sizeBytes, entries] = await Promise.all([
            getDirectorySizeBytes(absPath),
            fsPromises.readdir(absPath).catch(() => []),
        ]);
        throwIfAborted(signal);
        return { sizeBytes, childCount: entries.length };
    } catch (err) {
        if (err?.name === 'AbortError') throw err;
        return { sizeBytes: 0, childCount: 0, error: err?.message };
    }
}

/**
 * 单文件 stat · 用于 file kind include (如 settings.json)。
 * 不存在返回 size=0 · mtimeMs=null (不抛)。
 */
async function statFileSize(absPath) {
    try {
        const st = await fsPromises.stat(absPath);
        return { sizeBytes: st.size, mtimeMs: st.mtimeMs };
    } catch {
        return { sizeBytes: 0, mtimeMs: null };
    }
}

/**
 * 极简 glob 展开 — 只支持文件名中恰好一个 `*`。
 * taxonomy 只需要 `prefix*` / `prefix*suffix` / `*` 这三类形态，
 * 不引入 minimatch 或其它 glob 语法。
 */
async function walkGlob(parentAbs, pattern, { excludeNames = null, signal = null } = {}) {
    throwIfAborted(signal);
    const starIndex = pattern.indexOf('*');
    if (starIndex < 0 || starIndex !== pattern.lastIndexOf('*') || pattern.includes('/') || pattern.includes('\\')) {
        throw new StorageInspectorError('E_INVALID_PATH', `unsupported glob: ${pattern}`);
    }
    const prefix = pattern.slice(0, starIndex);
    const suffix = pattern.slice(starIndex + 1);
    let entries = [];
    try {
        entries = await fsPromises.readdir(parentAbs, { withFileTypes: true });
    } catch {
        return { sizeBytes: 0, matched: [] };
    }
    const matched = entries.filter(e =>
        e.name.startsWith(prefix)
        && e.name.endsWith(suffix)
        && !(excludeNames && excludeNames.has(e.name)));
    let sizeBytes = 0;
    const files = [];
    for (const e of matched) {
        throwIfAborted(signal);
        const abs = path.join(parentAbs, e.name);
        if (e.isDirectory()) {
            sizeBytes += await getDirectorySizeBytes(abs);
        } else {
            const st = await fsPromises.stat(abs).catch(() => null);
            if (st) {
                sizeBytes += st.size;
                files.push({ name: e.name, absPath: abs, size: st.size, mtimeMs: st.mtimeMs });
            }
        }
    }
    return { sizeBytes, matched: files };
}

/**
 * 计算 category 顶层总量 (遍历所有 includes 求和)。
 */
async function computeCategorySize(userRoot, category, { dbUsage = null, excludeSqliteDbFiles = false, signal = null } = {}) {
    throwIfAborted(signal);
    if (dbUsage) {
        if (category.key === 'chats') {
            return {
                sizeBytes: dbUsage.chats.totalBytes,
                childCount: dbUsage.chats.soloByCharDir.length + (dbUsage.chats.groupChats.chatCount > 0 ? 1 : 0),
            };
        }
        if (category.key === 'worlds') {
            return {
                sizeBytes: dbUsage.worlds.sizeBytes,
                childCount: dbUsage.worlds.count,
            };
        }
        if (category.key === 'presets') {
            let sizeBytes = dbUsage.presets.apiPresets.sizeBytes
                + dbUsage.presets.instructTemplates.sizeBytes
                + dbUsage.presets.uiElements.sizeBytes
                + dbUsage.presets.mainSettings.sizeBytes;
            let childCount = dbUsage.presets.apiPresets.count
                + dbUsage.presets.instructTemplates.count
                + dbUsage.presets.uiElements.count
                + (dbUsage.presets.mainSettings.exists ? 1 : 0);
            for (const pat of MAIN_SETTINGS_BACKUP_GLOBS) {
                const r = await walkGlob(userRoot, pat, { signal });
                sizeBytes += r.sizeBytes;
                childCount += r.matched.length;
            }
            return { sizeBytes, childCount };
        }
        if (category.key === 'other') {
            let sizeBytes = dbUsage.other.groups.sizeBytes
                + dbUsage.other.globalStates.sizeBytes
                + dbUsage.other.stats.sizeBytes;
            let childCount = dbUsage.other.groups.count
                + dbUsage.other.globalStates.count
                + (dbUsage.other.stats.exists ? 1 : 0);
            for (const inc of category.includes) {
                throwIfAborted(signal);
                if (DB_OWNED_OTHER_RELS.has(inc.rel)) continue;
                const abs = path.join(userRoot, inc.rel);
                if (inc.kind === 'dir') {
                    const r = await walkDirSize(abs, { signal });
                    sizeBytes += r.sizeBytes;
                    childCount += r.childCount;
                } else if (inc.kind === 'file') {
                    const r = await statFileSize(abs);
                    sizeBytes += r.sizeBytes;
                    if (r.sizeBytes > 0) childCount += 1;
                } else if (inc.kind === 'glob') {
                    const parent = path.dirname(abs);
                    const pat = path.basename(abs);
                    const r = await walkGlob(parent, pat, {
                        excludeNames: excludeSqliteDbFiles ? SQLITE_ROOT_DB_FILES : null,
                        signal,
                    });
                    sizeBytes += r.sizeBytes;
                    childCount += r.matched.length;
                }
            }
            return { sizeBytes, childCount };
        }
    }

    let sizeBytes = 0;
    let childCount = 0;
    for (const inc of category.includes) {
        throwIfAborted(signal);
        const abs = path.join(userRoot, inc.rel);
        if (inc.kind === 'dir') {
            const r = await walkDirSize(abs, { signal });
            sizeBytes += r.sizeBytes;
            childCount += r.childCount;
        } else if (inc.kind === 'file') {
            const r = await statFileSize(abs);
            sizeBytes += r.sizeBytes;
            if (r.sizeBytes > 0) childCount += 1;
        } else if (inc.kind === 'glob') {
            const parent = path.dirname(abs);
            const pat = path.basename(abs);
            const r = await walkGlob(parent, pat, { signal });
            sizeBytes += r.sizeBytes;
            childCount += r.matched.length;
        }
    }
    return { sizeBytes, childCount };
}

/**
 * L0 (打开 Inspector 时的第一层) · 返回全 10 类 total + quota。
 * 并行 walk 每类，仅响应调用方显式触发的 AbortSignal 中断。
 */
export async function enumerateRoot(userRoot, user, adminSettings, { signal = null, engine, handle } = {}) {
    throwIfAborted(signal);
    const dbContext = resolveActiveDbContext({ engine, handle, user });
    const dbUsage = dbContext ? await dbContext.engine.getUserStorageUsage(dbContext.handle) : null;
    const excludeSqliteDbFiles = dbContext?.engine?.kind === 'sqlite';
    const catResults = await Promise.all(CATEGORIES.map(async (cat) => {
        const { sizeBytes, childCount } = await computeCategorySize(userRoot, cat, {
            dbUsage,
            excludeSqliteDbFiles,
            signal,
        });
        return {
            key: cat.key,
            label: cat.label,
            icon: cat.icon,
            kind: 'category',
            sizeBytes,
            mtimeMs: null,
            childCount,
            canDrill: true,
            note: null,
        };
    }));

    const usedBytes = catResults.reduce((s, e) => s + e.sizeBytes, 0);
    const quotaRaw = getEffectiveUserQuotaBytes(user, adminSettings);
    const quotaBytes = quotaRaw >= 0 ? quotaRaw : null;
    const over = quotaBytes !== null && usedBytes > quotaBytes;

    return {
        target: { type: 'self', handle: user?.handle ?? null },
        quota: { usedBytes, quotaBytes, over },
        path: [],
        breadcrumbs: [{ label: 'Storage', path: [] }],
        isLeaf: false,
        entries: catResults,
    };
}

/**
 * L1 (点某 category 后) · 返回该 category 的 L2 entries。
 *
 * 分派:
 * - chats / characters / other → 后续 task 各自实现 (此 task 抛 E_NOT_IMPLEMENTED)
 * - worlds / extensions / vectors (simple) → 直接展开该 category 唯一目录
 * - images / attachments / presets / backups (grouped) → 预定义 sub-categories 列表
 */
export async function enumerateCategory(userRoot, categoryKey, opts = {}) {
    const cat = CATEGORY_MAP[categoryKey];
    if (!cat) {
        throw new StorageInspectorError('E_INVALID_PATH', `unknown category: ${categoryKey}`);
    }
    const dbContext = resolveActiveDbContext(opts);

    // chats 分派 · L2 = 每 character 一行 + 群组聊天虚拟条目
    if (categoryKey === 'chats') {
        return dbContext
            ? enumerateChatsCategoryDb(dbContext)
            : enumerateChatsCategory(userRoot);
    }

    // characters 分派 · L2 = 每 character 一行(卡 + sprites + sidecar 合计)
    if (categoryKey === 'characters') {
        return enumerateCharactersCategory(userRoot);
    }

    // other 分派 · L2 直接是叶子 · 显式条目 + secrets.json 标 sensitive
    if (categoryKey === 'other') {
        return dbContext
            ? enumerateOtherCategoryDb(userRoot, dbContext)
            : enumerateOtherCategory(userRoot);
    }

    if (categoryKey === 'worlds' && dbContext) {
        return enumerateWorldsCategoryDb(dbContext);
    }

    if (categoryKey === 'presets' && dbContext) {
        return enumeratePresetsCategoryDb(userRoot, dbContext);
    }

    // grouped → sub-categories
    if (GROUPED_L2[categoryKey]) {
        const subs = GROUPED_L2[categoryKey];
        const entries = await Promise.all(subs.map(async (sub) => {
            const { sizeBytes, childCount } = await computeSubSize(userRoot, sub);
            return {
                key: sub.key,
                label: sub.label,
                icon: 'folder',
                kind: 'sub-dir',
                sizeBytes,
                mtimeMs: null,
                childCount,
                canDrill: childCount > 0,
                note: null,
            };
        }));
        return {
            target: { type: 'self', handle: null },
            quota: null,
            path: [categoryKey],
            breadcrumbs: [
                { label: 'Storage', path: [] },
                { label: cat.label, path: [categoryKey] },
            ],
            isLeaf: false,
            entries,
        };
    }

    // simple → readdir 该 category 唯一 dir include
    const dirInc = cat.includes.find(i => i.kind === 'dir');
    if (!dirInc) {
        throw new StorageInspectorError('E_INVALID_PATH', `category ${categoryKey} has no dir include`);
    }
    const dirAbs = path.join(userRoot, dirInc.rel);
    const entries = await enumerateDirEntries(dirAbs);
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: [categoryKey],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: cat.label, path: [categoryKey] },
        ],
        isLeaf: entries.every(e => !e.canDrill),
        entries,
    };
}

/**
 * Grouped sub 的 size + count 计算 · 支持四种形式:
 *   - {rel: 'x'}                              — 单 dir 或 file
 *   - {rels: ['a','b','c']}                   — 多 dir sum
 *   - {rel: 'backups', globs: ['chat_*']}     — 单 parent dir + glob 筛选
 *   - {files: [...], globs: [...]}            — 顶层 file + glob (main-settings)
 */
async function computeSubSize(userRoot, sub) {
    let sizeBytes = 0;
    let childCount = 0;

    if (sub.rels) {
        for (const rel of sub.rels) {
            const r = await walkDirSize(path.join(userRoot, rel));
            sizeBytes += r.sizeBytes;
            childCount += r.childCount;
        }
    } else if (sub.globs && sub.rel) {
        const parent = path.join(userRoot, sub.rel);
        for (const g of sub.globs) {
            const r = await walkGlob(parent, g);
            sizeBytes += r.sizeBytes;
            childCount += r.matched.length;
        }
    } else if (sub.files || sub.globs) {
        if (sub.files) {
            for (const f of sub.files) {
                const r = await statFileSize(path.join(userRoot, f));
                sizeBytes += r.sizeBytes;
                if (r.sizeBytes > 0) childCount += 1;
            }
        }
        if (sub.globs) {
            for (const g of sub.globs) {
                const r = await walkGlob(userRoot, g);
                sizeBytes += r.sizeBytes;
                childCount += r.matched.length;
            }
        }
    } else if (sub.rel) {
        const r = await walkDirSize(path.join(userRoot, sub.rel));
        sizeBytes += r.sizeBytes;
        childCount += r.childCount;
    }
    return { sizeBytes, childCount };
}

/**
 * 通用 readdir 一层 · 每 entry 一行 · dir 可 drill · file 不可。
 * 用于 simple category L2 (worlds / extensions / vectors) 和 grouped L3。
 * 按 sizeBytes 降序 · 大的在前。
 */
async function enumerateDirEntries(dirAbs) {
    let raw = [];
    try {
        raw = await fsPromises.readdir(dirAbs, { withFileTypes: true });
    } catch {
        return [];
    }
    const entries = await Promise.all(raw.map(async (e) => {
        const abs = path.join(dirAbs, e.name);
        if (e.isDirectory()) {
            const { sizeBytes, childCount } = await walkDirSize(abs);
            const st = await fsPromises.stat(abs).catch(() => null);
            return {
                key: e.name,
                label: e.name,
                icon: 'folder',
                kind: 'directory',
                sizeBytes,
                mtimeMs: st?.mtimeMs ?? null,
                childCount,
                canDrill: childCount > 0,
                note: null,
            };
        }
        const { sizeBytes, mtimeMs } = await statFileSize(abs);
        return {
            key: e.name,
            label: e.name,
            icon: 'file',
            kind: 'file',
            sizeBytes,
            mtimeMs,
            childCount: 0,
            canDrill: false,
            note: null,
        };
    }));
    entries.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return entries;
}

/**
 * Leaf 层目录深入 · 用户点击目录行后列出该目录的内容。
 *
 * baseRel 来自 taxonomy(不是用户输入),relSegments 是前端回传的目录段
 * (每段已过 assertSafeSegment)。最终路径必须存在且是目录 · 否则
 * E_INVALID_PATH。目录行继续可钻(允许图库按角色/日期嵌套),文件行是叶子。
 */
async function enumerateDirAtPath(userRoot, baseRel, relSegments, categoryKey, subLabel) {
    const dirAbs = path.join(userRoot, baseRel, ...relSegments);
    const st = await fsPromises.stat(dirAbs).catch(() => null);
    if (!st || !st.isDirectory()) {
        throw new StorageInspectorError('E_INVALID_PATH', `not a directory: ${relSegments.join('/')}`);
    }
    const entries = await enumerateDirEntries(dirAbs);
    const cat = CATEGORY_MAP[categoryKey];
    const breadcrumbs = [
        { label: 'Storage', path: [] },
        { label: cat.label, path: [categoryKey] },
    ];
    if (subLabel) {
        breadcrumbs.push({ label: subLabel.label, path: [categoryKey, subLabel.key] });
    }
    let currentPath = breadcrumbs[breadcrumbs.length - 1].path;
    for (const seg of relSegments) {
        currentPath = [...currentPath, seg];
        breadcrumbs.push({ label: seg, path: currentPath });
    }
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: currentPath,
        breadcrumbs,
        isLeaf: entries.every(e => !e.canDrill),
        entries,
    };
}

/**
 * L2 → L3 · grouped category 里某 sub-category 下的内容列表。
 * 例:enumerateSubDir(userRoot, 'images', 'backgrounds')
 *     → readdir 该 sub 的 rel 目录下每项;目录行可继续深入
 *       (见 enumerateDirAtPath),文件行是叶子。
 *
 * multi-rel (如 UI Elements 覆盖 themes+movingUI+QuickReplies) 展平合并,
 * 每 entry 的 label 前缀带子目录名以消歧。
 * main-settings 的 files + globs 也在此处理。
 * backups 的 chat-backups / settings-backups 用 rel+globs 组合筛选。
 */
export async function enumerateSubDir(userRoot, categoryKey, subKey) {
    const groups = GROUPED_L2[categoryKey];
    if (!groups) {
        throw new StorageInspectorError('E_INVALID_PATH', `category ${categoryKey} has no sub-dirs`);
    }
    const sub = groups.find(s => s.key === subKey);
    if (!sub) {
        throw new StorageInspectorError('E_INVALID_PATH', `unknown sub-dir: ${subKey}`);
    }

    const collected = [];

    // 单 rel + globs 组合:只列 glob 匹配文件 (backups 场景)
    if (sub.rel && sub.globs) {
        const parent = path.join(userRoot, sub.rel);
        for (const g of sub.globs) {
            const r = await walkGlob(parent, g);
            for (const m of r.matched) {
                collected.push({
                    key: m.name, label: m.name, icon: 'file', kind: 'file',
                    sizeBytes: m.size, mtimeMs: m.mtimeMs, childCount: 0, canDrill: false, note: null,
                });
            }
        }
    } else {
        // 单 rel / 多 rels → 每 rel 一次浅 readdir
        const dirs = sub.rel ? [sub.rel] : (sub.rels || []);
        for (const rel of dirs) {
            const rows = await enumerateDirEntries(path.join(userRoot, rel));
            for (const r of rows) {
                collected.push({
                    ...r,
                    // 多 rel 合并的 entry key 不回传 rel 维度 · 无法解析目录深入,
                    // 目录行退化为聚合叶子(单 rel 目录行保持可钻)。
                    canDrill: dirs.length === 1 ? r.canDrill : false,
                    label: dirs.length > 1 ? `${rel}/${r.label}` : r.label,
                });
            }
        }
        // main-settings 的 files + 顶层 globs
        if (sub.files) {
            for (const f of sub.files) {
                const abs = path.join(userRoot, f);
                const { sizeBytes, mtimeMs } = await statFileSize(abs);
                if (sizeBytes > 0) {
                    collected.push({
                        key: f, label: f, icon: 'file', kind: 'file',
                        sizeBytes, mtimeMs, childCount: 0, canDrill: false, note: null,
                    });
                }
            }
        }
        if (sub.globs && !sub.rel) {
            for (const g of sub.globs) {
                const r = await walkGlob(userRoot, g);
                for (const m of r.matched) {
                    collected.push({
                        key: m.name, label: m.name, icon: 'file', kind: 'file',
                        sizeBytes: m.size, mtimeMs: m.mtimeMs, childCount: 0, canDrill: false, note: null,
                    });
                }
            }
        }
    }

    collected.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    const cat = CATEGORY_MAP[categoryKey];
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: [categoryKey, subKey],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: cat.label, path: [categoryKey] },
            { label: sub.label, path: [categoryKey, subKey] },
        ],
        isLeaf: collected.every(e => !e.canDrill),
        entries: collected,
    };
}

/**
 * chat sidecar 命名 infix(与 src/storage/engines/sidecar-naming.js:1 保持一致).
 */
const CHAT_SIDECAR_INFIX = '.luker-state.';

/**
 * 群组聊天虚拟条目的 key(在 chats category 下,表示 group chats/ 目录的聚合).
 * `__` 前后缀避免与真实 character dir 名撞车.
 */
const GROUP_CHATS_VIRTUAL_KEY = '__group_chats__';

/**
 * L2 · chats 类顶层:每 character 一行 + 群组聊天虚拟条目.
 * 按 sizeBytes 降序排.
 */
async function enumerateChatsCategory(userRoot) {
    const chatsDir = path.join(userRoot, 'chats');
    const groupChatsDir = path.join(userRoot, 'group chats');

    // 每 char = chats/<char>/ 子目录
    let charDirs = [];
    try {
        const raw = await fsPromises.readdir(chatsDir, { withFileTypes: true });
        charDirs = raw.filter(e => e.isDirectory()).map(e => e.name);
    } catch { /* 目录不存在 · charDirs 留空 */ }

    const charEntries = await Promise.all(charDirs.map(async (name) => {
        const abs = path.join(chatsDir, name);
        const { sizeBytes } = await walkDirSize(abs);
        // childCount = chat 主体数(排除 sidecar);chat 主体 = *.jsonl
        let raw = [];
        try { raw = await fsPromises.readdir(abs); } catch { /* empty */ }
        const chatCount = raw.filter(n => n.endsWith('.jsonl')).length;
        return {
            key: name,
            label: name,
            icon: 'user',
            kind: 'character-chat-group',
            sizeBytes,
            mtimeMs: null,
            childCount: chatCount,
            canDrill: chatCount > 0,
            note: null,
        };
    }));

    // 虚拟"群组聊天"条目
    const grpSize = await walkDirSize(groupChatsDir);
    let grpFiles = [];
    try {
        grpFiles = (await fsPromises.readdir(groupChatsDir)).filter(n => n.endsWith('.jsonl'));
    } catch { /* 目录不存在 · empty */ }
    const grpEntry = {
        key: GROUP_CHATS_VIRTUAL_KEY,
        label: 'Group Chats',
        icon: 'users',
        kind: 'group-chats-virtual',
        sizeBytes: grpSize.sizeBytes,
        mtimeMs: null,
        childCount: grpFiles.length,
        canDrill: grpFiles.length > 0,
        note: null,
    };

    const entries = [...charEntries, grpEntry].sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));

    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['chats'],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Chats', path: ['chats'] },
        ],
        isLeaf: false,
        entries,
    };
}

/**
 * L3 · 某 character 下 chat 文件列表(每 chat = chat 主体 + 该 chat 所有 sidecar 合计一行).
 */
export async function enumerateChatsCharacter(userRoot, charKey) {
    assertSafeSegment(charKey);
    const dirAbs = path.join(userRoot, 'chats', charKey);
    let raw;
    try {
        raw = await fsPromises.readdir(dirAbs, { withFileTypes: true });
    } catch {
        throw new StorageInspectorError('E_INVALID_PATH', `character not found: ${charKey}`);
    }

    // chat 主体 = *.jsonl(排除 sidecar;sidecar 是 *.luker-state.<ns>.json)
    const chatFiles = raw.filter(e => e.isFile() && e.name.endsWith('.jsonl'));
    const entries = await Promise.all(chatFiles.map(async (e) => {
        const abs = path.join(dirAbs, e.name);
        const baseName = e.name.slice(0, -'.jsonl'.length);
        const st = await fsPromises.stat(abs);
        // 找该 chat 的所有 sidecar
        const sidecarPrefix = `${baseName}${CHAT_SIDECAR_INFIX}`;
        const sidecars = raw.filter(x => x.isFile() && x.name.startsWith(sidecarPrefix) && x.name.endsWith('.json'));
        let sidecarTotal = 0;
        for (const s of sidecars) {
            const sst = await fsPromises.stat(path.join(dirAbs, s.name)).catch(() => null);
            if (sst) sidecarTotal += sst.size;
        }
        return {
            key: e.name,
            label: e.name,
            icon: 'comment',
            kind: 'chat-file',
            sizeBytes: st.size + sidecarTotal,
            mtimeMs: st.mtimeMs,
            childCount: 1 + sidecars.length,  // chat body(展开为 metadata+messages 计 1)+ N sidecar
            canDrill: true,
            note: null,
        };
    }));
    entries.sort((a, b) => b.sizeBytes - a.sizeBytes);

    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['chats', charKey],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Chats', path: ['chats'] },
            { label: charKey, path: ['chats', charKey] },
        ],
        isLeaf: false,
        entries,
    };
}

/**
 * L3 · 群组聊天虚拟条目下的每个 group chat(含同目录 sidecar 大小与数量).
 */
export async function enumerateGroupChats(userRoot) {
    const dirAbs = path.join(userRoot, 'group chats');
    let raw = [];
    try {
        raw = await fsPromises.readdir(dirAbs, { withFileTypes: true });
    } catch {
        raw = [];
    }
    const chatFiles = raw.filter(e => e.isFile() && e.name.endsWith('.jsonl'));
    const entries = await Promise.all(chatFiles.map(async (e) => {
        const abs = path.join(dirAbs, e.name);
        const baseName = e.name.slice(0, -'.jsonl'.length);
        const st = await fsPromises.stat(abs);
        const sidecarPrefix = `${baseName}${CHAT_SIDECAR_INFIX}`;
        const sidecars = raw.filter(x => x.isFile() && x.name.startsWith(sidecarPrefix) && x.name.endsWith('.json'));
        let sidecarTotal = 0;
        for (const s of sidecars) {
            const sst = await fsPromises.stat(path.join(dirAbs, s.name)).catch(() => null);
            if (sst) sidecarTotal += sst.size;
        }
        return {
            key: e.name,
            label: e.name,
            icon: 'comments',
            kind: 'chat-file',
            sizeBytes: st.size + sidecarTotal,
            mtimeMs: st.mtimeMs,
            childCount: 1 + sidecars.length,
            canDrill: true,
            note: null,
        };
    }));
    entries.sort((a, b) => b.sizeBytes - a.sizeBytes);

    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['chats', GROUP_CHATS_VIRTUAL_KEY],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Chats', path: ['chats'] },
            { label: 'Group Chats', path: ['chats', GROUP_CHATS_VIRTUAL_KEY] },
        ],
        isLeaf: false,
        entries,
    };
}

/**
 * 读 .jsonl 首行 byte 长度(不含 trailing \n)· 用于 chat metadata size 精确切分.
 * 用 stream 逐 chunk 累加字节计数 · 读到首行换行符即关闭流(O(1) 内存).
 */
export async function readFirstLineByteLen(absPath) {
    return new Promise((resolve, reject) => {
        const stream = createReadStream(absPath);
        let totalLen = 0;
        stream.on('data', (chunk) => {
            const nl = chunk.indexOf(0x0a);  // '\n' byte
            if (nl >= 0) {
                totalLen += nl;
                stream.destroy();
                resolve(totalLen);
                return;
            }
            totalLen += chunk.length;
        });
        stream.on('end', () => {
            resolve(totalLen);
        });
        stream.on('error', reject);
    });
}

/**
 * L4 · 单 chat 叶子:metadata(首行 JSON)+ messages(剩余行) + 每 sidecar 分列.
 * chatFileName 用于识别 basename 定位 sidecar;categoryPath 是完整钻取路径
 * (含 chatFileName 末段).
 */
export async function enumerateChatFile(chatAbsPath, chatFileName, categoryPath) {
    const st = await fsPromises.stat(chatAbsPath);
    const totalBytes = st.size;
    const firstLineLen = await readFirstLineByteLen(chatAbsPath);
    const metaSize = firstLineLen >= 0 ? firstLineLen : totalBytes;
    // messagesBytes = totalBytes - metaSize - 1(减去 metadata 行末尾那个 \n);
    // 首行读失败则 messages 视 0(整文件已进 metaSize).
    const messagesSize = firstLineLen >= 0 ? Math.max(0, totalBytes - firstLineLen - 1) : 0;

    const entries = [
        {
            key: '__metadata__',
            label: 'Chat Metadata',
            icon: 'gear',
            kind: 'chat-metadata',
            sizeBytes: metaSize,
            mtimeMs: st.mtimeMs,
            childCount: 0,
            canDrill: false,
            note: null,
        },
        {
            key: '__messages__',
            label: 'Messages',
            icon: 'comment-dots',
            kind: 'chat-messages',
            sizeBytes: messagesSize,
            mtimeMs: st.mtimeMs,
            childCount: 0,
            canDrill: false,
            note: null,
        },
    ];

    // sidecar 检测 · 只对 chats/<char>/*.jsonl 有效;group chats 无 sidecar
    const parentDir = path.dirname(chatAbsPath);
    const baseName = chatFileName.endsWith('.jsonl')
        ? chatFileName.slice(0, -'.jsonl'.length) : chatFileName;
    const sidecarPrefix = `${baseName}${CHAT_SIDECAR_INFIX}`;
    let siblings = [];
    try { siblings = await fsPromises.readdir(parentDir); } catch { /* group chats · empty */ }
    const sidecars = siblings.filter(n => n.startsWith(sidecarPrefix) && n.endsWith('.json'));
    for (const s of sidecars) {
        const sAbs = path.join(parentDir, s);
        const sSt = await fsPromises.stat(sAbs).catch(() => null);
        if (!sSt) continue;
        const ns = s.slice(sidecarPrefix.length, -'.json'.length);
        entries.push({
            key: s,
            label: ns,
            icon: 'database',
            kind: 'chat-sidecar',
            sizeBytes: sSt.size,
            mtimeMs: sSt.mtimeMs,
            childCount: 0,
            canDrill: false,
            note: null,
        });
    }
    entries.sort((a, b) => b.sizeBytes - a.sizeBytes);

    // breadcrumbs 由 categoryPath 反推
    const breadcrumbs = [
        { label: 'Storage', path: [] },
        { label: 'Chats', path: ['chats'] },
    ];
    if (categoryPath[1] === GROUP_CHATS_VIRTUAL_KEY) {
        breadcrumbs.push({ label: 'Group Chats', path: ['chats', GROUP_CHATS_VIRTUAL_KEY] });
    } else {
        breadcrumbs.push({ label: categoryPath[1], path: ['chats', categoryPath[1]] });
    }
    breadcrumbs.push({ label: chatFileName, path: categoryPath });

    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: categoryPath,
        breadcrumbs,
        isLeaf: true,
        entries,
    };
}

/**
 * character sidecar 命名 infix(与 src/characters/state.js 保持一致).
 * 注意与 chat sidecar `.luker-state.` 不同 · 别混.
 */
const CHARACTER_SIDECAR_INFIX = '.state.';

/**
 * L2 · characters 类顶层:每 character 一行(卡 + sprites + sidecar 合计).
 * 一个 character 定义 = characters/<name>.png 存在;其 sprites 在 characters/<name>/,
 * 其 sidecar 是 characters/<name>.state.<ns>.json.
 * 按 sizeBytes 降序排.
 */
async function enumerateCharactersCategory(userRoot) {
    const charsDir = path.join(userRoot, 'characters');
    let raw = [];
    try {
        raw = await fsPromises.readdir(charsDir, { withFileTypes: true });
    } catch { /* 目录不存在 · empty */ }

    // 卡 = *.png 文件;取 name(不含 .png)作为 char key
    const cardFiles = raw.filter(e => e.isFile() && e.name.endsWith('.png'));

    const entries = await Promise.all(cardFiles.map(async (cf) => {
        const charKey = cf.name.slice(0, -'.png'.length);
        const cardAbs = path.join(charsDir, cf.name);
        const cardSt = await fsPromises.stat(cardAbs);

        // sprites 目录:characters/<charKey>/
        const spritesAbs = path.join(charsDir, charKey);
        const { sizeBytes: spritesSize, childCount: spritesCount } = await walkDirSize(spritesAbs);

        // sidecar:characters/<charKey>.state.<ns>.json
        const sidecarPrefix = `${charKey}${CHARACTER_SIDECAR_INFIX}`;
        const sidecarFiles = raw.filter(e =>
            e.isFile() && e.name.startsWith(sidecarPrefix) && e.name.endsWith('.json'));
        let sidecarSize = 0;
        for (const s of sidecarFiles) {
            const sSt = await fsPromises.stat(path.join(charsDir, s.name)).catch(() => null);
            if (sSt) sidecarSize += sSt.size;
        }

        return {
            key: charKey,
            label: charKey,
            icon: 'user',
            kind: 'character-group',
            sizeBytes: cardSt.size + spritesSize + sidecarSize,
            mtimeMs: cardSt.mtimeMs,
            childCount: 1 + (spritesCount > 0 ? 1 : 0) + sidecarFiles.length,
            canDrill: true,
            note: null,
        };
    }));
    entries.sort((a, b) => b.sizeBytes - a.sizeBytes);

    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['characters'],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Characters', path: ['characters'] },
        ],
        isLeaf: false,
        entries,
    };
}

/**
 * L3 叶子 · 单 character 详情:卡 + 表情图(合并一行)+ 每 sidecar ns 一行.
 * sprites 按 spec 合并为单行 · 不再钻(canDrill:false).
 */
export async function enumerateCharacterDetail(userRoot, charKey) {
    assertSafeSegment(charKey);
    const charsDir = path.join(userRoot, 'characters');
    const cardAbs = path.join(charsDir, `${charKey}.png`);
    const cardSt = await fsPromises.stat(cardAbs).catch(() => null);
    if (!cardSt) {
        throw new StorageInspectorError('E_INVALID_PATH', `character not found: ${charKey}`);
    }

    const entries = [{
        key: `${charKey}.png`,
        label: `${charKey}.png`,
        icon: 'image',
        kind: 'character-card',
        sizeBytes: cardSt.size,
        mtimeMs: cardSt.mtimeMs,
        childCount: 0,
        canDrill: false,
        note: null,
    }];

    // Sprites 聚合成一行
    const spritesAbs = path.join(charsDir, charKey);
    const { sizeBytes: spritesSize, childCount: spritesCount } = await walkDirSize(spritesAbs);
    if (spritesCount > 0) {
        entries.push({
            key: '__sprites__',
            label: 'Sprites',
            labelSuffix: ` (${spritesCount})`,
            icon: 'images',
            kind: 'character-sprites',
            sizeBytes: spritesSize,
            mtimeMs: null,
            childCount: spritesCount,
            canDrill: false,  // 按 spec: 合并一行不再钻
            note: null,
        });
    }

    // Sidecars · 每个 ns 一行
    let raw = [];
    try { raw = await fsPromises.readdir(charsDir); } catch { /* empty */ }
    const sidecarPrefix = `${charKey}${CHARACTER_SIDECAR_INFIX}`;
    const sidecarFiles = raw.filter(n => n.startsWith(sidecarPrefix) && n.endsWith('.json'));
    for (const s of sidecarFiles) {
        const sAbs = path.join(charsDir, s);
        const sSt = await fsPromises.stat(sAbs).catch(() => null);
        if (!sSt) continue;
        const ns = s.slice(sidecarPrefix.length, -'.json'.length);
        entries.push({
            key: s,
            label: ns,
            icon: 'database',
            kind: 'character-sidecar',
            sizeBytes: sSt.size,
            mtimeMs: sSt.mtimeMs,
            childCount: 0,
            canDrill: false,
            note: null,
        });
    }
    entries.sort((a, b) => b.sizeBytes - a.sizeBytes);

    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['characters', charKey],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Characters', path: ['characters'] },
            { label: charKey, path: ['characters', charKey] },
        ],
        isLeaf: true,
        entries,
    };
}

/**
 * L2 · other 类:显式条目 + secrets.json 标 sensitive.
 * 每一条来自 CATEGORY_MAP.other.includes;顺序按 taxonomy 定义(最终 sizeBytes desc 排序).
 * other 是叶子(isLeaf:true) · 不再钻.
 *
 * 分类语义:
 * - dir:  用 walkDirSize · 空目录跳过
 * - file(!sensitive): 用 statFileSize · 不存在跳过
 * - file(sensitive):  即使 size=0 也显示 · kind='sensitive-blob' + icon='lock' + canDrill:false
 * - glob: 用 walkGlob · 每个匹配一行
 */
async function enumerateOtherCategory(userRoot) {
    const cat = CATEGORY_MAP.other;
    const entries = [];
    for (const inc of cat.includes) {
        if (inc.kind === 'dir') {
            const abs = path.join(userRoot, inc.rel);
            const { sizeBytes, childCount } = await walkDirSize(abs);
            if (sizeBytes === 0 && childCount === 0) continue;  // 不存在或空 · 跳过
            const st = await fsPromises.stat(abs).catch(() => null);
            entries.push({
                key: inc.rel,
                label: inc.rel,
                icon: 'folder',
                kind: 'directory',
                sizeBytes,
                mtimeMs: st?.mtimeMs ?? null,
                childCount,
                canDrill: false,  // other 是叶子 · 目录也不再钻
                note: null,
            });
        } else if (inc.kind === 'file') {
            const abs = path.join(userRoot, inc.rel);
            const { sizeBytes, mtimeMs } = await statFileSize(abs);
            if (sizeBytes === 0 && !inc.sensitive) continue;  // 非敏感不存在跳过 · 敏感即使 0 也显示
            if (inc.sensitive) {
                entries.push({
                    key: inc.rel,
                    label: inc.rel,
                    icon: 'lock',
                    kind: 'sensitive-blob',
                    sizeBytes,
                    mtimeMs,
                    childCount: 0,
                    canDrill: false,
                    note: 'Contains API keys · not inspectable',
                });
            } else {
                entries.push({
                    key: inc.rel,
                    label: inc.rel,
                    icon: 'file',
                    kind: 'file',
                    sizeBytes,
                    mtimeMs,
                    childCount: 0,
                    canDrill: false,
                    note: null,
                });
            }
        } else if (inc.kind === 'glob') {
            const parent = path.dirname(path.join(userRoot, inc.rel));
            const pat = path.basename(inc.rel);
            const r = await walkGlob(parent, pat);
            for (const m of r.matched) {
                entries.push({
                    key: m.name,
                    label: m.name,
                    icon: 'file',
                    kind: 'file',
                    sizeBytes: m.size,
                    mtimeMs: m.mtimeMs,
                    childCount: 0,
                    canDrill: false,
                    note: null,
                });
            }
        }
    }
    entries.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));

    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['other'],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Other', path: ['other'] },
        ],
        isLeaf: true,
        entries,
    };
}

/**
 * Top-level dispatcher · endpoint 唯一入口.
 * 校验 path · 拦截敏感文件深入 · 分派到具体 enumerator.
 *
 * @param {string} userRoot — data/<handle>/ 绝对路径
 * @param {string[]} pathArr — 前端传来的 opaque path 数组(每段字符串)
 * @param {{target, user, adminSettings}} opts — user + adminSettings 只在 L0(root)使用
 * @returns {Promise<object>} InspectorResponse
 * @throws {StorageInspectorError} E_INVALID_PATH · E_NOT_INSPECTABLE
 */
export async function resolvePath(userRoot, pathArr, opts) {
    if (!Array.isArray(pathArr)) {
        throw new StorageInspectorError('E_INVALID_PATH', 'path must be an array');
    }
    // 每段 sanitize · 但允许双下划线虚拟 key(__group_chats__ / __metadata__ / __messages__ / __sprites__)
    // 虚拟 key 由 enumerator 自造 · 用户点击相关行时前端回传 · 不映射到 fs 段
    for (const seg of pathArr) {
        if (typeof seg === 'string' && /^__[a-z_]+__$/.test(seg)) continue;
        assertSafeSegment(seg);
    }
    // 敏感文件深入拦截 · 若中间段命中 SENSITIVE_ROOT_FILES 且后续还有段 → 拒
    for (let i = 0; i < pathArr.length - 1; i++) {
        if (SENSITIVE_ROOT_FILES.has(pathArr[i])) {
            throw new StorageInspectorError('E_NOT_INSPECTABLE',
                `sensitive file ${pathArr[i]} cannot be drilled into`);
        }
    }

    const signal = opts?.signal ?? null;
    throwIfAborted(signal);
    const dbContext = resolveActiveDbContext(opts);

    // Dispatch
    if (pathArr.length === 0) {
        return enumerateRoot(userRoot, opts.user, opts.adminSettings, {
            signal,
            engine: opts?.engine,
            handle: opts?.handle ?? opts?.user?.handle ?? opts?.target?.handle ?? null,
        });
    }
    const [categoryKey, ...deeper] = pathArr;

    if (deeper.length === 0) {
        return enumerateCategory(userRoot, categoryKey, {
            engine: opts?.engine,
            handle: opts?.handle ?? opts?.user?.handle ?? opts?.target?.handle ?? null,
        });
    }

    // chats:['chats', charKey, chatFileName?] 最大深度 3
    if (categoryKey === 'chats') {
        const [charKey, chatFileName, ...rest] = deeper;
        if (rest.length > 0) {
            throw new StorageInspectorError('E_INVALID_PATH', 'chats path max depth = 3');
        }
        if (dbContext) {
            if (charKey === GROUP_CHATS_VIRTUAL_KEY) {
                if (!chatFileName) return enumerateGroupChatsDb(dbContext);
                return enumerateChatFileDb(dbContext, null, chatFileName, ['chats', GROUP_CHATS_VIRTUAL_KEY, chatFileName], true);
            }
            if (!chatFileName) return enumerateChatsCharacterDb(dbContext, charKey);
            return enumerateChatFileDb(dbContext, charKey, chatFileName, ['chats', charKey, chatFileName], false);
        }
        if (charKey === GROUP_CHATS_VIRTUAL_KEY) {
            if (!chatFileName) return enumerateGroupChats(userRoot);
            const abs = path.join(userRoot, 'group chats', chatFileName);
            return enumerateChatFile(abs, chatFileName, ['chats', GROUP_CHATS_VIRTUAL_KEY, chatFileName]);
        }
        if (!chatFileName) return enumerateChatsCharacter(userRoot, charKey);
        const abs = path.join(userRoot, 'chats', charKey, chatFileName);
        return enumerateChatFile(abs, chatFileName, ['chats', charKey, chatFileName]);
    }

    // characters:['characters', charKey] 最大深度 2
    if (categoryKey === 'characters') {
        const [charKey, ...rest] = deeper;
        if (rest.length > 0) {
            throw new StorageInspectorError('E_INVALID_PATH', 'characters path max depth = 2');
        }
        return enumerateCharacterDetail(userRoot, charKey);
    }

    // other L2 已是叶子 · 不允许再钻
    if (categoryKey === 'other') {
        throw new StorageInspectorError('E_INVALID_PATH', 'other category is a leaf');
    }

    // grouped(images/attachments/presets/backups) · L3 = enumerateSubDir ·
    // 更深一段 = 深入该 sub 的单 rel 目录(多 rel / glob / files 子类保持叶子)
    if (GROUPED_L2[categoryKey]) {
        const [subKey, ...rest] = deeper;
        const sub = GROUPED_L2[categoryKey].find(s => s.key === subKey);
        if (!sub) {
            throw new StorageInspectorError('E_INVALID_PATH', `unknown sub-dir: ${subKey}`);
        }
        if (rest.length === 0) {
            if (categoryKey === 'presets' && dbContext) {
                return enumeratePresetSubDirDb(userRoot, subKey, dbContext);
            }
            return enumerateSubDir(userRoot, categoryKey, subKey);
        }
        if (!sub.rel || sub.rels || sub.globs || sub.files) {
            throw new StorageInspectorError('E_INVALID_PATH', `${categoryKey}/${subKey} has no drilldown`);
        }
        return enumerateDirAtPath(userRoot, sub.rel, rest, categoryKey, { label: sub.label, key: subKey });
    }

    // simple category(worlds/extensions/vectors) · L2 行里的目录可继续深入
    if (CATEGORY_MAP[categoryKey]) {
        const cat = CATEGORY_MAP[categoryKey];
        const dirInc = cat.includes.find(i => i.kind === 'dir');
        if (!dirInc) {
            throw new StorageInspectorError('E_INVALID_PATH', `category ${categoryKey} has no dir include`);
        }
        return enumerateDirAtPath(userRoot, dirInc.rel, deeper, categoryKey, null);
    }

    // 未知 category · assertSafeSegment 已过 · 但 taxonomy 不认
    throw new StorageInspectorError('E_INVALID_PATH', `unknown category: ${categoryKey}`);
}

/**
 * 聚合视图 L0 · 遍历所有 users × 10 类别求和。
 * 每 user × 每类通过 computeCategorySizeWithTimeout(见前文)包时限,
 * 单类超时返回 null · 汇总时视为 0 · 不影响其它类别。
 *
 * 返回的 InspectorResponse.target = { type:'aggregate', handle:null };
 * quota.usedBytes 是全 user 全类总和,quotaBytes 恒为 null(聚合无单一配额);
 * entries 恒 10 条(与 CATEGORIES 一一对应),canDrill 仅在 sizeBytes>0 时 true。
 *
 * @param {Array<{handle:string, root:string}>} users
 * @param {object} adminSettings — 保留形参供未来扩展(如按 admin 阈值过滤);当前实现不消费
 * @returns {Promise<object>} InspectorResponse
 */
export async function enumerateAggregateRoot(users, adminSettings, opts = {}) {
    const signal = opts?.signal ?? null;
    throwIfAborted(signal);
    // downstream-limit(os-fd): bounds concurrent directory walks to 20 * 10 = 200 to stay well under default POSIX ulimit -n 1024
    const CONCURRENCY = 20;
    const tasks = [];
    for (const u of users) {
        const dbContext = resolveActiveDbContext({ engine: opts?.engine, handle: u.handle });
        const dbUsage = dbContext ? await dbContext.engine.getUserStorageUsage(dbContext.handle) : null;
        const excludeSqliteDbFiles = dbContext?.engine?.kind === 'sqlite';
        for (const cat of CATEGORIES) {
            tasks.push(async () => {
                const { sizeBytes } = await computeCategorySize(u.root, cat, {
                    dbUsage,
                    excludeSqliteDbFiles,
                    signal,
                });
                return { handle: u.handle, catKey: cat.key, sizeBytes };
            });
        }
    }
    const results = await runWithConcurrency(tasks, CONCURRENCY);

    const catTotals = Object.fromEntries(CATEGORIES.map(c => [c.key, 0]));
    for (const r of results) catTotals[r.catKey] += r.sizeBytes;
    const usedBytes = Object.values(catTotals).reduce((s, v) => s + v, 0);

    const entries = CATEGORIES.map(cat => ({
        key: cat.key,
        label: cat.label,
        icon: cat.icon,
        kind: 'category',
        sizeBytes: catTotals[cat.key],
        mtimeMs: null,
        childCount: users.length,
        canDrill: catTotals[cat.key] > 0,
        note: null,
    }));

    return {
        target: { type: 'aggregate', handle: null },
        quota: { usedBytes, quotaBytes: null, over: false },
        path: [],
        breadcrumbs: [{ label: 'Storage · All Users', path: [] }],
        isLeaf: false,
        entries,
    };
}

/**
 * 聚合视图 L1 · 某类别下按用户 top 排列(size desc · 零 size 过滤)。
 *
 * 返回的 entries[].kind = 'aggregate-user-row',key/label 是用户 handle;
 * canDrill 恒 true(前端点击会跳到该用户的 Inspector 定位到该类别)。
 * 未知 categoryKey 抛 StorageInspectorError(E_INVALID_PATH)。
 *
 * @param {Array<{handle:string, root:string}>} users
 * @param {string} categoryKey
 * @returns {Promise<object>} InspectorResponse
 */
export async function enumerateAggregateCategory(users, categoryKey, opts = {}) {
    const signal = opts?.signal ?? null;
    throwIfAborted(signal);
    const cat = CATEGORY_MAP[categoryKey];
    if (!cat) {
        throw new StorageInspectorError('E_INVALID_PATH', `unknown category: ${categoryKey}`);
    }
    const userSizes = await Promise.all(users.map(async (u) => {
        const dbContext = resolveActiveDbContext({ engine: opts?.engine, handle: u.handle });
        const dbUsage = dbContext ? await dbContext.engine.getUserStorageUsage(dbContext.handle) : null;
        const excludeSqliteDbFiles = dbContext?.engine?.kind === 'sqlite';
        const { sizeBytes } = await computeCategorySize(u.root, cat, {
            dbUsage,
            excludeSqliteDbFiles,
            signal,
        });
        return { handle: u.handle, sizeBytes };
    }));
    const entries = userSizes
        .filter(x => x.sizeBytes > 0)
        .sort((a, b) => b.sizeBytes - a.sizeBytes)
        .map(x => ({
            key: x.handle,
            label: x.handle,
            icon: 'user',
            kind: 'aggregate-user-row',
            sizeBytes: x.sizeBytes,
            mtimeMs: null,
            childCount: 1,
            canDrill: true,   // 点击 = 跳转到该 user 的 Inspector 定位到该类别
            note: null,
        }));
    return {
        target: { type: 'aggregate', handle: null },
        quota: null,
        path: [categoryKey],
        breadcrumbs: [
            { label: 'Storage · All Users', path: [] },
            { label: cat.label, path: [categoryKey] },
        ],
        isLeaf: false,
        entries,
    };
}

async function enumerateChatsCategoryDb({ engine, handle }) {
    const dbUsage = await engine.getUserStorageUsage(handle);
    const charEntries = dbUsage.chats.soloByCharDir.map(item => ({
        key: item.charDir,
        label: item.charDir,
        icon: 'user',
        kind: 'character-chat-group',
        sizeBytes: item.sizeBytes,
        mtimeMs: item.mtimeMs,
        childCount: item.chatCount,
        canDrill: item.chatCount > 0,
        note: null,
    }));
    const grpEntry = {
        key: GROUP_CHATS_VIRTUAL_KEY,
        label: 'Group Chats',
        icon: 'users',
        kind: 'group-chats-virtual',
        sizeBytes: dbUsage.chats.groupChats.sizeBytes,
        mtimeMs: dbUsage.chats.groupChats.mtimeMs,
        childCount: dbUsage.chats.groupChats.chatCount,
        canDrill: dbUsage.chats.groupChats.chatCount > 0,
        note: null,
    };
    const entries = [...charEntries, grpEntry].sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['chats'],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Chats', path: ['chats'] },
        ],
        isLeaf: false,
        entries,
    };
}

function chatStorageBytes(chat) {
    const header = chatHeaderWithIntegrity({
        header: chat?.header ?? {},
        integrity: chat?.integrity ?? chat?.header?.chat_metadata?.integrity ?? '',
    });
    const headerBytes = jsonUtf8Bytes(header);
    const body = Array.isArray(chat?.body) ? chat.body : [];
    let messagesBytes = 0;
    for (const msg of body) {
        messagesBytes += jsonUtf8Bytes(msg);
    }
    return { headerBytes, messagesBytes, totalBytes: headerBytes + messagesBytes };
}

function worldStorageBytes(doc) {
    const split = splitWorldDocument(doc);
    let total = Buffer.byteLength(split.metaJson, 'utf8');
    for (const entry of split.entries) {
        total += Buffer.byteLength(entry.docJson, 'utf8');
    }
    return total;
}

async function computeChatEntryBytes(tx, key, full) {
    let sizeBytes = chatStorageBytes(full).totalBytes;
    const namespaces = await tx.listChatStateNamespaces(key);
    for (const ns of namespaces) {
        const stateDoc = await tx.getChatState(key, ns);
        if (stateDoc !== null && stateDoc !== undefined) {
            sizeBytes += jsonUtf8Bytes(stateDoc);
        }
    }
    return { sizeBytes, stateCount: namespaces.length };
}

async function enumerateChatsCharacterDb({ engine, handle }, charKey) {
    assertSafeSegment(charKey);
    const entries = await engine.withTransaction(handle, async (tx) => {
        const list = await tx.listResources({ kind: 'chat', handle, charDir: charKey, isGroup: false });
        if (list.length === 0) {
            throw new StorageInspectorError('E_INVALID_PATH', `character not found: ${charKey}`);
        }
        const out = [];
        for (const item of list) {
            const full = await tx.getResource(item.key);
            if (!full) continue;
            const { sizeBytes, stateCount } = await computeChatEntryBytes(tx, item.key, full);
            out.push({
                key: item.key.name,
                label: item.key.name,
                icon: 'comment',
                kind: 'chat-file',
                sizeBytes,
                mtimeMs: full.updatedAt ?? null,
                childCount: 1 + stateCount,
                canDrill: true,
                note: null,
            });
        }
        return out;
    });
    entries.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['chats', charKey],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Chats', path: ['chats'] },
            { label: charKey, path: ['chats', charKey] },
        ],
        isLeaf: false,
        entries,
    };
}

async function enumerateGroupChatsDb({ engine, handle }) {
    const entries = await engine.withTransaction(handle, async (tx) => {
        const list = await tx.listResources({ kind: 'chat', handle, isGroup: true });
        const out = [];
        for (const item of list) {
            const full = await tx.getResource(item.key);
            if (!full) continue;
            const { sizeBytes, stateCount } = await computeChatEntryBytes(tx, item.key, full);
            out.push({
                key: item.key.name,
                label: item.key.name,
                icon: 'comments',
                kind: 'chat-file',
                sizeBytes,
                mtimeMs: full.updatedAt ?? null,
                childCount: 1 + stateCount,
                canDrill: true,
                note: null,
            });
        }
        return out;
    });
    entries.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['chats', GROUP_CHATS_VIRTUAL_KEY],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Chats', path: ['chats'] },
            { label: 'Group Chats', path: ['chats', GROUP_CHATS_VIRTUAL_KEY] },
        ],
        isLeaf: false,
        entries,
    };
}

async function enumerateChatFileDb({ engine, handle }, charKey, chatName, categoryPath, isGroup) {
    const entries = await engine.withTransaction(handle, async (tx) => {
        let chatKey;
        if (isGroup) {
            const groupList = await tx.listResources({ kind: 'chat', handle, isGroup: true });
            const matched = groupList.find(item => item.key.name === chatName);
            if (!matched) {
                throw new StorageInspectorError('E_INVALID_PATH', `chat not found: ${chatName}`);
            }
            chatKey = matched.key;
        } else {
            chatKey = { kind: 'chat', handle, charDir: charKey, name: chatName, isGroup: false };
        }
        const chat = await tx.getResource(chatKey);
        if (!chat) {
            throw new StorageInspectorError('E_INVALID_PATH', `chat not found: ${chatName}`);
        }
        const { headerBytes, messagesBytes } = chatStorageBytes(chat);
        const out = [
            {
                key: '__metadata__',
                label: 'Chat Metadata',
                icon: 'gear',
                kind: 'chat-metadata',
                sizeBytes: headerBytes,
                mtimeMs: chat.updatedAt ?? null,
                childCount: 0,
                canDrill: false,
                note: null,
            },
            {
                key: '__messages__',
                label: 'Messages',
                icon: 'comment-dots',
                kind: 'chat-messages',
                sizeBytes: messagesBytes,
                mtimeMs: chat.updatedAt ?? null,
                childCount: 0,
                canDrill: false,
                note: null,
            },
        ];
        const namespaces = await tx.listChatStateNamespaces(chatKey);
        for (const ns of namespaces) {
            const stateDoc = await tx.getChatState(chatKey, ns);
            if (stateDoc === null || stateDoc === undefined) continue;
            out.push({
                key: ns,
                label: ns,
                icon: 'database',
                kind: 'chat-sidecar',
                sizeBytes: jsonUtf8Bytes(stateDoc),
                mtimeMs: null,
                childCount: 0,
                canDrill: false,
                note: null,
            });
        }
        return out;
    });
    entries.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    const breadcrumbs = [
        { label: 'Storage', path: [] },
        { label: 'Chats', path: ['chats'] },
        isGroup
            ? { label: 'Group Chats', path: ['chats', GROUP_CHATS_VIRTUAL_KEY] }
            : { label: categoryPath[1], path: ['chats', categoryPath[1]] },
        { label: chatName, path: categoryPath },
    ];
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: categoryPath,
        breadcrumbs,
        isLeaf: true,
        entries,
    };
}

async function enumerateWorldsCategoryDb({ engine, handle }) {
    const entries = await engine.withTransaction(handle, async (tx) => {
        const names = await tx.listWorldNames(handle);
        const out = [];
        for (const name of names) {
            const doc = await tx.getResource({ kind: 'world', handle, name });
            if (doc === null || doc === undefined) continue;
            out.push({
                key: name,
                label: name,
                icon: 'file',
                kind: 'file',
                sizeBytes: worldStorageBytes(doc),
                mtimeMs: null,
                childCount: 0,
                canDrill: false,
                note: null,
            });
        }
        return out;
    });
    entries.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['worlds'],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Worldbooks', path: ['worlds'] },
        ],
        isLeaf: true,
        entries,
    };
}

async function enumeratePresetsCategoryDb(userRoot, { engine, handle }) {
    const dbUsage = await engine.getUserStorageUsage(handle);
    let backupSizeBytes = 0;
    let backupCount = 0;
    for (const pat of MAIN_SETTINGS_BACKUP_GLOBS) {
        const r = await walkGlob(userRoot, pat);
        backupSizeBytes += r.sizeBytes;
        backupCount += r.matched.length;
    }
    const defs = [
        {
            key: 'api-presets',
            label: 'API Presets',
            sizeBytes: dbUsage.presets.apiPresets.sizeBytes,
            mtimeMs: dbUsage.presets.apiPresets.mtimeMs,
            childCount: dbUsage.presets.apiPresets.count,
            canDrill: dbUsage.presets.apiPresets.count > 0 || dbUsage.presets.apiPresets.sizeBytes > 0,
        },
        {
            key: 'ui-elements',
            label: 'UI Elements',
            sizeBytes: dbUsage.presets.uiElements.sizeBytes,
            mtimeMs: dbUsage.presets.uiElements.mtimeMs,
            childCount: dbUsage.presets.uiElements.count,
            canDrill: dbUsage.presets.uiElements.count > 0,
        },
        {
            key: 'instruct-templates',
            label: 'Instruct Templates',
            sizeBytes: dbUsage.presets.instructTemplates.sizeBytes,
            mtimeMs: dbUsage.presets.instructTemplates.mtimeMs,
            childCount: dbUsage.presets.instructTemplates.count,
            canDrill: dbUsage.presets.instructTemplates.count > 0 || dbUsage.presets.instructTemplates.sizeBytes > 0,
        },
        {
            key: 'main-settings',
            label: 'Main Settings',
            sizeBytes: dbUsage.presets.mainSettings.sizeBytes + backupSizeBytes,
            mtimeMs: dbUsage.presets.mainSettings.mtimeMs,
            childCount: (dbUsage.presets.mainSettings.exists ? 1 : 0) + backupCount,
            canDrill: dbUsage.presets.mainSettings.exists || backupCount > 0,
        },
    ];
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['presets'],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Presets & Settings', path: ['presets'] },
        ],
        isLeaf: false,
        entries: defs.map(d => ({
            key: d.key,
            label: d.label,
            icon: 'folder',
            kind: 'sub-dir',
            sizeBytes: d.sizeBytes,
            mtimeMs: d.mtimeMs,
            childCount: d.childCount,
            canDrill: d.canDrill,
            note: null,
        })),
    };
}

async function enumeratePresetSubDirDb(userRoot, subKey, { engine, handle }) {
    const sub = GROUPED_L2.presets.find(s => s.key === subKey);
    if (!sub) {
        throw new StorageInspectorError('E_INVALID_PATH', `unknown sub-dir: ${subKey}`);
    }
    const collected = [];
    if (subKey === 'api-presets' || subKey === 'instruct-templates') {
        const dirKeys = subKey === 'api-presets' ? API_PRESET_DIR_KEYS : INSTRUCT_PRESET_DIR_KEYS;
        await engine.withTransaction(handle, async (tx) => {
            for (const dirKey of dirKeys) {
                const presets = await tx.listResources({ kind: 'preset', handle, dirKey });
                for (const entry of presets) {
                    const name = entry.key.name;
                    const doc = await tx.getResource(entry.key);
                    if (doc === null || doc === undefined) continue;
                    collected.push({
                        key: name,
                        label: `${dirKey}/${name}`,
                        icon: 'file',
                        kind: 'file',
                        sizeBytes: jsonUtf8Bytes(doc),
                        mtimeMs: null,
                        childCount: 0,
                        canDrill: false,
                        note: null,
                    });
                }
                const stateRecords = await tx.listPresetStateRecords({ handle, dirKey });
                for (const rec of stateRecords) {
                    const stateDoc = await tx.getPresetState({ kind: 'preset', handle, dirKey, name: rec.name }, rec.namespace);
                    if (stateDoc === null || stateDoc === undefined) continue;
                    const sidecarName = `${rec.name}${CHAT_SIDECAR_INFIX}${rec.namespace}.json`;
                    collected.push({
                        key: sidecarName,
                        label: `${dirKey}/${sidecarName}`,
                        icon: 'file',
                        kind: 'file',
                        sizeBytes: jsonUtf8Bytes(stateDoc),
                        mtimeMs: null,
                        childCount: 0,
                        canDrill: false,
                        note: null,
                    });
                }
            }
        });
    } else if (subKey === 'ui-elements') {
        await engine.withTransaction(handle, async (tx) => {
            for (const bucket of UI_ELEMENT_BUCKETS) {
                const docs = await tx.listResources({ kind: 'named-doc', handle, bucket });
                for (const entry of docs) {
                    const name = entry.key.name;
                    const doc = await tx.getResource(entry.key);
                    if (doc === null || doc === undefined) continue;
                    collected.push({
                        key: name,
                        label: `${bucket}/${name}`,
                        icon: 'file',
                        kind: 'file',
                        sizeBytes: jsonUtf8Bytes(doc),
                        mtimeMs: null,
                        childCount: 0,
                        canDrill: false,
                        note: null,
                    });
                }
            }
        });
    } else if (subKey === 'main-settings') {
        const dbUsage = await engine.getUserStorageUsage(handle);
        if (dbUsage.presets.mainSettings.exists) {
            collected.push({
                key: 'settings.json',
                label: 'settings.json',
                icon: 'file',
                kind: 'file',
                sizeBytes: dbUsage.presets.mainSettings.sizeBytes,
                mtimeMs: dbUsage.presets.mainSettings.mtimeMs,
                childCount: 0,
                canDrill: false,
                note: null,
            });
        }
        for (const pat of MAIN_SETTINGS_BACKUP_GLOBS) {
            const r = await walkGlob(userRoot, pat);
            for (const m of r.matched) {
                collected.push({
                    key: m.name,
                    label: m.name,
                    icon: 'file',
                    kind: 'file',
                    sizeBytes: m.size,
                    mtimeMs: m.mtimeMs,
                    childCount: 0,
                    canDrill: false,
                    note: null,
                });
            }
        }
    }
    collected.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['presets', subKey],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Presets & Settings', path: ['presets'] },
            { label: sub.label, path: ['presets', subKey] },
        ],
        isLeaf: true,
        entries: collected,
    };
}

async function enumerateOtherCategoryDb(userRoot, { engine, handle }) {
    const dbUsage = await engine.getUserStorageUsage(handle);
    const excludeSqliteDbFiles = engine.kind === 'sqlite';
    const entries = [];
    if (dbUsage.other.groups.count > 0) {
        entries.push({
            key: 'groups',
            label: 'groups',
            icon: 'folder',
            kind: 'directory',
            sizeBytes: dbUsage.other.groups.sizeBytes,
            mtimeMs: dbUsage.other.groups.mtimeMs,
            childCount: dbUsage.other.groups.count,
            canDrill: false,
            note: null,
        });
    }
    if (dbUsage.other.globalStates.count > 0) {
        entries.push({
            key: 'states',
            label: 'states',
            icon: 'folder',
            kind: 'directory',
            sizeBytes: dbUsage.other.globalStates.sizeBytes,
            mtimeMs: dbUsage.other.globalStates.mtimeMs,
            childCount: dbUsage.other.globalStates.count,
            canDrill: false,
            note: null,
        });
    }
    if (dbUsage.other.stats.exists) {
        entries.push({
            key: 'stats.json',
            label: 'stats.json',
            icon: 'file',
            kind: 'file',
            sizeBytes: dbUsage.other.stats.sizeBytes,
            mtimeMs: dbUsage.other.stats.mtimeMs,
            childCount: 0,
            canDrill: false,
            note: null,
        });
    }
    for (const inc of CATEGORY_MAP.other.includes) {
        if (DB_OWNED_OTHER_RELS.has(inc.rel)) continue;
        if (inc.kind === 'dir') {
            const abs = path.join(userRoot, inc.rel);
            const { sizeBytes, childCount } = await walkDirSize(abs);
            if (sizeBytes === 0 && childCount === 0) continue;
            const st = await fsPromises.stat(abs).catch(() => null);
            entries.push({
                key: inc.rel,
                label: inc.rel,
                icon: 'folder',
                kind: 'directory',
                sizeBytes,
                mtimeMs: st?.mtimeMs ?? null,
                childCount,
                canDrill: false,
                note: null,
            });
        } else if (inc.kind === 'file') {
            const abs = path.join(userRoot, inc.rel);
            const { sizeBytes, mtimeMs } = await statFileSize(abs);
            if (sizeBytes === 0 && !inc.sensitive) continue;
            if (inc.sensitive) {
                entries.push({
                    key: inc.rel,
                    label: inc.rel,
                    icon: 'lock',
                    kind: 'sensitive-blob',
                    sizeBytes,
                    mtimeMs,
                    childCount: 0,
                    canDrill: false,
                    note: 'Contains API keys · not inspectable',
                });
            } else {
                entries.push({
                    key: inc.rel,
                    label: inc.rel,
                    icon: 'file',
                    kind: 'file',
                    sizeBytes,
                    mtimeMs,
                    childCount: 0,
                    canDrill: false,
                    note: null,
                });
            }
        } else if (inc.kind === 'glob') {
            const parent = path.dirname(path.join(userRoot, inc.rel));
            const pat = path.basename(inc.rel);
            const r = await walkGlob(parent, pat, {
                excludeNames: excludeSqliteDbFiles ? SQLITE_ROOT_DB_FILES : null,
            });
            for (const m of r.matched) {
                entries.push({
                    key: m.name,
                    label: m.name,
                    icon: 'file',
                    kind: 'file',
                    sizeBytes: m.size,
                    mtimeMs: m.mtimeMs,
                    childCount: 0,
                    canDrill: false,
                    note: null,
                });
            }
        }
    }
    entries.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return {
        target: { type: 'self', handle: null },
        quota: null,
        path: ['other'],
        breadcrumbs: [
            { label: 'Storage', path: [] },
            { label: 'Other', path: ['other'] },
        ],
        isLeaf: true,
        entries,
    };
}

/**
 * 简易并发 pool · 避免 p-limit 依赖。
 * task 抛异常 → Promise.all 拒 · 上层看到 · 不静默(遵项目规: 不写兜底)。
 *
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
async function runWithConcurrency(tasks, limit) {
    const results = [];
    let idx = 0;
    async function worker() {
        while (idx < tasks.length) {
            const i = idx++;
            results[i] = await tasks[i]();
        }
    }
    const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
    await Promise.all(workers);
    return results;
}
