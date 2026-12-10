// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Compatibility re-export of the Workbench locale tables for audit and test suites.

import { ZH_CN, ZH_TW } from './i18n.js';

export { ZH_CN, ZH_TW };

export function registerWorkbenchLocaleData(registerFn) {
    if (typeof registerFn !== 'function') return;
    registerFn('zh-cn', ZH_CN);
    registerFn('zh-tw', ZH_TW);
}
