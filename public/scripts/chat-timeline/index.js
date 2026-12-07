// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';
import { getContext } from '../st-context.js';
import { getTargetStatus, resolveActiveTimelineTarget } from './api.js';
import { registerTimelineCardBindingSlot, syncCardTimelinePolicyOnLoad } from './card-policy.js';
import { ChatTimelineDialog } from './dialog.js';

const STYLESHEET_ID = 'chat-timeline-stylesheet';
const STYLESHEET_HREF = '/scripts/chat-timeline/timeline.css';

let initialized = false;
let activeDialog = null;

/**
 * 动态挂载 timeline.css（严禁依赖 @import）。
 */
function ensureStylesheetLoaded() {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLESHEET_ID)) return;
    const link = document.createElement('link');
    link.id = STYLESHEET_ID;
    link.rel = 'stylesheet';
    link.href = STYLESHEET_HREF;
    document.head.appendChild(link);
}

/**
 * 在聊天右上角 `#options` 菜单挂载「时间线备份」快捷入口（幂等）。
 */
function ensureOptionsMenuEntry() {
    if (typeof document === 'undefined') return;
    const optionsContent = document.querySelector('#options .options-content');
    if (!optionsContent || document.getElementById('option_chat_timeline')) {
        return;
    }

    const item = document.createElement('a');
    item.id = 'option_chat_timeline';
    item.title = t`Open Timeline Backup & Branch Tree`;

    const icon = document.createElement('i');
    icon.className = 'fa-lg fa-solid fa-code-branch fa-fw';

    const label = document.createElement('span');
    label.textContent = t`Timeline Backup`;

    const dot = document.createElement('span');
    dot.className = 'ctl-entry-dot is-off';
    dot.dataset.ctlBadgeDot = '1';
    dot.style.marginLeft = 'auto';

    item.append(icon, label, dot);
    item.addEventListener('click', () => {
        $('#options').hide();
        void openChatTimelineDialog();
    });

    const anchor = document.getElementById('option_select_chat')
        || document.getElementById('option_new_bookmark');
    if (anchor?.parentNode === optionsContent) {
        anchor.insertAdjacentElement('afterend', item);
    } else {
        optionsContent.appendChild(item);
    }
}

/**
 * 查询当前活动目标的开关状态并刷新所有入口按钮的状态徽标（绿点/灰点）。
 * @returns {Promise<boolean>} 当前目标是否已启用时间线备份
 */
export async function refreshTimelineEntryBadges() {
    if (typeof document === 'undefined') return false;
    const dots = document.querySelectorAll('[data-ctl-badge-dot]');
    const target = resolveActiveTimelineTarget();
    let enabled = false;

    if (target) {
        try {
            const status = await getTargetStatus(target);
            enabled = Boolean(status?.enabled);
        } catch {
            enabled = false;
        }
    }

    dots.forEach(dot => {
        dot.classList.toggle('is-on', enabled);
        dot.classList.toggle('is-off', !enabled);
        dot.title = enabled ? t`Timeline backup enabled` : t`Timeline backup disabled`;
    });

    return enabled;
}

/**
 * 打开时间线备份与分支树弹窗。
 * @param {object|null} [targetOverride=null] 可选目标覆盖
 */
export async function openChatTimelineDialog(targetOverride = null) {
    ensureStylesheetLoaded();
    if (!activeDialog) {
        activeDialog = new ChatTimelineDialog({
            onPolicyOrStatusChanged: () => {
                void refreshTimelineEntryBadges();
            },
        });
    }
    await activeDialog.open(targetOverride);
}

/**
 * 初始化聊天时间线备份前端子系统（幂等）。
 */
export function initChatTimeline() {
    if (initialized) return;
    initialized = true;

    ensureStylesheetLoaded();
    ensureOptionsMenuEntry();

    const ctx = getContext();
    registerTimelineCardBindingSlot(ctx);

    const onTargetChanged = () => {
        const target = resolveActiveTimelineTarget();
        void syncCardTimelinePolicyOnLoad(target).finally(() => {
            void refreshTimelineEntryBadges();
        });
    };

    if (ctx?.eventSource && ctx?.eventTypes) {
        if (ctx.eventTypes.CHAT_CHANGED) {
            ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onTargetChanged);
        }
        if (ctx.eventTypes.CHARACTER_EDITED) {
            ctx.eventSource.on(ctx.eventTypes.CHARACTER_EDITED, () => {
                void refreshTimelineEntryBadges();
            });
        }
        if (ctx.eventTypes.GROUP_UPDATED) {
            ctx.eventSource.on(ctx.eventTypes.GROUP_UPDATED, () => {
                void refreshTimelineEntryBadges();
            });
        }
    }

    onTargetChanged();
}
