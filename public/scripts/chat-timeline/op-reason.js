// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 聊天写盘意图标签上下文管理（X-Luker-Op-Reason / X-Luker-Op-Turn-Id）。
 *
 * 设计要点：
 * 1. 通过作用域栈支持同步与 async/await 写盘调用（重试或回退全量保存时不会提前丢失）。
 * 2. 通过一次性延迟槽（pending）覆盖 saveChatDebounced 等 setTimeout 延后保存路径。
 * 3. 所有写入字段均做白名单格式校验，防止非法 Header 注入。
 */

export const CHAT_OP_REASONS = Object.freeze({
    USER_SEND: 'user_send',
    AI_REPLY: 'ai_reply',
    SWIPE_NEW: 'swipe_new',
    AUTO_SWIPE: 'auto_swipe',
    SWIPE_SWITCH: 'swipe_switch',
    SWIPE_DELETE: 'swipe_delete',
    REGEN_REMOVE: 'regen_remove',
    REGEN_REPLY: 'regen_reply',
    CONTINUE: 'continue',
    STREAM_ABORT: 'stream_abort',
    TOOL_CALL: 'tool_call',
    EDIT: 'edit',
    EDIT_AUTOSAVE: 'edit_autosave',
    DELETE: 'delete',
    TRUNCATE: 'truncate',
    CHECKPOINT: 'checkpoint',
    BRANCH: 'branch',
    STATE_BACKFILL: 'state_backfill',
});

const REASON_PATTERN = /^[a-z0-9_]{1,32}$/;
const TURN_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_PENDING_TTL_MS = 15000;

/** @type {Array<{ reason: string, turnId: string | null }>} */
const reasonStack = [];

/** @type {{ reason: string, turnId: string | null, expiresAt: number } | null} */
let pendingDebouncedOp = null;

/**
 * 规范化操作原因字符串。
 * @param {unknown} reason 原始原因
 * @returns {string|null} 合法原因标识或 null
 */
export function normalizeChatOpReason(reason) {
    const clean = String(reason ?? '').trim().toLowerCase();
    if (!clean || !REASON_PATTERN.test(clean)) {
        return null;
    }
    return clean;
}

/**
 * 规范化轮次配对 ID（如 regen_remove 与 regen_reply）。
 * @param {unknown} turnId 原始轮次 ID
 * @returns {string|null} 合法轮次 ID 或 null
 */
export function normalizeChatOpTurnId(turnId) {
    const clean = String(turnId ?? '').trim();
    if (!clean || !TURN_ID_PATTERN.test(clean)) {
        return null;
    }
    return clean;
}

/**
 * 生成唯一且符合后端校验规则的轮次配对 ID。
 * @param {string} [prefix='turn'] 前缀
 * @returns {string} 合法的 turnId
 */
export function createOpTurnId(prefix = 'turn') {
    const safePrefix = String(prefix || 'turn').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'turn';
    const timePart = Date.now().toString(36);
    const randPart = Math.random().toString(36).slice(2, 10);
    return `${safePrefix}_${timePart}_${randPart}`.slice(0, 64);
}

/**
 * 构造 HTTP 请求头对象。
 * @param {{ reason: string, turnId: string | null } | null} entry 上下文项
 * @returns {Record<string, string>} 请求头键值对
 */
function buildHeadersFromEntry(entry) {
    if (!entry?.reason) {
        return {};
    }
    /** @type {Record<string, string>} */
    const headers = {
        'X-Luker-Op-Reason': entry.reason,
    };
    if (entry.turnId) {
        headers['X-Luker-Op-Turn-Id'] = entry.turnId;
    }
    return headers;
}

/**
 * 写入一次性延迟意图标签，供 saveChatDebounced() 在稍后触发写盘时消费。
 * @param {string} reason 操作原因
 * @param {string|null} [turnId=null] 可选轮次 ID
 * @param {number} [ttlMs=15000] 过期毫秒数
 */
export function setPendingChatOpReason(reason, turnId = null, ttlMs = DEFAULT_PENDING_TTL_MS) {
    const cleanReason = normalizeChatOpReason(reason);
    if (!cleanReason) {
        return;
    }
    const cleanTurnId = normalizeChatOpTurnId(turnId);
    pendingDebouncedOp = {
        reason: cleanReason,
        turnId: cleanTurnId,
        expiresAt: Date.now() + Math.max(1000, Number(ttlMs) || DEFAULT_PENDING_TTL_MS),
    };
}

/**
 * 清空当前待消费的延迟意图标签。
 */
export function clearPendingChatOpReason() {
    pendingDebouncedOp = null;
}

/**
 * 在指定意图标签作用域内执行同步或异步函数。
 * 支持两种签名：
 * - withChatOpReason(reason, fn)
 * - withChatOpReason(reason, turnId, fn)
 *
 * @template T
 * @param {string} reason 操作原因
 * @param {string | null | (() => T)} turnIdOrFn 轮次 ID 或回调函数
 * @param {(() => T)} [maybeFn] 回调函数
 * @returns {T} 回调返回值
 */
export function withChatOpReason(reason, turnIdOrFn, maybeFn) {
    const fn = typeof turnIdOrFn === 'function' ? turnIdOrFn : maybeFn;
    if (typeof fn !== 'function') {
        throw new TypeError('withChatOpReason requires a callback function');
    }

    const turnId = typeof turnIdOrFn === 'function' ? null : turnIdOrFn;
    const cleanReason = normalizeChatOpReason(reason);
    if (!cleanReason) {
        return fn();
    }

    // 显式作用域操作优先，清理残留的防抖标签以防串味
    clearPendingChatOpReason();

    const frame = {
        reason: cleanReason,
        turnId: normalizeChatOpTurnId(turnId),
    };
    reasonStack.push(frame);

    const removeFrame = () => {
        const idx = reasonStack.lastIndexOf(frame);
        if (idx !== -1) {
            reasonStack.splice(idx, 1);
        }
    };

    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            return result.finally(removeFrame);
        }
        removeFrame();
        return result;
    } catch (error) {
        removeFrame();
        throw error;
    }
}

/**
 * 查看当前生效的操作请求头（不消费延迟槽）。
 * @returns {Record<string, string>} 请求头对象
 */
export function peekChatOpHeaders() {
    if (reasonStack.length > 0) {
        return buildHeadersFromEntry(reasonStack[reasonStack.length - 1]);
    }
    if (pendingDebouncedOp) {
        if (pendingDebouncedOp.expiresAt >= Date.now()) {
            return buildHeadersFromEntry(pendingDebouncedOp);
        }
        pendingDebouncedOp = null;
    }
    return {};
}

/**
 * 读取并消费当前操作请求头。
 * 作用域栈非空时保留栈帧（使 409 重试或 patch->save 回退可复用同一意图）；
 * 作用域栈为空时消费一次性延迟槽。
 * @returns {Record<string, string>} 请求头对象
 */
export function consumeChatOpHeaders() {
    if (reasonStack.length > 0) {
        return buildHeadersFromEntry(reasonStack[reasonStack.length - 1]);
    }
    if (pendingDebouncedOp) {
        const entry = pendingDebouncedOp;
        pendingDebouncedOp = null;
        if (entry.expiresAt >= Date.now()) {
            return buildHeadersFromEntry(entry);
        }
    }
    return {};
}

/**
 * 获取供 fetch headers 合并使用的聊天操作请求头。
 * @returns {Record<string, string>} 请求头对象
 */
export function getChatOpHeaders() {
    return consumeChatOpHeaders();
}
