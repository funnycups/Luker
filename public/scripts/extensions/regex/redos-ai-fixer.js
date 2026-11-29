/**
 * 慢正则（ReDoS）AI 诊断、Web Worker 隔离沙箱验毒、回归对拍与安全写回/回滚模块。
 *
 * 设计为可原地挂载的统一内嵌面板：
 * - 在慢正则警告弹窗内原地平滑展开，不额外弹出套娃窗口；
 * - 在正则编辑器顶部内嵌展开（与测试模式同类交互），支持日常主动诊断优化。
 */
import { chat, generateRaw, saveSettings as saveSettingsNow, substituteParams, substituteParamsExtended } from '../../../script.js';
import { t, getCurrentLocale } from '../../i18n.js';
import { accountStorage } from '../../util/AccountStorage.js';
import { ConnectionManagerRequestService } from '../shared.js';
import { ensureStylesheetInjected, renderInlineTextDiffElement } from '../../iteration-library/text-diff.js';
import {
    SCRIPT_TYPES,
    SCRIPT_TYPE_UNKNOWN,
    captureRegexTarget,
    getRuntimeRegexScripts,
    getScriptsByType,
    saveScriptsByType,
    substitute_find_regex,
    updateScopedRegexScripts,
} from './engine.js';
import { REGEX_HARD_THRESHOLD_MS, resetRegexScriptState } from './redos-reporter.js';

/** 备份持久化键名（最多保留最近 20 条） */
export const AI_FIX_BACKUPS_STORAGE_KEY = 'regex_ai_fixer_backups_v1';
/** 记忆上次选中的连接配置 ID */
export const AI_FIX_PROFILE_STORAGE_KEY = 'regex_ai_fixer_profile_id_v1';
/** 最大备份条数 */
export const AI_FIX_MAX_BACKUPS = 20;
/** 单条样本送审/回归最大字符数 */
export const AI_FIX_MAX_SAMPLE_CHARS = 4000;
/** 新正则沙箱单样本硬超时阈值（毫秒） */
export const SANDBOX_CANDIDATE_TIMEOUT_MS = 250;
/** 旧正则回归基线单样本硬超时阈值（毫秒） */
export const SANDBOX_BASELINE_TIMEOUT_MS = 1500;
/** 回归集最多抽取的聊天消息条数 */
export const REGRESSION_MAX_CHAT_SAMPLES = 8;
/** 编辑器主动诊断时默认抽取的聊天消息条数 */
export const EDITOR_PROMPT_CHAT_SAMPLES = 3;

/**
 * 轻量读取本地持久存储，优先使用 Luker 按账号隔离的 accountStorage，测试/异常环境降级 localStorage。
 * @param {string} key 存储键
 * @returns {string | null}
 */
function readStorageItem(key) {
    try {
        if (accountStorage && typeof accountStorage.getItem === 'function') {
            const value = accountStorage.getItem(key);
            if (value !== null && value !== undefined) {
                return value;
            }
        }
    } catch {
        // 忽略 accountStorage 未初始化场景，回退至 localStorage
    }
    try {
        if (typeof localStorage !== 'undefined') {
            return localStorage.getItem(key);
        }
    } catch {
        // 隐私模式或无 DOM 环境下静默降级
    }
    return null;
}

/**
 * 轻量写入本地持久存储。
 * @param {string} key 存储键
 * @param {string} value 写入值
 */
function writeStorageItem(key, value) {
    try {
        if (accountStorage && typeof accountStorage.setItem === 'function') {
            accountStorage.setItem(key, value);
            return;
        }
    } catch {
        // 回退至 localStorage
    }
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(key, value);
        }
    } catch {
        // 忽略存储满或无 DOM 错误
    }
}

/**
 * 获取上次选中的连接配置 ID。
 * @returns {string}
 */
export function getSavedAiFixProfileId() {
    return String(readStorageItem(AI_FIX_PROFILE_STORAGE_KEY) || '').trim();
}

/**
 * 保存上次选中的连接配置 ID。
 * @param {string} profileId 配置 ID（空字符串表示当前主 API）
 */
export function saveAiFixProfileId(profileId) {
    writeStorageItem(AI_FIX_PROFILE_STORAGE_KEY, String(profileId || '').trim());
}

/**
 * @typedef {object} RegexFixBackupEntry
 * @property {string} backupId 唯一备份 ID
 * @property {string} scriptId 正则脚本 ID
 * @property {number} scope 作用域（SCRIPT_TYPES）
 * @property {string} scriptName 脚本名称
 * @property {string} findRegex 修复前的查找正则
 * @property {string} replaceString 修复前的替换模板
 * @property {number} savedAt 保存时间戳（ms）
 */

/**
 * 读取全部 AI 修复备份记录（按时间倒序）。
 * @returns {RegexFixBackupEntry[]}
 */
export function listRegexFixBackups() {
    const raw = readStorageItem(AI_FIX_BACKUPS_STORAGE_KEY);
    if (!raw) {
        return [];
    }
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed.filter(item =>
            item
            && typeof item === 'object'
            && typeof item.scriptId === 'string'
            && typeof item.findRegex === 'string',
        );
    } catch {
        return [];
    }
}

/**
 * 持久化一条修复前备份记录（最多保留最近 20 条）。
 * @param {{ scriptId: string, scope: number, scriptName?: string, findRegex: string, replaceString?: string, savedAt?: number }} entry 备份内容
 * @returns {RegexFixBackupEntry}
 */
export function saveRegexFixBackup(entry) {
    const savedAt = Number.isFinite(entry?.savedAt) ? Number(entry.savedAt) : Date.now();
    const record = {
        backupId: `${String(entry.scriptId)}:${savedAt}:${Math.random().toString(36).slice(2, 8)}`,
        scriptId: String(entry.scriptId),
        scope: Number(entry.scope),
        scriptName: String(entry.scriptName || ''),
        findRegex: String(entry.findRegex ?? ''),
        replaceString: String(entry.replaceString ?? ''),
        savedAt,
    };
    const next = [record, ...listRegexFixBackups()].slice(0, AI_FIX_MAX_BACKUPS);
    writeStorageItem(AI_FIX_BACKUPS_STORAGE_KEY, JSON.stringify(next));
    return record;
}

/**
 * 查找指定脚本最近一次修复备份。
 * @param {string} scriptId 脚本 ID
 * @param {number} [scope] 可选作用域过滤
 * @returns {RegexFixBackupEntry | null}
 */
export function getLatestRegexFixBackup(scriptId, scope = undefined) {
    if (!scriptId) {
        return null;
    }
    const id = String(scriptId);
    const backups = listRegexFixBackups();
    return backups.find(item => item.scriptId === id && (scope === undefined || item.scope === scope)) || null;
}

/**
 * 按备份 ID 删除单条备份记录。
 * @param {string} backupId 备份 ID
 */
export function removeRegexFixBackup(backupId) {
    if (!backupId) {
        return;
    }
    const next = listRegexFixBackups().filter(item => item.backupId !== backupId);
    writeStorageItem(AI_FIX_BACKUPS_STORAGE_KEY, JSON.stringify(next));
}

/**
 * 截断触发慢执行的原始样本，同时保留头部和尾部关键上下文（便于暴露未闭合标签等文末回溯诱因）。
 * @param {string} text 原始文本
 * @param {number} [maxChars=AI_FIX_MAX_SAMPLE_CHARS] 最大长度
 * @returns {string}
 */
