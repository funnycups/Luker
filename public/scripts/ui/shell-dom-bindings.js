// SPDX-License-Identifier: AGPL-3.0-or-later

import { event_types, eventSource } from '../events.js';
import {
    collectClosableOpenDrawersAndIcons,
    observeTopSettingsHolderElevation,
    syncTopSettingsHolderElevation,
} from '../lib/nav-panel-layout.js';
import { cleanupPopupChildOverlays } from '../lib/popup-dialog.js';
import {
    main_api,
    setAmountGen,
    setMaxContext,
} from '../state/generation-runtime-store.js';
import {
    animation_duration,
    animation_easing,
    dialogueCloseStop,
    dialogueResolve,
    popup_type,
    setDialogueCloseStop,
    setDialogueResolve,
    setPopupType,
} from '../state/ui-shell-store.js';

/**
 * Creates the shared UI/shell DOM event bindings controller.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createShellDomBindings(host) {
    /** @type {(() => void) | null} */
    let stopObservingTopBarElevation = null;

    /**
     * Binds all shared shell, dialogue popup, slider, drawer, and world-info
     * toggle DOM listeners.
     */
    function bindShellDomHandlers() {
        stopObservingTopBarElevation?.();
        stopObservingTopBarElevation = observeTopSettingsHolderElevation();
        $('#dialogue_popup_ok').on('click', async function (_e) {
            setDialogueCloseStop(false);
            const animationDuration = animation_duration;
            $('#shadow_popup').transition({
                opacity: 0,
                duration: animationDuration,
                easing: animation_easing,
            });
            setTimeout(function () {
                if (dialogueCloseStop) return;
                $('#shadow_popup').css('display', 'none');
                $('#dialogue_popup').removeClass('large_dialogue_popup');
                $('#dialogue_popup').removeClass('wide_dialogue_popup');
            }, animationDuration);

            if (dialogueResolve) {
                if (popup_type == 'input') {
                    dialogueResolve($('#dialogue_popup_input').val());
                    $('#dialogue_popup_input').val('');
                } else {
                    dialogueResolve(true);
                }

                setDialogueResolve(null);
            }
        });

        $('#dialogue_popup_cancel').on('click', function (_e) {
            setDialogueCloseStop(false);
            const animationDuration = animation_duration;
            $('#shadow_popup').transition({
                opacity: 0,
                duration: animationDuration,
                easing: animation_easing,
            });
            setTimeout(function () {
                if (dialogueCloseStop) return;
                $('#shadow_popup').css('display', 'none');
                $('#dialogue_popup').removeClass('large_dialogue_popup');
            }, animationDuration);

            setPopupType('');

            if (dialogueResolve) {
                dialogueResolve(false);
                setDialogueResolve(null);
            }
        });

        $('#main_api').on('change', async function () {
            host.cancelStatusCheck('Canceled because main api changed');
            host.changeMainAPI();
            host.saveSettingsDebounced();
            if (!host.isCustomConnectionTransition?.()) {
                await eventSource.emit(event_types.MAIN_API_CHANGED, { apiId: main_api });
            }
        });

        ////////////////// OPTIMIZED RANGE SLIDER LISTENERS////////////////

        let sliderLocked = true;
        let sliderTimer;

        $('input[type=\'range\']').on('touchstart', function () {
            // Unlock the slider after 300ms
            sliderTimer = setTimeout(function () {
                sliderLocked = false;
                $(this).css('background-color', 'var(--SmartThemeQuoteColor)');
            }.bind(this), 300);
        });

        $('input[type=\'range\']').on('touchend', function () {
            clearTimeout(sliderTimer);
            $(this).css('background-color', '');
            sliderLocked = true;
        });

        $('input[type=\'range\']').on('touchmove', function (event) {
            if (sliderLocked) {
                event.preventDefault();
            }
        });

        const sliders = [
            {
                sliderId: '#amount_gen',
                counterId: '#amount_gen_counter',
                format: (val) => `${val}`,
                setValue: (val) => { setAmountGen(Number(val)); },
            },
            {
                sliderId: '#max_context',
                counterId: '#max_context_counter',
                format: (val) => `${val}`,
                setValue: (val) => { setMaxContext(Number(val)); },
            },
        ];

        sliders.forEach(slider => {
            $(document).on('input', slider.sliderId, function () {
                const value = $(this).val();
                const formattedValue = slider.format(value);
                slider.setValue(value);
                $(slider.counterId).val(formattedValue);
                host.saveSettingsDebounced();
            });
        });

        //////////////////////////////////////////////////////////////

        $(document).on('click', '.drawer-opener', function (...args) {
            return host.doDrawerOpenClick.apply(this, args);
        });

        $('.drawer-toggle').on('click', function (...args) {
            return host.doNavbarIconClick.apply(this, args);
        });

        $('html').on('touchstart mousedown', async function (e) {
            const clickTarget = $(e.target);

            const forbiddenTargets = [
                '#character_cross',
                '#avatar-and-name-block',
                '#shadow_popup',
                '.popup',
                '#world_popup',
                '.ui-widget',
                '.text_pole',
                '#toast-container',
                '.select2-dropdown',
                '.luker-gpselect-panel',
                '.luker-select-panel',
                '.luker-select-ctx-menu',
                '.luker-tag-suggestions',
                '.autoComplete-wrap',
                '.autoComplete-detailsWrap',
                '.lw-dialog-backdrop',
                '.lw-ws-popup',
                '.lw-att-lightbox',
                '.dw-layer',
            ];

            for (const id of forbiddenTargets) {
                if (clickTarget.closest(id).length > 0) {
                    return;
                }
            }

            // This autocloses open drawers that are not pinned (or cannot stay pinned in the current layout) if a click happens inside the app which does not target them.
            const targetParentHasOpenDrawer = clickTarget.parents('.openDrawer').length;
            if (!clickTarget.hasClass('drawer-icon') && !clickTarget.hasClass('openDrawer')) {
                const { drawers: openDrawers, icons: openIcons } = collectClosableOpenDrawersAndIcons({
                    isMobileDevice: Boolean(host.isMobile?.()),
                });
                if (openDrawers.length && targetParentHasOpenDrawer === 0) {
                    for (const drawerEl of openDrawers) {
                        cleanupPopupChildOverlays(drawerEl);
                    }
                    // Toggle icon and drawer classes
                    $(openIcons).toggleClass('closedIcon openIcon');
                    $(openDrawers).toggleClass('closedDrawer openDrawer');
                    syncTopSettingsHolderElevation();
                    host.onDrawersAutoClosed?.(openIcons);
                }
            }
        });

        $(document).on('click', '.inline-drawer-toggle', async function (e) {
            if ($(e.target).hasClass('text_pole')) {
                return;
            }
            const drawer = $(this).closest('.inline-drawer');
            const icon = drawer.find('>.inline-drawer-header .inline-drawer-icon');
            const drawerContent = drawer.find('>.inline-drawer-content');
            icon.toggleClass('down up');
            icon.toggleClass('fa-circle-chevron-down fa-circle-chevron-up');
            drawer.trigger('inline-drawer-toggle');
            drawerContent.stop().slideToggle({
                complete: function () {
                    $(this).css('height', '');
                },
            });

            // Set the height of "autoSetHeight" textareas within the inline-drawer to their scroll height
            if (!globalThis.CSS?.supports?.('field-sizing', 'content')) {
                const textareas = drawerContent.find('textarea.autoSetHeight');
                host.resetScrollHeights(textareas);
            }
        });

        $(document).on('click', '.inline-drawer-maximize', function () {
            const icon = $(this).find('.inline-drawer-icon, .floating_panel_maximize');
            icon.toggleClass('fa-window-maximize fa-window-restore');
            const drawerContent = $(this).closest('.drawer-content');
            drawerContent.toggleClass('maximized');
            syncTopSettingsHolderElevation();
            const drawerId = drawerContent.attr('id');
            host.resetMovableStyles(drawerId);
        });

        document.addEventListener('click', function (e) {
            if (!(e.target instanceof HTMLElement)) return;
            if (e.target.matches('#OpenAllWIEntries')) {
                host.flushPendingWorldEntries();
                document.querySelectorAll('#world_popup_entries_list .inline-drawer').forEach((/** @type {HTMLElement} */ drawer) => {
                    host.delay(0).then(() => host.toggleDrawer(drawer, true));
                });
            } else if (e.target.matches('#CloseAllWIEntries')) {
                document.querySelectorAll('#world_popup_entries_list .inline-drawer').forEach((/** @type {HTMLElement} */ drawer) => {
                    host.toggleDrawer(drawer, false);
                });
            }
        });

        function hasPendingRangeEdit($input) {
            if ($input.data('isManualInput')) {
                return true;
            }
            const $master = $('#' + $input.data('for'));
            return $master.length > 0 && String($input.val()) !== String($master.val());
        }

        function syncRangeInputToMaster(inputEl) {
            const $input = $(inputEl);
            const masterSelector = '#' + $input.data('for');
            const $master = $(masterSelector);
            const rawVal = $input.val();
            const manualInput = Number(rawVal);
            const minAttr = $input.attr('min');
            const maxAttr = $input.attr('max');
            const minVal = minAttr !== undefined && minAttr !== '' ? Number(minAttr) : -Infinity;
            const maxVal = maxAttr !== undefined && maxAttr !== '' ? Number(maxAttr) : Infinity;

            if (rawVal !== '' && Number.isFinite(manualInput) && manualInput >= minVal && manualInput <= maxVal) {
                $input.data('lastValidValue', rawVal);
                $master.val(rawVal).trigger('input', { forced: true });
                return true;
            }

            globalThis.toastr?.warning?.(`Invalid value. Must be between ${minAttr} and ${maxAttr}`);
            const fallback = $input.data('lastValidValue') ?? $master.val();
            if (fallback !== undefined) {
                $input.val(fallback);
            }
            return false;
        }

        $(document).on('focus', '.range-block-counter input, .neo-range-input', function () {
            const $input = $(this);
            $input.data('lastValidValue', $input.val());
            $input.data('isManualInput', false);
        });

        $(document).on('input keyup', '.range-block-counter input, .neo-range-input', function () {
            const $input = $(this);
            if ($input.data('lastValidValue') === undefined) {
                const $master = $('#' + $input.data('for'));
                $input.data('lastValidValue', $master.val());
            }
            $input.data('isManualInput', true);
        });

        $(document).on('change', '.range-block-counter input, .neo-range-input', function () {
            const $input = $(this);
            if (hasPendingRangeEdit($input)) {
                $input.data('isManualInput', false);
                syncRangeInputToMaster(this);
            }
        });

        $(document).on('keydown', '.range-block-counter input, .neo-range-input', function (e) {
            if (e.key === 'Enter') {
                const $input = $(this);
                if (hasPendingRangeEdit($input)) {
                    syncRangeInputToMaster(this);
                }
            }
        });

        // Trigger slider changes when user clicks away
        $(document).on('blur', '.range-block-counter input, .neo-range-input', function () {
            const $input = $(this);
            if (hasPendingRangeEdit($input)) {
                $input.data('isManualInput', false);
                syncRangeInputToMaster(this);
            }
        });

        $('.user_stats_button').on('click', function () {
            host.userStatsHandler();
        });
    }

    return {
        bindShellDomHandlers,
    };
}
