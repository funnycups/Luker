// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    SUPPORTED_ASPECT_RATIOS,
    fitDimensionsToBounds,
    pickClosestAspectRatio,
    resolveAspectRatioDimensions,
} from '../public/scripts/extensions/stable-diffusion/aspect-ratio.js';
import {
    computeImageCapabilities,
    prepareGenerationExtraOptions,
} from '../public/scripts/extensions/stable-diffusion/capabilities.js';
import {
    PIXEL_BUDGET_AREAS,
    PIXEL_BUDGET_PRESETS,
    formatCompactSizingBadge,
    inferLegacySizingState,
    isGeminiNativeImageModel,
    isOpenAiGptImageModel,
    resolveBackendProfile,
    resolveDefaultAspectRatio,
    resolveDimensionsForSizing,
    resolveEffectiveResolutionTier,
} from '../public/scripts/extensions/stable-diffusion/size-policy.js';

const WORKTREE_ALL_26_SOURCES = [
    'aimlapi',
    'auto',
    'bfl',
    'chat_image',
    'chutes',
    'comfy',
    'custom',
    'drawthings',
    'electronhub',
    'falai',
    'google',
    'horde',
    'huggingface',
    'minimax',
    'nanogpt',
    'novel',
    'openai',
    'openrouter',
    'pollinations',
    'sdcpp',
    'stability',
    'togetherai',
    'vlad',
    'workersai',
    'xai',
    'zai',
];

describe('aspect-ratio bounds fitting and closest ratio picking', () => {
    test('fitDimensionsToBounds scales 2:3 at 2MP proportionally into 1440px maxSide without warping', () => {
        const fitted = fitDimensionsToBounds(1152, 1728, { minSide: 256, maxSide: 1440, align: 64 });
        expect(fitted.width).toBeLessThanOrEqual(1440);
        expect(fitted.height).toBeLessThanOrEqual(1440);
        expect(fitted.width % 64).toBe(0);
        expect(fitted.height % 64).toBe(0);
        expect(fitted.constrained).toBe(true);
        // Must preserve ~2:3 ratio (0.667), NOT warp to 1152/1440 = 0.8
        const ratio = fitted.width / fitted.height;
        expect(Math.abs(ratio - (2 / 3))).toBeLessThan(0.03);
        expect(fitted.width).toBe(960);
        expect(fitted.height).toBe(1408);
    });

    test('fitDimensionsToBounds scales 16:9 at 2MP proportionally into BFL 1440 align-32 bounds', () => {
        const fitted = fitDimensionsToBounds(1856, 1088, { minSide: 256, maxSide: 1440, align: 32 });
        expect(fitted.width).toBeLessThanOrEqual(1440);
        expect(fitted.height).toBeLessThanOrEqual(1440);
        expect(fitted.width % 32).toBe(0);
        expect(fitted.height % 32).toBe(0);
        expect(fitted.constrained).toBe(true);
        expect(Math.abs((fitted.width / fitted.height) - (16 / 9))).toBeLessThan(0.08);
    });

    test('fitDimensionsToBounds enforces maxPixels cap proportionally (CogView 2^21 and NovelAI 1MP)', () => {
        const cog = fitDimensionsToBounds(2048, 2048, { minSide: 512, maxSide: 2048, align: 16, maxPixels: Math.pow(2, 21) });
        expect(cog.width * cog.height).toBeLessThanOrEqual(Math.pow(2, 21));
        expect(cog.width).toBe(cog.height);
        expect(cog.width % 16).toBe(0);
        expect(cog.constrained).toBe(true);

        const nai = fitDimensionsToBounds(1152, 1792, { minSide: 64, maxSide: 2048, align: 64, maxPixels: 1024 * 1024 });
        expect(nai.width * nai.height).toBeLessThanOrEqual(1024 * 1024);
        expect(nai.width % 64).toBe(0);
        expect(nai.height % 64).toBe(0);
        expect(nai.constrained).toBe(true);
    });

    test('pickClosestAspectRatio snaps arbitrary ratios to backend subset via log-ratio distance', () => {
        expect(pickClosestAspectRatio('9:16', ['1:1', '2:3', '3:2'])).toBe('2:3');
        expect(pickClosestAspectRatio('16:9', ['1:1', '2:3', '3:2'])).toBe('3:2');
        expect(pickClosestAspectRatio('2:3', ['1:1', '3:4', '4:3', '9:16', '16:9'])).toBe('3:4');
        expect(pickClosestAspectRatio('3:4', ['16:9', '9:16'])).toBe('9:16');
    });

    test('decimal MP presets produce exact SDXL buckets at 1MP (all <= 1048576) and <= 2^21 at 2MP', () => {
        expect(PIXEL_BUDGET_PRESETS.map(p => p.id)).toEqual(['0.5mp', '1mp', '1.5mp', '2mp']);
        const expected1Mp = {
            '1:1': [1024, 1024],
            '2:3': [832, 1216],
            '3:2': [1216, 832],
            '3:4': [896, 1152],
            '4:3': [1152, 896],
            '9:16': [768, 1344],
            '16:9': [1344, 768],
        };
        for (const ratio of SUPPORTED_ASPECT_RATIOS) {
            const dims1 = resolveAspectRatioDimensions({
                aspectRatio: ratio,
                targetArea: PIXEL_BUDGET_AREAS['1mp'],
                align: 64,
            });
            expect([dims1.width, dims1.height]).toEqual(expected1Mp[ratio]);
            expect(dims1.width * dims1.height).toBeLessThanOrEqual(1024 * 1024);

            const dims2 = resolveAspectRatioDimensions({
                aspectRatio: ratio,
                targetArea: PIXEL_BUDGET_AREAS['2mp'],
                align: 64,
            });
            expect(dims2.width * dims2.height).toBeLessThanOrEqual(Math.pow(2, 21));
        }
    });
});