export function truncateSlowSample(text, maxChars = AI_FIX_MAX_SAMPLE_CHARS) {
    if (typeof text !== 'string' || text.length === 0) {
        return '';
    }
    if (text.length <= maxChars) {
        return text;
    }
    const omitted = text.length - maxChars;
    const marker = `\n...[truncated ${omitted} chars]...\n`;
    const budget = Math.max(80, maxChars - marker.length);
    const headLen = Math.floor(budget * 0.62);
    const tailLen = Math.max(0, budget - headLen);
    return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

/** Luker 运行时（regexFromString + V8 RegExp）实际共同支持的唯一无重复正则标志 */
const VALID_REGEX_FLAGS_RE = /^(?!.*?(.).*?\1)[gimsu]+$/;

/**
 * 解析形如 `/pattern/flags` 或裸 pattern 的正则字符串。
 * 与 Luker 运行时 `regexFromString` 对齐：仅允许无重复的 `[gimsu]` 标志，拒绝 `d/v/y` 与空模式 `//`。
 * @param {string} input 正则字符串
 * @returns {{ source: string, flags: string, regex: RegExp | null, error: string | null }}
 */
export function parseRegexLiteral(input) {
    const raw = String(input ?? '').trim();
    if (!raw) {
        return { source: '', flags: '', regex: null, error: 'Empty regex pattern' };
    }
    const slashMatch = raw.match(/^\/([\s\S]*)\/([a-zA-Z]*)$/);
    if (slashMatch) {
        const source = slashMatch[1];
        const flags = slashMatch[2];
        if (!source) {
            return { source: '', flags, regex: null, error: 'Empty regex pattern' };
        }
        if (flags && !VALID_REGEX_FLAGS_RE.test(flags)) {
            return {
                source,
                flags,
                regex: null,
                error: `Unsupported or duplicate regex flags "${flags}". Only unique flags from [gimsu] are allowed.`,
            };
        }
        try {
            const compiled = new RegExp(source, flags);
            return { source, flags, regex: compiled, error: null };
        } catch (error) {
            return { source, flags, regex: null, error: error instanceof Error ? error.message : String(error) };
        }
    }
    try {
        const compiled = new RegExp(raw, '');
        return { source: raw, flags: '', regex: compiled, error: null };
    } catch (error) {
        return { source: raw, flags: '', regex: null, error: error instanceof Error ? error.message : String(error) };
    }
}

/**
 * @typedef {object} StaticRiskItem
 * @property {string} code 风险编码
 * @property {'high' | 'medium'} severity 严重级别
 * @property {string} summary 风险简述
 */

/**
 * 对正则做轻量静态预检，快速识别常见 ReDoS 灾难性回溯结构，用于展示标签及辅助 AI 精准定位。
 * @param {string} findRegex 查找正则字符串
 * @returns {{ valid: boolean, error: string | null, source: string, flags: string, risks: StaticRiskItem[] }}
 */
export function analyzeRegexStaticRisks(findRegex) {
    const parsed = parseRegexLiteral(findRegex);
    /** @type {StaticRiskItem[]} */
    const risks = [];
    const seen = new Set();

    const addRisk = (code, severity, summary) => {
        if (seen.has(code)) {
            return;
        }
        seen.add(code);
        risks.push({ code, severity, summary });
    };

    if (!parsed.regex) {
        addRisk('invalid-syntax', 'high', parsed.error || 'Invalid regular expression syntax');
        return { valid: false, error: parsed.error, source: parsed.source, flags: parsed.flags, risks };
    }

    const src = parsed.source;
    const flags = parsed.flags;

    // 1. 开头存在任意跨行/单行通配（极易导致 O(n^2) 滑动窗口回溯）
    if (/^(?:\(\?:|\()?(?:\\s\|\\S|\[\\s\\S\]|\[\\S\\s\]|\[\\w\\W\]|\[\\d\\D\]|\.)(?:\*|\+|\{\d*,\d*\})\??/.test(src)) {
        addRisk('leading-wildcard', 'high', 'Leading unbounded wildcard (e.g. [\\s\\S]* or .*)');
    }

    // 2. 嵌套量词：( ...+ ... )+ / ( ...* ... )* / ( ...{2,} )+ 等指数级回溯高危模式
    if (/\((?!\?[:!=<][^)]*\))[^()]*?(?:[+*]|\{\d+,\d*\})[^()]*?\)(?:[+*]|\{\d+,\d*\})/.test(src)
        || /\(\?:[^()]*?(?:[+*]|\{\d+,\d*\})[^()]*?\)(?:[+*]|\{\d+,\d*\})/.test(src)) {
        addRisk('nested-quantifier', 'high', 'Nested quantifiers inside a repeated group');
    }

    // 3. 重复分组内存在重叠分支，如 (a|aa)+ 或 (\s|\S)+ 或 (.|\n)+
    const altGroupRe = /\((?:\?:)?([^()|]+(?:\|[^()|]+)+)\)(?:[+*]|\{\d+,\d*\})/g;
    let altMatch;
    while ((altMatch = altGroupRe.exec(src)) !== null) {
        const branches = altMatch[1].split('|').map(part => part.trim()).filter(Boolean);
        const hasOverlap = branches.some((branch, idx) =>
            branch === '.'
            || branch === '[\\s\\S]'
            || branch === '[\\S\\s]'
            || (branch === '\\s' && branches.includes('\\S'))
            || (branch === '\\n' && branches.includes('.'))
            || branches.some((other, otherIdx) => otherIdx !== idx && (other.startsWith(branch) || branch.startsWith(other))),
        );
        if (hasOverlap) {
            addRisk('overlapping-alternation', 'high', 'Overlapping alternation branches inside a repeated group');
            break;
        }
    }

    // 4. 无边界前后行断言内含任意通配（如 (?=[\s\S]*foo) / (?!.*bar)）
    if (/\(\?[=!<](?:=|!)?[^)]*(?:\[\\s\\S\]|\[\\S\\s\]|\.)(?:\*|\+)/.test(src)) {
        addRisk('unbounded-lookahead', 'high', 'Unbounded wildcard inside lookaround assertion');
    }

    // 5. 同模式中出现多个无边界通配，容易在失配时引发多项式级回溯
    const wildcards = src.match(/(?:\[\\s\\S\]|\[\\S\\s\]|\[\\w\\W\]|\[\\d\\D\]|(?<!\\)\.)(?:\*|\+)/g);
    if (wildcards && wildcards.length >= 2) {
        addRisk('multiple-wildcards', 'medium', 'Multiple unbounded wildcards in one pattern');
    }

    // 6. 使用 [\s\S] 模拟跨行且未开启 /s 标志
    if (/\[\\s\\S\]|\[\\S\\s\]/.test(src) && !flags.includes('s')) {
        addRisk('dotall-workaround', 'medium', 'Uses [\\s\\S] without /s flag or negated boundary class');
    }

    // 7. 含通配且缺乏锚点限制
    if (wildcards && wildcards.length >= 1 && !/^\^|\\A|\\b/.test(src) && !/\$$|\\Z/.test(src)) {
        addRisk('missing-anchor', 'medium', 'Unanchored wildcard pattern may rescan every offset on mismatch');
    }

    return { valid: true, error: null, source: src, flags, risks };
}

/**
 * 从触发样本与当前聊天消息构建去重回归集。
 * @param {{ triggerSample?: string, chatMessages?: Array<{ mes?: string, is_system?: boolean, name?: string }>, maxChatSamples?: number, maxSampleChars?: number }} params
 * @returns {Array<{ label: string, text: string, isTrigger: boolean }>}
 */
export function collectRegressionSamples({
    triggerSample = '',
    chatMessages = undefined,
    maxChatSamples = REGRESSION_MAX_CHAT_SAMPLES,
    maxSampleChars = AI_FIX_MAX_SAMPLE_CHARS,
} = {}) {
    /** @type {Array<{ label: string, text: string, isTrigger: boolean }>} */
    const samples = [];
    const seen = new Set();

    const pushSample = (label, rawText, isTrigger) => {
        if (typeof rawText !== 'string') {
            return;
        }
        const trimmed = rawText.trim();
        if (!trimmed) {
            return;
        }
        const bounded = truncateSlowSample(rawText, maxSampleChars);
        if (seen.has(bounded)) {
            return;
        }
        seen.add(bounded);
        samples.push({ label, text: bounded, isTrigger });
    };

    if (triggerSample) {
        pushSample(t`Trigger sample`, triggerSample, true);
    }

    const sourceChat = Array.isArray(chatMessages) ? chatMessages : (Array.isArray(chat) ? chat : []);
    let addedChat = 0;
    for (let i = sourceChat.length - 1; i >= 0 && addedChat < maxChatSamples; i--) {
        const msg = sourceChat[i];
        if (!msg || typeof msg.mes !== 'string' || !msg.mes.trim()) {
            continue;
        }
        const beforeCount = samples.length;
        pushSample(t`Chat #${i}`, msg.mes, false);
        if (samples.length > beforeCount) {
            addedChat += 1;
        }
    }

    return samples;
}

/**
 * 选取发给 AI 的少量高代表性样本（优先触发慢执行的样本；若无则取聊天中较长且有代表性的 3 条）。
 * @param {Array<{ label: string, text: string, isTrigger: boolean }>} regressionSamples 回归样本集
 * @returns {Array<{ label: string, text: string }>}
 */
export function selectPromptSamples(regressionSamples) {
    if (!Array.isArray(regressionSamples) || regressionSamples.length === 0) {
        return [];
    }
    const trigger = regressionSamples.find(item => item.isTrigger);
    const others = regressionSamples.filter(item => !item.isTrigger);
    if (trigger) {
        // 有真实慢样本时，优先带触发样本 + 最多 2 条其他聊天样本辅助判断误伤风险
        return [trigger, ...others.slice(0, 2)].map(({ label, text }) => ({
            label,
            text: truncateSlowSample(text, 2400),
        }));
    }
    // 编辑器主动诊断：优先挑内容较长、含常见标签或结构特征的前 3 条
    const ranked = [...others]
        .sort((a, b) => b.text.length - a.text.length)
        .slice(0, EDITOR_PROMPT_CHAT_SAMPLES);
    return ranked.map(({ label, text }) => ({
        label,
        text: truncateSlowSample(text, 1600),
    }));
}

/**
 * 格式化作用域名称。
 * @param {number} scriptType 作用域枚举
 * @param {boolean} [readOnly=false] 是否只读插件脚本
 * @param {string} [runtimeOwner=''] 插件来源标识
 * @returns {string}
 */
export function formatScopeLabel(scriptType, readOnly = false, runtimeOwner = '') {
    if (readOnly || scriptType === SCRIPT_TYPE_UNKNOWN) {
        return runtimeOwner ? t`Plugin (${runtimeOwner})` : t`Plugin (Read-only)`;
    }
    switch (scriptType) {
        case SCRIPT_TYPES.GLOBAL:
            return t`Global`;
        case SCRIPT_TYPES.SCOPED:
            return t`Scoped`;
        case SCRIPT_TYPES.PRESET:
            return t`Preset`;
        default:
            return t`Unknown`;
    }
}

/**
 * 构建发往大模型的诊断与修复对话消息（支持携带沙箱失败后的自动重试反馈）。
 * @param {{
 *   script: object,
 *   scopeLabel: string,
 *   staticRisks: StaticRiskItem[],
 *   stats?: { peakMs?: number, hits?: number, totalMs?: number } | null,
 *   promptSamples?: Array<{ label: string, text: string }>,
 *   retryFeedback?: string | null,
 *   locale?: string,
 * }} params
 * @returns {Array<{ role: 'system' | 'user', content: string }>}
 */
export function buildDiagnosisMessages({
    script,
    scopeLabel,
    staticRisks = [],
    stats = null,
    promptSamples = [],
    retryFeedback = null,
    locale = undefined,
}) {
    const activeLocale = String(locale || (typeof getCurrentLocale === 'function' ? getCurrentLocale() : '') || 'en').toLowerCase();
    const languageDirective = activeLocale.startsWith('zh-tw') || activeLocale.startsWith('zh-hk')
        ? 'Respond diagnosis and notes in Traditional Chinese (繁體中文).'
        : activeLocale.startsWith('zh')
            ? 'Respond diagnosis and notes in concise Simplified Chinese (简体中文).'
            : 'Respond diagnosis and notes in concise English.';

    const systemContent = [
        'You are a JavaScript RegExp (V8 Irregexp) performance and ReDoS remediation specialist for Luker / SillyTavern regex scripts.',
        'Your task: diagnose why the given regex script causes catastrophic backtracking or slow matching, and return a linear-time / bounded drop-in replacement that preserves matching semantics and capture groups.',
        'Strict engineering rules:',
        '1. Output ONLY one valid JSON object matching this exact schema: {"diagnosis": string, "findRegex": string, "replaceString": string, "notes": string[]}. No markdown prose outside JSON.',
        '2. "diagnosis": 2-3 plain, direct sentences explaining the root cause and fix without fluff.',
        '3. "findRegex": MUST be a full JS regex literal string like "/pattern/flags" that compiles with `new RegExp(source, flags)`. Allowed flags are ONLY unique combinations of g, i, m, s, u (do NOT use d, v, y, or duplicate flags). Avoid leading [\\s\\S]* / .*, nested quantifiers, unbounded lookahead, and ambiguous adjacent wildcards. Prefer negated character classes, exact literal anchors/tags, or bounded quantifiers.',
        '4. "replaceString": Preserve the original replaceString verbatim unless capture group indices/names intentionally changed; never break {{match}}, $1, $2, $<name>, trimStrings, or literal $ escapes.',
        '5. "notes": 1-4 short bullet strings covering key changes or edge-case caveats.',
        languageDirective,
    ].join('\n');

    const scriptSummary = {
        scriptName: String(script?.scriptName || ''),
        scope: scopeLabel,
        findRegex: String(script?.findRegex || ''),
        replaceString: String(script?.replaceString || ''),
        trimStrings: Array.isArray(script?.trimStrings) ? script.trimStrings : [],
        placement: Array.isArray(script?.placement) ? script.placement : [],
        markdownOnly: Boolean(script?.markdownOnly),
        promptOnly: Boolean(script?.promptOnly),
        substituteRegex: Number(script?.substituteRegex ?? 0),
        minDepth: script?.minDepth ?? null,
        maxDepth: script?.maxDepth ?? null,
    };

    const sections = [
        '### Target Regex Script',
        JSON.stringify(scriptSummary, null, 2),
    ];

    if (stats && (Number(stats.peakMs) > 0 || Number(stats.hits) > 0)) {
        sections.push(
            '### Observed Runtime Metrics',
            `Peak single execution: ${Math.round(Number(stats.peakMs) || 0)}ms | Hits: ${Number(stats.hits) || 0} | Total: ${Math.round(Number(stats.totalMs) || 0)}ms (auto-pause threshold: ${REGEX_HARD_THRESHOLD_MS}ms)`,
        );
    }

    if (staticRisks.length > 0) {
        sections.push(
            '### Static Pre-scan Findings',
            staticRisks.map(risk => `- [${risk.code}] ${risk.summary}`).join('\n'),
        );
    }

    if (promptSamples.length > 0) {
        sections.push(
            '### Real Input Samples (truncated)',
            promptSamples.map((sample, idx) => `--- Sample ${idx + 1} (${sample.label}) ---\n${sample.text}`).join('\n\n'),
        );
    }

    if (retryFeedback) {
        sections.push(
            '### Previous Candidate FAILED Sandbox Verification — MUST FIX',
            retryFeedback,
            'Provide a corrected JSON response that fixes every verification failure above while staying fast (< 50ms) and preserving non-target message content.',
        );
    }

    return [
        { role: 'system', content: systemContent },
        { role: 'user', content: sections.join('\n\n') },
    ];
}

/**
 * 剥离模型思维链、Markdown 代码块并容错提取最外层 JSON 对象。
 * @param {string} rawText AI 返回原始文本
 * @param {string} [fallbackReplaceString=''] 当模型省略 replaceString 时使用的兜底原值
 * @returns {{ diagnosis: string, findRegex: string, replaceString: string, notes: string[] }}
 */
export function parseAiFixResponse(rawText, fallbackReplaceString = '') {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new Error('AI returned an empty response.');
    }

    // 剥离推理模型可能输出的 <think>/<thinking> 标签块
    let cleaned = rawText
        .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '')
        .trim();

    // 优先提取 fenced code block 内的内容
    const fencedMatches = [...cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    /** @type {string[]} */
    const candidates = [];
    for (const match of fencedMatches) {
        if (match[1]?.trim()) {
            candidates.push(match[1].trim());
        }
    }
    candidates.push(cleaned);

    let parsed = null;
    for (const candidate of candidates) {
        parsed = tryParseJsonObject(candidate);
        if (parsed) {
            break;
        }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Could not parse a valid JSON object from AI response.');
    }

    const findRegex = typeof parsed.findRegex === 'string' ? parsed.findRegex.trim() : '';
    if (!findRegex) {
        throw new Error('AI response is missing a non-empty "findRegex" field.');
    }

    const diagnosis = typeof parsed.diagnosis === 'string' ? parsed.diagnosis.trim() : '';
    const replaceString = typeof parsed.replaceString === 'string'
        ? parsed.replaceString
        : String(fallbackReplaceString ?? '');
    const notes = Array.isArray(parsed.notes)
        ? parsed.notes.map(item => String(item ?? '').trim()).filter(Boolean).slice(0, 6)
        : (typeof parsed.notes === 'string' && parsed.notes.trim() ? [parsed.notes.trim()] : []);

    return {
        diagnosis,
        findRegex,
        replaceString,
        notes,
    };
}

