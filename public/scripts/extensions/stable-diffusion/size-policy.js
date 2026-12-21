// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Single source of truth for Image Generation backend capabilities, sizing
// modes, pixel budget tiers, resolution tiers, parameter visibility, and
// backwards-compatible legacy inference across all 26 image sources.

import { resolveGeminiCapabilities } from '../../lib/capabilities/gemini.js';
import {
    SUPPORTED_ASPECT_RATIOS,
    fitDimensionsToBounds,
    parseAspectRatio,
    pickClosestAspectRatio,
    resolveAspectRatioDimensions,
} from './aspect-ratio.js';

export const PIXEL_BUDGET_PRESETS = Object.freeze([
    Object.freeze({ id: '0.5mp', area: 500_000, label: '0.5 MP' }),
    Object.freeze({ id: '1mp', area: 1_000_000, label: '1 MP' }),
    Object.freeze({ id: '1.5mp', area: 1_500_000, label: '1.5 MP' }),
    Object.freeze({ id: '2mp', area: 2_000_000, label: '2 MP' }),
]);

export const PIXEL_BUDGET_AREAS = Object.freeze({
    '0.5mp': 500_000,
    '1mp': 1_000_000,
    '1.5mp': 1_500_000,
    '2mp': 2_000_000,
});

export const XAI_LEGACY_2K_PIXEL_THRESHOLD = 1296 * 864;
export const NOVEL_ANLAS_FREE_MAX_PIXELS = 1024 * 1024;
export const ZAI_COGVIEW_MAX_PIXELS = Math.pow(2, 21);

export const ZAI_COGVIDEO_SIZES = Object.freeze([
    '1280x720',
    '720x1280',
    '1024x1024',
    '1080x1920',
    '2048x1080',
    '3840x2160',
]);

const GOOGLE_IMAGEN_RATIOS = Object.freeze(['1:1', '3:4', '4:3', '9:16', '16:9']);
const VIDEO_RATIOS = Object.freeze(['16:9', '9:16']);
const ZAI_VIDU_RATIOS = Object.freeze(['1:1', '16:9', '9:16']);
const OPENAI_GPT_IMAGE_RATIOS = Object.freeze(['1:1', '2:3', '3:2']);
const OPENAI_DALLE3_RATIOS = Object.freeze(['1:1', '9:16', '16:9']);
const GOOGLE_OR_TIERS = Object.freeze(['', '1K', '2K', '4K']);
const XAI_TIERS = Object.freeze(['1K', '2K']);
const DALLE2_SQUARE_SIZES = Object.freeze([512, 1024]);

export const SOURCE_DISPLAY_NAMES = Object.freeze({
    aimlapi: 'AI/ML API',
    auto: 'SD WebUI',
    bfl: 'BFL',
    chat_image: 'Chat Multimodal',
    chutes: 'Chutes',
    comfy: 'ComfyUI',
    custom: 'Custom OpenAI',
    drawthings: 'DrawThings',
    electronhub: 'Electron Hub',
    falai: 'FAL.AI',
    google: 'Google AI',
    horde: 'Stable Horde',
    huggingface: 'HuggingFace',
    minimax: 'MiniMax',
    nanogpt: 'NanoGPT',
    novel: 'NovelAI',
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
    pollinations: 'Pollinations',
    sdcpp: 'sd.cpp',
    stability: 'Stability AI',
    togetherai: 'TogetherAI',
    vlad: 'SD.Next',
    workersai: 'Workers AI',
    xai: 'xAI',
    zai: 'Z.AI',
});

export function isGeminiNativeImageModel(model) {
    const m = String(model || '').trim().toLowerCase();
    return Boolean(m) && !/^imagen|^imagegeneration|^veo/i.test(m);
}

export function isOpenAiGptImageModel(model) {
    const m = String(model || '').trim().toLowerCase();
    return /^(?:gpt-image|chatgpt-image)/i.test(m);
}

