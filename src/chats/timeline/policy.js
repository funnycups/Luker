import fs from 'node:fs';
import path from 'node:path';

import { getNamedDocRepo, isStorageInitialized } from '../../storage/index.js';
import { runGatedWrite } from '../../sync/in-progress-gate.js';
import { makeFamilyId, normalizeOwner, resolveFallbackPolicyPath } from './paths.js';

export const POLICY_DOC_NAME = 'chat_timeline_policy';

export const DEFAULT_POLICY = Object.freeze({
    defaultMode: 'whitelist',
    branchDisplayMode: 'smart',
    maxPerCardBytes: 200 * 1024 * 1024,
    maxTotalBytes: 2 * 1024 * 1024 * 1024,
    warmDays: 30,
    coldDays: 30,
    autoPruneColdShortBranches: false,
    charOverrides: {},
    groupOverrides: {},
});

const VALID_DEFAULT_MODES = new Set(['whitelist', 'blacklist', 'all', 'off']);
const VALID_BRANCH_MODES = new Set(['smart', 'strict', 'compact']);

/** 熔断常量：连续失败 3 次后熔断 10 分钟，自动退回原生备份兜底 */
export const CIRCUIT_FAILURE_THRESHOLD = 3;
export const CIRCUIT_OPEN_MS = 10 * 60 * 1000;

/** 纯内存 O(1) 策略缓存：ownerHandle -> Policy */
const policyCache = new Map();
/** 并发加载去重：ownerHandle -> Promise<Policy> */
const policyLoadPromises = new Map();

/** 熔断与健康状态缓存：`${handle}\0${familyId}` -> HealthState */
const healthCache = new Map();

/**
 * 深拷贝并校验策略对象，补全所有默认值。
 * @param {any} raw
 * @returns {object}
 */
export function normalizePolicy(raw) {
    const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const defaultMode = VALID_DEFAULT_MODES.has(src.defaultMode) ? src.defaultMode : DEFAULT_POLICY.defaultMode;
    const branchDisplayMode = VALID_BRANCH_MODES.has(src.branchDisplayMode) ? src.branchDisplayMode : DEFAULT_POLICY.branchDisplayMode;

    const maxPerCardBytes = Number.isFinite(Number(src.maxPerCardBytes)) && Number(src.maxPerCardBytes) >= 1024 * 1024
        ? Math.floor(Number(src.maxPerCardBytes))
        : DEFAULT_POLICY.maxPerCardBytes;

    const maxTotalBytes = Number.isFinite(Number(src.maxTotalBytes)) && Number(src.maxTotalBytes) >= 5 * 1024 * 1024
        ? Math.floor(Number(src.maxTotalBytes))
        : DEFAULT_POLICY.maxTotalBytes;

    const warmDays = Number.isFinite(Number(src.warmDays)) && Number(src.warmDays) >= 1
        ? Math.floor(Number(src.warmDays))
        : DEFAULT_POLICY.warmDays;

    const coldDays = Number.isFinite(Number(src.coldDays)) && Number(src.coldDays) >= 1
        ? Math.floor(Number(src.coldDays))
        : DEFAULT_POLICY.coldDays;

    const autoPruneColdShortBranches = typeof src.autoPruneColdShortBranches === 'boolean'
        ? src.autoPruneColdShortBranches
        : DEFAULT_POLICY.autoPruneColdShortBranches;

    const charOverrides = {};
    if (src.charOverrides && typeof src.charOverrides === 'object' && !Array.isArray(src.charOverrides)) {
        for (const [k, v] of Object.entries(src.charOverrides)) {
            if (typeof k === 'string' && k && typeof v === 'boolean') {
                charOverrides[k] = v;
            }
        }
    }

    const groupOverrides = {};
    if (src.groupOverrides && typeof src.groupOverrides === 'object' && !Array.isArray(src.groupOverrides)) {
        for (const [k, v] of Object.entries(src.groupOverrides)) {
            if (typeof k === 'string' && k && typeof v === 'boolean') {
                groupOverrides[k] = v;
            }
        }
    }

    return {
        defaultMode,
        branchDisplayMode,
        maxPerCardBytes,
        maxTotalBytes,
        warmDays,
        coldDays,
        autoPruneColdShortBranches,
        charOverrides,
        groupOverrides,
    };
}

/**
 * 克隆策略对象，避免外部直接修改缓存引用。
 * @param {object} policy
 * @returns {object}
 */
function clonePolicy(policy) {
    return {
        ...policy,
        charOverrides: { ...policy.charOverrides },
        groupOverrides: { ...policy.groupOverrides },
    };
}

/**
 * 在存储未初始化（如独立单测）时安全走本地降级文件读写，否则走 NamedDocRepo。
 * @param {object} owner
 * @returns {Promise<object>}
 */
