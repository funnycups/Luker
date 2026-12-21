// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    SUPPORTED_ASPECT_RATIOS,
    fitDimensionsToBounds,
    parseAspectRatio,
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
    clampCfgScaleToBounds,
    formatCompactSizingBadge,
    inferLegacySizingState,
    isGeminiNativeImageModel,
    isOpenAiGptImageModel,
    resolveBackendProfile,
    resolveDefaultAspectRatio,
    resolveDimensionsForSizing,
    resolveEffectiveResolutionTier,
    resolveProviderSizingPayload,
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

    test('aspect-ratio input validation rejects non-finite/negative values, accepts 0.x decimals, attaches error code, and marks step alignment constrained', () => {
        expect(parseAspectRatio('0.5:1')).toEqual({ w: 0.5, h: 1, normalized: '0.5:1' });
        expect(parseAspectRatio('1:0.5')).toEqual({ w: 1, h: 0.5, normalized: '1:0.5' });

        let err = null;
        try {
            parseAspectRatio('0.0:1');
        } catch (e) {
            err = e;
        }
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe('invalid_aspect_ratio');

        const infFit = fitDimensionsToBounds(Infinity, -500, { minSide: 64, maxSide: 2048, align: 64 });
        expect(infFit.width).toBe(1024);
        expect(infFit.height).toBe(1024);

        const stepAligned = fitDimensionsToBounds(600, 600, { minSide: 64, maxSide: 2048, align: 64 });
        expect(stepAligned.width).toBe(576);
        expect(stepAligned.height).toBe(576);
        expect(stepAligned.constrained).toBe(true);

        const alreadyAligned = fitDimensionsToBounds(1024, 1024, { minSide: 64, maxSide: 2048, align: 64 });
        expect(alreadyAligned.constrained).toBe(false);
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
        expect(g3.supportedAspectRatios).toEqual(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);
        expect(g3.params.supportsSteps).toBe(false);
        expect(g3.params.supportsCfg).toBe(false);
        expect(g3.params.supportsSeed).toBe(true);
        expect(g3.params.supportsNegativePrompt).toBe(true);
        expect(g3.params.supportsGoogleEnhance).toBe(false);
        expect(g3.params.supportsGoogleDuration).toBe(false);

        const g25 = resolveBackendProfile({ source: 'google', model: 'gemini-2.5-flash-image', google_api: 'makersuite' });
        expect(g25.sizingMode).toBe('aspect_only');
        expect(g25.resolutionTiers).toEqual([]);
        expect(g25.supportedAspectRatios).toEqual(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);

        const imagen4Vertex = resolveBackendProfile({ source: 'google', model: 'imagen-4.0-generate-001', google_api: 'vertexai' });
        expect(imagen4Vertex.sizingMode).toBe('resolution_tier');
        expect(imagen4Vertex.resolutionTiers).toEqual(['', '1K', '2K']);
        expect(imagen4Vertex.supportedAspectRatios).toEqual(['1:1', '3:4', '4:3', '9:16', '16:9']);
        expect(imagen4Vertex.params.supportsGoogleEnhance).toBe(true);
        expect(imagen4Vertex.params.supportsGoogleDuration).toBe(false);
        expect(imagen4Vertex.params.supportsSeed).toBe(true);
        expect(imagen4Vertex.params.supportsNegativePrompt).toBe(true);

        const imagen3Studio = resolveBackendProfile({ source: 'google', model: 'imagen-3.0-generate-002', google_api: 'makersuite' });
        expect(imagen3Studio.sizingMode).toBe('aspect_only');
        expect(imagen3Studio.params.supportsGoogleEnhance).toBe(false);
        expect(imagen3Studio.params.supportsSeed).toBe(false);
        expect(imagen3Studio.params.supportsNegativePrompt).toBe(false);

        const veo3 = resolveBackendProfile({ source: 'google', model: 'veo-3.0-generate-001', google_api: 'makersuite' });
        expect(veo3.sizingMode).toBe('aspect_only');
        expect(veo3.supportedAspectRatios).toEqual(['16:9', '9:16']);
        expect(veo3.params.supportsGoogleDuration).toBe(true);
        expect(veo3.params.supportsSeed).toBe(true);
        expect(veo3.params.googleDurations).toEqual([4, 6, 8]);

        const veo2 = resolveBackendProfile({ source: 'google', model: 'veo-2.0-generate-001', google_api: 'makersuite' });
        expect(veo2.params.supportsSeed).toBe(false);
        expect(veo2.params.googleDurations).toEqual([6, 8]);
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
        expect(fal.pixelBounds.align).toBe(32);
        expect(fal.params.supportsSeed).toBe(true);
        expect(fal.params.supportsNegativePrompt).toBe(false);

        const aimlSd = resolveBackendProfile({ source: 'aimlapi', model: 'flux/schnell' });
        expect(aimlSd.pixelBounds.maxSide).toBe(1440);
        expect(aimlSd.pixelBounds.align).toBe(32);
        expect(aimlSd.params.supportsSteps).toBe(true);
        expect(aimlSd.params.supportsSeed).toBe(true);

        const aimlGpt = resolveBackendProfile({ source: 'aimlapi', model: 'openai/gpt-image-1' });
        expect(aimlGpt.sizingMode).toBe('aspect_only');
        expect(aimlGpt.supportedAspectRatios).toEqual(['1:1', '2:3', '3:2']);

        const aimlOai = resolveBackendProfile({ source: 'aimlapi', model: 'dall-e-3' });
        expect(aimlOai.pixelBounds.maxSide).toBe(2048);
        expect(aimlOai.params.supportsSteps).toBe(false);
        expect(aimlOai.params.supportsSeed).toBe(false);

        const zaiCog = resolveBackendProfile({ source: 'zai', model: 'cogview-4-250304' });
        expect(zaiCog.pixelBounds.maxPixels).toBe(Math.pow(2, 21));
        expect(zaiCog.pixelBounds.align).toBe(16);

        const zaiGlm = resolveBackendProfile({ source: 'zai', model: 'glm-image' });
        expect(zaiGlm.pixelBounds.maxPixels).toBe(Math.pow(2, 21));
        expect(zaiGlm.pixelBounds.align).toBe(32);

        const zaiCogVideo = resolveBackendProfile({ source: 'zai', model: 'cogvideox-3' });
        expect(zaiCogVideo.discreteSizes).toEqual(['1280x720', '720x1280', '1024x1024', '1920x1080', '1080x1920', '2048x1080', '3840x2160']);
        const zai2mp16x9 = resolveDimensionsForSizing({
            source: 'zai',
            model: 'cogvideox-3',
            size_preset: '2mp',
            default_aspect_ratio: '16:9',
        });
        expect({ width: zai2mp16x9.width, height: zai2mp16x9.height }).toEqual({ width: 1920, height: 1080 });

        // Protocol cfgBounds prevent HTTP 422 on BFL/FAL/AIMLAPI
        const bflPro = resolveBackendProfile({ source: 'bfl', model: 'flux-pro' });
        expect(bflPro.params.cfgBounds).toEqual({ min: 1.5, max: 5, step: 0.1 });
        expect(clampCfgScaleToBounds(7, bflPro.params.cfgBounds)).toBe(5);
        expect(clampCfgScaleToBounds(1, bflPro.params.cfgBounds)).toBe(1.5);
        expect(clampCfgScaleToBounds(3.5, bflPro.params.cfgBounds)).toBe(3.5);
        expect(resolveBackendProfile({ source: 'bfl', model: 'flux-pro-1.1' }).params.cfgBounds).toBeNull();
        expect(resolveBackendProfile({ source: 'bfl', model: 'flux-pro-1.1-ultra' }).params.cfgBounds).toBeNull();

        expect(fal.params.cfgBounds).toEqual({ min: 1, max: 20, step: 0.1 });
        expect(aimlSd.params.cfgBounds).toEqual({ min: 1, max: 20, step: 0.1 });
        expect(clampCfgScaleToBounds(25, fal.params.cfgBounds)).toBe(20);
        expect(resolveBackendProfile({ source: 'comfy', model: '' }).params.cfgBounds).toEqual({ min: 1, max: 30, step: 0.1 });

        const stability = resolveBackendProfile({ source: 'stability', model: 'stable-image-core' });
        expect(stability.supportedAspectRatios).toEqual(expect.arrayContaining(['21:9', '9:21', '4:5', '5:4']));

        const minimax = resolveBackendProfile({ source: 'minimax', model: 'image-01' });
        expect(minimax.sizingMode).toBe('aspect_only');
        expect(minimax.supportedAspectRatios).toContain('21:9');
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
            { source: 'falai', model: 'flux/dev', size_preset: '2mp', default_aspect_ratio: '1:1', width: 1440, height: 1440 },
            { aspectRatio: '2:3' },
        );
        expect(falPrepared.extraOptions.width).toBe(960);
        expect(falPrepared.extraOptions.height).toBe(1440);
        expect(falPrepared.extraOptions.aspectRatio).toBe('2:3');

        // pixel_budget and fixed_square_sizes populate resolved width/height even when aspectRatio is omitted
        const pixelNoRatio = prepareGenerationExtraOptions(
            { source: 'comfy', size_preset: '1mp', default_aspect_ratio: '2:3', width: 512, height: 512 },
            {},
        );
        expect(pixelNoRatio.extraOptions.width).toBe(832);
        expect(pixelNoRatio.extraOptions.height).toBe(1216);

        const dalle2NoRatio = prepareGenerationExtraOptions(
            { source: 'openai', model: 'dall-e-2', width: 512, height: 512 },
            {},
        );
        expect(dalle2NoRatio.extraOptions.width).toBe(512);
        expect(dalle2NoRatio.extraOptions.height).toBe(512);

        // model_controlled drops any requestedAspectRatio instead of echoing stale ratio
        const hfPrepared = prepareGenerationExtraOptions(
            { source: 'huggingface' },
            { aspectRatio: '16:9' },
        );
        expect(hfPrepared.extraOptions.aspectRatio).toBeUndefined();

        // per-call resolutionTier override takes precedence over saved setting
        const googleTierOverride = prepareGenerationExtraOptions(
            { source: 'google', model: 'gemini-3-pro-image', resolution_tier: '1K', default_aspect_ratio: '16:9' },
            { resolutionTier: '4K' },
        );
        expect(googleTierOverride.extraOptions.resolutionTier).toBe('4K');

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

        // Explicit width/height without explicit aspectRatio derives ratio from dimensions (not static default_aspect_ratio)
        const faceOnGoogle = prepareGenerationExtraOptions(
            { source: 'google', model: 'gemini-3-pro-image', default_aspect_ratio: '1:1', width: 1024, height: 1024 },
            { width: 768, height: 1152 },
        );
        expect(faceOnGoogle.extraOptions.aspectRatio).toBe('2:3');
        expect(faceOnGoogle.extraOptions.width).toBe(768);
        expect(faceOnGoogle.extraOptions.height).toBe(1152);

        // inferLegacySizingState passes bounds so bounded 1.5MP dimensions match their preset instead of falling back to custom
        const pFal = resolveBackendProfile({ source: 'falai', model: 'flux/dev' });
        const falInferred = inferLegacySizingState({ source: 'falai', model: 'flux/dev', width: 960, height: 1440 }, pFal);
        expect(falInferred.sizePreset).toBe('1.5mp');
        expect(falInferred.defaultAspectRatio).toBe('2:3');
    });

    test('resolveProviderSizingPayload produces exact wire dimensions, ratios, and tiers for all 26 sources', () => {
        // Bounded pixel sources preserve aspect ratio instead of warping on single-axis clamp
        const bflDev = resolveProviderSizingPayload(
            { source: 'bfl', model: 'flux-dev', width: 1152, height: 1728 },
            { width: 1152, height: 1728, aspectRatio: '2:3' },
        );
        expect(bflDev.width).toBeLessThanOrEqual(1440);
        expect(bflDev.height).toBeLessThanOrEqual(1440);
        expect(bflDev.width % 32).toBe(0);
        expect(bflDev.height % 32).toBe(0);
        expect(Math.abs((bflDev.width / bflDev.height) - (2 / 3))).toBeLessThan(0.03);

        const bflUltra = resolveProviderSizingPayload(
            { source: 'bfl', model: 'flux-pro-1.1-ultra', width: 1920, height: 1088, default_aspect_ratio: '16:9' },
            { aspectRatio: '2:3' },
        );
        expect(bflUltra.aspectRatio).toBe('2:3');

        const aimlFlux = resolveProviderSizingPayload(
            { source: 'aimlapi', model: 'flux/dev', width: 1152, height: 1728 },
            { width: 1152, height: 1728, aspectRatio: '2:3' },
        );
        expect(aimlFlux.width).toBe(960);
        expect(aimlFlux.height).toBe(1440);

        const aimlGptPortrait = resolveProviderSizingPayload(
            { source: 'aimlapi', model: 'openai/gpt-image-1', default_aspect_ratio: '1:1' },
            { aspectRatio: '2:3' },
        );
        expect(aimlGptPortrait.openaiSize).toBe('1024x1536');

        // Every pixel_budget source with pixelBounds aligns non-step dimensions (e.g. 600x600 -> 576x576, 960x540 -> 960x512)
        for (const src of ['auto', 'novel', 'horde', 'togetherai', 'workersai', 'sdcpp', 'drawthings']) {
            const alignedSquare = resolveProviderSizingPayload(
                { source: src, width: 600, height: 600 },
                {},
            );
            expect(alignedSquare.width % 64).toBe(0);
            expect(alignedSquare.height % 64).toBe(0);
            expect(alignedSquare.width).toBe(576);
            expect(alignedSquare.height).toBe(576);

            const alignedWide = resolveProviderSizingPayload(
                { source: src, width: 960, height: 540 },
                {},
            );
            expect(alignedWide.width).toBe(960);
            expect(alignedWide.height).toBe(512);
        }

        // pixel_budget computes arbitrary valid <w>:<h> ratios directly without clamping to 7-ratio preset list
        const customWide = resolveDimensionsForSizing(
            { source: 'comfy', size_preset: '1mp', default_aspect_ratio: '1:1' },
            { aspectRatio: '21:9' },
        );
        expect(customWide.aspectRatio).toBe('21:9');
        expect(customWide.width / customWide.height).toBeGreaterThan(2.0);

        // Explicit width/height on aspect_only / resolution_tier derives ratio instead of static default_aspect_ratio
        const explicitPortraitGoogle = resolveProviderSizingPayload(
            { source: 'google', model: 'imagen-4.0-generate-001', default_aspect_ratio: '1:1' },
            { width: 768, height: 1152, resolutionTier: '2K' },
        );
        expect(explicitPortraitGoogle.aspectRatio).toBe('3:4');
        expect(explicitPortraitGoogle.imageSize).toBe('2K');

        // Z.AI CogVideoX snaps to ZAI_COGVIDEO_SIZES discrete resolutions
        const cogVideo = resolveProviderSizingPayload(
            { source: 'zai', model: 'cogvideox-3', width: 1080, height: 1920 },
            {},
        );
        expect(cogVideo.openaiSize).toBe('1080x1920');

        // Previously static pixel sources honor extraOptions dynamic dimensions
        for (const src of ['togetherai', 'horde', 'sdcpp', 'drawthings', 'workersai', 'falai']) {
            const out = resolveProviderSizingPayload(
                { source: src, width: 1024, height: 1024 },
                { width: 832, height: 1216, aspectRatio: '2:3' },
            );
            expect(out.width).toBe(832);
            expect(out.height).toBe(1216);
        }

        // Google Gemini 3 Pro supports 2:3 + 2K image_size; Gemini 2.5 omits image_size; Imagen snaps 2:3 -> 3:4
        const g3 = resolveProviderSizingPayload(
            { source: 'google', model: 'gemini-3-pro-image', resolution_tier: '2K', default_aspect_ratio: '16:9' },
            { aspectRatio: '2:3' },
        );
        expect(g3.aspectRatio).toBe('2:3');
        expect(g3.imageSize).toBe('2K');

        const g25 = resolveProviderSizingPayload(
            { source: 'google', model: 'gemini-2.5-flash-image', resolution_tier: '4K', default_aspect_ratio: '2:3' },
            {},
        );
        expect(g25.aspectRatio).toBe('2:3');
        expect(g25.imageSize).toBe('');

        const imagen = resolveProviderSizingPayload(
            { source: 'google', model: 'imagen-4.0-generate-001', default_aspect_ratio: '16:9' },
            { aspectRatio: '2:3' },
        );
        expect(imagen.aspectRatio).toBe('3:4');
        expect(imagen.imageSize).toBe('');

        // OpenRouter forwards 4K tier and default ratio
        const orOut = resolveProviderSizingPayload(
            { source: 'openrouter', model: 'google/gemini-3-pro-image', resolution_tier: '4K', default_aspect_ratio: '3:2' },
            {},
        );
        expect(orOut.aspectRatio).toBe('3:2');
        expect(orOut.imageSize).toBe('4K');

        // xAI sends lowercase '1k' / '2k' from explicit tier, ignoring huge legacy width*height
        const xai1k = resolveProviderSizingPayload(
            { source: 'xai', model: 'grok-imagine-image', resolution_tier: '1K', width: 1920, height: 1088, default_aspect_ratio: '16:9' },
            { aspectRatio: '9:16' },
        );
        expect(xai1k.aspectRatio).toBe('9:16');
        expect(xai1k.xaiResolution).toBe('1k');

        // OpenAI chatgpt-image-latest gets 1024x1536 portrait (fixing missed regex)
        const chatgptPortrait = resolveProviderSizingPayload(
            { source: 'openai', model: 'chatgpt-image-latest', default_aspect_ratio: '1:1' },
            { aspectRatio: '9:16' },
        );
        expect(chatgptPortrait.openaiSize).toBe('1024x1536');
        expect(chatgptPortrait.width).toBe(1024);
        expect(chatgptPortrait.height).toBe(1536);

        const dalle3Landscape = resolveProviderSizingPayload(
            { source: 'openai', model: 'dall-e-3', default_aspect_ratio: '16:9' },
            {},
        );
        expect(dalle3Landscape.openaiSize).toBe('1792x1024');

        // Stability, MiniMax, and chat_image honor dynamic ratio and default ratio
        const stab = resolveProviderSizingPayload(
            { source: 'stability', model: 'stable-image-core', default_aspect_ratio: '16:9' },
            { aspectRatio: '2:3' },
        );
        expect(stab.aspectRatio).toBe('2:3');

        const chatImg = resolveProviderSizingPayload(
            { source: 'chat_image', model: 'gpt-4o-image', default_aspect_ratio: '3:4' },
            {},
        );
        expect(chatImg.aspectRatio).toBe('3:4');

        const mm = resolveProviderSizingPayload(
            { source: 'minimax', model: 'image-01', default_aspect_ratio: '2:3' },
            {},
        );
        expect(mm.aspectRatio).toBe('2:3');

        // Z.AI CogView fits oversized custom dimensions into <= 2^21 proportionally
        const cog = resolveProviderSizingPayload(
            { source: 'zai', model: 'cogview-4-250304', width: 2048, height: 2048 },
            {},
        );
        expect(cog.width).toBe(cog.height);
        expect(cog.width * cog.height).toBeLessThanOrEqual(Math.pow(2, 21));
    });
});