/**
 * 尝试直接 JSON.parse 或按花括号平衡深度截取首个完整 JSON 对象。
 * @param {string} text 文本片段
 * @returns {Record<string, any> | null}
 */
function tryParseJsonObject(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) {
        return null;
    }
    try {
        const direct = JSON.parse(trimmed);
        if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
            return direct;
        }
    } catch {
        // 继续尝试括号平衡抽取
    }

    let start = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0) {
                start = i;
            }
            depth += 1;
        } else if (ch === '}') {
            if (depth > 0) {
                depth -= 1;
                if (depth === 0 && start !== -1) {
                    const slice = trimmed.slice(start, i + 1);
                    try {
                        const obj = JSON.parse(slice);
                        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                            return obj;
                        }
                    } catch {
                        // 当前块非法，继续扫描后续可能的 JSON 块
                    }
                    start = -1;
                }
            }
        }
    }

    return null;
}

/**
 * 对齐 engine-core.js 的宏转义逻辑，用于在主线程将 substituteRegex 预处理后再送入无 DOM 的 Worker。
 * @param {string} value 宏替换值
 * @returns {string}
 */
function sanitizeRegexMacroLocal(value) {
    return (value && typeof value === 'string')
        ? value.replaceAll(/[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/gs, (s) => {
            switch (s) {
                case '\n': return '\\n';
                case '\r': return '\\r';
                case '\t': return '\\t';
                case '\v': return '\\v';
                case '\f': return '\\f';
                case '\0': return '\\0';
                default: return '\\' + s;
            }
        })
        : value;
}

/**
 * 在主线程预处理脚本中的 `substituteRegex` 与 `trimStrings` 宏，产出可直接交给隔离 Worker 执行的纯数据负载。
 * @param {{ findRegex: string, replaceString?: string, trimStrings?: string[], substituteRegex?: number }} script 正则脚本
 * @param {{ substituteExtended?: Function, substitutePlain?: Function }} [deps] 可注入宏处理器（便于单测）
 * @returns {{ findRegex: string, replaceString: string, trimStrings: string[] }}
 */
export function preprocessScriptForSandbox(script, deps = {}) {
    const subExtended = deps.substituteExtended || substituteParamsExtended;
    const subPlain = deps.substitutePlain || substituteParams;
    const rawFind = String(script?.findRegex ?? '');
    const mode = Number(script?.substituteRegex ?? substitute_find_regex.NONE);

    let resolvedFind = rawFind;
    try {
        if (mode === substitute_find_regex.RAW && typeof subExtended === 'function') {
            resolvedFind = subExtended(rawFind);
        } else if (mode === substitute_find_regex.ESCAPED && typeof subExtended === 'function') {
            resolvedFind = subExtended(rawFind, {}, sanitizeRegexMacroLocal);
        }
    } catch {
        resolvedFind = rawFind;
    }

    const trimStrings = Array.isArray(script?.trimStrings)
        ? script.trimStrings.map((item) => {
            const text = String(item ?? '');
            if (!text) return '';
            try {
                return typeof subPlain === 'function' ? String(subPlain(text)) : text;
            } catch {
                return text;
            }
        }).filter(Boolean)
        : [];

    // 预先把 replaceString 里不包含捕获组引用的静态宏保持原样，避免 Worker 依赖主线程宏环境
    const replaceString = String(script?.replaceString ?? '');
    return {
        findRegex: resolvedFind,
        replaceString,
        trimStrings,
    };
}

/**
 * 生成隔离 Web Worker 脚本源码：
 * 完整复刻 Luker `runRegexScript` 的匹配、捕获组（$1 / $<name> / {{match}}）与 `trimStrings` 裁剪逻辑，
 * 避免任何正则在浏览器主线程执行造成卡死。
 * @returns {string}
 */
export function buildSandboxWorkerSource() {
    return `'use strict';
function compileRegexLiteral(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) {
        throw new Error('Empty regex pattern');
    }
    const match = trimmed.match(/^\\/([\\s\\S]*)\\/([a-zA-Z]*)$/);
    if (match) {
        const source = match[1];
        const flags = match[2];
        if (!source) {
            throw new Error('Empty regex pattern');
        }
        if (flags && !/^(?!.*?(.).*?\\1)[gimsu]+$/.test(flags)) {
            throw new Error('Unsupported or duplicate regex flags: ' + flags);
        }
        return new RegExp(source, flags);
    }
    return new RegExp(trimmed, '');
}

function applyTrimStrings(value, trimStrings) {
    let out = String(value ?? '');
    if (!Array.isArray(trimStrings) || trimStrings.length === 0) {
        return out;
    }
    for (let i = 0; i < trimStrings.length; i++) {
        const needle = trimStrings[i];
        if (needle) {
            out = out.split(needle).join('');
        }
    }
    return out;
}

function executeScript(regex, replaceTemplate, trimStrings, rawString) {
    if (!rawString) {
        return '';
    }
    const normalizedReplace = String(replaceTemplate ?? '').replace(/\\{\\{match\\}\\}/gi, '$0');
    return rawString.replace(regex, function () {
        const args = Array.prototype.slice.call(arguments);
        return normalizedReplace.replace(/\\$(\\d+)|\\$<([^>]+)>/g, function (_token, num, groupName) {
            let captured = '';
            if (num) {
                captured = args[Number(num)];
            } else if (groupName) {
                const groups = args[args.length - 1];
                captured = groups && typeof groups === 'object' ? groups[groupName] : '';
            }
            if (!captured) {
                return '';
            }
            return applyTrimStrings(captured, trimStrings);
        });
    });
}

self.onmessage = function (event) {
    const data = event.data || {};
    const { taskId, findRegex, replaceString, trimStrings, sampleText } = data;
    let compiled;
    try {
        compiled = compileRegexLiteral(findRegex);
    } catch (error) {
        self.postMessage({
            taskId,
            ok: false,
            kind: 'syntax_error',
            error: error && error.message ? error.message : String(error),
        });
        return;
    }
    try {
        const t0 = performance.now();
        const output = executeScript(compiled, replaceString, trimStrings, String(sampleText ?? ''));
        const elapsedMs = performance.now() - t0;
        self.postMessage({
            taskId,
            ok: true,
            output,
            elapsedMs,
        });
    } catch (error) {
        self.postMessage({
            taskId,
            ok: false,
            kind: 'runtime_error',
            error: error && error.message ? error.message : String(error),
        });
    }
};
`;
}

/**
 * 使用独立 Blob Web Worker 执行单条样本并在超时瞬间硬杀 `worker.terminate()`。
 * @param {{
 *   findRegex: string,
 *   replaceString: string,
 *   trimStrings: string[],
 *   sampleText: string,
 *   timeoutMs: number,
 *   signal?: AbortSignal | null,
 *   createWorker?: () => { postMessage: Function, terminate: Function, onmessage: Function | null, onerror: Function | null },
 * }} params
 * @returns {Promise<{ ok: boolean, timedOut?: boolean, aborted?: boolean, kind?: string, error?: string, output?: string, elapsedMs: number }>}
 */
export function runSingleSampleInWorker({
    findRegex,
    replaceString,
    trimStrings,
    sampleText,
    timeoutMs,
    signal = null,
    createWorker = null,
}) {
    if (signal?.aborted) {
        return Promise.resolve({ ok: false, aborted: true, kind: 'aborted', error: 'Cancelled', elapsedMs: 0 });
    }

    let blobUrl = null;
    let worker = null;

    const createDefaultWorker = () => {
        if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
            throw new Error('Web Worker is unavailable in this environment.');
        }
        const blob = new Blob([buildSandboxWorkerSource()], { type: 'application/javascript' });
        blobUrl = URL.createObjectURL(blob);
        try {
            return new Worker(blobUrl);
        } catch (error) {
            try {
                URL.revokeObjectURL(blobUrl);
            } catch {
                // 忽略释放异常
            }
            blobUrl = null;
            throw error;
        }
    };

    try {
        worker = typeof createWorker === 'function' ? createWorker() : createDefaultWorker();
    } catch (error) {
        return Promise.resolve({
            ok: false,
            kind: 'worker_unavailable',
            error: error instanceof Error ? error.message : String(error),
            elapsedMs: 0,
        });
    }

    return new Promise((resolve) => {
        let settled = false;
        const startAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const taskId = `rx_${Math.random().toString(36).slice(2, 10)}`;

        const cleanup = () => {
            clearTimeout(timer);
            if (signal && onAbort) {
                signal.removeEventListener('abort', onAbort);
            }
            if (worker) {
                try {
                    worker.onmessage = null;
                    worker.onerror = null;
                    worker.terminate();
                } catch {
                    // 忽略已终止 Worker 的清理异常
                }
                worker = null;
            }
            if (blobUrl) {
                try {
                    URL.revokeObjectURL(blobUrl);
                } catch {
                    // 忽略释放异常
                }
                blobUrl = null;
            }
        };

        const finish = (result) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(result);
        };

        const onAbort = () => {
            finish({ ok: false, aborted: true, kind: 'aborted', error: 'Cancelled', elapsedMs: 0 });
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        const timer = setTimeout(() => {
            const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startAt;
            finish({
                ok: false,
                timedOut: true,
                kind: 'timeout',
                error: `Execution exceeded ${timeoutMs}ms timeout and was terminated.`,
                elapsedMs,
            });
        }, timeoutMs);

        worker.onmessage = (event) => {
            const payload = event?.data || {};
            if (payload.taskId && payload.taskId !== taskId) {
                return;
            }
            if (payload.ok) {
                finish({
                    ok: true,
                    output: String(payload.output ?? ''),
                    elapsedMs: Number(payload.elapsedMs) || 0,
                });
            } else {
                finish({
                    ok: false,
                    kind: payload.kind || 'runtime_error',
                    error: payload.error || 'Worker execution failed',
                    elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startAt,
                });
            }
        };

        worker.onerror = (event) => {
            finish({
                ok: false,
                kind: 'worker_error',
                error: event?.message || 'Sandbox worker error',
                elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startAt,
            });
        };

        worker.postMessage({
            taskId,
            findRegex,
            replaceString,
            trimStrings,
            sampleText,
        });
    });
}