async function readPolicyFromStorage(owner) {
    const { handle } = normalizeOwner(owner);
    if (isStorageInitialized()) {
        try {
            const repo = getNamedDocRepo();
            const doc = await repo.get(handle, 'globalStates', POLICY_DOC_NAME);
            return normalizePolicy(doc);
        } catch {
            // 存储异常时尝试本地回退，避免阻断读写
        }
    }
    const fallbackPath = resolveFallbackPolicyPath(owner);
    try {
        if (fs.existsSync(fallbackPath)) {
            const parsed = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
            return normalizePolicy(parsed);
        }
    } catch {
        // 忽略损坏的降级文件，返回默认策略
    }
    return normalizePolicy(DEFAULT_POLICY);
}

/**
 * 持久化策略文档。
 * @param {object} owner
 * @param {object} policy
 * @returns {Promise<void>}
 */
async function writePolicyToStorage(owner, policy) {
    const { handle, userRoot } = normalizeOwner(owner);
    const writeFn = async () => {
        if (isStorageInitialized()) {
            const repo = getNamedDocRepo();
            await repo.save(handle, 'globalStates', POLICY_DOC_NAME, policy);
            return;
        }
        const fallbackPath = resolveFallbackPolicyPath(owner);
        fs.mkdirSync(path.dirname(fallbackPath), { recursive: true });
        const tmpPath = `${fallbackPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(policy, null, 2), 'utf8');
        fs.renameSync(tmpPath, fallbackPath);
    };

    try {
        await runGatedWrite({ userRoot, handle }, writeFn, { dirty: true });
    } catch {
        // 门控不可用时直接落盘，确保单测和异常场景可用
        await writeFn();
    }
}

/**
 * 构造熔断状态键。
 * @param {string} ownerHandle
 * @param {string} familyId
 * @returns {string}
 */
function makeHealthKey(ownerHandle, familyId) {
    return `${ownerHandle}\0${familyId}`;
}

/**
 * 读取目标的健康与熔断状态。
 * @param {string} ownerHandle
 * @param {string} familyId
 * @returns {{ ok: boolean, circuitOpen: boolean, circuitOpenUntil: number | null, consecutiveFailures: number, lastError: string | null, lastFailureAt: number | null, lastSuccessAt: number | null }}
 */
export function getTargetHealth(ownerHandle, familyId) {
    const entry = healthCache.get(makeHealthKey(ownerHandle, familyId));
    const now = Date.now();
    if (!entry) {
        return {
            ok: true,
            circuitOpen: false,
            circuitOpenUntil: null,
            consecutiveFailures: 0,
            lastError: null,
            lastFailureAt: null,
            lastSuccessAt: null,
        };
    }
    const circuitOpen = entry.circuitOpenUntil > now;
    return {
        ok: !circuitOpen && entry.consecutiveFailures === 0,
        circuitOpen,
        circuitOpenUntil: circuitOpen ? entry.circuitOpenUntil : null,
        consecutiveFailures: entry.consecutiveFailures,
        lastError: entry.lastError,
        lastFailureAt: entry.lastFailureAt,
        lastSuccessAt: entry.lastSuccessAt,
    };
}

/**
 * 记录一次成功写入并重置熔断计数。
 * @param {string} ownerHandle
 * @param {string} familyId
 */
export function recordTargetSuccess(ownerHandle, familyId) {
    const key = makeHealthKey(ownerHandle, familyId);
    const prev = healthCache.get(key);
    healthCache.set(key, {
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
        lastError: null,
        lastFailureAt: prev?.lastFailureAt || null,
        lastSuccessAt: Date.now(),
    });
}

/**
 * 记录一次写入失败；连续失败达到阈值时开启 10 分钟熔断。
 * @param {string} ownerHandle
 * @param {string} familyId
 * @param {unknown} error
 */
export function recordTargetFailure(ownerHandle, familyId, error) {
    const key = makeHealthKey(ownerHandle, familyId);
    const prev = healthCache.get(key) || {
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
        lastError: null,
        lastFailureAt: null,
        lastSuccessAt: null,
    };
    const now = Date.now();
    const failures = prev.consecutiveFailures + 1;
    const circuitOpenUntil = failures >= CIRCUIT_FAILURE_THRESHOLD ? now + CIRCUIT_OPEN_MS : prev.circuitOpenUntil;
    healthCache.set(key, {
        consecutiveFailures: failures,
        circuitOpenUntil,
        lastError: error instanceof Error ? error.message : String(error || 'unknown error'),
        lastFailureAt: now,
        lastSuccessAt: prev.lastSuccessAt,
    });
}

/**
 * 判断目标在给定策略下是否启用时间线备份。
 * @param {object} policy
 * @param {{ isGroup?: boolean, familyKey: string }} target
 * @returns {boolean}
 */
export function evaluateTargetEnabled(policy, target) {
    if (!policy || !target?.familyKey) {
        return false;
    }
    const key = String(target.familyKey);
    const overrides = target.isGroup ? policy.groupOverrides : policy.charOverrides;
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
        return Boolean(overrides[key]);
    }
    return policy.defaultMode === 'blacklist' || policy.defaultMode === 'all';
}

/**
 * 纯内存 O(1) 同步判断某角色/群组当前是否启用时间线增量备份。
 * 未预热或处于熔断状态时返回 `false`（自动回退到原生备份兜底）。
 * @param {string} ownerHandle
 * @param {{ isGroup?: boolean, familyKey: string, familyId?: string }} target
 * @returns {boolean}
 */
export function isTimelineBackupActive(ownerHandle, target) {
    if (!ownerHandle || !target?.familyKey) {
        return false;
    }
    const policy = policyCache.get(String(ownerHandle));
    if (!policy) {
        return false;
    }
    if (!evaluateTargetEnabled(policy, target)) {
        return false;
    }
    const familyId = target.familyId || makeFamilyId(target);
    const health = healthCache.get(makeHealthKey(String(ownerHandle), familyId));
    if (health && health.circuitOpenUntil > Date.now()) {
        return false;
    }
    return true;
}

/**
 * 检查用户的策略是否已预热到内存。
 * @param {string} ownerHandle
 * @returns {boolean}
 */
export function isPolicyLoaded(ownerHandle) {
    return policyCache.has(String(ownerHandle || ''));
}

/**
 * 异步预热指定用户的备份策略到内存缓存。
 * @param {object} owner
 * @returns {Promise<object>}
 */
export async function preloadUserPolicy(owner) {
    const { handle } = normalizeOwner(owner);
    if (policyCache.has(handle)) {
        return clonePolicy(policyCache.get(handle));
    }
    let pending = policyLoadPromises.get(handle);
    if (!pending) {
        pending = readPolicyFromStorage(owner)
            .then((policy) => {
                policyCache.set(handle, policy);
                return policy;
            })
            .finally(() => {
                policyLoadPromises.delete(handle);
            });
        policyLoadPromises.set(handle, pending);
    }
    const loaded = await pending;
    return clonePolicy(loaded);
}

/**
 * 读取用户策略（如尚未加载则自动从存储读取并缓存）。
 * @param {object} owner
 * @returns {Promise<object>}
 */
export async function getUserPolicy(owner) {
    return preloadUserPolicy(owner);
}

/**
 * 合并更新用户策略并持久化，同时刷新内存缓存。
 * @param {object} owner
 * @param {object} patch
 * @returns {Promise<object>}
 */
export async function updateUserPolicy(owner, patch) {
    const { handle } = normalizeOwner(owner);
    const current = await preloadUserPolicy(owner);
    const safePatch = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch : {};
    const merged = normalizePolicy({
        ...current,
        ...safePatch,
        charOverrides: safePatch.charOverrides !== undefined
            ? { ...current.charOverrides, ...safePatch.charOverrides }
            : current.charOverrides,
        groupOverrides: safePatch.groupOverrides !== undefined
            ? { ...current.groupOverrides, ...safePatch.groupOverrides }
            : current.groupOverrides,
    });
    // 允许通过传入 null 清除单个覆盖项
    if (safePatch.charOverrides && typeof safePatch.charOverrides === 'object') {
        for (const [k, v] of Object.entries(safePatch.charOverrides)) {
            if (v === null) {
                delete merged.charOverrides[k];
            }
        }
    }
    if (safePatch.groupOverrides && typeof safePatch.groupOverrides === 'object') {
        for (const [k, v] of Object.entries(safePatch.groupOverrides)) {
            if (v === null) {
                delete merged.groupOverrides[k];
            }
        }
    }

    await writePolicyToStorage(owner, merged);
    policyCache.set(handle, merged);
    return clonePolicy(merged);
}

/**
 * 重命名角色卡目录时，同步迁移 `charOverrides` 键名。
 * @param {object} owner
 * @param {string} oldFamilyKey
 * @param {string} newFamilyKey
 * @returns {Promise<void>}
 */
export async function migrateCharPolicyKey(owner, oldFamilyKey, newFamilyKey) {
    const { handle } = normalizeOwner(owner);
    const current = await preloadUserPolicy(owner);
    if (!Object.prototype.hasOwnProperty.call(current.charOverrides, oldFamilyKey)) {
        return;
    }
    const val = current.charOverrides[oldFamilyKey];
    const next = clonePolicy(current);
    delete next.charOverrides[oldFamilyKey];
    next.charOverrides[newFamilyKey] = val;
    await writePolicyToStorage(owner, next);
    policyCache.set(handle, next);
}

/**
 * 清空内存策略与熔断缓存（供单元测试隔离使用）。
 */
export function resetPolicyRuntimeState() {
    policyCache.clear();
    policyLoadPromises.clear();
    healthCache.clear();
}
