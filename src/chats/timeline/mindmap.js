import { getBlobJson, reconstructFloor } from './cas.js';

/** 需要从剧情摘录与干净正文中剥离的隐藏/代码/元标签（成对块，与前端 helpers.js 规则严格同步） */
const PAIRED_DIRTY_TAG_PATTERNS = [
    /<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi,
    /<think\b[^>]*>[\s\S]*?<\/think>/gi,
    /<think_[a-z0-9_-]+\b[^>]*>[\s\S]*?<\/think_[a-z0-9_-]+>/gi,
    /<thought\b[^>]*>[\s\S]*?<\/thought>/gi,
    /<cot\b[^>]*>[\s\S]*?<\/cot>/gi,
    /<reasoning\b[^>]*>[\s\S]*?<\/reasoning>/gi,
    /<analysis\b[^>]*>[\s\S]*?<\/analysis>/gi,
    /<scratchpad\b[^>]*>[\s\S]*?<\/scratchpad>/gi,
    /<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>/gi,
    /<statusbar\b[^>]*>[\s\S]*?<\/statusbar>/gi,
    /<memory_table\b[^>]*>[\s\S]*?<\/memory_table>/gi,
    /<[a-z0-9_]+_hud\b[^>]*>[\s\S]*?<\/[a-z0-9_]+_hud>/gi,
    /<meow_FM\b[^>]*>[\s\S]*?<\/meow_FM>/gi,
    /<style\b[^>]*>[\s\S]*?<\/style>/gi,
    /<script\b[^>]*>[\s\S]*?<\/script>/gi,
    /<!--[\s\S]*?-->/g,
];

/** 嵌套 `<details>...</details>` 内向外逐层剥离正则（最多 8 轮防死循环） */
const INNER_DETAILS_BLOCK_RE = /<details\b[^>]*>(?:(?!<details\b)[\s\S])*?<\/details>/gi;

/** 裸闭合思考链标签（如 assistant prefill 注入导致缺少开标签时，截取最后一个闭合标签之后的正文） */
const NAKED_CLOSING_TAG_RE = /<\/(?:thinking|think|think_[a-z0-9_-]+|cot|thought|reasoning|analysis|scratchpad)\s*>/gi;

/** 未闭合的思考/变量/状态栏/HUD/样式/脚本/注释尾部块兜底剥离（兼容 120 字截断在开标签属性中间未出现 `>` 的情况） */
const UNCLOSED_TAIL_PATTERNS = [
    /<(?:thinking|think|think_[a-z0-9_-]+|thought|cot|reasoning|analysis|scratchpad|UpdateVariable|statusbar|memory_table|[a-z0-9_]+_hud|meow_FM|style|script|details)(?:[\s>][\s\S]*|$)/gi,
    /<!--[\s\S]*$/g,
];

/** 成对 `<content>...</content>` 正文容器提取 */
const CONTENT_BLOCK_RE = /<content\b[^>]*>([\s\S]*?)<\/content>/gi;

/** 残余 HTML 标签（仅匹配以字母开头的合法标签形态，避免误伤数学 `< 5` 或书名号） */
const RESIDUAL_HTML_TAG_RE = /<\/?[a-zA-Z][^>\n]*>/g;

/** 常见内部占位标题（不作为用户自定义标签展示） */
export const SYSTEM_PLACEHOLDER_LABELS = new Set([
    '删除前保护快照',
    '回滚前安全快照',
]);

/**
 * 内部共用脏标签与前置思考块剥离核心（与前端 `helpers.js` 规则一致）。
 * @param {string} src
 * @returns {string}
 */