/**
 * 判断候选正则是否对正常正文造成了灾难性破坏（如把原本正常的较长文本大面积清空）。
 * @param {string} inputText 原始输入文本
 * @param {string | null} oldOutput 旧脚本输出（旧脚本超时则为 null）
 * @param {string} newOutput 新脚本输出
 * @returns {boolean}
 */
export function detectCatastrophicOutputDrop(inputText, oldOutput, newOutput) {
    const newTrimmedLen = String(newOutput ?? '').trim().length;
    if (oldOutput !== null && oldOutput !== undefined) {
        const oldTrimmedLen = String(oldOutput).trim().length;
        // 旧输出原本有实质内容（>=40字），新输出几乎为空或骤减超 85%
        if (oldTrimmedLen >= 40 && (newTrimmedLen === 0 || newTrimmedLen / oldTrimmedLen < 0.15)) {
            return true;
        }
        return false;
    }
    // 旧脚本超时无法产出基线时，仅在较长输入几乎被完全吞光（为空或剩余不足 2%）时触发保护
    const inputTrimmedLen = String(inputText ?? '').trim().length;
    return inputTrimmedLen >= 120 && (newTrimmedLen === 0 || newTrimmedLen / inputTrimmedLen < 0.02);
}

/**
 * @typedef {object} SandboxVerificationResult
 * @property {'pass' | 'diff' | 'fail'} verdict 综合结论
 * @property {string | null} failReason 失败原因（pass/diff 为 null）
 * @property {string | null} failKind 失败类型（syntax_error / timeout / catastrophic_drop / runtime_error）
 * @property {number} candidatePeakMs 新正则在回归集中的峰值耗时
 * @property {number} candidateTotalMs 新正则在回归集中的总耗时
 * @property {number | null} baselinePeakMs 旧正则实测或已知峰值耗时
 * @property {boolean} baselineTimedOut 旧正则是否至少有一条在基线测试中超时
 * @property {number} totalSamples 参与测试的样本总数
 * @property {number} comparedSamples 成功完成新旧输出对拍的样本数
 * @property {number} matchedSamples 输出完全一致的样本数
 * @property {boolean} hasCatastrophicDrop 是否检测到正文大面积清空破坏
 * @property {Array<{ label: string, input: string, oldOutput: string, newOutput: string, catastrophicDrop: boolean }>} diffSamples 差异样本列表
 */

/**
 * 两阶段隔离沙箱验证：
 * 1. 新正则合法编译 + 全样本硬超时压测（250ms 强杀）；
 * 2. 旧正则基线对照（1500ms 强杀）+ 逐条输出等价性对拍与严重破坏识别。
 * @param {{
 *   originalScript: object,
 *   candidate: { findRegex: string, replaceString: string },
 *   samples: Array<{ label: string, text: string, isTrigger?: boolean }>,
 *   reportedPeakMs?: number,
 *   candidateTimeoutMs?: number,
 *   baselineTimeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   createWorker?: Function | null,
 *   macroDeps?: object,
 * }} params
 * @returns {Promise<SandboxVerificationResult>}
 */