export function isAimlapiSdLikeModel(model) {
    const m = String(model || '').trim().toLowerCase();
    return m.startsWith('flux/')
        || m.startsWith('stable')
        || m === 'recraft-v3'
        || m === 'triposr';
}

function makePixelBounds({ minSide = 64, maxSide = 2048, align = 64, maxPixels = null, constraintCode = '' } = {}) {
    return Object.freeze({
        minSide,
        maxSide,
        align,
        maxPixels,
        constraintCode,
    });
}

function makeProfile({
    sizingMode,
    resolutionTiers = [],
    fixedSquareSizes = [],
    supportedAspectRatios = SUPPORTED_ASPECT_RATIOS,
    pixelBounds = null,
    params = {},
}) {
    return Object.freeze({
        sizingMode,
        resolutionTiers: Object.freeze([...resolutionTiers]),
        fixedSquareSizes: Object.freeze([...fixedSquareSizes]),
        supportedAspectRatios: Object.freeze([...supportedAspectRatios]),
        pixelBounds: pixelBounds ? makePixelBounds(pixelBounds) : null,
        params: Object.freeze({
            supportsModelSelect: true,
            supportsSteps: false,
            supportsCfg: false,
            supportsSeed: false,
            supportsNegativePrompt: false,
            supportsDynamicAspectRatio: sizingMode !== 'fixed_square_sizes' && sizingMode !== 'model_controlled',
            supportsGoogleEnhance: false,
            supportsGoogleDuration: false,
            supportsBflUpsampling: false,
            promptStyleKind: 'natural',
            ...params,
        }),
    });
}

/**
 * Resolves the deterministic backend capability and sizing profile for any of
 * the 26 image generation sources and model variants.
 */