function stripDirtyStoryBlocks(src) {
    let cleaned = src;

    // 1. 剥离成对隐藏/思考/变量/样式/脚本/注释块，并对可嵌套 <details> 由内向外循环剥离
    for (const pattern of PAIRED_DIRTY_TAG_PATTERNS) {
        cleaned = cleaned.replace(pattern, ' ');
    }
    for (let pass = 0; pass < 8; pass++) {
        const next = cleaned.replace(INNER_DETAILS_BLOCK_RE, ' ');
        if (next === cleaned) break;
        cleaned = next;
    }

    // 2. 处理裸闭合思考标签：仅当闭合前具有思考特征或闭合后正文占比合理时截取其后部分，避免尾随孤立闭合标签误吞长正文
    NAKED_CLOSING_TAG_RE.lastIndex = 0;
    let lastCloseStart = -1;
    let lastCloseEnd = -1;
    let closeMatch;
    while ((closeMatch = NAKED_CLOSING_TAG_RE.exec(cleaned)) !== null) {
        lastCloseStart = closeMatch.index;
        lastCloseEnd = closeMatch.index + closeMatch[0].length;
    }
    if (lastCloseEnd !== -1) {
        const beforeTrim = cleaned.slice(0, lastCloseStart).trim();
        const afterClose = cleaned.slice(lastCloseEnd);
        const afterTrim = afterClose.trim();
        const looksLikeThinkingPreamble = !beforeTrim
            || /(?:自检|思考|审查|校验|独白|推理|步骤|分析|草稿|规划|thinking|thought|reasoning|scratchpad|cot|step\s*\d)/i.test(beforeTrim)
            || afterTrim.length >= beforeTrim.length * 0.25;
        if (afterTrim && looksLikeThinkingPreamble) {
            cleaned = afterClose;
        } else {
            cleaned = cleaned.replace(NAKED_CLOSING_TAG_RE, ' ');
        }
    }

    // 3. 剥离未闭合的思考/HUD 尾部块
    for (const pattern of UNCLOSED_TAIL_PATTERNS) {
        cleaned = cleaned.replace(pattern, ' ');
    }

    // 4. 若剩余文本包含成对 `<content>...</content>` 且内部非空，优先抽取 `<content>` 内部正文（避开外围 time_format/hud 等）
    CONTENT_BLOCK_RE.lastIndex = 0;
    const contentParts = [];
    let contentMatch;
    while ((contentMatch = CONTENT_BLOCK_RE.exec(cleaned)) !== null) {
        const inner = contentMatch[1];
        if (inner && inner.trim()) {
            contentParts.push(inner);
        }
    }
    if (contentParts.length > 0) {
        cleaned = contentParts.join('\n\n');
    }

    // 5. 若存在预设自检/思考前置块且紧随 `### 正文\n`，直接保留 `### 正文` 之后的剧情正文（禁跨行 \s* 防回溯）
    const bodyMarker = cleaned.match(/(?:^|\n)[ \t]*###[ \t]*正文[ \t]*\r?\n([\s\S]+)$/);
    if (bodyMarker) {
        const preamble = cleaned.slice(0, bodyMarker.index);
        const hadThinkingHint = /<\/?(?:thinking|think|think_[a-z0-9_-]+|cot|thought|reasoning|analysis|scratchpad)\b/i.test(src)
            || /(?:自检|思考|审查|校验)/.test(preamble);
        if (hadThinkingHint && bodyMarker[1].trim()) {
            cleaned = bodyMarker[1];
        }
    }

    // 6. 剥离残余 HTML 标签
    cleaned = cleaned.replace(RESIDUAL_HTML_TAG_RE, ' ');

    return cleaned;
}

/**
 * 严格版摘录清洗：仅保留剥离思考链/HUD/脏标签后的真实正文，若剥离后为空返回 `''`（绝不回退原始脏文本）。
 * 供 Time Machine 识别被截断的 `<think_nya>...` 预览并决定是否惰性解压正文。
 * @param {unknown} text
 * @param {number} [maxLen]
 * @returns {string}
 */
export function cleanStoryExcerptStrict(text, maxLen = 80) {
    const src = String(text ?? '');
    if (!src.trim()) {
        return '';
    }
    const safeMax = Math.max(8, Math.floor(Number(maxLen) || 80));
    const cleaned = stripDirtyStoryBlocks(src).replace(/\s+/g, ' ').trim();
    if (!cleaned) {
        return '';
    }
    if (cleaned.length <= safeMax) {
        return cleaned;
    }
    return `${cleaned.slice(0, Math.max(1, safeMax - 1)).trimEnd()}…`;
}

/**
 * 剥离 `<thinking>` / `<think>` / `<thought>` / `<cot>` / `<reasoning>` / `<analysis>` / `<scratchpad>` /
 * `<UpdateVariable>` / `<statusbar>` / `<memory_table>` / `<style>` / `<script>` / `<details>` / HTML 注释与残余标签，
 * 保留多段可读正文（用于楼层正文预览）。
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanStoryText(raw) {
    const src = String(raw ?? '');
    if (!src.trim()) {
        return '';
    }
    const cleaned = stripDirtyStoryBlocks(src)
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    if (cleaned) {
        return cleaned;
    }
    return src.replace(/\r\n?/g, '\n').trim();
}

/**
 * 清洗脏标签并折叠空白，返回不超过 `maxLen` 字符的单行干净剧情摘录。
 * 若剥离后为空则回退至原始文本去换行截断，确保非空消息永不返回空串。
 * @param {unknown} text
 * @param {number} [maxLen]
 * @returns {string}
 */
export function cleanStoryExcerpt(text, maxLen = 80) {
    const src = String(text ?? '');
    if (!src.trim()) {
        return '';
    }
    const safeMax = Math.max(8, Math.floor(Number(maxLen) || 80));
    const cleaned = stripDirtyStoryBlocks(src).replace(/\s+/g, ' ').trim();

    const finalStr = cleaned || src.replace(/\s+/g, ' ').trim();
    if (finalStr.length <= safeMax) {
        return finalStr;
    }
    return `${finalStr.slice(0, Math.max(1, safeMax - 1)).trimEnd()}…`;
}

/**
 * 计算单楼内容一致性指纹（零正文解压）：
 * 优先使用 `FloorRecord.contentHash`（仅包含说话人 + 角色身份 + 当前活跃正文，
 * 刻意忽略 `largeStateHashes` / `extra` / `variables` / `send_date` / `integrity` / `meta` 微抖动），
 * 确保 1~10 楼只要对话正文与当前选中回复一致就稳定合并在同一段内。
 * @param {object} rec
 * @returns {string}
 */
export function getFloorContentFingerprint(rec) {
    if (!rec || typeof rec !== 'object') {
        return '';
    }
    if (typeof rec.contentHash === 'string' && rec.contentHash) {
        return rec.contentHash;
    }
    return `${rec.coreHash || ''}:${rec.activeSwipeHash || ''}`;
}

/**
 * 校验两组楼层记录在前 `count` 楼上的内容指纹是否 100% 一致。
 * @param {object[]} a
 * @param {object[]} b
 * @param {number} count
 * @returns {boolean}
 */
export function hasMatchingPrefix(a, b, count) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length < count || b.length < count) {
        return false;
    }
    for (let i = 0; i < count; i++) {
        if (getFloorContentFingerprint(a[i]) !== getFloorContentFingerprint(b[i])) {
            return false;
        }
    }
    return true;
}

/**
 * 清洗自动生成的冗长聊天/分支名称用于紧凑卡片展示（截断上限 48 字符，防截断中文支线尾字）。
 * @param {string} rawName
 * @returns {string}
 */
export function compactBranchLabel(rawName) {
    const s = String(rawName || '').trim();
    if (!s) return '主线';
    // 仅剥离时间戳段本身（保留其后的 ` - Branch #1` / ` - 咖啡馆支线` 等支线尾标）
    const stripped = s
        .replace(/\s*-\s*\d{4}-\d{2}-\d{2}[@\sT]\d{1,2}h(?:\s*\d{1,2}m)?(?:\s*\d{1,2}s)?(?:\s*\d+ms)?/gi, '')
        .replace(/\s*-\s*\d{4}-\d{2}-\d{2}(?:[ T_]\d{2}[:-]\d{2}(?:[:-]\d{2})?)?(?=\s*-\s*|$)/gi, '')
        .replace(/\s*@\s*\d{1,2}h\s*\d{1,2}m(?:\s*\d{1,2}s)?(?:\s*\d+ms)?(?=\s*-\s*|$)/gi, '')
        .replace(/\s*-\s*-\s*/g, ' - ')
        .replace(/^\s*-\s*|\s*-\s*$/g, '')
        .trim();
    const out = stripped || s;
    if (out.length <= 48) return out;
    // 超 48 字符时优先保留末段 ` - ...` 支线名，再截断前缀
    const sepIdx = out.lastIndexOf(' - ');
    if (sepIdx > 0) {
        const suffix = out.slice(sepIdx);
        if (suffix.length <= 36) {
            const prefixBudget = 48 - suffix.length - 1;
            if (prefixBudget >= 4) {
                return `${out.slice(0, prefixBudget).trimEnd()}…${suffix}`;
            }
        }
    }
    return `${out.slice(0, 47)}…`;
}

