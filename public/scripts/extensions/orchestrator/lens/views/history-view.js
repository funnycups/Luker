// SPDX-License-Identifier: AGPL-3.0-or-later
//
// History view: runs recorded on the server (with full process) plus the final
// results the orchestrator itself keeps per floor (no process).

import { h, clear, put, formatTime, truncate } from '../../../../lens-shared/util.js';
import { icon } from '../icons.js';
import { i18n, i18nFormat, statusLabel, modeInfo } from '../i18n.js';
import { buildRunView, displayStatus, formatDuration, formatTokens } from '../model/run.js';
import { emptyState, segmented, button, confirmDialog } from '../ui/components.js';
import { agentAvatar } from './flow-view.js';

const ANCHOR_PAGE_SIZE = 50; // initial viewport pagination size with explicit Load more button

function dayLabel(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    const same = (a, b) => a.toDateString() === b.toDateString();
    const yesterday = new Date(today.getTime() - 86400000);
    if (same(d, today)) return i18n('Today');
    if (same(d, yesterday)) return i18n('Yesterday');
    return i18nFormat('${0} / ${1}', d.getMonth() + 1, d.getDate());
}

export function createHistoryView(app) {
    const el = h('section', { class: 'ol-history', 'aria-label': i18n('History') });
    let scope = 'chat';
    let anchorLimit = ANCHOR_PAGE_SIZE;
    let clearing = false;

    function runRow(raw) {
        const view = buildRunView(raw, []);
        const running = raw.status === 'running';
        const status = displayStatus(raw.status, raw.error);
        const agents = view.lanes.map(lane => lane.agentId);
        return h('button', {
            type: 'button',
            class: 'ol-hrow',
            dataset: { status: running ? 'running' : status },
            onClick: () => app.openRun(app.runKey(raw)),
        },
        h('span', { class: 'ol-hrow-time', text: raw.startedAtWall ? formatTime(raw.startedAtWall).slice(0, 5) : '' }),
        h('span', { class: 'ol-hrow-main' },
            h('span', { class: 'ol-hrow-top' },
                h('span', { class: 'ol-status', dataset: { status: running ? 'running' : status } }, h('span', { class: 'ol-status-dot', 'aria-hidden': 'true' }), h('span', { text: statusLabel(status) })),
                h('span', { class: 'ol-hrow-mode', text: modeInfo(raw.source === 'search' ? 'search' : raw.mode).label }),
                raw.floor > 0 ? h('span', { class: 'ol-hrow-floor', text: `#${raw.floor}` }) : null,
                scope === 'all' && raw.chatLabel ? h('span', { class: 'ol-hrow-chat', text: raw.chatLabel }) : null),
            raw.finalText ? h('span', { class: 'ol-hrow-text', text: truncate(String(raw.finalText).replace(/\s+/g, ' '), 140) }) : null),
        h('span', { class: 'ol-hrow-side' },
            h('span', { class: 'ol-hrow-avatars' }, agents.slice(0, 5).map(id => agentAvatar(id, { size: 'xs' })), agents.length > 5 ? h('span', { class: 'ol-hrow-more', text: `+${agents.length - 5}` }) : null),
            h('span', { class: 'ol-hrow-stats', text: [formatDuration(view.duration), view.tokens ? `${formatTokens(view.tokens)} tokens` : ''].filter(Boolean).join(' · ') })),
        icon('chevronRight', { size: 15, className: 'ol-hrow-go' }));
    }

    function anchorRow(anchor) {
        return h('button', {
            type: 'button',
            class: 'ol-hrow is-anchor',
            onClick: () => app.showText(`#${anchor.floor} · ${i18n('Final result')}`, [
                { title: i18n('Final result'), text: anchor.capsuleText },
                ...anchor.stageOutputs.filter(stage => stage?.nodes?.length).slice(0, -1).map(stage => ({
                    title: stage.id,
                    text: stage.nodes.map(node => `${i18nFormat('[${0}]', node.node)}\n${typeof node.output === 'string' ? node.output : JSON.stringify(node.output, null, 2)}`).join('\n\n'),
                })),
            ]),
        },
        h('span', { class: 'ol-hrow-time', text: `#${anchor.floor}` }),
        h('span', { class: 'ol-hrow-main' }, h('span', { class: 'ol-hrow-text', text: truncate(anchor.capsuleText.replace(/\s+/g, ' '), 160) })),
        icon('chevronRight', { size: 15, className: 'ol-hrow-go' }));
    }

    function render() {
        clear(el);
        const snapshot = app.snapshot();
        const chatId = snapshot?.chatId || '';
        const all = app.recorder.history();
        const items = scope === 'chat' && chatId ? all.filter(item => item.chatId === chatId) : all;
        const itemKeys = new Set(items.map(item => app.runKey(item)));
        const lives = app.recorder.currents().filter(live => live.status === 'running' && !live.quiet && !itemKeys.has(app.runKey(live)) && (scope === 'all' || !chatId || live.chatId === chatId));
        const list = [...lives, ...items];

        put(el, h('div', { class: 'ol-history-head' },
            h('div', null,
                h('h2', { text: i18n('Run records') }),
                h('p', { class: 'ol-history-hint', text: i18n('Orchestra Lens saves recent run processes on your server.') })),
            h('span', { class: 'ol-spacer' }),
            segmented([{ value: 'chat', label: i18n('Current chat') }, { value: 'all', label: i18n('All chats') }], scope, (value) => { scope = value; anchorLimit = ANCHOR_PAGE_SIZE; render(); }, { className: 'ol-seg-sm' }),
            items.length ? button(i18n('Clear records'), async () => {
                if (clearing) return;
                clearing = true;
                try {
                    const ok = await confirmDialog(el.closest('.olens, .wbench') || document.body, {
                        title: i18n('Clear records'),
                        message: scope === 'all'
                            ? i18n('Clear the run records across all chats?')
                            : i18n('Clear the run records of this chat?'),
                        okLabel: i18n('Clear'),
                        cancelLabel: i18n('Cancel'),
                        danger: true,
                    });
                    if (!ok) return;
                    const keys = new Set(items.map(item => app.runKey(item)));
                    app.recorder.removeWhere(item => keys.has(app.runKey(item)));
                    render();
                } finally {
                    clearing = false;
                }
            }, { className: 'ol-btn-sm ol-btn-ghost', iconName: 'trash' }) : null));

        const body = h('div', { class: 'ol-history-body' });
        if (!list.length) put(body, emptyState('history', i18n('No records for this chat yet.'), i18n('Orchestration runs automatically when you send a message, and the process shows here live.')));
        let lastDay = '';
        for (const raw of list) {
            const day = dayLabel(raw.startedAtWall);
            if (day && day !== lastDay) {
                put(body, h('div', { class: 'ol-hday', text: day }));
                lastDay = day;
            }
            put(body, runRow(raw));
        }

        const anchors = scope === 'chat' ? (snapshot?.anchors || []) : [];
        const recordedFloors = new Set(items.map(item => item.floor));
        const older = anchors.filter(anchor => !recordedFloors.has(anchor.floor));
        if (older.length) {
            const visibleOlder = older.slice(0, anchorLimit);
            put(body, h('div', { class: 'ol-hday is-anchors' },
                h('span', { text: i18n('Earlier results') }),
                h('small', { text: i18n('Final results the orchestrator saved itself (no process).') })),
            visibleOlder.map(anchorRow),
            older.length > visibleOlder.length ? button(i18nFormat('Load more (${0} remaining)', older.length - visibleOlder.length), () => {
                anchorLimit += ANCHOR_PAGE_SIZE;
                render();
            }, { className: 'ol-btn-sm ol-btn-ghost' }) : null);
        }
        put(el, body);
    }

    return {
        id: 'history',
        el,
        render,
        onShow() {
            void app.recorder.refresh?.();
        },
    };
}