export function resolveBackendProfile(sdSettings = {}, runtimeContext = {}) {
    const source = String(sdSettings?.source || '').trim().toLowerCase();
    const model = String(sdSettings?.model || '').trim();
    const lowerModel = model.toLowerCase();
    const effectiveGoogleApi = String(
        runtimeContext?.effectiveGoogleApi
        || sdSettings?.google_api
        || 'makersuite',
    ).trim().toLowerCase();

    switch (source) {
        case 'auto':
        case 'vlad':
        case 'comfy':
        case 'sdcpp':
        case 'drawthings':
        case 'horde':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'chutes':
        case 'nanogpt':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: false,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'workersai':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'togetherai':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: false,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'pollinations':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'natural',
                },
            });

        case 'electronhub':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64, constraintCode: 'electronhub_closest' },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'custom':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'novel': {
            const guarded = Boolean(sdSettings?.novel_anlas_guard);
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: {
                    minSide: 64,
                    maxSide: 2048,
                    align: 64,
                    maxPixels: guarded ? NOVEL_ANLAS_FREE_MAX_PIXELS : null,
                    constraintCode: guarded ? 'novel_anlas_guard' : '',
                },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });
        }

        case 'bfl': {
            if (lowerModel.endsWith('-ultra')) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    params: {
                        supportsSteps: false,
                        supportsCfg: false,
                        supportsSeed: true,
                        supportsNegativePrompt: false,
                        supportsBflUpsampling: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            const isPro11 = lowerModel.endsWith('-pro-1.1');
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 256, maxSide: 1440, align: 32, constraintCode: 'bfl_max_1440' },
                params: {
                    supportsSteps: !isPro11,
                    supportsCfg: !isPro11,
                    supportsSeed: true,
                    supportsNegativePrompt: false,
                    supportsBflUpsampling: true,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'falai':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 256, maxSide: 1440, align: 64, constraintCode: 'falai_max_1440' },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'aimlapi': {
            if (isAimlapiSdLikeModel(lowerModel)) {
                return makeProfile({
                    sizingMode: 'pixel_budget',
                    pixelBounds: { minSide: 256, maxSide: 1440, align: 64, constraintCode: 'aimlapi_max_1440' },
                    params: {
                        supportsSteps: true,
                        supportsCfg: true,
                        supportsSeed: true,
                        supportsNegativePrompt: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'zai': {
            if (/vidu/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: ZAI_VIDU_RATIOS,
                    params: { promptStyleKind: 'natural' },
                });
            }
            if (/cogvideox/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'pixel_budget',
                    supportedAspectRatios: ZAI_VIDU_RATIOS,
                    pixelBounds: { minSide: 512, maxSide: 3840, align: 16, constraintCode: 'zai_cogvideo_sizes' },
                    params: { promptStyleKind: 'natural' },
                });
            }
            const isGlmImage = /glm-image/i.test(lowerModel);
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: {
                    minSide: 512,
                    maxSide: 2048,
                    align: isGlmImage ? 32 : 16,
                    maxPixels: isGlmImage ? null : ZAI_COGVIEW_MAX_PIXELS,
                    constraintCode: isGlmImage ? '' : 'zai_cogview_max_pixels',
                },
                params: { promptStyleKind: 'natural' },
            });
        }

        case 'google': {
            if (/^veo-/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: VIDEO_RATIOS,
                    params: {
                        supportsSeed: true,
                        supportsNegativePrompt: true,
                        supportsGoogleEnhance: effectiveGoogleApi === 'vertexai',
                        supportsGoogleDuration: true,
                        promptStyleKind: 'natural',
                    },
                });
            }
            if (isGeminiNativeImageModel(lowerModel)) {
                const geminiCaps = resolveGeminiCapabilities(model);
                const supportsImageSize = Boolean(geminiCaps?.media?.imageSize);
                return makeProfile({
                    sizingMode: supportsImageSize ? 'resolution_tier' : 'aspect_only',
                    resolutionTiers: supportsImageSize ? GOOGLE_OR_TIERS : [],
                    supportedAspectRatios: SUPPORTED_ASPECT_RATIOS,
                    params: {
                        supportsSeed: true,
                        supportsNegativePrompt: true,
                        supportsGoogleEnhance: false,
                        supportsGoogleDuration: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            const isVertex = effectiveGoogleApi === 'vertexai';
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: GOOGLE_IMAGEN_RATIOS,
                params: {
                    supportsSeed: isVertex,
                    supportsNegativePrompt: isVertex,
                    supportsGoogleEnhance: isVertex,
                    supportsGoogleDuration: false,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'openrouter':
            return makeProfile({
                sizingMode: 'resolution_tier',
                resolutionTiers: GOOGLE_OR_TIERS,
                supportedAspectRatios: SUPPORTED_ASPECT_RATIOS,
                params: {
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'xai': {
            // Default to grok-imagine when model list hasn't loaded yet so UI shows xAI tiers immediately.
            if (!lowerModel || /grok-imagine/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'resolution_tier',
                    resolutionTiers: XAI_TIERS,
                    supportedAspectRatios: SUPPORTED_ASPECT_RATIOS,
                    params: {
                        supportsSeed: false,
                        supportsNegativePrompt: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            return makeProfile({
                sizingMode: 'model_controlled',
                supportedAspectRatios: [],
                params: {
                    supportsDynamicAspectRatio: false,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'openai': {
            if (/dall-e-2/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'fixed_square_sizes',
                    fixedSquareSizes: DALLE2_SQUARE_SIZES,
                    supportedAspectRatios: [],
                    params: {
                        supportsDynamicAspectRatio: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            if (/sora-2/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: VIDEO_RATIOS,
                    params: { promptStyleKind: 'natural' },
                });
            }
            if (/dall-e-3/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: OPENAI_DALLE3_RATIOS,
                    params: { promptStyleKind: 'natural' },
                });
            }
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: OPENAI_GPT_IMAGE_RATIOS,
                params: { promptStyleKind: 'natural' },
            });
        }

        case 'stability':
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: SUPPORTED_ASPECT_RATIOS,
                params: {
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'natural',
                },
            });

        case 'minimax':
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: SUPPORTED_ASPECT_RATIOS,
                params: {
                    supportsSeed: true,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'chat_image':
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: SUPPORTED_ASPECT_RATIOS,
                params: {
                    supportsSeed: false,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'natural',
                },
            });

        case 'huggingface':
            return makeProfile({
                sizingMode: 'model_controlled',
                supportedAspectRatios: [],
                params: {
                    supportsModelSelect: false,
                    supportsDynamicAspectRatio: false,
                    promptStyleKind: 'natural',
                },
            });

        default:
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });
    }
}

function normalizePositiveNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Resolves the effective resolution tier (`'' | '1K' | '2K' | '4K'`) for a
 * `resolution_tier` source, preserving legacy xAI threshold behavior when
 * `resolution_tier` is unset and clamping unsupported tiers safely.
 */
export function resolveEffectiveResolutionTier(sdSettings = {}, profile = null) {
    const activeProfile = profile || resolveBackendProfile(sdSettings);
    if (activeProfile.sizingMode !== 'resolution_tier' || activeProfile.resolutionTiers.length === 0) {
        return '';
    }

    const tiers = activeProfile.resolutionTiers;
    const raw = String(sdSettings?.resolution_tier ?? '').trim().toUpperCase();

    if (raw) {
        if (tiers.includes(raw)) {
            return raw;
        }
        // Gracefully clamp to the highest supported discrete tier (e.g. '4K' -> '2K' on xAI).
        const nonEmpty = tiers.filter(Boolean);
        return nonEmpty.length > 0 ? nonEmpty[nonEmpty.length - 1] : '';
    }

    if (tiers.includes('')) {
        return '';
    }

    // Legacy xAI behavior when `resolution_tier` has never been explicitly saved.
    const width = normalizePositiveNumber(sdSettings?.width, 512);
    const height = normalizePositiveNumber(sdSettings?.height, 512);
    const legacyTier = (width * height) > XAI_LEGACY_2K_PIXEL_THRESHOLD ? '2K' : '1K';
    return tiers.includes(legacyTier) ? legacyTier : tiers[0];
}

/**
 * Resolves the effective default aspect ratio within `profile.supportedAspectRatios`.
 */
export function resolveDefaultAspectRatio(sdSettings = {}, profile = null) {
    const activeProfile = profile || resolveBackendProfile(sdSettings);
    const supported = activeProfile.supportedAspectRatios;
    if (!supported || supported.length === 0) {
        return '';
    }
    const saved = String(sdSettings?.default_aspect_ratio ?? '').trim();
    if (saved) {
        try {
            return pickClosestAspectRatio(saved, supported);
        } catch {
            // Fall through to legacy width/height ratio inference.
        }
    }
    const width = normalizePositiveNumber(sdSettings?.width, 512);
    const height = normalizePositiveNumber(sdSettings?.height, 512);
    return pickClosestAspectRatio(width / height, supported);
}

/**
 * Infers UI sizing state from legacy `(width, height)` when new fields are absent,
 * guaranteeing zero silent pixel drift for existing users.
 */
export function inferLegacySizingState(sdSettings = {}, profile = null) {
    const activeProfile = profile || resolveBackendProfile(sdSettings);
    const width = Math.round(normalizePositiveNumber(sdSettings?.width, 512));
    const height = Math.round(normalizePositiveNumber(sdSettings?.height, 512));
    const defaultAspectRatio = resolveDefaultAspectRatio(sdSettings, activeProfile);
    const resolutionTier = resolveEffectiveResolutionTier(sdSettings, activeProfile);
    const fixedSquareSize = activeProfile.fixedSquareSizes.length > 0
        ? (width <= 512 && height <= 512 ? 512 : 1024)
        : 0;

    const explicitPreset = String(sdSettings?.size_preset ?? '').trim().toLowerCase();
    if (explicitPreset === 'custom' || Object.hasOwn(PIXEL_BUDGET_AREAS, explicitPreset)) {
        return {
            sizePreset: explicitPreset,
            defaultAspectRatio,
            resolutionTier,
            fixedSquareSize,
        };
    }

    // Check for an exact match against a standard decimal MP preset + standard aspect ratio.
    const bounds = activeProfile.pixelBounds;
    const align = bounds?.align ?? 64;
    for (const preset of PIXEL_BUDGET_PRESETS) {
        for (const ratio of SUPPORTED_ASPECT_RATIOS) {
            const candidate = resolveAspectRatioDimensions({
                aspectRatio: ratio,
                targetArea: preset.area,
                align,
            });
            if (candidate.width === width && candidate.height === height) {
                return {
                    sizePreset: preset.id,
                    defaultAspectRatio: activeProfile.supportedAspectRatios.length > 0
                        ? pickClosestAspectRatio(ratio, activeProfile.supportedAspectRatios)
                        : ratio,
                    resolutionTier,
                    fixedSquareSize,
                };
            }
        }
    }

    return {
        sizePreset: 'custom',
        defaultAspectRatio,
        resolutionTier,
        fixedSquareSize,
    };
}

/**
 * Computes canonical `(width, height)` synced back to `extension_settings.sd`
 * whenever the user edits the new orthogonal sizing controls.
 */
export function computeSyncedDimensionsForControls({
    sizePreset = '',
    defaultAspectRatio = '1:1',
    resolutionTier = '',
    fixedSquareSize = 1024,
    currentWidth = 1024,
    currentHeight = 1024,
    profile = null,
}) {
    const activeProfile = profile || resolveBackendProfile({});
    const wFallback = Math.round(normalizePositiveNumber(currentWidth, 1024));
    const hFallback = Math.round(normalizePositiveNumber(currentHeight, 1024));

    if (activeProfile.sizingMode === 'fixed_square_sizes') {
        const size = Number(fixedSquareSize) <= 512 ? 512 : 1024;
        return { width: size, height: size };
    }

    if (activeProfile.sizingMode === 'model_controlled') {
        return { width: wFallback, height: hFallback };
    }

    const ratio = defaultAspectRatio || '1:1';

    if (activeProfile.sizingMode === 'pixel_budget') {
        if (!Object.hasOwn(PIXEL_BUDGET_AREAS, sizePreset)) {
            return { width: wFallback, height: hFallback };
        }
        const dims = resolveAspectRatioDimensions({
            aspectRatio: ratio,
            targetArea: PIXEL_BUDGET_AREAS[sizePreset],
            bounds: activeProfile.pixelBounds,
            supportedAspectRatios: activeProfile.supportedAspectRatios,
        });
        return { width: dims.width, height: dims.height };
    }

    // For `resolution_tier` and `aspect_only`, keep `sd.width`/`sd.height` aligned with the chosen
    // aspect ratio (at ~2MP when xAI 2K is active, otherwise ~1MP) so legacy consumers see matching proportions.
    const canonicalArea = (resolutionTier === '2K' || resolutionTier === '4K')
        ? PIXEL_BUDGET_AREAS['2mp']
        : PIXEL_BUDGET_AREAS['1mp'];
    const dims = resolveAspectRatioDimensions({
        aspectRatio: ratio,
        targetArea: canonicalArea,
        align: 64,
        supportedAspectRatios: activeProfile.supportedAspectRatios,
    });
    return { width: dims.width, height: dims.height };
}

/**
 * Resolves exact outgoing `(width, height, aspectRatio, resolutionTier, constrained)`
 * for a generation call across all 26 sources.
 */
export function resolveDimensionsForSizing(sdSettings = {}, {
    aspectRatio = '',
    width = undefined,
    height = undefined,
    profile = null,
    runtimeContext = {},
    novelUnlimited = false,
} = {}) {
    const activeProfile = profile || resolveBackendProfile(sdSettings, runtimeContext);
    const inferred = inferLegacySizingState(sdSettings, activeProfile);
    const resolutionTier = inferred.resolutionTier;

    const baseWidth = Math.round(normalizePositiveNumber(width ?? sdSettings?.width, 512));
    const baseHeight = Math.round(normalizePositiveNumber(height ?? sdSettings?.height, 512));
    const requestedRatio = String(aspectRatio ?? '').trim();

    if (activeProfile.sizingMode === 'model_controlled') {
        return {
            width: baseWidth,
            height: baseHeight,
            aspectRatio: '',
            resolutionTier: '',
            constrained: false,
        };
    }

    if (activeProfile.sizingMode === 'fixed_square_sizes') {
        const size = inferred.fixedSquareSize || 1024;
        return {
            width: size,
            height: size,
            aspectRatio: '1:1',
            resolutionTier: '',
            constrained: false,
        };
    }

    const effectiveRatio = requestedRatio
        ? (activeProfile.supportedAspectRatios.length > 0
            ? pickClosestAspectRatio(requestedRatio, activeProfile.supportedAspectRatios)
            : parseAspectRatio(requestedRatio).normalized)
        : inferred.defaultAspectRatio;

    if (activeProfile.sizingMode === 'resolution_tier' || activeProfile.sizingMode === 'aspect_only') {
        const dims = resolveAspectRatioDimensions({
            aspectRatio: effectiveRatio || '1:1',
            width: baseWidth,
            height: baseHeight,
            align: 64,
            supportedAspectRatios: activeProfile.supportedAspectRatios,
        });
        return {
            width: dims.width,
            height: dims.height,
            aspectRatio: dims.aspectRatio,
            resolutionTier,
            constrained: false,
        };
    }

    // `pixel_budget`
    const isStandardPreset = Object.hasOwn(PIXEL_BUDGET_AREAS, inferred.sizePreset);
    const novelOpusFree = String(sdSettings?.source || '').trim().toLowerCase() === 'novel'
        && Boolean(sdSettings?.novel_anlas_guard)
        && Boolean(novelUnlimited);

    // Explicit width/height override (e.g. caller passed exact dimensions)
    if (width !== undefined && height !== undefined) {
        const fitted = activeProfile.pixelBounds
            ? fitDimensionsToBounds(baseWidth, baseHeight, activeProfile.pixelBounds)
            : { width: baseWidth, height: baseHeight, constrained: false };
        return {
            width: fitted.width,
            height: fitted.height,
            aspectRatio: requestedRatio ? effectiveRatio : pickClosestAspectRatio(fitted.width / fitted.height, activeProfile.supportedAspectRatios),
            resolutionTier: '',
            constrained: fitted.constrained,
        };
    }

    // Non-dynamic call under `custom` keeps exact user-configured W×H (fitted into backend bounds).
    if (!requestedRatio && !isStandardPreset) {
        if (novelOpusFree) {
            const dims = resolveAspectRatioDimensions({
                aspectRatio: inferred.defaultAspectRatio || '1:1',
                width: baseWidth,
                height: baseHeight,
                novelOpusFree: true,
            });
            return {
                width: dims.width,
                height: dims.height,
                aspectRatio: dims.aspectRatio,
                resolutionTier: '',
                constrained: dims.width !== baseWidth || dims.height !== baseHeight,
            };
        }
        const fitted = activeProfile.pixelBounds
            ? fitDimensionsToBounds(baseWidth, baseHeight, activeProfile.pixelBounds)
            : { width: baseWidth, height: baseHeight, constrained: false };
        return {
            width: fitted.width,
            height: fitted.height,
            aspectRatio: inferred.defaultAspectRatio,
            resolutionTier: '',
            constrained: fitted.constrained,
        };
    }

    const targetArea = isStandardPreset ? PIXEL_BUDGET_AREAS[inferred.sizePreset] : (baseWidth * baseHeight);
    const dims = resolveAspectRatioDimensions({
        aspectRatio: effectiveRatio || '1:1',
        width: baseWidth,
        height: baseHeight,
        targetArea,
        bounds: activeProfile.pixelBounds,
        supportedAspectRatios: activeProfile.supportedAspectRatios,
        novelOpusFree,
    });
    return {
        width: dims.width,
        height: dims.height,
        aspectRatio: dims.aspectRatio,
        resolutionTier: '',
        constrained: Boolean(dims.constrained),
    };
}

/**
 * Formats concrete sample dimensions for representative ratios under the current policy.
 */
export function buildRepresentativeRatioPreview(sdSettings = {}, { profile = null, runtimeContext = {}, novelUnlimited = false } = {}) {
    const activeProfile = profile || resolveBackendProfile(sdSettings, runtimeContext);
    if (activeProfile.sizingMode !== 'pixel_budget') {
        return [];
    }
    const candidates = ['1:1', '2:3', '16:9'].filter(r => activeProfile.supportedAspectRatios.includes(r));
    const list = candidates.length > 0 ? candidates : activeProfile.supportedAspectRatios.slice(0, 3);
    return list.map(ratio => {
        const dims = resolveDimensionsForSizing(sdSettings, {
            aspectRatio: ratio,
            profile: activeProfile,
            runtimeContext,
            novelUnlimited,
        });
        return { ratio, width: dims.width, height: dims.height, constrained: dims.constrained };
    });
}

/**
 * Formats a concise status badge for Workbench Image Studio's top bar and overview.
 */
export function formatCompactSizingBadge(sdSettings = {}, runtimeContext = {}) {
    const translate = typeof runtimeContext?.translate === 'function'
        ? runtimeContext.translate
        : (text => String(text ?? ''));
    const source = String(sdSettings?.source || '').trim().toLowerCase();
    const sourceLabel = SOURCE_DISPLAY_NAMES[source] || source || translate('Unconfigured');

    const bucket = sdSettings?.generationPresets;
    const activePreset = Array.isArray(bucket?.presets)
        ? bucket.presets.find(p => p?.id === bucket.currentId)
        : null;
    const presetName = String(activePreset?.name || '').trim();

    const profile = resolveBackendProfile(sdSettings, runtimeContext);
    const state = inferLegacySizingState(sdSettings, profile);

    let sizingLabel = '';
    if (profile.sizingMode === 'pixel_budget') {
        const presetMeta = PIXEL_BUDGET_PRESETS.find(p => p.id === state.sizePreset);
        if (presetMeta) {
            sizingLabel = presetMeta.label;
        } else {
            const w = Math.round(normalizePositiveNumber(sdSettings?.width, 512));
            const h = Math.round(normalizePositiveNumber(sdSettings?.height, 512));
            const mp = ((w * h) / 1_000_000).toFixed(2);
            sizingLabel = `${w}×${h} (${mp} MP)`;
        }
        if (profile.pixelBounds?.constraintCode === 'novel_anlas_guard') {
            const w = Math.round(normalizePositiveNumber(sdSettings?.width, 512));
            const h = Math.round(normalizePositiveNumber(sdSettings?.height, 512));
            const targetArea = Object.hasOwn(PIXEL_BUDGET_AREAS, state.sizePreset)
                ? PIXEL_BUDGET_AREAS[state.sizePreset]
                : (w * h);
            if (targetArea > NOVEL_ANLAS_FREE_MAX_PIXELS) {
                sizingLabel = `${translate('≤1 MP')} (${translate('Anlas Guard')})`;
            }
        }
    } else if (profile.sizingMode === 'resolution_tier') {
        sizingLabel = state.resolutionTier || translate('Auto');
    } else if (profile.sizingMode === 'fixed_square_sizes') {
        const s = state.fixedSquareSize || 1024;
        sizingLabel = `${s}×${s}`;
    } else if (profile.sizingMode === 'aspect_only') {
        sizingLabel = state.defaultAspectRatio || translate('Auto');
    } else {
        sizingLabel = translate('Model default');
    }

    const parts = [presetName, sourceLabel, sizingLabel].filter(Boolean);
    return {
        presetName,
        sourceLabel,
        sizingLabel,
        text: parts.join(' · '),
    };
}