/**
 * 精准采集同楼位候选版本提交：优先拉取全部分支 HEAD 与精确停在 targetFloor 的提交，
 * 再按 branch_id 去重补少量近邻提交，防止主线推进千楼后把早期分叉挤出 LIMIT 外并减少大 floor_list 解压。
 * @param {any} db
 * @param {number} targetFloor
 * @param {string} excludeCommitId
 * @returns {any[]}
 */
export function collectPeerVersionCommits(db, targetFloor, excludeCommitId) {
    /** @type {Map<string, any>} */
    const picked = new Map();
    const addRow = (row) => {
        if (row && row.id && row.id !== excludeCommitId && !picked.has(row.id)) {
            picked.set(row.id, row);
        }
    };

    // 1. 全部分支的 HEAD 提交（涵盖主线、所有早期 manual/regen/auto_swipe_fork/truncate 分支）
    const branchHeadRows = db.all(
        `SELECT c.*
         FROM branches b
         JOIN commits c ON c.id = b.head_commit_id
         WHERE c.floor_count >= ?
         ORDER BY b.updated_at DESC, b.rowid DESC`,
        targetFloor,
    );
    for (const row of branchHeadRows) addRow(row);

    // 2. 精确停在 targetFloor 的历史提交（覆盖该楼的 edit/swipe/regen/delete 瞬间）
    const exactFloorRows = db.all(
        `SELECT * FROM commits
         WHERE floor_count = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 40`,
        targetFloor,
    );
    for (const row of exactFloorRows) addRow(row);

    // 3. 按 branch_id 去重的近邻提交兜底（每分支最多 2 条靠近 targetFloor 的提交）
    const nearbyByBranch = db.all(
        `SELECT c.*
         FROM commits c
         WHERE c.floor_count > ?
           AND c.id IN (
               SELECT id FROM (
                   SELECT id,
                          ROW_NUMBER() OVER (
                              PARTITION BY COALESCE(branch_id, '')
                              ORDER BY floor_count ASC, created_at DESC, rowid DESC
                          ) AS rn
                   FROM commits
                   WHERE floor_count > ?
               )
               WHERE rn <= 2
           )
         ORDER BY c.created_at DESC, c.rowid DESC
         LIMIT 40`,
        targetFloor,
        targetFloor,
    );
    for (const row of nearbyByBranch) addRow(row);

    return Array.from(picked.values());
}

/**
 * 判定某个关键终点在思维导图中的语义类型。
 * @param {object} ep
 * @returns {'shared' | 'main' | 'branch' | 'regen' | 'checkpoint' | 'deleted' | 'truncated'}
 */
function classifyEndpointKind(ep) {
    if (ep.isCurrent) return 'main';
    if (ep.checkpoints.length > 0 || ep.commit.op_kind === 'checkpoint' || ep.commit.op_reason === 'checkpoint') {
        return 'checkpoint';
    }
    if (ep.branch?.branch_kind === 'regen' || ep.commit.op_kind === 'regen_reply') {
        return 'regen';
    }
    if (ep.commit.op_kind === 'delete' || ep.commit.op_reason === 'delete') {
        return 'deleted';
    }
    if (
        ep.branch?.branch_kind === 'truncate_archive'
        || ep.commit.op_kind === 'truncate'
        || ep.commit.op_kind === 'pre_restore'
        || ep.commit.op_reason === 'truncate'
        || ep.commit.op_reason === 'pre_truncate'
        || ep.commit.op_reason === 'pre_restore'
    ) {
        return 'truncated';
    }
    if (ep.branch?.branch_kind === 'manual' || ep.branch?.branch_kind === 'auto_swipe_fork') {
        return 'branch';
    }
    return 'main';
}

/**
 * 判定终端/段类型优先级（同一节点落多个终点时决定主身份）。
 * @param {string} kind
 * @param {boolean} isCurrent
 * @returns {number}
 */
function kindPriority(kind, isCurrent) {
    if (isCurrent) return 100;
    switch (kind) {
        case 'checkpoint':
            return 85;
        case 'main':
            return 80;
        case 'branch':
            return 70;
        case 'regen':
            return 60;
        case 'truncated':
            return 45;
        case 'deleted':
            return 40;
        default:
            return 20;
    }
}

/**
 * 构造空的思维导图结果。
 * @returns {{ roots: string[], nodes: object[], edges: object[], stats: object }}
 */
export function createEmptyMindmap() {
    return {
        roots: [],
        nodes: [],
        edges: [],
        stats: {
            maxFloor: 0,
            segmentCount: 0,
            branchCount: 0,
            checkpointCount: 0,
            deletedCount: 0,
            commitCount: 0,
        },
    };
}

/**
 * 在库中查找精确停在 `targetFloor`（1-based）且 `1..targetFloor` 内容指纹完全一致的最新历史提交。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {any} headCommit
 * @param {object[]} headRecords
 * @param {number} targetFloor
 * @param {Map<string, Buffer>} rawCache
 * @returns {{ commit: any, isExactCommit: boolean, records: object[] }}
 */
export function findExactCommitForFloor(db, headCommit, headRecords, targetFloor, rawCache) {
    if (headRecords.length === targetFloor) {
        return { commit: headCommit, isExactCommit: true, records: headRecords };
    }

    const candidates = db.all(
        `SELECT * FROM commits
         WHERE floor_count = ?
         ORDER BY CASE WHEN chat_name = ? THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC
         LIMIT 80`,
        targetFloor,
        headCommit.chat_name || '',
    );

    for (const cand of candidates) {
        let candRecords;
        try {
            candRecords = getBlobJson(db, cand.floor_list_hash, rawCache);
        } catch {
            continue;
        }
        if (hasMatchingPrefix(headRecords, candRecords, targetFloor)) {
            return { commit: cand, isExactCommit: true, records: candRecords };
        }
    }

    return {
        commit: headCommit,
        isExactCommit: false,
        records: headRecords.slice(0, targetFloor),
    };
}

/**
 * 基于 Radix Tree 路径压缩生成「连续段压缩思维导图」：
 * - 相同内容前缀自动合并为 1 张连续段卡；
 * - 仅在根节点、真正分叉点（`children > 1`）、⭐ 手动存档点/显式命名节点与分支终点切段；
 * - 仅对每个段的起始楼与末尾楼按需解压做干净剧情摘录，1,000+ 楼毫秒级完成。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @returns {{ roots: string[], nodes: object[], edges: object[], stats: object }}
 */
