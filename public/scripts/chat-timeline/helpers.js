// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';

/** 转义 HTML 特殊字符，防止正文、标签或名称触发 XSS */
export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        '\'': '&#39;',
    })[ch]);
}

/** 将字节数格式化为紧凑可读文本 */
export function formatBytes(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let val = num;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx++;
    }
    const digits = idx === 0 ? 0 : (val >= 100 ? 0 : (val >= 10 ? 1 : 2));
    return `${val.toFixed(digits)} ${units[idx]}`;
}

/** 将时间戳格式化为本地完整日期时间 */
export function formatTimestamp(ts) {
    if (!ts) return '-';
    const date = typeof ts === 'number' ? new Date(ts) : new Date(String(ts));
    if (Number.isNaN(date.getTime())) return String(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 将时间戳格式化为友好相对时间 */
export function formatRelativeTime(ts, nowMs = Date.now()) {
    if (!ts) return '-';
    const date = typeof ts === 'number' ? new Date(ts) : new Date(String(ts));
    const timeMs = date.getTime();
    if (Number.isNaN(timeMs)) return String(ts);

    const diffSec = Math.floor((nowMs - timeMs) / 1000);
    if (diffSec >= 0 && diffSec < 60) return t`Just now`;
    if (diffSec >= 60 && diffSec < 3600) {
        const mins = Math.floor(diffSec / 60);
        return t`${mins}m ago`;
    }

    const pad = n => String(n).padStart(2, '0');
    const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const nowDate = new Date(nowMs);
    const sameDay = date.getFullYear() === nowDate.getFullYear()
        && date.getMonth() === nowDate.getMonth()
        && date.getDate() === nowDate.getDate();
    if (sameDay && diffSec >= 0) {
        const hrs = Math.floor(diffSec / 3600);
        return hrs <= 6 ? t`${hrs}h ago` : t`Today ${hhmm}`;
    }

    const yesterday = new Date(nowDate);
    yesterday.setDate(nowDate.getDate() - 1);
    if (
        date.getFullYear() === yesterday.getFullYear()
        && date.getMonth() === yesterday.getMonth()
        && date.getDate() === yesterday.getDate()
    ) {
        return t`Yesterday ${hhmm}`;
    }

    return date.getFullYear() === nowDate.getFullYear()
        ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`
        : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 清洗分支名：剥离角色名前缀与 `@21h 32m...` 机器时间戳后缀 */
export function cleanBranchDisplayName(rawName, charName = '') {
    let clean = String(rawName ?? '').trim();
    if (!clean || clean.toLowerCase() === 'main') return t`Main story`;
    clean = clean.replace(/\.jsonl$/i, '');

    if (characterNameSafe(charName)) {
        const escaped = String(charName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        clean = clean.replace(new RegExp(`^${escaped}\\s*-\\s*`, 'i'), '');
    }

    clean = clean.replace(/\s*@\s*\d+h\s*\d+m(?:\s*\d+s)?(?:\s*\d+ms)?$/i, '').trim();
    clean = clean.replace(/\s*@\s*\d{4}-\d{2}-\d{2}(?:[ T_]\d{2}[:-]\d{2}(?:[:-]\d{2})?)?$/i, '').trim();

    const regenMatch = clean.match(/^Regen\s*#\s*(\d+)$/i);
    if (regenMatch) return t`Reroll #${regenMatch[1]}`;
    const branchMatch = clean.match(/^Branch\s*#\s*(\d+)$/i);
    if (branchMatch) return t`Story branch #${branchMatch[1]}`;
    return clean || t`Main story`;
}

/**
 * 精简 Time Machine 剧情线胶囊与窗顶短标题：
 * 剥离 `已删 · `（胶囊已有🗑图标）、角色名前缀及中间公共前缀（多段 ` - ` 取末段），保留最简洁可读支线名。
 * @param {unknown} rawName 原始支线名或聊天名
 * @param {string} [charName=''] 当前角色/群名
 * @returns {string} 精简后的短名
 */
export function formatTrackShortLabel(rawName, charName = '') {
    let clean = String(rawName ?? '').trim();
    if (!clean) return t`Main story`;
    clean = clean.replace(/^已删\s*·\s*/i, '').trim();
    clean = cleanBranchDisplayName(clean, charName);

    const parts = clean.split(/\s+-\s+/).map(p => p.trim()).filter(Boolean);
    if (parts.length > 1) {
        clean = parts[parts.length - 1];
    }
    return clean || t`Main story`;
}

function characterNameSafe(val) {
    return String(val ?? '').trim().length > 0;
}

/** 从对话摘录文本中剥除多余空白并截断为干净摘要 */
export function sanitizeExcerptText(raw, maxLen = 120) {
    const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

const DIRTY_BLOCK_PATTERNS = [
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
    /<details\b[^>]*>[\s\S]*?<\/details>/gi,
    /<!--[\s\S]*?-->/g,
];

const NAKED_CLOSING_TAG_RE = /<\/(?:thinking|think|think_[a-z0-9_-]+|cot|thought|reasoning|analysis|scratchpad)\s*>/gi;

const UNCLOSED_TAIL_PATTERNS = [
    /<(?:thinking|think|think_[a-z0-9_-]+|thought|cot|reasoning|analysis|scratchpad|UpdateVariable|statusbar|memory_table|[a-z0-9_]+_hud|meow_FM|style|script|details)(?=\s|>|\/|$)[\s\S]*$/gi,
    /<!--[\s\S]*$/g,
];

/**
 * 剥离 `<thinking>` / `<think_*>` / `<cot>` / `<thought>` / `<UpdateVariable>` / `*_hud` / `<meow_FM>` 等脏标签及裸闭合思考链，
 * 若剥离后含 `<content>...</content>` 正文包裹优先抽取其内部正文，并支持 `### 正文\n` 前置思考截取；剥离后为空时安全回退原文。
 * @param {unknown} raw 原始文本
 * @param {number} [maxLen=0] 大于 0 时折叠为单行并截断，否则保留自然分段
 * @returns {string} 清洗后的文本
 */
export function cleanStoryText(raw, maxLen = 0) {
    const source = String(raw ?? '');
    if (!source.trim()) return '';

    let cleaned = source;

    // 1. 剥离成对思考链 / HUD / 样式块，再处理缺少开标签的裸闭合思考标签
    for (const re of DIRTY_BLOCK_PATTERNS) {
        cleaned = cleaned.replace(re, ' ');
    }

    NAKED_CLOSING_TAG_RE.lastIndex = 0;
    let lastCloseEnd = -1;
    let closeMatch;
    while ((closeMatch = NAKED_CLOSING_TAG_RE.exec(cleaned)) !== null) {
        lastCloseEnd = closeMatch.index + closeMatch[0].length;
    }
    if (lastCloseEnd !== -1) {
        const afterClose = cleaned.slice(lastCloseEnd);
        if (afterClose.trim()) {
            cleaned = afterClose;
        } else {
            cleaned = cleaned.replace(NAKED_CLOSING_TAG_RE, ' ');
        }
    }

    // 2. 若剩余内容存在成对 <content>...</content> 且内部非空，优先抽取正文（规避外围 time_format/hud 杂项）
    const contentBlocks = [...cleaned.matchAll(/<content\b[^>]*>([\s\S]*?)<\/content>/gi)]
        .map(m => String(m[1] || '').trim())
        .filter(Boolean);
    if (contentBlocks.length > 0) {
        cleaned = contentBlocks.join('\n\n');
    }

    // 3. 若含预设自检/思考前缀且紧随 `### 正文\n`，直接保留 `### 正文` 之后的剧情正文
    const bodyMarker = cleaned.match(/(?:^|\n)[ \t]*###[ \t]*正文[ \t]*\r?\n([\s\S]+)$/);
    if (bodyMarker) {
        const preamble = cleaned.slice(0, bodyMarker.index);
        const hadThinkingHint = /<\/?(?:thinking|think|think_[a-z0-9_-]+|cot|thought|reasoning|analysis|scratchpad)\b/i.test(source)
            || /(?:自检|思考|审查|校验)/.test(preamble);
        if (hadThinkingHint && bodyMarker[1].trim()) {
            cleaned = bodyMarker[1];
        }
    }

    for (const re of UNCLOSED_TAIL_PATTERNS) {
        cleaned = cleaned.replace(re, ' ');
    }
    cleaned = cleaned.replace(/<[^>]+>/g, ' ');

    if (maxLen > 0) {
        const single = cleaned.replace(/\s+/g, ' ').trim();
        if (single) {
            return single.length > maxLen ? `${single.slice(0, maxLen)}…` : single;
        }
        return sanitizeExcerptText(source, maxLen);
    }

    const formatted = cleaned
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    if (formatted) return formatted;
    return source.replace(/\r\n?/g, '\n').trim();
}

/** 将操作原因枚举转换为直白自然语言标签 */
export function formatOpLabel(opReason) {
    const key = String(opReason || '').trim();
    switch (key) {
        case 'user_send': return t`You spoke`;
        case 'ai_reply':
        case 'ws_server_persisted': return t`Story reply`;
        case 'swipe_new': return t`Alt reply`;
        case 'auto_swipe': return t`Auto retry`;
        case 'swipe_switch': return t`Switched reply`;
        case 'swipe_delete': return t`Removed reply`;
        case 'regen_remove': return t`Before reroll`;
        case 'regen_reply': return t`Reroll`;
        case 'continue': return t`Continued`;
        case 'stream_abort': return t`Paused reply`;
        case 'tool_call': return t`Tool step`;
        case 'edit': return t`Message edited`;
        case 'edit_autosave': return t`Edit draft`;
        case 'delete': return t`Removed floor`;
        case 'truncate':
        case 'pre_truncate': return t`Before cut`;
        case 'checkpoint':
        case 'manual': return t`Starred save`;
        case 'branch': return t`Story branch`;
        case 'pre_restore': return t`Before rollback`;
        case 'restore_new': return t`Saved copy`;
        case 'restore_in_place': return t`Restored progress`;
        case 'state_change':
        case 'state_delete':
        case 'state_backfill': return t`Data sync`;
        case 'import': return t`Imported`;
        case 'initial':
        case 'initial_capture': return t`Starting point`;
        default: return key || t`Auto save`;
    }
}

/** 计算卡片左侧细彩条分类：checkpoint | regen | branch | main */
export function classifyTone(commit, branch = null) {
    if (commit?.checkpointName || commit?.opReason === 'checkpoint' || commit?.opKind === 'checkpoint') return 'checkpoint';
    if (
        commit?.opReason === 'regen_reply'
        || commit?.opReason === 'regen_remove'
        || commit?.opReason === 'pre_truncate'
        || commit?.opKind === 'regen'
        || branch?.branchKind === 'regen'
    ) {
        return 'regen';
    }
    if (
        commit?.opReason === 'branch'
        || commit?.opKind === 'branch'
        || branch?.branchKind === 'manual'
        || branch?.isAuto
    ) {
        return 'branch';
    }
    return 'main';
}

/** 规范化 `/graph` 返回体，兼容驼峰/下划线及局部可选字段 */
export function normalizeGraphData(rawGraph) {
    const src = rawGraph && typeof rawGraph === 'object' ? rawGraph : {};

    const branches = Array.isArray(src.branches)
        ? src.branches.map(b => ({
            id: String(b.id ?? b.branch_id ?? b.branchId ?? ''),
            name: String(b.name ?? b.label ?? b.id ?? ''),
            headCommitId: b.headCommitId ?? b.head_commit_id ?? null,
            branchKind: String(b.branchKind ?? b.branch_kind ?? ''),
            isAuto: Boolean(b.isAuto ?? b.is_auto),
            isActive: Boolean(b.isActive ?? b.is_active),
        })).filter(b => b.id)
        : [];

    const checkpoints = Array.isArray(src.checkpoints)
        ? src.checkpoints.map(cp => ({
            id: String(cp.id ?? cp.checkpoint_id ?? cp.commitId ?? cp.commit_id ?? ''),
            commitId: String(cp.commitId ?? cp.commit_id ?? ''),
            floorIndex: cp.floorIndex ?? cp.floor_index ?? null,
            name: String(cp.name ?? cp.label ?? ''),
            createdAt: cp.createdAt ?? cp.created_at ?? null,
        })).filter(cp => cp.commitId)
        : [];

    const cpByCommit = new Map(checkpoints.map(cp => [cp.commitId, cp]));
    const headSet = new Set(branches.map(b => b.headCommitId).filter(Boolean).map(String));

    const commits = Array.isArray(src.commits)
        ? src.commits.map(c => {
            const id = String(c.id ?? c.commit_id ?? c.commitId ?? '');
            const cp = cpByCommit.get(id);
            return {
                id,
                parentId: c.parentId ?? c.parent_id ?? null,
                branchId: String(c.branchId ?? c.branch_id ?? ''),
                floorCount: Number(c.floorCount ?? c.floor_count ?? 0) || 0,
                opReason: String(c.opReason ?? c.op_reason ?? ''),
                opKind: String(c.opKind ?? c.op_kind ?? ''),
                label: String(c.label ?? cp?.name ?? ''),
                summary: String(c.summary ?? c.previewText ?? c.preview ?? ''),
                pinned: Boolean(c.pinned ?? c.is_pinned ?? cp),
                isHead: Boolean(c.isHead ?? c.is_head ?? headSet.has(id)),
                isCurrent: Boolean(c.isCurrent ?? c.is_current),
                checkpointName: cp?.name || String(c.checkpointName ?? c.checkpoint_name ?? ''),
                createdAt: c.createdAt ?? c.created_at ?? null,
            };
        }).filter(c => c.id)
        : [];

    const swipeClusters = Array.isArray(src.swipeClusters)
        ? src.swipeClusters.map((cl, idx) => ({
            id: String(cl.id ?? cl.clusterId ?? `cluster_${idx}`),
            anchorCommitId: String(cl.anchorCommitId ?? cl.anchor_commit_id ?? cl.commitId ?? cl.commit_id ?? cl.parentId ?? ''),
            items: Array.isArray(cl.items ?? cl.swipes ?? cl.commits)
                ? (cl.items ?? cl.swipes ?? cl.commits).map((item, sIdx) => ({
                    id: String(item.id ?? item.commitId ?? item.commit_id ?? `${idx}_${sIdx}`),
                    commitId: String(item.commitId ?? item.commit_id ?? item.id ?? ''),
                    swipeId: item.swipeId ?? item.swipe_id ?? sIdx,
                    summary: String(item.summary ?? item.previewText ?? item.preview ?? ''),
                    createdAt: item.createdAt ?? item.created_at ?? null,
                }))
                : [],
        })).filter(cl => cl.anchorCommitId && cl.items.length > 0)
        : [];

    return {
        branches,
        commits,
        checkpoints,
        swipeClusters,
        stats: src.stats && typeof src.stats === 'object' ? src.stats : {},
    };
}

/** 构建回滚二次确认弹窗所需的楼层差与被撤回消息首尾预览摘要 */
export function buildRollbackPreviewSummary(liveChat, targetFloorCount) {
    const messages = Array.isArray(liveChat) ? liveChat : [];
    const currentCount = messages.length;
    const targetCount = Math.max(0, Number(targetFloorCount) || 0);

    if (currentCount > targetCount) {
        const removed = messages.slice(targetCount);
        const removedCount = removed.length;
        const toItem = (msg, offset) => ({
            floorIndex: targetCount + offset,
            speaker: String(msg?.name || (msg?.is_user ? t`You` : t`Character`)),
            preview: sanitizeExcerptText(msg?.mes, 110) || t`(Empty message)`,
        });

        const previewItems = [toItem(removed[0], 0)];
        if (removedCount > 2) previewItems.push({ isEllipsis: true, omittedCount: removedCount - 2 });
        if (removedCount >= 2) previewItems.push(toItem(removed[removedCount - 1], removedCount - 1));

        return {
            currentCount,
            targetCount,
            removedCount,
            headline: t`Current floor ${currentCount} → Floor ${targetCount} (${removedCount} later message(s) will be tucked away)`,
            previewItems,
        };
    }

    if (currentCount < targetCount) {
        const restoredCount = targetCount - currentCount;
        return {
            currentCount,
            targetCount,
            removedCount: 0,
            headline: t`Current floor ${currentCount} → Floor ${targetCount} (+${restoredCount} message(s) will be restored)`,
            previewItems: [],
        };
    }

    return {
        currentCount,
        targetCount,
        removedCount: 0,
        headline: t`Current floor ${currentCount} → Floor ${targetCount} (same floor count)`,
        previewItems: [],
    };
}
