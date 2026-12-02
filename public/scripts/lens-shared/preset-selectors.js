// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { escapeHtml } from '../lib/html-escape.js';
import {
    BUILTIN_TOOL_CLEAN_PRESET_ID,
    isBuiltinVirtualPreset,
} from '../lib/builtin-virtual-presets.js';

const DEFAULT_OPENAI_PRESET_EMPTY_LABELS = Object.freeze({
    en: 'Built-in clean tool template (default, zero-config)',
    'zh-cn': '内置干净工具模板（默认免配置）',
    'zh-tw': '內建乾淨工具範本（預設免設定）',
});

/**
 * 根据宿主当前语言返回默认的内置干净工具模板空项文案（无需依赖全局词表文件）。
 * @param {object} [context]
 * @returns {string}
 */
function resolveDefaultOpenAIPresetEmptyLabel(context) {
    const rawLocale = String(
        context?.getCurrentLocale?.()
        || globalThis.Luker?.getContext?.()?.getCurrentLocale?.()
        || '',
    ).trim().toLowerCase();
    if (rawLocale === 'zh-tw' || rawLocale === 'zh-hk' || rawLocale === 'zh-hant') {
        return DEFAULT_OPENAI_PRESET_EMPTY_LABELS['zh-tw'];
    }
    if (rawLocale.startsWith('zh')) {
        return DEFAULT_OPENAI_PRESET_EMPTY_LABELS['zh-cn'];
    }
    return DEFAULT_OPENAI_PRESET_EMPTY_LABELS.en;
}

/**
 * List unique, trimmed Chat Completion (OpenAI) preset names from the host context.
 * @param {object} context
 * @param {{ sort?: boolean }} [options]
 * @returns {string[]}
 */
export function getOpenAIPresetNames(context, { sort = false } = {}) {
    let rawNames = null;
    const manager = context?.getPresetManager?.('openai');
    if (manager && typeof manager.getAllPresets === 'function') {
        const names = manager.getAllPresets();
        if (Array.isArray(names)) {
            rawNames = names;
        }
    }
    if (!rawNames && typeof context?.presets?.list === 'function') {
        const refs = context.presets.list('openai');
        if (Array.isArray(refs)) {
            rawNames = refs.map(ref => ref?.name);
        }
    }
    if (!Array.isArray(rawNames)) {
        return [];
    }
    // 过滤掉内存内置虚拟预设，避免与空值默认项重复出现
    const unique = [...new Set(
        rawNames
            .map(name => String(name || '').trim())
            .filter(name => Boolean(name) && !isBuiltinVirtualPreset(name)),
    )];
    if (sort) {
        unique.sort((left, right) => left.localeCompare(right));
    }
    return unique;
}

/**
 * List unique, trimmed Chat Completion connection profile names from either a
 * pre-fetched profiles array or the host context.
 * @param {object | Array<object>} source - Host context or array of profile objects
 * @param {{ sort?: boolean }} [options]
 * @returns {string[]}
 */
export function getConnectionProfileNames(source, { sort = false } = {}) {
    const rawProfiles = Array.isArray(source)
        ? source
        : (typeof source?.connectionProfiles?.list === 'function' ? source.connectionProfiles.list() : []);
    if (!Array.isArray(rawProfiles)) {
        return [];
    }
    const unique = [...new Set(rawProfiles.map(profile => String(profile?.name || '').trim()).filter(Boolean))];
    if (sort) {
        unique.sort((left, right) => left.localeCompare(right));
    }
    return unique;
}

/**
 * 渲染下拉框 `<option>` 列表：顶部放空值默认项；当 `selectedName` 不在 `names` 中时，
 * 若命中内置虚拟预设（`isBuiltinVirtualPreset`）则原样保留且绝不标记 `(missing)`，
 * 否则按缺失项渲染占位提示。
 * @param {string[]} names
 * @param {{ selectedName?: string, emptyLabel?: string, missingLabel?: string, builtinLabel?: string }} [options]
 * @returns {string}
 */
export function renderSelectOptions(names, {
    selectedName = '',
    emptyLabel = '',
    missingLabel = '(missing)',
    builtinLabel = '',
} = {}) {
    const selected = String(selectedName || '').trim();
    const list = Array.isArray(names) ? names : [];
    const options = [`<option value="">${escapeHtml(String(emptyLabel || ''))}</option>`];
    for (const name of list) {
        options.push(`<option value="${escapeHtml(name)}"${name === selected ? ' selected' : ''}>${escapeHtml(name)}</option>`);
    }
    if (selected && !list.includes(selected)) {
        if (isBuiltinVirtualPreset(selected)) {
            const label = String(
                builtinLabel
                || (selected === BUILTIN_TOOL_CLEAN_PRESET_ID ? emptyLabel : '')
                || selected,
            );
            options.push(`<option value="${escapeHtml(selected)}" selected>${escapeHtml(label)}</option>`);
        } else {
            options.push(`<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)} ${escapeHtml(String(missingLabel || '(missing)'))}</option>`);
        }
    }
    return options.join('');
}

/**
 * 渲染 Chat Completion（OpenAI）预设下拉框 `<option>` 列表。
 * 未显式传入 `emptyLabel` 时默认展示「内置干净工具模板（默认免配置）」。
 * @param {object} context
 * @param {string} [selectedName]
 * @param {{ emptyLabel?: string, missingLabel?: string, builtinLabel?: string, sort?: boolean }} [options]
 * @returns {string}
 */
export function renderOpenAIPresetOptions(context, selectedName = '', {
    emptyLabel,
    missingLabel = '(missing)',
    builtinLabel = '',
    sort = false,
} = {}) {
    const resolvedEmptyLabel = emptyLabel === undefined
        ? resolveDefaultOpenAIPresetEmptyLabel(context)
        : emptyLabel;
    return renderSelectOptions(getOpenAIPresetNames(context, { sort }), {
        selectedName,
        emptyLabel: resolvedEmptyLabel,
        missingLabel,
        builtinLabel: builtinLabel || (String(selectedName || '').trim() === BUILTIN_TOOL_CLEAN_PRESET_ID
            ? resolveDefaultOpenAIPresetEmptyLabel(context)
            : ''),
    });
}

/**
 * Render `<option>` elements for a Chat Completion connection profile selector.
 * @param {object | Array<object>} source - Host context or array of profile objects
 * @param {string} [selectedName]
 * @param {{ emptyLabel?: string, missingLabel?: string, sort?: boolean }} [options]
 * @returns {string}
 */
export function renderConnectionProfileOptions(source, selectedName = '', {
    emptyLabel = '(Current API config)',
    missingLabel = '(missing)',
    sort = false,
} = {}) {
    return renderSelectOptions(getConnectionProfileNames(source, { sort }), {
        selectedName,
        emptyLabel,
        missingLabel,
    });
}