describe('size-policy 26-source capability matrix', () => {
    test('every one of the 26 sources resolves to a valid frozen backend profile', () => {
        const validModes = new Set(['pixel_budget', 'resolution_tier', 'aspect_only', 'fixed_square_sizes', 'model_controlled']);
        for (const source of WORKTREE_ALL_26_SOURCES) {
            const profile = resolveBackendProfile({ source, model: '' });
            expect(validModes.has(profile.sizingMode)).toBe(true);
            expect(Array.isArray(profile.supportedAspectRatios)).toBe(true);
            expect(typeof profile.params.supportsSteps).toBe('boolean');
            expect(typeof profile.params.supportsCfg).toBe('boolean');
            expect(typeof profile.params.supportsSeed).toBe('boolean');
            expect(typeof profile.params.supportsNegativePrompt).toBe('boolean');
            expect(typeof profile.params.supportsDynamicAspectRatio).toBe('boolean');
        }
    });

    test('classifies Google AI model families accurately using Gemini capability table', () => {
        expect(isGeminiNativeImageModel('gemini-3-pro-image')).toBe(true);
        expect(isGeminiNativeImageModel('imagen-4.0-generate-001')).toBe(false);
        expect(isGeminiNativeImageModel('veo-3.0-generate-001')).toBe(false);

        const g3 = resolveBackendProfile({ source: 'google', model: 'gemini-3-pro-image', google_api: 'makersuite' });
        expect(g3.sizingMode).toBe('resolution_tier');
        expect(g3.resolutionTiers).toEqual(['', '1K', '2K', '4K']);
        expect(g3.supportedAspectRatios).toEqual(SUPPORTED_ASPECT_RATIOS);
        expect(g3.params.supportsSteps).toBe(false);
        expect(g3.params.supportsCfg).toBe(false);
        expect(g3.params.supportsSeed).toBe(true);
        expect(g3.params.supportsNegativePrompt).toBe(true);
        expect(g3.params.supportsGoogleEnhance).toBe(false);
        expect(g3.params.supportsGoogleDuration).toBe(false);

        const g25 = resolveBackendProfile({ source: 'google', model: 'gemini-2.5-flash-image', google_api: 'makersuite' });
        expect(g25.sizingMode).toBe('aspect_only');
        expect(g25.resolutionTiers).toEqual([]);
        expect(g25.supportedAspectRatios).toEqual(SUPPORTED_ASPECT_RATIOS);

        const imagenVertex = resolveBackendProfile({ source: 'google', model: 'imagen-4.0-generate-001', google_api: 'vertexai' });
        expect(imagenVertex.sizingMode).toBe('aspect_only');
        expect(imagenVertex.supportedAspectRatios).toEqual(['1:1', '3:4', '4:3', '9:16', '16:9']);
        expect(imagenVertex.params.supportsGoogleEnhance).toBe(true);
        expect(imagenVertex.params.supportsGoogleDuration).toBe(false);
        expect(imagenVertex.params.supportsSeed).toBe(true);
        expect(imagenVertex.params.supportsNegativePrompt).toBe(true);

        const imagenStudio = resolveBackendProfile({ source: 'google', model: 'imagen-4.0-generate-001', google_api: 'makersuite' });
        expect(imagenStudio.params.supportsGoogleEnhance).toBe(false);
        expect(imagenStudio.params.supportsSeed).toBe(false);
        expect(imagenStudio.params.supportsNegativePrompt).toBe(false);

        const veo = resolveBackendProfile({ source: 'google', model: 'veo-3.0-generate-001', google_api: 'makersuite' });
        expect(veo.sizingMode).toBe('aspect_only');
        expect(veo.supportedAspectRatios).toEqual(['16:9', '9:16']);
        expect(veo.params.supportsGoogleDuration).toBe(true);
    });

    test('classifies OpenRouter, xAI, OpenAI, BFL, FAL, AIMLAPI, Z.AI, MiniMax, Custom, and HuggingFace', () => {
        const or = resolveBackendProfile({ source: 'openrouter', model: 'google/gemini-3-pro-image' });
        expect(or.sizingMode).toBe('resolution_tier');
        expect(or.resolutionTiers).toEqual(['', '1K', '2K', '4K']);
        expect(or.params.supportsNegativePrompt).toBe(false);

        const xaiImagine = resolveBackendProfile({ source: 'xai', model: 'grok-imagine-image' });
        expect(xaiImagine.sizingMode).toBe('resolution_tier');
        expect(xaiImagine.resolutionTiers).toEqual(['1K', '2K']);
        expect(xaiImagine.params.supportsSteps).toBe(false);

        const xaiLegacy = resolveBackendProfile({ source: 'xai', model: 'grok-2-image' });
        expect(xaiLegacy.sizingMode).toBe('model_controlled');
        expect(xaiLegacy.params.supportsDynamicAspectRatio).toBe(false);

        expect(isOpenAiGptImageModel('chatgpt-image-latest')).toBe(true);
        expect(isOpenAiGptImageModel('gpt-image-1.5')).toBe(true);
        expect(isOpenAiGptImageModel('dall-e-3')).toBe(false);

        const chatgptImg = resolveBackendProfile({ source: 'openai', model: 'chatgpt-image-latest' });
        expect(chatgptImg.sizingMode).toBe('aspect_only');
        expect(chatgptImg.supportedAspectRatios).toEqual(['1:1', '2:3', '3:2']);
        expect(chatgptImg.params.supportsNegativePrompt).toBe(false);

        const dalle2 = resolveBackendProfile({ source: 'openai', model: 'dall-e-2' });
        expect(dalle2.sizingMode).toBe('fixed_square_sizes');
        expect(dalle2.fixedSquareSizes).toEqual([512, 1024]);
        expect(dalle2.params.supportsDynamicAspectRatio).toBe(false);

        const bflUltra = resolveBackendProfile({ source: 'bfl', model: 'flux-pro-1.1-ultra' });
        expect(bflUltra.sizingMode).toBe('aspect_only');
        expect(bflUltra.params.supportsSteps).toBe(false);
        expect(bflUltra.params.supportsCfg).toBe(false);
        expect(bflUltra.params.supportsBflUpsampling).toBe(false);

        const bflPro11 = resolveBackendProfile({ source: 'bfl', model: 'flux-pro-1.1' });
        expect(bflPro11.sizingMode).toBe('pixel_budget');
        expect(bflPro11.pixelBounds.maxSide).toBe(1440);
        expect(bflPro11.params.supportsSteps).toBe(false);
        expect(bflPro11.params.supportsCfg).toBe(false);
        expect(bflPro11.params.supportsBflUpsampling).toBe(true);

        const bflDev = resolveBackendProfile({ source: 'bfl', model: 'flux-dev' });
        expect(bflDev.params.supportsSteps).toBe(true);
        expect(bflDev.params.supportsCfg).toBe(true);

        const fal = resolveBackendProfile({ source: 'falai', model: 'flux/dev' });
        expect(fal.sizingMode).toBe('pixel_budget');
        expect(fal.pixelBounds.maxSide).toBe(1440);
        expect(fal.params.supportsSeed).toBe(true);
        expect(fal.params.supportsNegativePrompt).toBe(false);

        const aimlSd = resolveBackendProfile({ source: 'aimlapi', model: 'flux/schnell' });
        expect(aimlSd.pixelBounds.maxSide).toBe(1440);
        expect(aimlSd.params.supportsSteps).toBe(true);
        expect(aimlSd.params.supportsSeed).toBe(true);

        const aimlOai = resolveBackendProfile({ source: 'aimlapi', model: 'dall-e-3' });
        expect(aimlOai.pixelBounds.maxSide).toBe(2048);
        expect(aimlOai.params.supportsSteps).toBe(false);
        expect(aimlOai.params.supportsSeed).toBe(false);

        const zaiCog = resolveBackendProfile({ source: 'zai', model: 'cogview-4-250304' });
        expect(zaiCog.pixelBounds.maxPixels).toBe(Math.pow(2, 21));
        expect(zaiCog.pixelBounds.align).toBe(16);

        const zaiGlm = resolveBackendProfile({ source: 'zai', model: 'glm-image' });
        expect(zaiGlm.pixelBounds.maxPixels).toBeNull();
        expect(zaiGlm.pixelBounds.align).toBe(32);

        const minimax = resolveBackendProfile({ source: 'minimax', model: 'image-01' });
        expect(minimax.sizingMode).toBe('aspect_only');
        expect(minimax.params.supportsSeed).toBe(true);
        expect(minimax.params.supportsNegativePrompt).toBe(false);
        expect(minimax.params.supportsSteps).toBe(false);

        const customOai = resolveBackendProfile({ source: 'custom', model: 'my-model' });
        expect(customOai.sizingMode).toBe('pixel_budget');
        expect(customOai.params.supportsSteps).toBe(false);
        expect(customOai.params.supportsNegativePrompt).toBe(false);

        const hf = resolveBackendProfile({ source: 'huggingface', model: '' });
        expect(hf.sizingMode).toBe('model_controlled');
        expect(hf.params.supportsDynamicAspectRatio).toBe(false);
        expect(hf.params.supportsModelSelect).toBe(false);

        const together = resolveBackendProfile({ source: 'togetherai', model: 'flux' });
        expect(together.params.supportsSteps).toBe(true);
        expect(together.params.supportsCfg).toBe(false);

        const naiGuarded = resolveBackendProfile({ source: 'novel', model: 'nai-diffusion-4-5-full', novel_anlas_guard: true });
        expect(naiGuarded.pixelBounds.maxPixels).toBe(1024 * 1024);
        expect(naiGuarded.pixelBounds.constraintCode).toBe('novel_anlas_guard');
    });
});

