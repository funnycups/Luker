// SPDX-License-Identifier: AGPL-3.0-or-later

import { event_types, eventSource } from '../events.js';

/**
 * Creates the shared UI/shell DOM event bindings controller.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createShellDomBindings(host) {
    const getJQuery = () => host.$ ?? globalThis.$;
    const getDocument = () => host.document ?? globalThis.document;
    const getCSS = () => host.CSS ?? globalThis.CSS;
    const getHTMLElement = () => host.HTMLElement ?? globalThis.HTMLElement;
    const getKeyboardEvent = () => host.KeyboardEvent ?? globalThis.KeyboardEvent;
    const getToastr = () => host.toastr ?? globalThis.toastr;
    const scheduleTimeout = (fn, ms) => (host.setTimeout ? host.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms));
    const clearScheduledTimeout = (id) => (host.clearTimeout ? host.clearTimeout(id) : globalThis.clearTimeout(id));

    /**
     * Binds all shared shell, dialogue popup, slider, drawer, and world-info
     * toggle DOM listeners.
     */
    function bindShellDomHandlers() {
        const $ = getJQuery();
        const doc = getDocument();

        $('#dialogue_popup_ok').on('click', async function (_e) {
            host.setDialogueCloseStop(false);
            const animationDuration = host.getAnimationDuration();
            $('#shadow_popup').transition({
                opacity: 0,
                duration: animationDuration,
                easing: host.getAnimationEasing(),
            });
            scheduleTimeout(function () {
                if (host.getDialogueCloseStop()) return;
                $('#shadow_popup').css('display', 'none');
                $('#dialogue_popup').removeClass('large_dialogue_popup');
                $('#dialogue_popup').removeClass('wide_dialogue_popup');
            }, animationDuration);

            const dialogueResolve = host.getDialogueResolve();
            if (dialogueResolve) {
                if (host.getPopupType() == 'input') {
                    dialogueResolve($('#dialogue_popup_input').val());
                    $('#dialogue_popup_input').val('');
                } else {
                    dialogueResolve(true);
                }

                host.setDialogueResolve(null);
            }
        });

        $('#dialogue_popup_cancel').on('click', function (_e) {
            host.setDialogueCloseStop(false);
            const animationDuration = host.getAnimationDuration();
            $('#shadow_popup').transition({
                opacity: 0,
                duration: animationDuration,
                easing: host.getAnimationEasing(),
            });
            scheduleTimeout(function () {
                if (host.getDialogueCloseStop()) return;
                $('#shadow_popup').css('display', 'none');
                $('#dialogue_popup').removeClass('large_dialogue_popup');
            }, animationDuration);

            host.setPopupType('');

            const dialogueResolve = host.getDialogueResolve();
            if (dialogueResolve) {
                dialogueResolve(false);
                host.setDialogueResolve(null);
            }
        });

        $('#main_api').on('change', async function () {
            host.cancelStatusCheck('Canceled because main api changed');
            host.changeMainAPI();
            host.saveSettingsDebounced();
            await eventSource.emit(event_types.MAIN_API_CHANGED, { apiId: host.getMainApi() });
        });

        ////////////////// OPTIMIZED RANGE SLIDER LISTENERS////////////////

        let sliderLocked = true;
        let sliderTimer;

        $('input[type=\'range\']').on('touchstart', function () {
            // Unlock the slider after 300ms
            scheduleTimeout(function () {
                sliderLocked = false;
                $(this).css('background-color', 'var(--SmartThemeQuoteColor)');
            }.bind(this), 300);
        });

        $('input[type=\'range\']').on('touchend', function () {
            clearScheduledTimeout(sliderTimer);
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
                setValue: (val) => { host.setAmountGen(Number(val)); },
            },
            {
                sliderId: '#max_context',
                counterId: '#max_context_counter',
                format: (val) => `${val}`,
                setValue: (val) => { host.setMaxContext(Number(val)); },
            },
        ];

        sliders.forEach(slider => {
            $(doc).on('input', slider.sliderId, function () {
                const value = $(this).val();
                const formattedValue = slider.format(value);
                slider.setValue(value);
                $(slider.counterId).val(formattedValue);
                host.saveSettingsDebounced();
            });
        });

        //////////////////////////////////////////////////////////////

        $(doc).on('click', '.drawer-opener', function (...args) {
            return host.doDrawerOpenClick.apply(this, args);
        });

        $('.drawer-toggle').on('click', function (...args) {
            return host.doNavbarIconClick.apply(this, args);
        });

        $('html').on('touchstart mousedown', async function (e) {
            const clickTarget = $(e.target);

            if (clickTarget.closest('#export_button').length == 0
                && clickTarget.closest('#export_format_popup').length == 0) {
                host.closeExportPopupIfOpen();
            }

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
                '.luker-tag-suggestions',
            ];

            for (const id of forbiddenTargets) {
                if (clickTarget.closest(id).length > 0) {
                    return;
                }
            }

            // This autocloses open drawers that are not pinned if a click happens inside the app which does not target them.
            const targetParentHasOpenDrawer = clickTarget.parents('.openDrawer').length;
            if (!clickTarget.hasClass('drawer-icon') && !clickTarget.hasClass('openDrawer')) {
                const $openDrawers = $('.openDrawer').not('.pinnedOpen');
                if ($openDrawers.length && targetParentHasOpenDrawer === 0) {
                    // Toggle icon and drawer classes
                    $('.openIcon').not('.drawerPinnedOpen').toggleClass('closedIcon openIcon');
                    $openDrawers.toggleClass('closedDrawer openDrawer');
                }
            }
        });

        $(doc).on('click', '.inline-drawer-toggle', async function (e) {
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
            if (!getCSS().supports('field-sizing', 'content')) {
                const textareas = drawerContent.find('textarea.autoSetHeight');
                host.resetScrollHeights(textareas);
            }
        });

        $(doc).on('click', '.inline-drawer-maximize', function () {
            const icon = $(this).find('.inline-drawer-icon, .floating_panel_maximize');
            icon.toggleClass('fa-window-maximize fa-window-restore');
            const drawerContent = $(this).closest('.drawer-content');
            drawerContent.toggleClass('maximized');
            const drawerId = drawerContent.attr('id');
            host.resetMovableStyles(drawerId);
        });

        doc.addEventListener('click', function (e) {
            if (!(e.target instanceof getHTMLElement())) return;
            if (e.target.matches('#OpenAllWIEntries')) {
                host.flushPendingWorldEntries();
                doc.querySelectorAll('#world_popup_entries_list .inline-drawer').forEach((/** @type {HTMLElement} */ drawer) => {
                    host.delay(0).then(() => host.toggleDrawer(drawer, true));
                });
            } else if (e.target.matches('#CloseAllWIEntries')) {
                doc.querySelectorAll('#world_popup_entries_list .inline-drawer').forEach((/** @type {HTMLElement} */ drawer) => {
                    host.toggleDrawer(drawer, false);
                });
            }
        });

        let isManualInput = false;
        let valueBeforeManualInput;

        $(doc).on('input', '.range-block-counter input, .neo-range-input', function () {
            valueBeforeManualInput = $(this).val();
            console.log(valueBeforeManualInput);
        });

        $(doc).on('change', '.range-block-counter input, .neo-range-input', function (e) {
            if (!(e.target instanceof getHTMLElement())) {
                return;
            }
            e.target.dispatchEvent(new (getKeyboardEvent())('keyup', { bubbles: true }));
        });

        $(doc).on('keydown', '.range-block-counter input, .neo-range-input', function (e) {
            const masterSelector = '#' + $(this).data('for');
            const masterElement = $(masterSelector);
            if (e.key === 'Enter') {
                const manualInput = Number($(this).val());
                if (isManualInput) {
                    //disallow manual inputs outside acceptable range
                    if (manualInput >= Number($(this).attr('min')) && manualInput <= Number($(this).attr('max'))) {
                        valueBeforeManualInput = manualInput;
                        $(masterElement).val($(this).val()).trigger('input', { forced: true });
                    } else {
                        //if value not ok, warn and reset to last known valid value
                        getToastr().warning(`Invalid value. Must be between ${$(this).attr('min')} and ${$(this).attr('max')}`);
                        $(this).val(valueBeforeManualInput);
                    }
                }
            }
        });

        $(doc).on('keyup', '.range-block-counter input, .neo-range-input', function () {
            valueBeforeManualInput = $(this).val();
            isManualInput = true;
        });

        //trigger slider changes when user clicks away
        $(doc).on('mouseup blur', '.range-block-counter input, .neo-range-input', function () {
            const masterSelector = '#' + $(this).data('for');
            const masterElement = $(masterSelector);
            const manualInput = Number($(this).val());
            if (isManualInput) {
                //if value is between correct range for the slider
                if (manualInput >= Number($(this).attr('min')) && manualInput <= Number($(this).attr('max'))) {
                    valueBeforeManualInput = manualInput;
                    //set the slider value to input value
                    $(masterElement).val($(this).val()).trigger('input', { forced: true });
                } else {
                    //if value not ok, warn and reset to last known valid value
                    getToastr().warning(`Invalid value. Must be between ${$(this).attr('min')} and ${$(this).attr('max')}`);
                    $(this).val(valueBeforeManualInput);
                }
            }
            isManualInput = false;
        });

        $('.user_stats_button').on('click', function () {
            host.userStatsHandler();
        });
    }

    return {
        bindShellDomHandlers,
    };
}
