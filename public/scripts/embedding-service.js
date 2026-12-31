// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// EmbeddingService — browser entry wiring `script.js` and `extensions.js`
// onto `createEmbeddingService`.

import * as scriptModule from '../script.js';
import { getRequestHeaders } from '../script.js';
import { extension_settings } from './extensions.js';
import {
    buildRequestBodyFromEmbedProfile,
    buildRequestBodyFromRerankProfile,
    createEmbeddingService,
} from './embedding-service-core.js';

export {
    buildRequestBodyFromEmbedProfile,
    buildRequestBodyFromRerankProfile,
    createEmbeddingService,
};

export const EmbeddingService = createEmbeddingService({
    getRequestHeaders: (...args) => getRequestHeaders(...args),
    flushPendingSettingsSave: () => scriptModule.flushPendingSettingsSave?.(),
    getConnectionProfiles: () => extension_settings?.connectionManager?.profiles,
});

export default EmbeddingService;
