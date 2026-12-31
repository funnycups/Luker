// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AI illustration settings UI wrapper: binds native popup helpers onto
// `createIllustrationSettingsController` and mounts the declaration with
// Workbench or native drawer fallback.

import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '../../../popup.js';
import { mountExtensionSettings } from '../../../lens-shared/settings-schema/index.js';
import { setSdSettingsStore } from '../settings-store.js';
import {
    createIllustrationSettingsController,
    createIllustrationSettingsDef,
} from './settings-def.js';

export { createIllustrationSettingsController, createIllustrationSettingsDef };

const CONTAINER_ID = 'sd_illustration_container';

/**
 * Mounts the AI illustration settings (Workbench registration or native UI).
 * @param {{
 *   settings: object,
 *   saveSettings: () => void,
 *   context: object,
 *   onEnabledChange?: (enabled: boolean) => void,
 *   onFunctionToolChanged?: ((enabled: boolean) => void) | null,
 *   getCapabilitiesSnapshot?: (() => object) | null,
 * }} options
 */
export async function initSettingsUi(options) {
    const controller = createIllustrationSettingsController({
        ...options,
        popup: { callGenericPopup, POPUP_RESULT, POPUP_TYPE },
    });
    setSdSettingsStore(controller.store);

    const mounted = mountExtensionSettings(controller.def, {
        host: '#sd_container',
        id: CONTAINER_ID,
    });
    const refresh = () => {
        controller.emitter.emit();
        mounted.refresh();
    };

    return {
        mode: mounted.mode,
        refreshPresetOptions: refresh,
        refreshConnectionOptions: refresh,
        refreshLlmPresetOptions: refresh,
        refreshFields: refresh,
        refreshSummaries: refresh,
        destroy() {
            controller.clearExternalFocus();
            mounted.destroy();
            setSdSettingsStore(null);
        },
    };
}