export function buildTimelineMindmap(db) {
    const rawCache = new Map();
    const totalCommitRow = db.get('SELECT COUNT(*) AS cnt FROM commits');
    const totalCommitCount = Number(totalCommitRow?.cnt || 0);
    if (totalCommitCount === 0) {
        return createEmptyMindmap();
    }

    const allBranches = db.all('SELECT * FROM branches ORDER BY updated_at DESC, rowid DESC');
    const allCheckpoints = db.all('SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC');
    const branchById = new Map(allBranches.map((b) => [b.id, b]));
    const branchByHeadCommit = new Map();
    for (const b of allBranches) {
        if (!branchByHeadCommit.has(b.head_commit_id)) {
            branchByHeadCommit.set(b.head_commit_id, b);
        }
    }

    /** @type {Map<string, any[]>} */
    const checkpointsByCommit = new Map();
    for (const cp of allCheckpoints) {
        const list = checkpointsByCommit.get(cp.commit_id) || [];
        list.push(cp);
        checkpointsByCommit.set(cp.commit_id, list);
    }

    // 判定最新活跃主线 HEAD（排除已删聊天的保护快照、已归档分支与重抽/截断历史分支）
    const isDeletedHeadCommit = (commitId) => {
        const row = db.get('SELECT op_kind, op_reason FROM commits WHERE id = ?', commitId);
        return Boolean(row && (row.op_kind === 'delete' || row.op_reason === 'delete'));
    };
    const activeMainBranch = allBranches.find(
        (b) => !b.is_archived
            && b.branch_kind !== 'regen'
            && b.branch_kind !== 'truncate_archive'
            && b.branch_kind !== 'checkpoint'
            && b.branch_kind !== 'auto_swipe_fork'
            && !isDeletedHeadCommit(b.head_commit_id),
    ) || allBranches.find(
        (b) => !b.is_archived && !isDeletedHeadCommit(b.head_commit_id),
    ) || allBranches.find((b) => !isDeletedHeadCommit(b.head_commit_id)) || null;
    const currentHeadCommitId = activeMainBranch?.head_commit_id || null;

    // ===== 1. 采集所有关键终点提交 =====
    /** @type {Map<string, any>} */
    const candidateCommitMap = new Map();
    const addCommitRow = (row) => {
        if (row && row.id && !candidateCommitMap.has(row.id)) {
            candidateCommitMap.set(row.id, row);
        }
    };

    // (a) 所有分支 HEAD（涵盖主线、手动 Branch、Regen 兄弟叶、旧 Swipe 续聊分支、截断保护分支）
    for (const b of allBranches) {
        addCommitRow(db.get('SELECT * FROM commits WHERE id = ?', b.head_commit_id));
    }
    // (b) 所有检查点对应 commit
    for (const cp of allCheckpoints) {
        addCommitRow(db.get('SELECT * FROM commits WHERE id = ?', cp.commit_id));
    }
    // (c) 所有 pinned = 1 与删除/截断/检查点保护提交（regen 旧回复已由分支表 regen HEAD 覆盖，不拉取中间 regen_reply 避免把主线切碎）
    const specialRows = db.all(
        `SELECT * FROM commits
         WHERE pinned = 1
            OR op_reason IN ('delete', 'truncate', 'pre_truncate', 'pre_restore')
            OR op_kind IN ('delete', 'truncate', 'delete_floor', 'pre_restore', 'checkpoint')
         ORDER BY created_at DESC, rowid DESC
         LIMIT 300`,
    );
    for (const row of specialRows) {
        if (row.op_kind === 'regen_remove') {
            // regen_remove 本身是删末楼中间态，其旧回复已通过 regen 兄弟分支 HEAD 采集，不额外作为独立终点
            continue;
        }
        addCommitRow(row);
    }

    // (d) 采集近期同楼 Swipe 候选提交（仅用于聚合 altVersionCount，不强行拉成独立分支）
    const swipeCandidateRows = db.all(
        `SELECT id, chat_name, branch_id, floor_list_hash, floor_count, op_kind, op_reason, pinned, created_at
         FROM commits
         WHERE op_kind IN ('swipe_new', 'auto_swipe', 'swipe_switch')
         ORDER BY created_at DESC, rowid DESC
         LIMIT 300`,
    );

    /** @type {Map<string, object[]>} floor_list_hash -> FloorRecord[] */
    const recordsByListHash = new Map();
    const loadRecords = (floorListHash) => {
        if (!floorListHash) return [];
        if (recordsByListHash.has(floorListHash)) {
            return recordsByListHash.get(floorListHash);
        }
        try {
            const parsed = getBlobJson(db, floorListHash, rawCache);
            const arr = Array.isArray(parsed) ? parsed : [];
            recordsByListHash.set(floorListHash, arr);
            return arr;
        } catch {
            recordsByListHash.set(floorListHash, []);
            return [];
        }
    };

    // 将候选提交转为带指纹的端点描述
    const rawEndpoints = [];
    for (const commit of candidateCommitMap.values()) {
        const records = loadRecords(commit.floor_list_hash);
        if (records.length === 0) continue;
        const cps = checkpointsByCommit.get(commit.id) || [];
        const branch = branchByHeadCommit.get(commit.id) || branchById.get(commit.branch_id) || null;
        const isCurrent = commit.id === currentHeadCommitId;
        const isUserCustomLabel = Boolean(commit.label && !SYSTEM_PLACEHOLDER_LABELS.has(commit.label));
        const hasExplicitCheckpoint = cps.length > 0 || commit.op_kind === 'checkpoint' || commit.op_reason === 'checkpoint';
        const isBranchHead = branchByHeadCommit.has(commit.id);

        const ep = {
            commit,
            branch,
            checkpoints: cps,
            records,
            fps: records.map(getFloorContentFingerprint),
            isCurrent,
            isBranchHead,
            hasExplicitCheckpoint,
            isUserCustomLabel,
            pinned: Boolean(commit.pinned || cps.length > 0),
            updatedAt: Math.max(Number(commit.created_at || 0), Number(branch?.updated_at || 0)),
        };
        ep.kind = classifyEndpointKind(ep);
        ep.isDeleted = !isCurrent && (ep.kind === 'deleted' || ep.kind === 'truncated');
        rawEndpoints.push(ep);
    }

    if (rawEndpoints.length === 0) {
        return createEmptyMindmap();
    }

    // 过滤冗余的保护快照（例如 pre_restore / 普通 pinned 快照与当前更长或同长度活跃分支内容完全重叠且无自定义星标/标签）
    const activeNonDeletedEndpoints = rawEndpoints.filter((ep) => !ep.isDeleted && (ep.isCurrent || ep.isBranchHead));
    const endpoints = [];
    const seenFullPathKey = new Map();

    // 高优先级在前，便于相同完整路径指纹去重时保留最权威端点
    rawEndpoints.sort((a, b) => {
        const pa = kindPriority(a.kind, a.isCurrent);
        const pb = kindPriority(b.kind, b.isCurrent);
        if (pa !== pb) return pb - pa;
        if (a.records.length !== b.records.length) return b.records.length - a.records.length;
        return b.updatedAt - a.updatedAt;
    });

    for (const ep of rawEndpoints) {
        const fullKey = ep.fps.join('|');
        const prev = seenFullPathKey.get(fullKey);
        if (prev) {
            // 同一完整路径指纹的重复终点：合并检查点与置顶标记，不重复生卡
            if (ep.checkpoints.length > 0) {
                for (const cp of ep.checkpoints) {
                    if (!prev.checkpoints.some((x) => x.id === cp.id)) {
                        prev.checkpoints.push(cp);
                    }
                }
                prev.hasExplicitCheckpoint = true;
                prev.pinned = true;
                if (!prev.isCurrent) {
                    prev.kind = 'checkpoint';
                }
            }
            if (ep.isUserCustomLabel && !prev.isUserCustomLabel) {
                prev.commit = { ...prev.commit, label: ep.commit.label };
                prev.isUserCustomLabel = true;
            }
            continue;
        }

        // 若是 pre_restore / truncate 保护点，且已经被一条更长或等长的活跃主/分支完整覆盖（无独有内容），则不必单独拉卡
        if (
            ep.isDeleted
            && !ep.hasExplicitCheckpoint
            && !ep.isUserCustomLabel
            && activeNonDeletedEndpoints.some(
                (act) => act.records.length >= ep.records.length && hasMatchingPrefix(act.records, ep.records, ep.records.length),
            )
        ) {
            continue;
        }

        seenFullPathKey.set(fullKey, ep);
        endpoints.push(ep);
    }

    // 统计每个 `(chatName, prefixKeyOfKMinus1, floorK)` 下的同楼 Swipe 候选版本数（去重）
    /** @type {Map<string, Set<string>>} */
    const altFingerprintsByPrefix = new Map();
    const recordAltSwipe = (chatName, records) => {
        if (!Array.isArray(records) || records.length === 0) return;
        const k = records.length;
        const prefixKey = k > 1
            ? records.slice(0, k - 1).map(getFloorContentFingerprint).join('|')
            : '__root__';
        const bucketKey = `${chatName}\0${k}\0${prefixKey}`;
        let set = altFingerprintsByPrefix.get(bucketKey);
        if (!set) {
            set = new Set();
            altFingerprintsByPrefix.set(bucketKey, set);
        }
        set.add(getFloorContentFingerprint(records[k - 1]));
    };

    for (const sw of swipeCandidateRows) {
        const recs = loadRecords(sw.floor_list_hash);
        if (recs.length > 0) {
            recordAltSwipe(sw.chat_name || '', recs);
        }
    }

    // 识别纯末楼 swipe 终点（非 regen / 非手动 branch / 非 deleted / 非 checkpoint / 非 current，且与同聊天另一等长端点共享 K-1 前缀）
    const swipeFoldedCommitIds = new Set();
    for (const ep of endpoints) {
        if (
            ep.isCurrent
            || ep.hasExplicitCheckpoint
            || ep.isUserCustomLabel
            || ep.isDeleted
            || ep.kind === 'regen'
            || ep.kind === 'branch'
        ) {
            continue;
        }
        const isPureSwipeOp = ep.commit.op_kind === 'swipe_new'
            || ep.commit.op_kind === 'auto_swipe'
            || ep.commit.op_kind === 'swipe_switch';
        if (!isPureSwipeOp) continue;

        const k = ep.records.length;
        const hasSamePrefixPeer = endpoints.some(
            (other) => other !== ep
                && other.commit.chat_name === ep.commit.chat_name
                && other.records.length >= k
                && (k === 1 || hasMatchingPrefix(other.records, ep.records, k - 1)),
        );
        if (hasSamePrefixPeer) {
            recordAltSwipe(ep.commit.chat_name || '', ep.records);
            swipeFoldedCommitIds.add(ep.commit.id);
        }
    }

    const activeEndpoints = endpoints.filter((ep) => !swipeFoldedCommitIds.has(ep.commit.id));
    if (activeEndpoints.length === 0) {
        return createEmptyMindmap();
    }

    // ===== 2. 构建前缀树（Trie，1-based 楼层） =====
    const makeTrieNode = (floor, fp, parent, rec) => ({
        floor,
        fp,
        parent,
        rec,
        /** @type {Map<string, any>} */
        children: new Map(),
        /** @type {any[]} */
        endpoints: [],
        /** @type {Array<{ floor: number, name: string, commitId: string }>} */
        checkpointsHere: [],
        passingEndpoint: null,
        hasCurrentInSubtree: false,
        maxUpdatedAt: 0,
        bestKindPriority: 0,
    });

    const trieRoot = makeTrieNode(0, '__ROOT__', null, null);
    let maxFloor = 0;

    for (const ep of activeEndpoints) {
        if (ep.records.length > maxFloor) {
            maxFloor = ep.records.length;
        }
        let cur = trieRoot;
        const epPrio = kindPriority(ep.kind, ep.isCurrent);

        for (let i = 0; i < ep.records.length; i++) {
            const floorNum = i + 1;
            const fp = ep.fps[i];
            let child = cur.children.get(fp);
            if (!child) {
                child = makeTrieNode(floorNum, fp, cur, ep.records[i]);
                cur.children.set(fp, child);
            }
            if (ep.isCurrent) {
                child.hasCurrentInSubtree = true;
            }
            if (ep.updatedAt > child.maxUpdatedAt) {
                child.maxUpdatedAt = ep.updatedAt;
            }
            if (epPrio > child.bestKindPriority) {
                child.bestKindPriority = epPrio;
            }
            if (!child.passingEndpoint || epPrio > kindPriority(child.passingEndpoint.kind, child.passingEndpoint.isCurrent)
                || (epPrio === kindPriority(child.passingEndpoint.kind, child.passingEndpoint.isCurrent)
                    && ep.updatedAt > child.passingEndpoint.updatedAt)) {
                child.passingEndpoint = ep;
            }
            cur = child;
        }

        cur.endpoints.push(ep);
        for (const cp of ep.checkpoints) {
            const cpFloor = Number.isInteger(cp.floor_index) ? Math.min(ep.records.length, Math.max(1, cp.floor_index + 1)) : ep.records.length;
            // 若检查点指在末楼则直接挂在当前节点；若指在中间楼层，向上回溯到对应楼层节点挂载
            let targetNode = cur;
            while (targetNode && targetNode.floor > cpFloor) {
                targetNode = targetNode.parent;
            }
            if (targetNode && targetNode.floor === cpFloor) {
                if (!targetNode.checkpointsHere.some((x) => x.commitId === cp.commit_id && x.name === cp.name)) {
                    targetNode.checkpointsHere.push({
                        floor: cpFloor,
                        name: cp.name,
                        commitId: cp.commit_id,
                    });
                }
            }
        }
    }

    // ===== 3. Radix Tree 路径压缩：将连续单链合并为 Segment 节点 =====
    const nodes = [];
    const edges = [];
    const roots = [];
    let segCounter = 0;

    /** 仅对段首与段尾两楼按需解压正文摘录（千楼总计仅解压少量楼层） */
    const extractFloorExcerpt = (rec, maxLen) => {
        if (!rec) return '';
        try {
            const msg = reconstructFloor(db, rec, rawCache);
            const rawText = typeof msg?.mes === 'string' && msg.mes.trim()
                ? msg.mes
                : (rec.preview || '');
            return cleanStoryExcerpt(rawText, maxLen);
        } catch {
            return cleanStoryExcerpt(rec.preview || '', maxLen);
        }
    };

    const sortTrieChildren = (childList) => childList.slice().sort((a, b) => {
        if (a.hasCurrentInSubtree !== b.hasCurrentInSubtree) {
            return a.hasCurrentInSubtree ? -1 : 1;
        }
        if (a.bestKindPriority !== b.bestKindPriority) {
            return b.bestKindPriority - a.bestKindPriority;
        }
        if (a.maxUpdatedAt !== b.maxUpdatedAt) {
            return b.maxUpdatedAt - a.maxUpdatedAt;
        }
        return a.fp.localeCompare(b.fp);
    });

    /**
     * 判断某 Trie 节点是否为强制切分边界：
     * 1. 叶节点（无子节点）
     * 2. 分叉点（子节点数 > 1）
     * 3. 挂载了手动 ⭐ Checkpoint
     * 4. 有终点在此结束（含手动/重抽/已删分支终点或用户自定义标签/置顶提交）
     */
    const shouldCutAtNode = (node) => {
        if (node.children.size !== 1) return true;
        if (node.checkpointsHere.length > 0) return true;
        if (node.endpoints.length > 0) return true;
        return false;
    };

    const compressSubtree = (startNode, parentSegId) => {
        // 向下沿单链一直推进直到遇到切分边界
        let endNode = startNode;
        const checkpointFloors = [];
        while (true) {
            for (const cp of endNode.checkpointsHere) {
                checkpointFloors.push(cp);
            }
            if (shouldCutAtNode(endNode)) {
                break;
            }
            const nextChild = endNode.children.values().next().value;
            if (!nextChild) break;
            endNode = nextChild;
        }

        segCounter += 1;
        const segId = `seg_${segCounter}`;
        const isRootSeg = parentSegId === null;
        if (isRootSeg) {
            roots.push(segId);
        }

        // 选择该段最具代表性的终点或过境端点
        const sortedEndEps = endNode.endpoints.slice().sort((a, b) => {
            const pa = kindPriority(a.kind, a.isCurrent);
            const pb = kindPriority(b.kind, b.isCurrent);
            if (pa !== pb) return pb - pa;
            return b.updatedAt - a.updatedAt;
        });
        const primaryEp = sortedEndEps[0] || endNode.passingEndpoint;
        const hasChildren = endNode.children.size > 0;
        const isCurrent = Boolean(sortedEndEps.some((ep) => ep.isCurrent));
        const hasCheckpointAtEnd = endNode.checkpointsHere.length > 0;

        // 确定该段语义 kind（真正分叉点且无星标/自定义标签时固定为 shared 共同主干）
        let segKind = 'main';
        if (isCurrent) {
            segKind = 'main';
        } else if (hasCheckpointAtEnd) {
            segKind = 'checkpoint';
        } else if (endNode.children.size > 1 && !primaryEp?.isUserCustomLabel) {
            segKind = 'shared';
        } else if (sortedEndEps.length > 0) {
            segKind = primaryEp.kind;
        } else if (hasChildren) {
            segKind = 'shared';
        } else {
            segKind = primaryEp?.kind || 'main';
        }

        const isDeleted = !isCurrent && !hasChildren && (segKind === 'deleted' || segKind === 'truncated');
        const checkpointName = hasCheckpointAtEnd
            ? endNode.checkpointsHere[0].name
            : (checkpointFloors.length > 0 ? checkpointFloors[checkpointFloors.length - 1].name : null);
        const pinned = Boolean(
            hasCheckpointAtEnd
            || sortedEndEps.some((ep) => ep.pinned),
        );

        const rawBranchName = primaryEp?.branch?.name || primaryEp?.commit?.chat_name || '主线';
        const cleanBranchName = compactBranchLabel(rawBranchName);

        // 生成简洁友好的段标签
        let label = cleanBranchName;
        if (checkpointName && segKind === 'checkpoint') {
            label = checkpointName;
        } else if (primaryEp?.isUserCustomLabel && sortedEndEps.length > 0) {
            label = primaryEp.commit.label;
        } else if (segKind === 'shared') {
            label = '共同主干';
        } else if (segKind === 'regen') {
            label = primaryEp?.branch?.name || '重抽';
        } else if (segKind === 'deleted') {
            label = '已删保护';
        } else if (segKind === 'truncated') {
            label = primaryEp?.branch?.name || '截断保护';
        } else if (segKind === 'main') {
            label = isCurrent ? '当前主线' : cleanBranchName;
        }

        // 计算该段末楼对应的精确 headCommitId
        let headCommitId = primaryEp.commit.id;
        if (sortedEndEps.length === 0 && primaryEp.records.length > endNode.floor) {
            const exact = findExactCommitForFloor(db, primaryEp.commit, primaryEp.records, endNode.floor, rawCache);
            headCommitId = exact.commit.id;
        } else if (hasCheckpointAtEnd && sortedEndEps.length === 0) {
            headCommitId = endNode.checkpointsHere[0].commitId;
        }

        // 统计末楼额外候选版本数（swipes 额外候选 + 折叠的同前缀 swipe 提交）
        const swipeExtras = Math.max(0, Number(endNode.rec?.swipeCount || 1) - 1);
        const endPrefixKey = endNode.floor > 1
            ? primaryEp.fps.slice(0, endNode.floor - 1).join('|')
            : '__root__';
        const altBucket = altFingerprintsByPrefix.get(`${primaryEp.commit.chat_name || ''}\0${endNode.floor}\0${endPrefixKey}`);
        const foldedExtras = altBucket ? Math.max(0, altBucket.size - 1) : 0;
        const altVersionCount = Math.max(swipeExtras, foldedExtras);

        const segNode = {
            id: segId,
            parentId: parentSegId,
            forkFloor: isRootSeg ? null : startNode.floor,
            startFloor: startNode.floor,
            endFloor: endNode.floor,
            floorCount: endNode.floor - startNode.floor + 1,
            kind: segKind,
            label,
            chatName: primaryEp.commit.chat_name || '',
            branchId: primaryEp.branch?.id || primaryEp.commit.branch_id || null,
            branchName: rawBranchName,
            checkpointName,
            pinned,
            isCurrent,
            isDeleted,
            updatedAt: endNode.maxUpdatedAt || primaryEp.updatedAt || 0,
            headCommitId,
            startExcerpt: extractFloorExcerpt(startNode.rec, 60),
            endExcerpt: extractFloorExcerpt(endNode.rec, 80),
            altVersionCount,
            checkpointFloors,
        };
        nodes.push(segNode);

        if (!isRootSeg) {
            edges.push({
                id: `edge_${parentSegId}_${segId}`,
                source: parentSegId,
                target: segId,
                forkFloor: startNode.floor,
                kind: segKind,
            });
        }

        const sortedChildren = sortTrieChildren(Array.from(endNode.children.values()));
        for (const childNode of sortedChildren) {
            compressSubtree(childNode, segId);
        }
    };

    const sortedRoots = sortTrieChildren(Array.from(trieRoot.children.values()));
    for (const rootNode of sortedRoots) {
        compressSubtree(rootNode, null);
    }

    const leafCount = nodes.filter((n) => !edges.some((e) => e.source === n.id)).length;
    const deletedCount = nodes.filter((n) => n.isDeleted).length;

    return {
        roots,
        nodes,
        edges,
        stats: {
            maxFloor,
            segmentCount: nodes.length,
            branchCount: Math.max(1, leafCount),
            checkpointCount: allCheckpoints.length,
            deletedCount,
            commitCount: totalCommitCount,
        },
    };
}

