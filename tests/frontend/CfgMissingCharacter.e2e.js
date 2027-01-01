import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.describe('CFG for a character without saved CFG settings', () => {
    test.beforeEach(testSetup.awaitST);

    /** Negative prompt and scale that a generation would use. */
    const resolveCfg = (page, chatMetadata) => page.evaluate(async (chatMetadata) => {
        const { chat_metadata } = await import('./script.js');
        const { extension_settings } = await import('./scripts/extensions.js');
        const { getCfgPrompt, getGuidanceScale } = await import('./scripts/cfg-scale.js');
        Object.assign(chat_metadata, chatMetadata);
        extension_settings.cfg = {
            global: { guidance_scale: 1.5, negative_prompt: 'global negative', positive_prompt: '' },
            chara: [{ name: 'Someone else', guidance_scale: 3, negative_prompt: 'other negative' }],
        };
        const scale = getGuidanceScale();
        return { scale: scale.value, negative: getCfgPrompt(scale, true).value };
    }, chatMetadata);

    test('should use the global scale when character scales are requested', async ({ page }) => {
        expect(await resolveCfg(page, { cfg_groupchat_individual_chars: true }))
            .toEqual({ scale: 1.5, negative: 'global negative' });
    });

    test('should keep the chat prompt when character prompts are always included', async ({ page }) => {
        expect(await resolveCfg(page, { cfg_guidance_scale: 2, cfg_negative_prompt: 'chat negative', cfg_prompt_combine: [1] }))
            .toEqual({ scale: 2, negative: 'chat negative' });
    });
});
