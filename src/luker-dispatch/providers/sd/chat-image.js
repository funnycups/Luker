// SPDX-License-Identifier: AGPL-3.0-or-later

import { createDispatchHttpError } from '../../context.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { loadReferenceInputs } from '../../../media-input-loader.js';
import { extractImageMeta } from '../../../request-inspector.js';
import {
    buildSdAuthHeaders,
    extractImageFromChatCompletionResponse,
    formatReferenceCaption,
    handleSdDispatchError,
    normalizeChatCompletionsUrl,
    resolveSdApiUrl,
    resolveSdSecret,
} from './sd-auth.js';

export async function dispatchSdChatImage(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('chat_image', body));

    try {
        const customApiUrl = resolveSdApiUrl(body);
        const url = normalizeChatCompletionsUrl(customApiUrl || 'https://api.openai.com/v1');
        const key = resolveSdSecret(ctx, [SECRET_KEYS.CUSTOM], {
            allowEmpty: Boolean(customApiUrl),
            includeAllChatKeys: true,
        });
        const model = String(body.model || '').trim();
        if (!model) {
            throw createDispatchHttpError('Chat image model is empty.', 400);
        }

        const loadedRefs = await loadReferenceInputs(ctx.user?.directories, body.references);
        const promptParts = [String(body.prompt || '').trim()];
        if (body.negative_prompt) {
            promptParts.push(`Avoid: ${String(body.negative_prompt).trim()}`);
        }
        if (body.aspect_ratio) {
            promptParts.push(`Aspect ratio: ${String(body.aspect_ratio).trim()}`);
        }
        const finalPrompt = promptParts.filter(Boolean).join('\n');

        let userContent;
        if (loadedRefs.length > 0) {
            userContent = [];
            for (const ref of loadedRefs) {
                userContent.push({ type: 'text', text: formatReferenceCaption(ref) });
                userContent.push({ type: 'image_url', image_url: { url: ref.dataUrl } });
            }
            userContent.push({ type: 'text', text: finalPrompt });
        } else {
            userContent = finalPrompt;
        }

        const requestBody = {
            model,
            messages: [{ role: 'user', content: userContent }],
            stream: false,
        };

        ctx.inspection.attach(url, key);
        const result = await ctx.fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...buildSdAuthHeaders(ctx, key),
            },
            body: JSON.stringify(requestBody),
            signal: ctx.signal,
        });

        ctx.emit.head({ status: result.status, headers: result.headers });
        if (!result.ok) {
            const errText = await result.text().catch(() => '');
            const err = new Error(`Chat image provider returned HTTP ${result.status}`);
            ctx.inspection.failImage(err, result.status || 500);
            if (errText) ctx.emit.chunk(new TextEncoder().encode(errText));
            ctx.emit.end();
            return;
        }

        const data = await result.json();
        const extracted = await extractImageFromChatCompletionResponse(data, url, ctx);
        ctx.inspection.completeImage({ format: extracted.format, data: extracted.image });
        ctx.emit.chunk(new TextEncoder().encode(JSON.stringify(extracted)));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error);
    }
}
