/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mountNotesPanel } from '../../public/scripts/extensions/orchestrator/notes-panel.js';

function makeFakeCreateFloorState() {
    let updateCalls = 0;
    const factory = async (_opts) => {
        let data = {};
        return {
            ready: async () => {},
            get: async () => ({ ok: true, state: data }),
            update: async (reducer, _opts) => {
                updateCalls++;
                const next = await reducer(data);
                if (next && typeof next === 'object' && !Array.isArray(next)) {
                    data = next;
                }
                return { ok: true, updated: true };
            },
        };
    };
    factory.getUpdateCalls = () => updateCalls;
    factory.resetUpdateCalls = () => { updateCalls = 0; };
    return factory;
}

async function flushUi() {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve();
    }
    await new Promise(resolve => setTimeout(resolve, 0));
}

describe('orchestrator notes-panel cancel-safe close & confirm delete', () => {
    let origPrompt;
    let origConfirm;

    beforeEach(() => {
        document.body.innerHTML = '';
        origPrompt = window.prompt;
        origConfirm = window.confirm;
        window.prompt = jest.fn(() => { throw new Error('window.prompt must not be called'); });
        window.confirm = jest.fn(() => { throw new Error('window.confirm must not be called'); });
    });

    afterEach(() => {
        window.prompt = origPrompt;
        window.confirm = origConfirm;
        document.body.innerHTML = '';
    });

    test('clicking Cancel or pressing Esc on Close Note dialog keeps note open; Confirm closes with optional or typed reason; Delete honors Cancel/Confirm', async () => {
        const fakeFloorFactory = makeFakeCreateFloorState();
        const ctx = { createFloorState: fakeFloorFactory };
        const host = document.createElement('div');
        document.body.appendChild(host);

        await mountNotesPanel(host, ctx);
        await flushUi();

        // Seed two open notes via the real floor-state adapter
        const seedCtx = Object.create(ctx);
        const { attachNotesFloorState } = await import('../../public/scripts/extensions/orchestrator/loop-runtime.js');
        await attachNotesFloorState(seedCtx);
        const fs = seedCtx.__floorStateForNotes;

        const n1 = await fs.appendForFloor(0, 'Investigate northern tower');
        const n2 = await fs.appendForFloor(1, 'Return borrowed signet ring');
        await flushUi();
        fakeFloorFactory.resetUpdateCalls();

        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);

        // 1. Click Close on first note -> click Cancel in promptDialog -> note MUST stay open with zero writes!
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`).click();
        await flushUi();
        const dlg = document.body.querySelector('.lw-dialog');
        expect(dlg).not.toBeNull();
        dlg.querySelector('.lw-btn.is-ghost').click();
        await flushUi();

        expect(fakeFloorFactory.getUpdateCalls()).toBe(0);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);
        expect((await fs.listAcrossFloors()).find(e => e.id === n1.id)?.status).toBe('open');

        // 2. Click Close on first note -> press Escape -> note MUST still stay open with zero writes!
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`).click();
        await flushUi();
        document.body.querySelector('input.lw-prompt-input')
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await flushUi();

        expect(fakeFloorFactory.getUpdateCalls()).toBe(0);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);
        expect((await fs.listAcrossFloors()).find(e => e.id === n1.id)?.status).toBe('open');

        // 3. Click Close on first note -> leave empty and click Confirm -> closes with ""
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`).click();
        await flushUi();
        document.body.querySelector('.lw-dialog .lw-btn.is-primary').click();
        await flushUi();

        const afterClose1 = (await fs.listAcrossFloors()).find(e => e.id === n1.id);
        expect(afterClose1).toMatchObject({ id: n1.id, status: 'closed' });
        expect(afterClose1.closure_reason).toBeUndefined();
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(1);

        // 4. Click Close on second note -> type closure reason and press Enter -> closes with trimmed reason
        host.querySelector(`.luker-notes-row[data-id="${n2.id}"] [data-action="close"]`).click();
        await flushUi();
        const reasonInput = document.body.querySelector('input.lw-prompt-input');
        reasonInput.value = '  Returned at banquet  ';
        reasonInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await flushUi();

        const afterClose2 = (await fs.listAcrossFloors()).find(e => e.id === n2.id);
        expect(afterClose2).toMatchObject({ id: n2.id, status: 'closed', closure_reason: 'Returned at banquet' });
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(0);

        // Switch to Closed tab -> both closed notes and second note's closure_reason are rendered
        host.querySelector('.luker-notes-tab[data-tab="closed"]').click();
        await flushUi();
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);
        expect(host.querySelector(`.luker-notes-row[data-id="${n2.id}"] .luker-notes-row__reason`).textContent)
            .toBe('Returned at banquet');

        // 5. Click Delete -> Cancel keeps note with zero writes; Confirm deletes note permanently
        fakeFloorFactory.resetUpdateCalls();
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="delete"]`).click();
        await flushUi();
        document.body.querySelector('.lw-dialog .lw-btn.is-ghost').click();
        await flushUi();
        expect(fakeFloorFactory.getUpdateCalls()).toBe(0);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);

        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="delete"]`).click();
        await flushUi();
        document.body.querySelector('.lw-dialog .lw-btn.is-danger').click();
        await flushUi();
        expect((await fs.listAcrossFloors()).map(e => e.id)).toEqual([n2.id]);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(1);
        expect(window.prompt).not.toHaveBeenCalled();
        expect(window.confirm).not.toHaveBeenCalled();
    });

    test('blocks rapid double-click re-entrancy on Close/Delete and restores focus to active tab when row unmounts', async () => {
        const fakeFloorFactory = makeFakeCreateFloorState();
        const ctx = { createFloorState: fakeFloorFactory };
        const host = document.createElement('div');
        document.body.appendChild(host);

        await mountNotesPanel(host, ctx);
        await flushUi();

        const seedCtx = Object.create(ctx);
        const { attachNotesFloorState } = await import('../../public/scripts/extensions/orchestrator/loop-runtime.js');
        await attachNotesFloorState(seedCtx);
        const fs = seedCtx.__floorStateForNotes;
        const n1 = await fs.appendForFloor(0, 'Double-click guard note');
        await flushUi();

        const closeBtn = host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`);
        closeBtn.focus();
        // Rapid double-click before first dialog settles -> only 1 backdrop is mounted!
        closeBtn.click();
        closeBtn.click();
        expect(document.body.querySelectorAll('.lw-dialog-backdrop')).toHaveLength(1);

        // Confirm close -> row unmounts during rerender, focus falls back smoothly to active tab button instead of document.body
        document.body.querySelector('.lw-dialog .lw-btn.is-primary').click();
        await flushUi();
        expect(document.body.querySelectorAll('.lw-dialog-backdrop')).toHaveLength(0);
        expect(document.activeElement).toBe(host.querySelector('.luker-notes-tab.is-active'));

        // Switch to Closed tab and rapid double-click Delete -> still strictly 1 backdrop!
        host.querySelector('.luker-notes-tab[data-tab="closed"]').click();
        await flushUi();
        const delBtn = host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="delete"]`);
        delBtn.click();
        delBtn.click();
        expect(document.body.querySelectorAll('.lw-dialog-backdrop')).toHaveLength(1);
        document.body.querySelector('.lw-dialog .lw-btn.is-ghost').click();
        await flushUi();
    });
});