/**
 * 解析指定段/提交上任意目标楼层（1-based）的预览快照、上下文相邻楼与同前缀可选历史版本。
 * 仅按需解压 `targetFloor ± contextRadius`（最多 3 楼），大档依然毫秒级响应。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ headCommitId: string, targetFloor: number, contextRadius?: number }} options
 * @returns {object}
 */
export function resolveFloorSnapshotFromDb(db, options) {
    const headCommitId = String(options.headCommitId || '').trim();
    if (!headCommitId) {
        const err = new Error('timeline: 缺少 headCommitId');
        err.code = 'INVALID_ARGUMENT';
        err.status = 400;
        throw err;
    }

    const headCommit = db.get('SELECT * FROM commits WHERE id = ?', headCommitId);
    if (!headCommit) {
        const err = new Error(`timeline: 找不到指定的历史提交 (${headCommitId})`);
        err.code = 'TIMELINE_NOT_FOUND';
        err.status = 404;
        throw err;
    }

    const rawCache = new Map();
    const headRecords = getBlobJson(db, headCommit.floor_list_hash, rawCache);
    if (!Array.isArray(headRecords) || headRecords.length === 0) {
        return {
            headCommitId,
            exactCommitId: headCommit.id,
            isExactCommit: true,
            targetFloor: 0,
            totalFloors: 0,
            chatName: headCommit.chat_name || '',
            branchId: headCommit.branch_id || null,
            commitCreatedAt: headCommit.created_at,
            pinned: Boolean(headCommit.pinned),
            checkpointName: null,
            label: headCommit.label || null,
            floors: [],
            versions: [],
        };
    }

    const totalFloors = headRecords.length;
    const targetFloor = Math.max(1, Math.min(totalFloors, Math.floor(Number(options.targetFloor) || totalFloors)));
    const radius = Math.max(0, Math.min(2, Math.floor(Number(options.contextRadius ?? 1))));

    const exactRes = findExactCommitForFloor(db, headCommit, headRecords, targetFloor, rawCache);
    const exactCommit = exactRes.commit;
    const isExactCommit = exactRes.isExactCommit;

    // 仅解压 targetFloor - radius .. targetFloor + radius（最多 3 楼）
    const startF = Math.max(1, targetFloor - radius);
    const endF = Math.min(totalFloors, targetFloor + radius);
    const floors = [];
    let targetMsg = null;
    let targetRec = null;

    for (let f = startF; f <= endF; f++) {
        const rec = headRecords[f - 1];
        const msg = reconstructFloor(db, rec, rawCache);
        const mesText = typeof msg?.mes === 'string' ? msg.mes : '';
        const item = {
            floor: f,
            name: rec.name || String(msg?.name || ''),
            isUser: Boolean(rec.isUser),
            isSystem: Boolean(rec.isSystem),
            mes: mesText,
            cleanText: cleanStoryText(mesText),
            sendDate: msg?.send_date ?? null,
            swipeId: rec.activeSwipeId ?? null,
            swipeCount: Number(rec.swipeCount || (Array.isArray(msg?.swipes) ? msg.swipes.length : 0)),
        };
        if (f === targetFloor) {
            targetMsg = msg;
            targetRec = rec;
            if (Array.isArray(msg?.swipes) && msg.swipes.length > 0) {
                item.swipes = msg.swipes.map((swText, idx) => ({
                    swipeId: idx,
                    preview: cleanStoryExcerpt(swText, 80),
                    text: typeof swText === 'string' ? swText : '',
                }));
            } else {
                item.swipes = [];
            }
        }
        floors.push(item);
    }

    // 收集该楼位（相同 1..targetFloor-1 前缀）的所有可选历史版本（去重最多 16 个）
    const versions = [];
    const seenVersionContent = new Set();
    const activeSwipeId = targetRec?.activeSwipeId ?? null;

    // 1) 来自目标楼自身 swipes[] 的候选版本
    if (Array.isArray(targetMsg?.swipes) && targetMsg.swipes.length > 0) {
        for (let idx = 0; idx < targetMsg.swipes.length && versions.length < 16; idx++) {
            const swText = typeof targetMsg.swipes[idx] === 'string' ? targetMsg.swipes[idx] : '';
            const dedupKey = `text:${swText}`;
            if (seenVersionContent.has(dedupKey)) continue;
            seenVersionContent.add(dedupKey);
            versions.push({
                key: `swipe:${idx}`,
                label: `候选 ${idx + 1}`,
                commitId: exactCommit.id,
                swipeId: idx,
                preview: cleanStoryExcerpt(swText, 80),
                isActive: activeSwipeId !== null ? idx === activeSwipeId : idx === 0,
                opReason: 'swipe',
                createdAt: exactCommit.created_at,
            });
        }
    } else if (targetMsg) {
        const curText = typeof targetMsg.mes === 'string' ? targetMsg.mes : '';
        seenVersionContent.add(`text:${curText}`);
        versions.push({
            key: `commit:${exactCommit.id}`,
            label: '当前版本',
            commitId: exactCommit.id,
            swipeId: activeSwipeId,
            preview: cleanStoryExcerpt(curText, 80),
            isActive: true,
            opReason: exactCommit.op_reason || exactCommit.op_kind,
            createdAt: exactCommit.created_at,
        });
    }

    // 2) 来自同前缀不同回复/编辑/Regen/平行分支的其他历史提交（全分支 HEAD 优先，避免被主线后续提交挤出）
    const peerCommits = collectPeerVersionCommits(db, targetFloor, exactCommit.id);
    const branchCache = new Map();
    const getBranch = (branchId) => {
        if (!branchId) return null;
        if (branchCache.has(branchId)) return branchCache.get(branchId);
        const row = db.get('SELECT * FROM branches WHERE id = ?', branchId) || null;
        branchCache.set(branchId, row);
        return row;
    };

    const targetActiveFp = getFloorContentFingerprint(targetRec);
    const seenAltFps = new Set([`fp:${targetActiveFp}`]);

    for (const cand of peerCommits) {
        if (versions.length >= 16) break;
        if (cand.id === exactCommit.id) continue;
        if (cand.branch_id && cand.branch_id === headCommit.branch_id && cand.floor_list_hash === headCommit.floor_list_hash) {
            continue;
        }
        let candRecords;
        try {
            candRecords = getBlobJson(db, cand.floor_list_hash, rawCache);
        } catch {
            continue;
        }
        if (!Array.isArray(candRecords) || candRecords.length < targetFloor) continue;
        const candRec = candRecords[targetFloor - 1];
        const candFp = getFloorContentFingerprint(candRec);
        if (candFp === targetActiveFp) continue;

        const br = getBranch(cand.branch_id);
        const trackHeadCommitId = br?.head_commit_id || cand.id;
        const isParallelBranch = trackHeadCommitId !== headCommit.id
            && (br?.branch_kind === 'manual' || br?.branch_kind === 'regen' || br?.branch_kind === 'auto_swipe_fork');
        const fpKey = isParallelBranch ? `track:${trackHeadCommitId}:fp:${candFp}` : `fp:${candFp}`;
        if (seenAltFps.has(fpKey)) continue;

        if (targetFloor > 1 && !hasMatchingPrefix(headRecords, candRecords, targetFloor - 1)) {
            continue;
        }
        seenAltFps.add(fpKey);

        let candText = candRec.preview || '';
        try {
            const candMsg = reconstructFloor(db, candRec, rawCache);
            if (typeof candMsg?.mes === 'string') {
                candText = candMsg.mes;
            }
        } catch {
            // 解压失败时使用 rec.preview 兜底
        }

        const dedupKey = isParallelBranch ? `track:${trackHeadCommitId}:text:${candText}` : `text:${candText}`;
        if (seenVersionContent.has(dedupKey)) continue;
        seenVersionContent.add(dedupKey);

        let verLabel = '历史版本';
        if (br?.branch_kind === 'regen' || cand.op_kind === 'regen_reply') {
            verLabel = br?.name || '重抽版本';
        } else if (cand.label && !SYSTEM_PLACEHOLDER_LABELS.has(cand.label)) {
            verLabel = cand.label;
        } else if (cand.op_kind === 'swipe_new' || cand.op_kind === 'auto_swipe') {
            verLabel = '候选回复';
        } else if (br?.branch_kind === 'manual' || br?.branch_kind === 'auto_swipe_fork') {
            verLabel = compactBranchLabel(br.name);
        }

        versions.push({
            key: `commit:${cand.id}`,
            label: verLabel,
            commitId: cand.id,
            swipeId: candRec.activeSwipeId ?? null,
            preview: cleanStoryExcerpt(candText, 80),
            isActive: false,
            opReason: cand.op_reason || cand.op_kind,
            createdAt: cand.created_at,
        });
    }

    // 查询该楼位关联的手动检查点
    const cpRow = db.get(
        `SELECT * FROM checkpoints
         WHERE commit_id = ? OR (commit_id = ? AND floor_index = ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
        exactCommit.id,
        headCommit.id,
        targetFloor - 1,
    );

    return {
        headCommitId,
        exactCommitId: exactCommit.id,
        isExactCommit,
        targetFloor,
        totalFloors,
        chatName: exactCommit.chat_name || headCommit.chat_name || '',
        branchId: exactCommit.branch_id || headCommit.branch_id || null,
        commitCreatedAt: exactCommit.created_at,
        pinned: Boolean(exactCommit.pinned || cpRow),
        checkpointName: cpRow?.name || null,
        label: exactCommit.label || null,
        floors,
        versions,
    };
}