describe('legacy inference, zero-drift compatibility, and tier sanitization', () => {
    test('infers custom for non-preset legacy sizes (512x512 and 1920x1088) without silent drift', () => {
        const pAuto = resolveBackendProfile({ source: 'auto', model: '' });

        const legacy512 = inferLegacySizingState({ source: 'auto', width: 512, height: 512 }, pAuto);
        expect(legacy512.sizePreset).toBe('custom');
        expect(legacy512.defaultAspectRatio).toBe('1:1');

        const legacy1080p = inferLegacySizingState({ source: 'auto', width: 1920, height: 1088 }, pAuto);
        expect(legacy1080p.sizePreset).toBe('custom');
        expect(legacy1080p.defaultAspectRatio).toBe('16:9');

        const dimsCustom = resolveDimensionsForSizing({ source: 'auto', width: 1920, height: 1088 });
        expect(dimsCustom.width).toBe(1920);
        expect(dimsCustom.height).toBe(1088);

        const exact1MpSquare = inferLegacySizingState({ source: 'auto', width: 1024, height: 1024 }, pAuto);
        expect(exact1MpSquare.sizePreset).toBe('1mp');
        expect(exact1MpSquare.defaultAspectRatio).toBe('1:1');

        const exact1MpPortrait = inferLegacySizingState({ source: 'auto', width: 832, height: 1216 }, pAuto);
        expect(exact1MpPortrait.sizePreset).toBe('1mp');
        expect(exact1MpPortrait.defaultAspectRatio).toBe('2:3');
    });

    test('preserves xAI legacy threshold when resolution_tier is empty and clamps invalid tiers safely', () => {
        const pXai = resolveBackendProfile({ source: 'xai', model: 'grok-imagine-image' });
        expect(resolveEffectiveResolutionTier({ source: 'xai', model: 'grok-imagine-image', width: 1920, height: 1088 }, pXai)).toBe('2K');
        expect(resolveEffectiveResolutionTier({ source: 'xai', model: 'grok-imagine-image', width: 1024, height: 1024 }, pXai)).toBe('1K');
        expect(resolveEffectiveResolutionTier({ source: 'xai', model: 'grok-imagine-image', resolution_tier: '1K', width: 1920, height: 1088 }, pXai)).toBe('1K');
        // Unsupported 4K on xAI must clamp safely to 2K rather than sending invalid "4k"
        expect(resolveEffectiveResolutionTier({ source: 'xai', model: 'grok-imagine-image', resolution_tier: '4K' }, pXai)).toBe('2K');

        const pG25 = resolveBackendProfile({ source: 'google', model: 'gemini-2.5-flash-image' });
        expect(resolveEffectiveResolutionTier({ source: 'google', model: 'gemini-2.5-flash-image', resolution_tier: '4K' }, pG25)).toBe('');

        const pG3 = resolveBackendProfile({ source: 'google', model: 'gemini-3-pro-image' });
        expect(resolveEffectiveResolutionTier({ source: 'google', model: 'gemini-3-pro-image' }, pG3)).toBe('');
        expect(resolveEffectiveResolutionTier({ source: 'google', model: 'gemini-3-pro-image', resolution_tier: '2K' }, pG3)).toBe('2K');
    });

    test('resolveDefaultAspectRatio clamps saved ratio to backend subset and formatCompactSizingBadge summarizes clearly', () => {
        const pGpt = resolveBackendProfile({ source: 'openai', model: 'gpt-image-1' });
        expect(resolveDefaultAspectRatio({ source: 'openai', model: 'gpt-image-1', default_aspect_ratio: '9:16' }, pGpt)).toBe('2:3');

        const badgeComfy = formatCompactSizingBadge({
            source: 'comfy',
            size_preset: '1mp',
            default_aspect_ratio: '2:3',
            width: 832,
            height: 1216,
            generationPresets: { currentId: 'p1', presets: [{ id: 'p1', name: 'Anime' }] },
        });
        expect(badgeComfy.presetName).toBe('Anime');
        expect(badgeComfy.sizingLabel).toContain('1 MP');

        const badgeGoogle = formatCompactSizingBadge({
            source: 'google',
            model: 'gemini-3-pro-image',
            resolution_tier: '2K',
            default_aspect_ratio: '16:9',
        });
        expect(badgeGoogle.sizingLabel).toBe('2K');
    });

    test('computeImageCapabilities and prepareGenerationExtraOptions honor backend policy for huggingface, falai, bfl, google, and xai', () => {
        const hfCaps = computeImageCapabilities({ source: 'huggingface' });
        expect(hfCaps.supportsDynamicAspectRatio).toBe(false);
        expect(hfCaps.supportsNegativePrompt).toBe(false);

        const openaiCaps = computeImageCapabilities({ source: 'openai', model: 'chatgpt-image-latest' });
        expect(openaiCaps.supportsDynamicAspectRatio).toBe(true);
        expect(openaiCaps.supportsNegativePrompt).toBe(false);

        const falPrepared = prepareGenerationExtraOptions(
            { source: 'falai', model: 'flux/dev', size_preset: '2mp', default_aspect_ratio: '1:1', width: 1408, height: 1408 },
            { aspectRatio: '2:3' },
        );
        expect(falPrepared.extraOptions.width).toBe(960);
        expect(falPrepared.extraOptions.height).toBe(1408);
        expect(falPrepared.extraOptions.aspectRatio).toBe('2:3');

        const googlePrepared = prepareGenerationExtraOptions(
            { source: 'google', model: 'gemini-3-pro-image', resolution_tier: '2K', default_aspect_ratio: '16:9' },
            { aspectRatio: '2:3' },
        );
        expect(googlePrepared.extraOptions.aspectRatio).toBe('2:3');
        expect(googlePrepared.extraOptions.resolutionTier).toBe('2K');

        const xaiPrepared = prepareGenerationExtraOptions(
            { source: 'xai', model: 'grok-imagine-image', resolution_tier: '1K', width: 1920, height: 1088 },
            { aspectRatio: '9:16' },
        );
        expect(xaiPrepared.extraOptions.resolutionTier).toBe('1K');
        expect(xaiPrepared.extraOptions.aspectRatio).toBe('9:16');
    });
});