export async function verifyCandidateInSandbox({
    originalScript,
    candidate,
    samples,
    reportedPeakMs = 0,
    candidateTimeoutMs = SANDBOX_CANDIDATE_TIMEOUT_MS,
    baselineTimeoutMs = SANDBOX_BASELINE_TIMEOUT_MS,
    signal = null,
    createWorker = null,
    macroDeps = {},
}) {
    const preparedCandidate = preprocessScriptForSandbox(
        {
            ...originalScript,
            findRegex: candidate.findRegex,
            replaceString: candidate.replaceString,
        },
        macroDeps,
    );

    // 阶段 0：主线程快速语法检查（不执行匹配，只校验构造）
    const syntaxCheck = parseRegexLiteral(preparedCandidate.findRegex);
    if (!syntaxCheck.regex) {
        return {
            verdict: 'fail',
            failReason: syntaxCheck.error || 'Invalid regular expression syntax',
            failKind: 'syntax_error',
            candidatePeakMs: 0,
            candidateTotalMs: 0,
            baselinePeakMs: reportedPeakMs > 0 ? reportedPeakMs : null,
            baselineTimedOut: false,
            totalSamples: samples.length,
            comparedSamples: 0,
            matchedSamples: 0,
            hasCatastrophicDrop: false,
            diffSamples: [],
        };
    }

    const effectiveSamples = samples.length > 0
        ? samples
        : [{ label: t`Synthetic probe`, text: 'Hello world.\n<thought>sample content</thought>\nEnd of message.', isTrigger: false }];

    // 阶段 1：新正则速度压测与输出采集（单条硬超时 250ms）
    const candidateOutputs = [];
    let candidatePeakMs = 0;
    let candidateTotalMs = 0;

    for (const sample of effectiveSamples) {
        const res = await runSingleSampleInWorker({
            findRegex: preparedCandidate.findRegex,
            replaceString: preparedCandidate.replaceString,
            trimStrings: preparedCandidate.trimStrings,
            sampleText: sample.text,
            timeoutMs: candidateTimeoutMs,
            signal,
            createWorker,
        });
        if (res.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        if (!res.ok) {
            return {
                verdict: 'fail',
                failReason: res.error || 'Candidate failed sandbox verification',
                failKind: res.timedOut ? 'timeout' : (res.kind || 'runtime_error'),
                candidatePeakMs: Math.max(candidatePeakMs, res.elapsedMs || candidateTimeoutMs),
                candidateTotalMs: candidateTotalMs + (res.elapsedMs || 0),
                baselinePeakMs: reportedPeakMs > 0 ? reportedPeakMs : null,
                baselineTimedOut: false,
                totalSamples: effectiveSamples.length,
                comparedSamples: 0,
                matchedSamples: 0,
                hasCatastrophicDrop: false,
                diffSamples: [],
            };
        }
        candidateOutputs.push(res.output ?? '');
        candidatePeakMs = Math.max(candidatePeakMs, res.elapsedMs);
        candidateTotalMs += res.elapsedMs;
    }

    // 阶段 2：旧正则基线执行与回归对拍（单条硬超时 1500ms）
    const preparedOriginal = preprocessScriptForSandbox(originalScript, macroDeps);
    const originalValid = Boolean(parseRegexLiteral(preparedOriginal.findRegex).regex);

    let baselinePeakMs = reportedPeakMs > 0 ? reportedPeakMs : 0;
    let baselineTimedOut = false;
    let comparedSamples = 0;
    let matchedSamples = 0;
    let hasCatastrophicDrop = false;
    /** @type {Array<{ label: string, input: string, oldOutput: string, newOutput: string, catastrophicDrop: boolean }>} */
    const diffSamples = [];

    if (originalValid) {
        for (let i = 0; i < effectiveSamples.length; i++) {
            const sample = effectiveSamples[i];
            const newOut = candidateOutputs[i];
            const baseRes = await runSingleSampleInWorker({
                findRegex: preparedOriginal.findRegex,
                replaceString: preparedOriginal.replaceString,
                trimStrings: preparedOriginal.trimStrings,
                sampleText: sample.text,
                timeoutMs: baselineTimeoutMs,
                signal,
                createWorker,
            });
            if (baseRes.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }
            if (baseRes.timedOut) {
                baselineTimedOut = true;
                baselinePeakMs = Math.max(baselinePeakMs, baseRes.elapsedMs || baselineTimeoutMs);
                // 旧正则本身在这条样本上卡死，跳过逐字比对，但仍检查新输出是否直接清空整段正文
                if (detectCatastrophicOutputDrop(sample.text, null, newOut)) {
                    hasCatastrophicDrop = true;
                    diffSamples.push({
                        label: sample.label,
                        input: sample.text,
                        oldOutput: sample.text,
                        newOutput: newOut,
                        catastrophicDrop: true,
                    });
                }
                continue;
            }
            if (!baseRes.ok) {
                continue;
            }
            baselinePeakMs = Math.max(baselinePeakMs, baseRes.elapsedMs);
            comparedSamples += 1;
            const oldOut = baseRes.output ?? '';
            if (oldOut === newOut) {
                matchedSamples += 1;
            } else {
                const catastrophicDrop = detectCatastrophicOutputDrop(sample.text, oldOut, newOut);
                if (catastrophicDrop) {
                    hasCatastrophicDrop = true;
                }
                diffSamples.push({
                    label: sample.label,
                    input: sample.text,
                    oldOutput: oldOut,
                    newOutput: newOut,
                    catastrophicDrop,
                });
            }
        }
    }

    if (hasCatastrophicDrop) {
        return {
            verdict: 'fail',
            failReason: t`Candidate wiped out normal message content on regression samples.`,
            failKind: 'catastrophic_drop',
            candidatePeakMs,
            candidateTotalMs,
            baselinePeakMs: baselinePeakMs > 0 ? baselinePeakMs : null,
            baselineTimedOut,
            totalSamples: effectiveSamples.length,
            comparedSamples,
            matchedSamples,
            hasCatastrophicDrop: true,
            diffSamples,
        };
    }

    const verdict = diffSamples.length === 0 ? 'pass' : 'diff';
    return {
        verdict,
        failReason: null,
        failKind: null,
        candidatePeakMs,
        candidateTotalMs,
        baselinePeakMs: baselinePeakMs > 0 ? baselinePeakMs : null,
        baselineTimedOut,
        totalSamples: effectiveSamples.length,
        comparedSamples,
        matchedSamples,
        hasCatastrophicDrop: false,
        diffSamples,
    };
}

/**
 * 将沙箱失败信息格式化为清晰反馈，供 AI 自动重试 1 次使用。
 * @param {SandboxVerificationResult} verification 沙箱验毒结果
 * @param {{ findRegex: string, replaceString: string }} failedCandidate 上次失败的候选方案
 * @returns {string}
 */
export function buildRetryFeedback(verification, failedCandidate) {
    const lines = [
        `Previous findRegex: ${failedCandidate.findRegex}`,
        `Failure kind: ${verification.failKind || 'verification_failed'}`,
        `Reason: ${verification.failReason || 'Unknown failure'}`,
    ];
    if (verification.diffSamples.length > 0) {
        const firstDiff = verification.diffSamples[0];
        lines.push(
            `Affected sample (${firstDiff.label}):`,
            `Input snippet: ${truncateSlowSample(firstDiff.input, 500)}`,
            `Expected (original output): ${truncateSlowSample(firstDiff.oldOutput, 500)}`,
            `Actual (your candidate output): ${truncateSlowSample(firstDiff.newOutput, 500)}`,
        );
    }
    return lines.join('\n');
}

/**
 * 列出当前可用的 Connection Manager 连接配置（不可用时安全返回空数组）。
 * @returns {Array<{ id: string, name: string, api?: string, model?: string }>}
 */
export function getAvailableConnectionProfiles() {
    try {
        const profiles = ConnectionManagerRequestService.getSupportedProfiles();
        return Array.isArray(profiles) ? profiles : [];
    } catch {
        return [];
    }
}

/**
 * 提取可读错误信息，优先透传 ConnectionManagerRequestService 等包装异常的 `error.cause`。
 * @param {unknown} error 异常对象
 * @returns {string}
 */
export function extractErrorMessage(error) {
    if (!error) {
        return 'Unknown error';
    }
    if (typeof error === 'string') {
        return error;
    }
    if (typeof error === 'object') {
        const errObj = /** @type {{ message?: unknown, cause?: unknown }} */ (error);
        const cause = errObj.cause;
        if (cause) {
            if (typeof cause === 'string' && cause.trim()) {
                return cause.trim();
            }
            if (typeof cause === 'object') {
                const causeMsg = /** @type {{ message?: unknown }} */ (cause).message;
                if (typeof causeMsg === 'string' && causeMsg.trim()) {
                    return causeMsg.trim();
                }
            }
        }
        if (typeof errObj.message === 'string' && errObj.message.trim()) {
            return errObj.message.trim();
        }
    }
    return String(error);
}

/**
 * 转义文本中的 `{{` 宏起始符，避免 `generateRaw -> createRawPrompt -> substituteParams`
 * 误展开待修复正则或样本中的 `{{char}}`/`{{user}}`/`{{getvar::...}}`。
 * 采用 Luker 宏引擎与请求出口约定的 `\{` 转义规则，并在连续花括号（如 `{{{char}}}`）上
 * 逐个转义前导 `{`，保证新旧宏引擎均不触发且请求出口 `unescapeMacroBraces` 无损还原。
 * @param {string} text 原始文本
 * @returns {string}
 */
export function escapeMacrosForGenerateRaw(text) {
    return String(text ?? '').replace(/\{(?=\{)/g, '\\{');
}

/**
 * 调用大模型执行正则诊断：
 * - 指定有效 Connection Profile 时直传 `messages` 数组给 `ConnectionManagerRequestService.sendRequest`，
 *   由底层 `TextCompletionService` / `ChatCompletionService` 自动完成 instruct 水合与停止词处理；
 * - 未指定或无配置时兜底走当前主 API `generateRaw`，并转义宏起始符与通过 `Promise.race` 即时响应取消信号。
 * @param {{
 *   profileId: string,
 *   messages: Array<{ role: 'system' | 'user', content: string }>,
 *   signal?: AbortSignal | null,
 *   maxTokens?: number,
 * }} params
 * @returns {Promise<string>}
 */
export async function requestAiDiagnosis({ profileId, messages, signal = null, maxTokens = 2048 }) {
    if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }

    const trimmedProfileId = String(profileId || '').trim();
    if (trimmedProfileId) {
        const response = await ConnectionManagerRequestService.sendRequest(
            trimmedProfileId,
            messages,
            maxTokens,
            {
                stream: false,
                extractData: true,
                includePreset: false,
                includeInstruct: true,
                signal: signal || undefined,
            },
            { temperature: 0.2 },
        );
        if (typeof response === 'string') {
            return response;
        }
        const extracted = /** @type {{ content?: string, text?: string }} */ (response || {});
        return String(extracted.content || extracted.text || '');
    }

    // 兜底走当前主 API（generateRaw）
    const systemMsg = messages.find(m => m.role === 'system')?.content || '';
    const userMsg = messages.filter(m => m.role !== 'system').map(m => m.content).join('\n\n');
    const generatePromise = (async () => generateRaw({
        prompt: escapeMacrosForGenerateRaw(userMsg),
        systemPrompt: escapeMacrosForGenerateRaw(systemMsg),
        responseLength: maxTokens,
    }))();

    let rawResult;
    if (signal) {
        // 避免取消后 generateRaw 晚到 rejection 触发 unhandledRejection
        generatePromise.catch(() => {});
        let onAbort = null;
        const abortPromise = new Promise((_, reject) => {
            onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
            rawResult = await Promise.race([generatePromise, abortPromise]);
        } finally {
            if (onAbort) {
                signal.removeEventListener('abort', onAbort);
            }
        }
    } else {
        rawResult = await generatePromise;
    }

    if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }
    return String(rawResult ?? '');
}

/**
 * 在三大可持久化作用域与只读运行时插件脚本中定位完整正则脚本。
 * @param {string} scriptId 脚本 ID
 * @param {{
 *   getScriptsByTypeFn?: Function,
 *   captureRegexTargetFn?: Function,
 *   getRuntimeRegexScriptsFn?: Function,
 * }} [deps]
 * @returns {{ script: object, scriptType: number, target: any, readOnly: boolean, runtimeOwner: string } | null}
 */
export function locateRegexScriptById(scriptId, deps = {}) {
    const id = String(scriptId || '').trim();
    if (!id) {
        return null;
    }
    const getByType = deps.getScriptsByTypeFn || getScriptsByType;
    const captureTarget = deps.captureRegexTargetFn || captureRegexTarget;
    const getRuntime = deps.getRuntimeRegexScriptsFn || getRuntimeRegexScripts;

    for (const scriptType of [SCRIPT_TYPES.GLOBAL, SCRIPT_TYPES.SCOPED, SCRIPT_TYPES.PRESET]) {
        const target = captureTarget(scriptType);
        const list = getByType(scriptType, { target });
        if (!Array.isArray(list)) {
            continue;
        }
        const found = list.find(item => item && item.id === id);
        if (found) {
            return {
                script: structuredClone(found),
                scriptType,
                target,
                readOnly: false,
                runtimeOwner: '',
            };
        }
    }

    const runtimeList = getRuntime();
    if (Array.isArray(runtimeList)) {
        const runtimeFound = runtimeList.find(item => item && item.id === id);
        if (runtimeFound) {
            return {
                script: structuredClone(runtimeFound),
                scriptType: SCRIPT_TYPE_UNKNOWN,
                target: null,
                readOnly: true,
                runtimeOwner: String(runtimeFound.__runtime_owner || ''),
            };
        }
    }

    return null;
}

/**
 * 按三作用域安全写回修复后的正则，写入前自动备份旧版本，写回后清除 allowSlow 与本会话暂停状态。
 * @param {{
 *   scriptId: string,
 *   scriptType: number,
 *   target?: any,
 *   findRegex: string,
 *   replaceString: string,
 *   clearAllowSlow?: boolean,
 *   recordBackup?: boolean,
 *   deps?: {
 *     captureRegexTargetFn?: Function,
 *     getScriptsByTypeFn?: Function,
 *     saveScriptsByTypeFn?: Function,
 *     updateScopedRegexScriptsFn?: Function,
 *     resetRegexScriptStateFn?: Function,
 *     saveBackupFn?: Function,
 *     persistGlobal?: (() => Promise<{ ok?: boolean, status?: string, error?: string }>) | null,
 *     onAfterWrite?: () => Promise<void> | void,
 *   },
 * }} params
 * @returns {Promise<{ ok: boolean, backup: RegexFixBackupEntry | null, updatedScript: object }>}
 */
export async function applyRegexScriptPatch({
    scriptId,
    scriptType,
    target = null,
    findRegex,
    replaceString,
    clearAllowSlow = true,
    recordBackup = true,
    deps = {},
}) {
    const id = String(scriptId || '').trim();
    if (!id) {
        throw new Error('Missing regex script id.');
    }
    if (scriptType !== SCRIPT_TYPES.GLOBAL && scriptType !== SCRIPT_TYPES.SCOPED && scriptType !== SCRIPT_TYPES.PRESET) {
        throw new Error('Read-only or unknown script scope cannot be persisted.');
    }

    const captureTarget = deps.captureRegexTargetFn || captureRegexTarget;
    const getByType = deps.getScriptsByTypeFn || getScriptsByType;
    const saveByType = deps.saveScriptsByTypeFn || saveScriptsByType;
    const updateScoped = deps.updateScopedRegexScriptsFn || updateScopedRegexScripts;
    const resetState = deps.resetRegexScriptStateFn || resetRegexScriptState;
    const saveBackup = deps.saveBackupFn || saveRegexFixBackup;
    const persistGlobal = typeof deps.persistGlobal === 'function'
        ? deps.persistGlobal
        : (typeof saveSettingsNow === 'function' ? () => saveSettingsNow() : null);

    const effectiveTarget = target || captureTarget(scriptType);
    let previousSnapshot = null;
    let updatedScript = null;

    const patchList = (list) => {
        const index = list.findIndex(item => item && item.id === id);
        if (index === -1) {
            return null;
        }
        const current = list[index];
        previousSnapshot = {
            scriptId: id,
            scope: scriptType,
            scriptName: String(current.scriptName || ''),
            findRegex: String(current.findRegex ?? ''),
            replaceString: String(current.replaceString ?? ''),
        };
        const nextList = list.map(item => structuredClone(item));
        const nextScript = nextList[index];
        nextScript.findRegex = String(findRegex);
        nextScript.replaceString = String(replaceString ?? '');
        if (clearAllowSlow && Object.hasOwn(nextScript, 'allowSlow')) {
            delete nextScript.allowSlow;
        }
        updatedScript = structuredClone(nextScript);
        return nextList;
    };

    if (scriptType === SCRIPT_TYPES.SCOPED) {
        const result = await updateScoped(currentScripts => patchList(currentScripts), effectiveTarget);
        if (!result?.changed || !updatedScript) {
            throw new Error('Target character-scoped regex script was not found.');
        }
    } else {
        const currentList = getByType(scriptType, { target: effectiveTarget });
        const nextList = patchList(Array.isArray(currentList) ? currentList : []);
        if (!nextList || !updatedScript) {
            throw new Error('Target regex script was not found.');
        }
        await saveByType(nextList, scriptType, {
            target: effectiveTarget,
            ...(scriptType === SCRIPT_TYPES.GLOBAL && persistGlobal ? { persistGlobal } : {}),
        });
    }

    let backup = null;
    if (recordBackup && previousSnapshot) {
        backup = saveBackup(previousSnapshot);
    }

    resetState(id);

    if (typeof deps.onAfterWrite === 'function') {
        await deps.onAfterWrite();
    }

    return { ok: true, backup, updatedScript };
}

/**
 * 格式化毫秒耗时展示。
 * @param {number | null | undefined} ms 毫秒
 * @returns {string}
 */
function formatElapsedMs(ms) {
    if (!Number.isFinite(ms) || ms === null || ms === undefined) {
        return '--';
    }
    if (ms < 1) {
        return `${Math.max(0.1, Number(ms.toFixed(1)))}ms`;
    }
    if (ms < 10) {
        return `${ms.toFixed(1)}ms`;
    }
    return `${Math.round(ms)}ms`;
}

/**
 * 将静态风险编码转为本地化紧凑徽章文本。
 * @param {string} code 风险码
 * @returns {string}
 */
function getStaticRiskBadgeText(code) {
    switch (code) {
        case 'leading-wildcard': return t`Leading wildcard`;
        case 'nested-quantifier': return t`Nested quantifier`;
        case 'overlapping-alternation': return t`Overlapping branches`;
        case 'unbounded-lookahead': return t`Unbounded lookaround`;
        case 'multiple-wildcards': return t`Multiple wildcards`;
        case 'dotall-workaround': return t`[\\s\\S] without /s`;
        case 'missing-anchor': return t`Unanchored`;
        case 'invalid-syntax': return t`Syntax error`;
        default: return code;
    }
}

/**
 * 构造兼容 text-diff.js 的 i18n 适配函数。
 * @param {string} key 原文键
 * @returns {string}
 */
function diffI18n(key) {
    switch (key) {
        case 'Line diff': return t`Line diff`;
        case 'Expand diff': return t`Expand diff`;
        case 'Resize diff columns': return t`Resize diff columns`;
        case 'field': return t`Pattern`;
        default: return key;
    }
}

/**
 * 在指定容器内原地挂载统一的 AI 诊断修复面板（无额外套娃弹窗）。
 * 支持两种宿主模式：
 * - `mode: 'popup'`：在慢正则警告弹窗内原地展开；
 * - `mode: 'editor'`：在正则编辑器顶部原地内嵌展开（与测试模式同类）。
 *
 * @param {{
 *   container: HTMLElement,
 *   footerContainer?: HTMLElement | null,
 *   mode?: 'popup' | 'editor',
 *   getScript: () => object,
 *   scriptType: number,
 *   target?: any,
 *   readOnly?: boolean,
 *   runtimeOwner?: string,
 *   triggerSample?: string,
 *   stats?: { peakMs?: number, hits?: number, totalMs?: number } | null,
 *   autoStart?: boolean,
 *   onApplySaved?: (result: { findRegex: string, replaceString: string, backup: RegexFixBackupEntry | null }) => Promise<void> | void,
 *   onFillEditor?: (candidate: { findRegex: string, replaceString: string }) => Promise<void> | void,
 *   onRestoredBackup?: (backup: RegexFixBackupEntry) => Promise<void> | void,
 *   onClosePanel?: () => void,
 *   requestDiagnosisFn?: typeof requestAiDiagnosis,
 *   verifySandboxFn?: typeof verifyCandidateInSandbox,
 *   applyPatchFn?: typeof applyRegexScriptPatch,
 * }} options
 * @returns {{ runDiagnosis: () => Promise<void>, refreshBackupButton: () => void, refreshActionState: () => void, destroy: () => void }}
 */
export function mountRegexAiFixPanel(options) {
    const {
        container,
        footerContainer = null,
        mode = 'popup',
        getScript,
        scriptType,
        target = null,
        readOnly = false,
        runtimeOwner = '',
        triggerSample = '',
        stats = null,
        autoStart = true,
        onApplySaved = null,
        onFillEditor = null,
        onRestoredBackup = null,
        onClosePanel = null,
        requestDiagnosisFn = requestAiDiagnosis,
        verifySandboxFn = verifyCandidateInSandbox,
        applyPatchFn = applyRegexScriptPatch,
    } = options;

    ensureStylesheetInjected();

    const hasExternalFooter = footerContainer instanceof HTMLElement;

    let abortController = null;
    let isRunning = false;
    let isDestroyed = false;
    let activeRunId = 0;
    let latestResult = null;
    let appliedCandidate = null;
    let isApplying = false;
    let helpVisible = false;

    const root = document.createElement('div');
    root.className = `regex-ai-fix-panel regex-ai-fix-panel--${mode}${hasExternalFooter ? ' regex-ai-fix-panel--external-footer' : ''}`;

    // === 顶部紧凑一行：标题/作用域徽章 + 连接配置下拉 + ?帮助 + 重新诊断 ===
    const header = document.createElement('div');
    header.className = 'regex-ai-fix__header';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'regex-ai-fix__title-group';

    const titleIcon = document.createElement('i');
    titleIcon.className = 'fa-solid fa-wand-magic-sparkles regex-ai-fix__sparkle';
    titleIcon.setAttribute('aria-hidden', 'true');
    titleGroup.appendChild(titleIcon);

    const titleText = document.createElement('span');
    titleText.className = 'regex-ai-fix__title';
    titleText.textContent = mode === 'editor' ? t`AI Diagnose & Optimize` : t`AI Diagnose & Fix`;
    titleGroup.appendChild(titleText);

    const scopeBadge = document.createElement('span');
    scopeBadge.className = `regex-ai-fix__badge ${readOnly ? 'regex-ai-fix__badge--readonly' : 'regex-ai-fix__badge--scope'}`;
    scopeBadge.textContent = formatScopeLabel(scriptType, readOnly, runtimeOwner);
    titleGroup.appendChild(scopeBadge);

    header.appendChild(titleGroup);

    const controlsGroup = document.createElement('div');
    controlsGroup.className = 'regex-ai-fix__controls';

    const profileSelect = document.createElement('select');
    profileSelect.className = 'text_pole regex-ai-fix__profile-select';
    profileSelect.setAttribute('aria-label', t`Connection Profile`);
    populateProfileSelect(profileSelect);
    profileSelect.addEventListener('change', () => {
        saveAiFixProfileId(profileSelect.value);
    });
    controlsGroup.appendChild(profileSelect);

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-compact';
    retryBtn.innerHTML = `<i class="fa-solid fa-rotate-right fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Re-diagnose`)}</span>`;
    controlsGroup.appendChild(retryBtn);

    const helpBtn = document.createElement('button');
    helpBtn.type = 'button';
    helpBtn.className = 'menu_button regex-ai-fix__icon-btn';
    helpBtn.title = t`How AI diagnosis & sandbox verification works`;
    helpBtn.setAttribute('aria-label', t`Help`);
    helpBtn.innerHTML = '<i class="fa-solid fa-circle-question fa-fw" aria-hidden="true"></i>';
    controlsGroup.appendChild(helpBtn);

    header.appendChild(controlsGroup);

    if (mode === 'editor' && typeof onClosePanel === 'function') {
        const closeIconBtn = document.createElement('button');
        closeIconBtn.type = 'button';
        closeIconBtn.className = 'menu_button regex-ai-fix__icon-btn regex-ai-fix__close-btn';
        closeIconBtn.title = t`Close`;
        closeIconBtn.setAttribute('aria-label', t`Close`);
        closeIconBtn.innerHTML = '<i class="fa-solid fa-xmark fa-fw" aria-hidden="true"></i>';
        closeIconBtn.addEventListener('click', () => onClosePanel());
        header.appendChild(closeIconBtn);
    }

    root.appendChild(header);

    // === 可按需展开的 ? 说明轻弹块（默认折叠，不在主界面堆砌说明小字） ===
    const helpBox = document.createElement('div');
    helpBox.className = 'regex-ai-fix__help-popover displayNone';
    helpBox.textContent = t`AI analyzes static ReDoS risks and real message samples, then tests the candidate in an isolated Web Worker (250ms hard timeout) and diffs outputs against recent chat messages before you apply. If a candidate fails or wipes normal text, it retries automatically once. Previous patterns are backed up locally for one-click rollback.`;
    root.appendChild(helpBox);

    helpBtn.addEventListener('click', () => {
        helpVisible = !helpVisible;
        helpBox.classList.toggle('displayNone', !helpVisible);
        helpBtn.classList.toggle('is-active', helpVisible);
    });

    // === 静态预检风险芯片条 ===
    const staticRow = document.createElement('div');
    staticRow.className = 'regex-ai-fix__risks';
    root.appendChild(staticRow);

    // === 主体展示区域（状态 / 结果 / 错误） ===
    const body = document.createElement('div');
    body.className = 'regex-ai-fix__body';
    root.appendChild(body);

    // === 底部操作栏（若宿主传入 footerContainer 则挂入弹窗原生吸底栏，彻底消除滚动区双层底栏） ===
    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-restore displayNone';
    restoreBtn.innerHTML = `<i class="fa-solid fa-clock-rotate-left fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Restore backup`)}</span>`;

    const copyBtnWrap = document.createElement('span');
    copyBtnWrap.className = 'regex-ai-fix__btn-wrap regex-ai-fix__btn-wrap--primary displayNone';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-copy regex-ai-fix__btn-copy-primary displayNone';
    copyBtn.innerHTML = `<i class="fa-solid fa-copy fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Copy fixed regex`)}</span>`;
    copyBtnWrap.appendChild(copyBtn);

    const fillEditorBtn = document.createElement('button');
    fillEditorBtn.type = 'button';
    fillEditorBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-secondary displayNone';
    fillEditorBtn.innerHTML = `<i class="fa-solid fa-pen-to-square fa-fw" aria-hidden="true"></i><span>${escapeTextNode(mode === 'editor' ? t`Fill into editor` : t`Send to editor`)}</span>`;

    const applyBtnWrap = document.createElement('span');
    applyBtnWrap.className = 'regex-ai-fix__btn-wrap regex-ai-fix__btn-wrap--primary displayNone';

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-primary displayNone';
    applyBtn.innerHTML = `<i class="fa-solid fa-check fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Apply & reload`)}</span>`;
    applyBtnWrap.appendChild(applyBtn);

    if (hasExternalFooter) {
        footerContainer.innerHTML = '';
        footerContainer.appendChild(restoreBtn);
        footerContainer.appendChild(fillEditorBtn);
        footerContainer.appendChild(copyBtnWrap);
        footerContainer.appendChild(applyBtnWrap);
    } else {
        const footer = document.createElement('div');
        footer.className = 'regex-ai-fix__footer';

        const footerLeft = document.createElement('div');
        footerLeft.className = 'regex-ai-fix__footer-left';
        footerLeft.appendChild(restoreBtn);

        const footerRight = document.createElement('div');
        footerRight.className = 'regex-ai-fix__footer-right';
        footerRight.appendChild(copyBtnWrap);
        footerRight.appendChild(fillEditorBtn);
        footerRight.appendChild(applyBtnWrap);

        footer.appendChild(footerLeft);
        footer.appendChild(footerRight);
        root.appendChild(footer);
    }

    container.innerHTML = '';
    container.appendChild(root);

    const refreshStaticChips = (script) => {
        staticRow.innerHTML = '';
        const analysis = analyzeRegexStaticRisks(script?.findRegex || '');
        if (analysis.risks.length === 0) {
            staticRow.classList.add('displayNone');
            return analysis;
        }
        staticRow.classList.remove('displayNone');
        for (const risk of analysis.risks) {
            const chip = document.createElement('span');
            chip.className = `regex-ai-fix__chip regex-ai-fix__chip--${risk.severity}`;
            chip.textContent = getStaticRiskBadgeText(risk.code);
            chip.title = risk.summary;
            staticRow.appendChild(chip);
        }
        return analysis;
    };

    const refreshBackupButton = () => {
        if (readOnly) {
            restoreBtn.classList.add('displayNone');
            return;
        }
        const script = getScript();
        const backup = script?.id ? getLatestRegexFixBackup(script.id, scriptType) : null;
        if (backup) {
            restoreBtn.classList.remove('displayNone');
            const timeText = new Date(backup.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            restoreBtn.title = `${t`Restore backup`} (${timeText}): ${backup.findRegex}`;
        } else {
            restoreBtn.classList.add('displayNone');
        }
    };

    const isCandidateAlreadyApplied = (candidate) => {
        if (!candidate || !appliedCandidate) {
            return false;
        }
        const sameCandidate = String(appliedCandidate.findRegex ?? '') === String(candidate.findRegex ?? '')
            && String(appliedCandidate.replaceString ?? '') === String(candidate.replaceString ?? '');
        if (!sameCandidate) {
            return false;
        }
        const currentScript = getScript();
        if (!currentScript) {
            return false;
        }
        return String(currentScript.findRegex ?? '') === String(candidate.findRegex ?? '')
            && String(currentScript.replaceString ?? '') === String(candidate.replaceString ?? '');
    };

    const syncApplyButtonState = () => {
        const result = latestResult;
        const hasCandidate = Boolean(result?.candidate?.findRegex);

        if (readOnly) {
            applyBtnWrap.classList.add('displayNone');
            applyBtnWrap.classList.remove('is-disabled');
            applyBtnWrap.title = '';
            applyBtn.classList.add('displayNone');

            const showCopy = hasExternalFooter ? true : hasCandidate;
            const copyDisabled = !hasCandidate || isRunning;
            copyBtnWrap.classList.toggle('displayNone', !showCopy);
            copyBtn.classList.toggle('displayNone', !showCopy);
            copyBtn.disabled = copyDisabled;
            copyBtn.setAttribute('aria-disabled', String(copyDisabled));
            copyBtnWrap.classList.toggle('is-disabled', copyDisabled);

            let copyTooltip = '';
            if (copyDisabled) {
                copyTooltip = isRunning
                    ? t`Waiting for AI diagnosis and sandbox verification…`
                    : t`Run AI diagnosis to generate a fixed regex before copying.`;
            }
            copyBtn.title = copyTooltip;
            copyBtnWrap.title = copyTooltip;
            return;
        }

        copyBtnWrap.classList.add('displayNone');
        copyBtnWrap.classList.remove('is-disabled');
        copyBtnWrap.title = '';
        copyBtn.classList.add('displayNone');

        const currentScript = getScript();
        const canPersistScope = Boolean(currentScript?.id) && scriptType !== SCRIPT_TYPE_UNKNOWN;
        // 统一吸底栏（footerContainer）下常驻主按钮不跳动：诊断中/失败/出错时以禁用态常驻，通过校验后立即可点
        const showApply = canPersistScope && (hasExternalFooter || hasCandidate);
        applyBtnWrap.classList.toggle('displayNone', !showApply);
        applyBtn.classList.toggle('displayNone', !showApply);

        const failedSandbox = result?.verification?.verdict === 'fail';
        const alreadyApplied = hasCandidate && isCandidateAlreadyApplied(result.candidate);
        const disabled = !hasCandidate || isRunning || isApplying || failedSandbox || alreadyApplied;

        applyBtn.disabled = disabled;
        applyBtn.setAttribute('aria-disabled', String(disabled));
        applyBtnWrap.classList.toggle('is-disabled', disabled);

        let tooltip = '';
        if (isRunning) {
            tooltip = t`Waiting for AI diagnosis and sandbox verification…`;
        } else if (failedSandbox) {
            tooltip = t`Sandbox verification failed. Re-diagnose or send to editor to adjust manually.`;
        } else if (alreadyApplied) {
            tooltip = t`This fix is already applied. Edit the pattern or re-diagnose to apply again.`;
        } else if (!hasCandidate) {
            tooltip = t`Run AI diagnosis to generate a verified fix before applying.`;
        }
        applyBtn.title = tooltip;
        applyBtnWrap.title = tooltip;
    };

    const setActionButtonsState = (result) => {
        latestResult = result;
        const hasCandidate = Boolean(result?.candidate?.findRegex);

        if (readOnly) {
            fillEditorBtn.classList.add('displayNone');
            syncApplyButtonState();
            return;
        }

        fillEditorBtn.classList.toggle('displayNone', !hasCandidate || typeof onFillEditor !== 'function');
        syncApplyButtonState();
    };

    const renderLoading = (stageText, detailText = '') => {
        body.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'regex-ai-fix__loading';

        const row = document.createElement('div');
        row.className = 'regex-ai-fix__loading-row';

        const spinner = document.createElement('i');
        spinner.className = 'fa-solid fa-spinner fa-spin fa-fw';
        spinner.setAttribute('aria-hidden', 'true');
        row.appendChild(spinner);

        const label = document.createElement('span');
        label.className = 'regex-ai-fix__loading-text';
        label.textContent = stageText;
        row.appendChild(label);

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'menu_button regex-ai-fix__btn-compact';
        cancelBtn.textContent = t`Cancel`;
        cancelBtn.addEventListener('click', () => {
            abortController?.abort();
        });
        row.appendChild(cancelBtn);

        box.appendChild(row);
        if (detailText) {
            const sub = document.createElement('div');
            sub.className = 'regex-ai-fix__loading-sub';
            sub.textContent = detailText;
            box.appendChild(sub);
        }
        body.appendChild(box);
    };

    const renderError = (message) => {
        body.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'regex-ai-fix__error';

        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-triangle-exclamation fa-fw';
        icon.setAttribute('aria-hidden', 'true');
        box.appendChild(icon);

        const text = document.createElement('span');
        text.textContent = message;
        box.appendChild(text);

        body.appendChild(box);
    };

    const renderDiagnosisResult = ({ originalScript, candidate, verification, retried }) => {
        body.innerHTML = '';

        // 1. 实测 KPI 指标行（原耗时 vs 新耗时、一致性、重试态）
        const metricsRow = document.createElement('div');
        metricsRow.className = 'regex-ai-fix__metrics';

        const oldMs = verification.baselinePeakMs;
        const newMs = verification.candidatePeakMs;
        const speedChip = document.createElement('div');
        const isNonSpeedFail = verification.failKind === 'syntax_error'
            || verification.failKind === 'worker_unavailable'
            || verification.failKind === 'runtime_error'
            || verification.failKind === 'worker_error';
        const isSpeedPass = verification.failKind !== 'timeout' && !isNonSpeedFail;
        speedChip.className = `regex-ai-fix__metric-chip ${isSpeedPass ? 'is-good' : 'is-bad'}`;
        if (verification.failKind === 'timeout') {
            speedChip.textContent = `${formatElapsedMs(oldMs)} → >${SANDBOX_CANDIDATE_TIMEOUT_MS}ms (${t`Timeout`})`;
        } else if (verification.failKind === 'syntax_error') {
            speedChip.textContent = t`Syntax error`;
        } else if (isNonSpeedFail) {
            speedChip.textContent = t`Verification failed`;
        } else if (oldMs && oldMs > 0 && newMs >= 0) {
            const speedup = newMs > 0 ? Math.round(oldMs / Math.max(0.1, newMs)) : 0;
            const ratioLabel = speedup >= 2 ? ` (${speedup}x)` : '';
            speedChip.textContent = `${formatElapsedMs(oldMs)} → ${formatElapsedMs(newMs)}${ratioLabel}`;
        } else {
            speedChip.textContent = `${t`Verified`}: ${formatElapsedMs(newMs)}`;
        }
        metricsRow.appendChild(speedChip);

        const matchChip = document.createElement('div');
        if (verification.verdict === 'pass') {
            matchChip.className = 'regex-ai-fix__metric-chip is-good';
            matchChip.textContent = verification.comparedSamples > 0
                ? t`Regression matched (${verification.matchedSamples}/${verification.comparedSamples})`
                : t`Sandbox speed verified`;
        } else if (verification.verdict === 'diff') {
            matchChip.className = 'regex-ai-fix__metric-chip is-warn';
            matchChip.textContent = t`Output diffs (${verification.matchedSamples}/${verification.comparedSamples})`;
        } else {
            matchChip.className = 'regex-ai-fix__metric-chip is-bad';
            matchChip.textContent = verification.failReason || t`Verification failed`;
        }
        metricsRow.appendChild(matchChip);

        if (retried) {
            const retryChip = document.createElement('div');
            retryChip.className = `regex-ai-fix__metric-chip ${verification.verdict === 'fail' ? 'is-warn' : 'is-neutral'}`;
            retryChip.textContent = verification.verdict === 'fail'
                ? t`Auto-retried (still failed)`
                : t`Auto-retried`;
            metricsRow.appendChild(retryChip);
        }

        if (readOnly) {
            const roChip = document.createElement('div');
            roChip.className = 'regex-ai-fix__metric-chip is-warn';
            roChip.textContent = t`Read-only plugin script`;
            metricsRow.appendChild(roChip);
        }

        body.appendChild(metricsRow);

        // 2. 病因摘要卡片 + 改动要点
        if (candidate.diagnosis || candidate.notes.length > 0) {
            const summaryCard = document.createElement('div');
            summaryCard.className = 'regex-ai-fix__diagnosis-card';

            if (candidate.diagnosis) {
                const diagPara = document.createElement('p');
                diagPara.className = 'regex-ai-fix__diagnosis-text';
                diagPara.textContent = candidate.diagnosis;
                summaryCard.appendChild(diagPara);
            }

            if (candidate.notes.length > 0) {
                const notesList = document.createElement('ul');
                notesList.className = 'regex-ai-fix__notes';
                for (const note of candidate.notes) {
                    const li = document.createElement('li');
                    li.textContent = note;
                    notesList.appendChild(li);
                }
                summaryCard.appendChild(notesList);
            }

            body.appendChild(summaryCard);
        }

        // 3. Find Regex Diff（复用 iteration-library/text-diff.js，默认展开一眼看清）
        const findDiffBlock = document.createElement('div');
        findDiffBlock.className = 'regex-ai-fix__diff-section';

        const findLabel = document.createElement('div');
        findLabel.className = 'regex-ai-fix__section-label';
        findLabel.textContent = t`Find Regex`;
        findDiffBlock.appendChild(findLabel);

        const findDiffEl = renderInlineTextDiffElement(
            String(originalScript.findRegex || ''),
            String(candidate.findRegex || ''),
            {
                fileLabel: t`Find Regex`,
                i18n: diffI18n,
                expandAffordance: false,
                forceOpen: true,
            },
        );
        if (findDiffEl) {
            findDiffBlock.appendChild(findDiffEl);
        }
        body.appendChild(findDiffBlock);

        // 4. Replace String 如有变化，折叠/展开展示 Diff
        const origReplace = String(originalScript.replaceString ?? '');
        const nextReplace = String(candidate.replaceString ?? '');
        if (origReplace !== nextReplace) {
            const replaceBlock = document.createElement('div');
            replaceBlock.className = 'regex-ai-fix__diff-section';

            const replaceLabel = document.createElement('div');
            replaceLabel.className = 'regex-ai-fix__section-label';
            replaceLabel.textContent = t`Replace With`;
            replaceBlock.appendChild(replaceLabel);

            const replaceDiffEl = renderInlineTextDiffElement(origReplace, nextReplace, {
                fileLabel: t`Replace With`,
                i18n: diffI18n,
                expandAffordance: false,
                forceOpen: false,
            });
            if (replaceDiffEl) {
                replaceBlock.appendChild(replaceDiffEl);
            }
            body.appendChild(replaceBlock);
        }

        // 5. 若回归样本存在输出差异，折叠展示逐条 Diff 供用户核对
        if (verification.diffSamples.length > 0) {
            const diffsDetails = document.createElement('details');
            diffsDetails.className = 'regex-ai-fix__sample-diffs';
            if (verification.verdict === 'fail') {
                diffsDetails.open = true;
            }
            const diffsSummary = document.createElement('summary');
            diffsSummary.textContent = t`Sample output differences (${verification.diffSamples.length})`;
            diffsDetails.appendChild(diffsSummary);

            const diffsList = document.createElement('div');
            diffsList.className = 'regex-ai-fix__sample-diffs-list';

            for (const diffItem of verification.diffSamples) {
                const itemWrap = document.createElement('div');
                itemWrap.className = 'regex-ai-fix__sample-diff-item';

                const itemHeader = document.createElement('div');
                itemHeader.className = 'regex-ai-fix__sample-diff-title';
                itemHeader.textContent = diffItem.catastrophicDrop
                    ? `${diffItem.label} · ${t`Content wiped`}`
                    : diffItem.label;
                itemWrap.appendChild(itemHeader);

                const itemDiffEl = renderInlineTextDiffElement(diffItem.oldOutput, diffItem.newOutput, {
                    fileLabel: diffItem.label,
                    i18n: diffI18n,
                    expandAffordance: false,
                    forceOpen: false,
                });
                if (itemDiffEl) {
                    itemWrap.appendChild(itemDiffEl);
                }
                diffsList.appendChild(itemWrap);
            }

            diffsDetails.appendChild(diffsList);
            body.appendChild(diffsDetails);
        }
    };

    const runDiagnosis = async () => {
        if (isDestroyed) {
            return;
        }
        const myRunId = ++activeRunId;
        const isCurrentRun = () => !isDestroyed && myRunId === activeRunId;

        if (isRunning) {
            abortController?.abort();
        }
        appliedCandidate = null;

        // 诊断前刷新连接配置下拉：若当前选中的 Profile 在面板打开期间被删，自动回退至当前主 API
        const profileRefresh = populateProfileSelect(profileSelect, { preferCurrentValue: true });
        if (profileRefresh.fellBackToMainApi) {
            saveAiFixProfileId('');
            if (typeof toastr !== 'undefined') {
                toastr.info(t`Selected connection profile was removed. Switched to Current Main API.`);
            }
        }

        const originalScript = getScript();
        if (!originalScript || !String(originalScript.findRegex || '').trim()) {
            isRunning = false;
            retryBtn.disabled = false;
            abortController = null;
            refreshStaticChips(originalScript);
            setActionButtonsState(null);
            renderError(t`Find Regex is empty; nothing to diagnose.`);
            return;
        }

        isRunning = true;
        retryBtn.disabled = true;
        setActionButtonsState(null);
        refreshBackupButton();

        const staticAnalysis = refreshStaticChips(originalScript);
        const regressionSamples = collectRegressionSamples({ triggerSample });
        const promptSamples = selectPromptSamples(regressionSamples);
        const scopeLabel = formatScopeLabel(scriptType, readOnly, runtimeOwner);

        const controller = new AbortController();
        abortController = controller;
        const { signal } = controller;

        try {
            let attempt = 0;
            let retryFeedback = null;
            let finalCandidate = null;
            let finalVerification = null;

            while (attempt < 2) {
                if (!isCurrentRun()) {
                    return;
                }
                attempt += 1;
                const isRetry = attempt > 1;
                renderLoading(
                    isRetry ? t`Auto-retrying with sandbox feedback (2/2)…` : t`Diagnosing regex with AI…`,
                    isRetry ? retryFeedback?.split('\n')[2] || '' : '',
                );

                const messages = buildDiagnosisMessages({
                    script: originalScript,
                    scopeLabel,
                    staticRisks: staticAnalysis.risks,
                    stats,
                    promptSamples,
                    retryFeedback,
                });

                const rawResponse = await requestDiagnosisFn({
                    profileId: profileSelect.value,
                    messages,
                    signal,
                });

                if (!isCurrentRun()) {
                    return;
                }
                if (signal.aborted) {
                    throw new DOMException('Aborted', 'AbortError');
                }

                let candidate;
                try {
                    candidate = parseAiFixResponse(rawResponse, originalScript.replaceString);
                } catch (parseError) {
                    if (attempt < 2) {
                        retryFeedback = `JSON format error: ${parseError instanceof Error ? parseError.message : String(parseError)}. Return strictly one JSON object.`;
                        continue;
                    }
                    throw parseError;
                }

                renderLoading(
                    t`Testing candidate in isolated sandbox…`,
                    t`Checking syntax, speed (<250ms), and regression samples`,
                );

                const verification = await verifySandboxFn({
                    originalScript,
                    candidate,
                    samples: regressionSamples,
                    reportedPeakMs: Number(stats?.peakMs) || 0,
                    signal,
                });

                if (!isCurrentRun()) {
                    return;
                }

                finalCandidate = candidate;
                finalVerification = verification;

                if (verification.verdict !== 'fail') {
                    break;
                }

                if (attempt < 2) {
                    retryFeedback = buildRetryFeedback(verification, candidate);
                }
            }

            if (!isCurrentRun()) {
                return;
            }
            if (!finalCandidate || !finalVerification) {
                throw new Error(t`AI diagnosis did not produce a usable candidate.`);
            }

            renderDiagnosisResult({
                originalScript,
                candidate: finalCandidate,
                verification: finalVerification,
                retried: attempt > 1,
            });
            setActionButtonsState({ candidate: finalCandidate, verification: finalVerification });
        } catch (error) {
            if (!isCurrentRun()) {
                return;
            }
            if (error?.name === 'AbortError' || error?.cause?.name === 'AbortError' || signal.aborted) {
                renderError(t`Diagnosis cancelled.`);
            } else {
                console.warn('[Regex AI Fixer] Diagnosis failed', error);
                const message = extractErrorMessage(error);
                renderError(t`AI diagnosis failed: ${message}`);
            }
            setActionButtonsState(null);
        } finally {
            if (myRunId === activeRunId) {
                isRunning = false;
                retryBtn.disabled = false;
                abortController = null;
                refreshBackupButton();
                syncApplyButtonState();
            }
        }
    };

    retryBtn.addEventListener('click', () => {
        void runDiagnosis();
    });

    copyBtn.addEventListener('click', async () => {
        if (!latestResult?.candidate?.findRegex) {
            return;
        }
        try {
            await navigator.clipboard.writeText(latestResult.candidate.findRegex);
            if (typeof toastr !== 'undefined') {
                toastr.success(t`Fixed regex copied to clipboard.`);
            }
        } catch {
            if (typeof toastr !== 'undefined') {
                toastr.error(t`Failed to copy to clipboard.`);
            }
        }
    });

    fillEditorBtn.addEventListener('click', async () => {
        if (!latestResult?.candidate || typeof onFillEditor !== 'function') {
            return;
        }
        fillEditorBtn.disabled = true;
        try {
            await onFillEditor({
                findRegex: latestResult.candidate.findRegex,
                replaceString: latestResult.candidate.replaceString,
            });
        } finally {
            fillEditorBtn.disabled = false;
        }
    });

    applyBtn.addEventListener('click', async () => {
        if (!latestResult?.candidate || readOnly || isApplying) {
            return;
        }
        const candidateToApply = latestResult.candidate;
        if (isCandidateAlreadyApplied(candidateToApply)) {
            syncApplyButtonState();
            return;
        }
        const script = getScript();
        if (!script?.id) {
            return;
        }
        isApplying = true;
        syncApplyButtonState();
        try {
            const { backup } = await applyPatchFn({
                scriptId: script.id,
                scriptType,
                target,
                findRegex: candidateToApply.findRegex,
                replaceString: candidateToApply.replaceString,
                clearAllowSlow: true,
                recordBackup: true,
            });
            appliedCandidate = {
                findRegex: candidateToApply.findRegex,
                replaceString: candidateToApply.replaceString,
            };
            refreshBackupButton();
            if (typeof onApplySaved === 'function') {
                await onApplySaved({
                    findRegex: candidateToApply.findRegex,
                    replaceString: candidateToApply.replaceString,
                    backup,
                });
            }
        } catch (error) {
            console.error('[Regex AI Fixer] Failed to apply fix', error);
            if (typeof toastr !== 'undefined') {
                toastr.error(t`Failed to save fixed regex script.`);
            }
        } finally {
            isApplying = false;
            syncApplyButtonState();
        }
    });

    restoreBtn.addEventListener('click', async () => {
        if (readOnly) {
            return;
        }
        const script = getScript();
        const backup = script?.id ? getLatestRegexFixBackup(script.id, scriptType) : null;
        if (!backup) {
            return;
        }
        restoreBtn.disabled = true;
        try {
            await applyPatchFn({
                scriptId: backup.scriptId,
                scriptType: backup.scope,
                target,
                findRegex: backup.findRegex,
                replaceString: backup.replaceString,
                clearAllowSlow: false,
                recordBackup: false,
            });
            appliedCandidate = null;
            removeRegexFixBackup(backup.backupId);
            refreshBackupButton();
            if (typeof onRestoredBackup === 'function') {
                await onRestoredBackup(backup);
            }
        } catch (error) {
            console.error('[Regex AI Fixer] Failed to restore backup', error);
            if (typeof toastr !== 'undefined') {
                toastr.error(t`Failed to restore regex backup.`);
            }
        } finally {
            restoreBtn.disabled = false;
            syncApplyButtonState();
        }
    });

    refreshBackupButton();
    refreshStaticChips(getScript());
    setActionButtonsState(null);

    if (autoStart) {
        void runDiagnosis();
    } else {
        const emptyHint = document.createElement('div');
        emptyHint.className = 'regex-ai-fix__idle';
        const startBtn = document.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-primary';
        startBtn.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Start AI diagnosis`)}</span>`;
        startBtn.addEventListener('click', () => void runDiagnosis());
        emptyHint.appendChild(startBtn);
        body.appendChild(emptyHint);
    }

    return {
        runDiagnosis,
        refreshBackupButton,
        refreshActionState: syncApplyButtonState,
        destroy() {
            isDestroyed = true;
            activeRunId += 1;
            abortController?.abort();
            abortController = null;
            isRunning = false;
            if (hasExternalFooter) {
                footerContainer.innerHTML = '';
            }
        },
    };
}

