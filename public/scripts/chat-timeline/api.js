// SPDX-License-Identifier: AGPL-3.0-or-later

import { getContext } from '../st-context.js';

const BASE_URL = '/api/chat-timeline';

/**
 * 时间线备份 API 请求异常，附带 HTTP 状态码与服务端冲突信息。
 */
export class TimelineApiError extends Error {
    /**
     * @param {string} message 错误描述
     * @param {{ status?: number, code?: string | null, currentIntegrity?: string | null, payload?: any }} [details]
     */
    constructor(message, { status = 0, code = null, currentIntegrity = null, payload = null } = {}) {
        super(message);
        this.name = 'TimelineApiError';
        this.status = status;
        this.code = code;
        this.currentIntegrity = currentIntegrity;
        this.payload = payload;
    }
}

/**
 * 去掉聊天文件名末尾的 `.jsonl` 扩展名。
 * @param {unknown} name 文件名
 * @returns {string} 规范化名称
 */
export function stripChatExtension(name) {
    return String(name ?? '').trim().replace(/\.jsonl$/i, '');
}

/**
 * 从当前前端上下文解析活跃角色卡或群组目标描述。
 * @param {object|null} [override] 可选显式目标覆盖
 * @returns {{ isGroup: boolean, avatarUrl?: string, chName?: string, groupId?: string, chatName?: string, displayName?: string, characterId?: number } | null}
 */
export function resolveActiveTimelineTarget(override = null) {
    if (override && typeof override === 'object' && typeof override.isGroup === 'boolean') {
        const chatName = stripChatExtension(override.chatName || '');
        if (override.isGroup) {
            const groupId = String(override.groupId || '').trim();
            if (!groupId) return null;
            return {
                isGroup: true,
                groupId,
                ...(chatName ? { chatName } : {}),
                displayName: String(override.displayName || override.chName || groupId),
            };
        }
        const avatarUrl = String(override.avatarUrl || '').trim();
        if (!avatarUrl) return null;
        return {
            isGroup: false,
            avatarUrl,
            chName: String(override.chName || avatarUrl),
            ...(chatName ? { chatName } : {}),
            ...(override.characterId !== undefined ? { characterId: Number(override.characterId) } : {}),
            displayName: String(override.displayName || override.chName || avatarUrl),
        };
    }

    const ctx = getContext();
    if (!ctx) return null;

    if (ctx.groupId) {
        const group = Array.isArray(ctx.groups) ? ctx.groups.find(g => g?.id == ctx.groupId) : null;
        const chatName = stripChatExtension(group?.chat_id || ctx.chatId || '');
        return {
            isGroup: true,
            groupId: String(ctx.groupId),
            ...(chatName ? { chatName } : {}),
            displayName: String(group?.name || ctx.groupId),
        };
    }

    const chid = ctx.characterId;
    const character = chid !== undefined && chid !== null ? ctx.characters?.[chid] : null;
    if (!character?.avatar) {
        return null;
    }

    const chatName = stripChatExtension(character.chat || ctx.chatId || '');
    return {
        isGroup: false,
        avatarUrl: String(character.avatar),
        chName: String(character.name || character.avatar),
        ...(chatName ? { chatName } : {}),
        characterId: Number(chid),
        displayName: String(character.name || character.avatar),
    };
}

/**
 * 构造发送给 `/api/chat-timeline/*` 的标准目标请求字段。
 * @param {object} target 目标对象
 * @returns {Record<string, any>} 请求载荷字段
 */
function buildTargetBody(target) {
    if (!target || typeof target !== 'object') {
        throw new TimelineApiError('No active character or group selected');
    }
    const body = {
        isGroup: Boolean(target.isGroup),
    };
    if (target.isGroup) {
        body.groupId = String(target.groupId || '');
    } else {
        if (target.avatarUrl) {
            body.avatarUrl = String(target.avatarUrl);
        }
        if (target.chName) {
            body.chName = String(target.chName);
        }
    }
    if (target.chatName) {
        body.chatName = stripChatExtension(target.chatName);
    }
    return body;
}

/**
 * 统一发送 POST JSON 请求到 `/api/chat-timeline/*`。
 * @param {string} path 子路径
 * @param {object} [body={}] 请求体
 * @returns {Promise<any>} 响应 JSON
 */
async function postTimelineJson(path, body = {}) {
    const ctx = getContext();
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    const response = await fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        cache: 'no-cache',
        headers,
        body: JSON.stringify(body),
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        const message = String(payload?.message || payload?.error || `HTTP ${response.status}`);
        throw new TimelineApiError(message, {
            status: response.status,
            code: payload?.error ? String(payload.error) : null,
            currentIntegrity: payload?.current_integrity ? String(payload.current_integrity) : null,
            payload,
        });
    }

    return payload;
}

