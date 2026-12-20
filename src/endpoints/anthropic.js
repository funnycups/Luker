import fetch from 'node-fetch';
import express from 'express';

import { SECRET_KEYS, SecretResolutionError, resolveRequestSecret } from './secrets.js';
import { assertHttpUpstreamUrl, isInvalidUrlError, resolveEndpointMode, resolveUpstreamEndpoint } from '../util/upstream-endpoint.js';
import { ProbeError, assertSavedSecretAllowedForUrl, resolveAlternateTargetUrl } from './backends/model-list-probe-utils.js';

export const router = express.Router();

router.post('/caption-image', async (request, response) => {
    try {
        const mimeType = request.body.image.split(';')[0].split(':')[1];
        const base64Data = request.body.image.split(',')[1];
        const { mode } = resolveEndpointMode(request.body);
        const savedSecret = mode === 'reverse_proxy' ? '' : resolveRequestSecret(request, SECRET_KEYS.CLAUDE);
        let endpoint;
        try {
            endpoint = resolveUpstreamEndpoint({
                source: 'claude',
                body: request.body,
                defaultUrl: 'https://api.anthropic.com/v1',
                readSecret: () => savedSecret,
            });
            assertHttpUpstreamUrl(endpoint.url, 'upstream URL');
        } catch (error) {
            if (isInvalidUrlError(error)) {
                return response.status(400).send({ error: 'invalid_url', message: error.message });
            }
            throw error;
        }
        if (endpoint.mode === 'base_url' && endpoint.apiKey) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: endpoint.rawUrl || endpoint.url,
                alternateTargetUrl: resolveAlternateTargetUrl(endpoint.rawUrl, endpoint.url),
                officialOrigin: 'https://api.anthropic.com',
                mode: 'cc',
            });
        }
        const url = `${endpoint.url}/messages`;
        const body = {
            model: request.body.model,
            messages: [
                {
                    'role': 'user', 'content': [
                        {
                            'type': 'image',
                            'source': {
                                'type': 'base64',
                                'media_type': mimeType,
                                'data': base64Data,
                            },
                        },
                        { 'type': 'text', 'text': request.body.prompt },
                    ],
                },
            ],
            max_tokens: 4096,
        };

        console.debug('Multimodal captioning request', body);

        const headers = {
            'Content-Type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(endpoint.apiKey || endpoint.mode === 'reverse_proxy' ? { 'x-api-key': endpoint.apiKey } : {}),
        };

        const result = await fetch(url, {
            body: JSON.stringify(body),
            method: 'POST',
            headers,
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn(`Claude API returned error: ${result.status} ${result.statusText}`, text);
            return response.status(result.status).send({ error: true });
        }

        /** @type {any} */
        const generateResponseJson = await result.json();
        const caption = generateResponseJson.content[0].text;
        console.debug('Claude response:', generateResponseJson);

        if (!caption) {
            return response.status(500).send('No caption found');
        }

        return response.json({ caption });
    } catch (error) {
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: error.code, message: error.message });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        response.status(500).send('Internal server error');
    }
});
