/**
 * @jest-environment jsdom
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { ensureUiStylesheetInjected } from '../../public/scripts/iteration-library/ui/styles.js';
import * as uiNamespace from '../../public/scripts/iteration-library/ui/index.js';
import * as proposalBusNamespace from '../../public/scripts/iteration-library/proposal-bus/index.js';
import { renderProposalCard } from '../../public/scripts/iteration-library/proposal-bus/render-card.js';
import { renderTurnActions } from '../../public/scripts/iteration-library/proposal-bus/render-turn.js';

describe('reasoning copy interaction and shared stylesheet injection', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
    });

    it('idempotently injects both ui/styles.css and proposal-bus.css across ensureUiStylesheetInjected, renderProposalCard, and renderTurnActions without changing public exports', () => {
        expect(Object.keys(uiNamespace).sort()).toEqual(['diff', 'ensureUiStylesheetInjected', 'message']);
        expect(Object.keys(proposalBusNamespace).sort()).toEqual([
            'createCustomToolAuthorHandler',
            'createLorebookWriteHandler',
            'createPresetCloneHandler',
            'createProfileEditHandler',
            'createProposalBus',
            'createSkillAuthorHandler',
            'customToolAuthor',
            'lorebookWrite',
            'presetClone',
            'profileEdit',
            'skillAuthor',
        ]);

        ensureUiStylesheetInjected();
        ensureUiStylesheetInjected();
        expect(document.head.querySelectorAll('#luker_lib_ui_stylesheet')).toHaveLength(1);
        const busLinks = document.head.querySelectorAll('#luker_lib_proposal_bus_stylesheet');
        expect(busLinks).toHaveLength(1);
        expect(busLinks[0].getAttribute('href')).toBe('/scripts/iteration-library/proposal-bus/proposal-bus.css');

        // Also injects on demand when proposalBus renderers run before ensureUiStylesheetInjected()
        document.head.innerHTML = '';
        renderProposalCard(
            { id: 'p1', kind: 'k', status: 'pending', inverse: [] },
            { renderDiffCard: () => '', label: () => 'L', icon: () => 'I', target: () => 'T' },
        );
        expect(document.head.querySelectorAll('#luker_lib_proposal_bus_stylesheet')).toHaveLength(1);

        document.head.innerHTML = '';
        renderTurnActions({ pendingCount: 2, committedCount: 0, messageId: 'm1' });
        expect(document.head.querySelectorAll('#luker_lib_proposal_bus_stylesheet')).toHaveLength(1);
    });

    it('copies the reasoning body text when the copy button is clicked', () => {
        ensureUiStylesheetInjected();
        const writeText = jest.fn(() => Promise.resolve());
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        document.body.innerHTML = `
            <details class="luker_lib_reasoning_details" open>
                <summary><button type="button" data-luker-lib-copy-reasoning></button></summary>
                <div class="luker_lib_reasoning_body">hello reasoning</div>
            </details>`;
        document.querySelector('[data-luker-lib-copy-reasoning]').click();
        expect(writeText).toHaveBeenCalledWith('hello reasoning');
    });

    it('does nothing when the clicked element is not a copy button', () => {
        ensureUiStylesheetInjected();
        const writeText = jest.fn(() => Promise.resolve());
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        document.body.innerHTML = '<div class="luker_lib_reasoning_body">x</div>';
        document.body.click();
        expect(writeText).not.toHaveBeenCalled();
    });

    it('does not show the done state when the clipboard write fails', async () => {
        ensureUiStylesheetInjected();
        const writeText = jest.fn(() => Promise.reject(new Error('denied')));
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        document.body.innerHTML = `
            <details class="luker_lib_reasoning_details" open>
                <summary><button type="button" data-luker-lib-copy-reasoning></button></summary>
                <div class="luker_lib_reasoning_body">hello reasoning</div>
            </details>`;
        const button = document.querySelector('[data-luker-lib-copy-reasoning]');
        button.click();
        await Promise.resolve();
        expect(button.classList.contains('luker_lib_reasoning_copy_done')).toBe(false);
    });
});