/**
 * 填充连接配置下拉选项并自动恢复上次选择的 Profile ID。
 * 当 `preferCurrentValue` 为真（诊断前刷新）且当前所选 Profile 已被删除时，返回 `fellBackToMainApi: true`。
 * @param {HTMLSelectElement} selectEl 下拉框元素
 * @param {{ preferCurrentValue?: boolean }} [options]
 * @returns {{ fellBackToMainApi: boolean, selectedId: string }}
 */
function populateProfileSelect(selectEl, { preferCurrentValue = false } = {}) {
    const previousValue = String(selectEl.value || '').trim();
    selectEl.innerHTML = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = t`Current Main API`;
    selectEl.appendChild(defaultOpt);

    const profiles = getAvailableConnectionProfiles();
    for (const profile of profiles) {
        if (!profile?.id) {
            continue;
        }
        const opt = document.createElement('option');
        opt.value = String(profile.id);
        const modelSuffix = profile.model ? ` (${profile.model})` : '';
        opt.textContent = `${profile.name || profile.id}${modelSuffix}`;
        selectEl.appendChild(opt);
    }

    const desiredId = preferCurrentValue ? previousValue : getSavedAiFixProfileId();
    const hasDesired = Boolean(desiredId) && [...selectEl.options].some(option => option.value === desiredId);
    if (hasDesired) {
        selectEl.value = desiredId;
        return { fellBackToMainApi: false, selectedId: desiredId };
    }

    selectEl.value = '';
    if (!preferCurrentValue && desiredId) {
        saveAiFixProfileId('');
    }
    return {
        fellBackToMainApi: Boolean(preferCurrentValue && previousValue),
        selectedId: '',
    };
}

/**
 * 轻量转义文本用于按钮内部 span 安全拼接。
 * @param {string} value 文本
 * @returns {string}
 */
function escapeTextNode(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}