/**
 * 从 Content-Disposition 响应头安全提取下载文件名。
 * @param {string|null} headerValue 响应头值
 * @param {string} fallback 默认文件名
 * @returns {string} 文件名
 */
function parseContentDispositionFilename(headerValue, fallback) {
    const raw = String(headerValue || '');
    const utf8Match = raw.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
        try {
            return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
        } catch { /* ignore malformed encoding */ }
    }
    const asciiMatch = raw.match(/filename=([^;]+)/i);
    if (asciiMatch?.[1]) {
        return asciiMatch[1].trim().replace(/^["']|["']$/g, '') || fallback;
    }
    return fallback;
}

/** 获取用户级全局策略与各卡占用总览 */
export function getPolicyOverview() {
    return postTimelineJson('/policy/get', {});
}

/** 更新用户级全局策略 */
export function updatePolicy(patch) {
    return postTimelineJson('/policy/update', patch || {});
}

/** 切换单个角色卡或群组的时间线备份开关 */
export function toggleTargetBackup(target, { enabled, clearHistory = false, captureInitial = true } = {}) {
    return postTimelineJson('/target/toggle', {
        ...buildTargetBody(target),
        enabled: Boolean(enabled),
        clearHistory: Boolean(clearHistory),
        captureInitial: Boolean(captureInitial),
    });
}

/** 查询当前角色卡/群组的时间线状态与占用统计 */
export function getTargetStatus(target) {
    return postTimelineJson('/target/status', buildTargetBody(target));
}

/** 立即手动拍快照或建立检查点 */
export function createSnapshot(target, { label = '', note = '', isCheckpoint = false } = {}) {
    return postTimelineJson('/snapshot', {
        ...buildTargetBody(target),
        ...(label ? { label: String(label) } : {}),
        ...(note ? { note: String(note) } : {}),
        isCheckpoint: Boolean(isCheckpoint),
    });
}

function buildFloorSelectionArgs({ targetFloor, targetSwipeId } = {}) {
    const args = {};
    if (targetFloor !== undefined && targetFloor !== null) {
        const floorNum = Math.floor(Number(targetFloor));
        if (Number.isFinite(floorNum) && floorNum >= 1) {
            args.targetFloor = floorNum;
        }
    }
    if (targetSwipeId !== undefined && targetSwipeId !== null) {
        const swipeNum = Math.floor(Number(targetSwipeId));
        if (Number.isFinite(swipeNum) && swipeNum >= 0) {
            args.targetSwipeId = swipeNum;
        }
    }
    return args;
}

/** 一次请求获取连续段压缩思维导图与目标状态 */
export function getTimelineMindmap(target) {
    return postTimelineJson('/mindmap', buildTargetBody(target));
}

/** 一次请求获取 macOS Time Machine 整体快照索引与目标状态 */
export function getTimeMachineIndex(target) {
    return postTimelineJson('/timemachine', buildTargetBody(target));
}

/** 获取指定楼层的整体快照气泡窗口与平行版本 */
export function getSnapshotWindow(target, { headCommitId, targetFloor, endFloor, limit = 12, includeVersions = true } = {}) {
    const body = {
        ...buildTargetBody(target),
        headCommitId: String(headCommitId),
        limit: Math.max(1, Math.min(30, Math.floor(Number(limit) || 12))),
        includeVersions: includeVersions !== false,
    };
    if (targetFloor !== undefined && targetFloor !== null) {
        const tf = Math.floor(Number(targetFloor));
        if (Number.isFinite(tf) && tf >= 1) body.targetFloor = tf;
    }
    if (endFloor !== undefined && endFloor !== null) {
        const ef = Math.floor(Number(endFloor));
        if (Number.isFinite(ef) && ef >= 1) body.endFloor = ef;
    }
    return postTimelineJson('/snapshot/window', body);
}

/** 获取指定楼层及相邻上下文预览与同楼历史候选版本 */
export function getFloorPreview(target, { headCommitId, targetFloor, contextRadius = 1 } = {}) {
    const radius = Math.max(0, Math.min(2, Math.floor(Number(contextRadius ?? 1))));
    return postTimelineJson('/floor/preview', {
        ...buildTargetBody(target),
        headCommitId: String(headCommitId),
        targetFloor: Math.max(1, Math.floor(Number(targetFloor) || 1)),
        contextRadius: radius,
    });
}

/** 获取轻量备份箱图谱/列表数据 */
export function getTimelineGraph(target, { mode = 'smart', includeStateUpdates = false, includeAutosave = false, limit = 120 } = {}) {
    return postTimelineJson('/graph', {
        ...buildTargetBody(target),
        mode,
        includeStateUpdates: Boolean(includeStateUpdates),
        includeAutosave: Boolean(includeAutosave),
        limit: Number(limit) || 120,
    });
}

/** 获取单个提交节点的楼层预览详情 */
export function getCommitDetail(target, { commitId, floorOffset = 0, floorLimit = 4 } = {}) {
    return postTimelineJson('/commit/detail', {
        ...buildTargetBody(target),
        commitId: String(commitId),
        floorOffset: Number(floorOffset) || 0,
        floorLimit: Number(floorLimit) || 4,
    });
}

/** 更新提交节点的置顶状态或标签 */
export function updateCommitMeta(target, { commitId, pinned, label } = {}) {
    return postTimelineJson('/commit/update', {
        ...buildTargetBody(target),
        commitId: String(commitId),
        ...(typeof pinned === 'boolean' ? { pinned } : {}),
        ...(label !== undefined ? { label: String(label) } : {}),
    });
}

/** 在指定提交节点或精确楼层创建命名存档点 */
export function createCheckpoint(target, { commitId, headCommitId, floorIndex, targetFloor, targetSwipeId, name, note = '' } = {}) {
    const refId = commitId || headCommitId || '';
    return postTimelineJson('/checkpoint/create', {
        ...buildTargetBody(target),
        ...(refId ? { commitId: String(refId) } : {}),
        ...(floorIndex !== undefined && floorIndex !== null ? { floorIndex: Number(floorIndex) } : {}),
        ...buildFloorSelectionArgs({ targetFloor, targetSwipeId }),
        name: String(name || '').trim(),
        ...(note ? { note: String(note) } : {}),
    });
}

/** 将提交节点或精确楼层恢复为新的独立聊天会话 */
export function restoreAsNewChat(target, { commitId, targetFloor, targetSwipeId, newChatName = '' } = {}) {
    return postTimelineJson('/restore/new', {
        ...buildTargetBody(target),
        commitId: String(commitId),
        ...buildFloorSelectionArgs({ targetFloor, targetSwipeId }),
        ...(newChatName ? { newChatName: String(newChatName).trim() } : {}),
    });
}

/** 原地回滚当前聊天（含安全快照与一致性检验，支持精确楼层/候选版本） */
export function restoreInPlace(target, { commitId, targetFloor, targetSwipeId, expectedIntegrity = null } = {}) {
    return postTimelineJson('/restore/in-place', {
        ...buildTargetBody(target),
        commitId: String(commitId),
        ...buildFloorSelectionArgs({ targetFloor, targetSwipeId }),
        ...(expectedIntegrity ? { expectedIntegrity: String(expectedIntegrity) } : {}),
    });
}

/** 触发目标时间线库垃圾回收与空间压缩 */
export function runTargetGc(target, { aggressive = false } = {}) {
    return postTimelineJson('/gc', {
        ...buildTargetBody(target),
        aggressive: Boolean(aggressive),
    });
}

/** 删除（或软删移入 _trash）目标时间线数据库 */
export function deleteTargetTimeline(target, { softDelete = true } = {}) {
    return postTimelineJson('/target/delete', {
        ...buildTargetBody(target),
        softDelete: Boolean(softDelete),
    });
}

/**
 * 发送二进制导出 POST 请求并触发浏览器下载。
 * @param {string} path 子路径
 * @param {object} body 请求体
 * @param {string} fallbackName 兜底文件名
 * @returns {Promise<string>} 实际下载文件名
 */
async function fetchTimelineDownload(path, body, fallbackName) {
    const ctx = getContext();
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    const response = await fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        cache: 'no-cache',
        headers,
        body: JSON.stringify(body),
    });

    if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new TimelineApiError(
            String(payload?.message || payload?.error || `HTTP ${response.status}`),
            { status: response.status, code: payload?.error ? String(payload.error) : null, payload },
        );
    }

    const blob = await response.blob();
    const filename = parseContentDispositionFilename(response.headers.get('Content-Disposition'), fallbackName);

    const url = URL.createObjectURL(blob);
    try {
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();
    } finally {
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    return filename;
}

/** 导出提交节点或精确楼层为标准 `.jsonl` 或完整 `.zip` 档案并触发浏览器下载 */
export function exportCommit(target, { commitId, targetFloor, targetSwipeId, format = 'jsonl' } = {}) {
    const ext = format === 'zip' ? 'zip' : 'jsonl';
    const floorTag = targetFloor ? `_F${Math.floor(Number(targetFloor))}` : '';
    const fallbackName = `timeline_${String(commitId).slice(0, 8)}${floorTag}.${ext}`;
    return fetchTimelineDownload('/export', {
        ...buildTargetBody(target),
        commitId: String(commitId),
        ...buildFloorSelectionArgs({ targetFloor, targetSwipeId }),
        format: ext,
    }, fallbackName);
}

/** 导出当前角色或群组的完整 `.sqlite` 热备整库文件 */
export function exportTimelineDb(target) {
    const safeName = String(target?.displayName || target?.chName || target?.groupId || 'backup')
        .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
        .slice(0, 32) || 'backup';
    return fetchTimelineDownload('/export-db', buildTargetBody(target), `timeline-${safeName}.sqlite`);
}
