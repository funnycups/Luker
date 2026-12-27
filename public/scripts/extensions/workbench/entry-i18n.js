// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lightweight scoped i18n table for Workbench cold-start entry points (wand
// menu, topbar icon, native toolbar AI buttons, and post-replace action label).
// Re-spread into `i18n.js` so there is a single source of truth while keeping
// the full translation table out of the initial extension bundle.

import { createPluginI18n } from '../../lib/plugin-i18n.js';

export const ENTRY_ZH_CN = {
    'Workbench': '工作台',
    'Back to character card': '返回角色卡',
    'Back to world book': '返回世界书',
    'Edit character card with AI': 'AI 帮改角色卡',
    'Edit world book with AI': 'AI 帮改世界书',
    'Quick Setup': '快速向导',
    'Applied "${0}"': '已应用「${0}」',
    'Edit preset with AI': 'AI 帮改预设',
    'Back to preset': '返回预设',
    'Inspect world book "${0}" and help me edit it: ': '请检查世界书「${0}」并帮我修改：',
    'Merge in AI Assistant': '在 AI 问问中合并',
    'Stage both previous and incoming world books in Workbench AI Assistant so the AI can diff them and help migrate your edits.': '将新旧两份世界书暂存到工作台 AI 问问，由 AI 对比差异并协助迁移你之前的修改。',
};

export const ENTRY_ZH_TW = {
    'Workbench': '工作臺',
    'Back to character card': '返回角色卡',
    'Back to world book': '返回世界書',
    'Edit character card with AI': 'AI 幫改角色卡',
    'Edit world book with AI': 'AI 幫改世界書',
    'Quick Setup': '快速設定',
    'Applied "${0}"': '已套用「${0}」',
    'Edit preset with AI': 'AI 幫改預設',
    'Back to preset': '返回預設',
    'Inspect world book "${0}" and help me edit it: ': '請檢查世界書「${0}」並幫我修改：',
    'Merge in AI Assistant': '在 AI 問問中合併',
    'Stage both previous and incoming world books in Workbench AI Assistant so the AI can diff them and help migrate your edits.': '將新舊兩份世界書暫存到工作台 AI 問問，由 AI 對比差異並協助遷移你之前的修改。',
};

const ENTRY_PLUGIN_I18N = createPluginI18n({ 'zh-cn': ENTRY_ZH_CN, 'zh-tw': ENTRY_ZH_TW });

export function entryI18n(text) {
    return ENTRY_PLUGIN_I18N.translate(String(text ?? ''));
}

export function entryI18nFormat(key, ...values) {
    return ENTRY_PLUGIN_I18N.format(String(key ?? ''), ...values);
}
