// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Public entry point for Luker's unified declarative provider/model capability
// tables, request normalization pipeline, and conflict validators.
// Implementation lives under `./capabilities/`.

export {
    CANONICAL_REASONING_TOKENS,
    DEFAULT_CAPABILITIES,
    DIRECT_SOURCES,
    PROXY_SOURCES,
    createCapabilityConflictError,
    inferModelVendor,
    isClaudeForcedToolChoice,
    isParamAllowed,
    normalizeCanonicalReasoningToken,
    normalizeModelBaseId,
    normalizeChatRequest,
    resolveModelCapabilities,
    resolveModelContextWindow,
    resolveReasoningEffort,
    validateChatRequest,
} from './capabilities/index.js';
