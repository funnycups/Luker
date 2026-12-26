// SPDX-License-Identifier: AGPL-3.0-or-later
import http from 'node:http';
import https from 'node:https';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
    completeImageInspection,
    describeNetworkProxy,
    extractImageMeta,
    getBufferForHandle,
    startImageInspection,
    startInspection,
} from '../src/request-inspector.js';
import initRequestProxy from '../src/request-proxy.js';

describe('extractImageMeta: ComfyUI workflow', () => {
    const workflow = {
        '3': {
            class_type: 'KSampler',
            inputs: {
                seed: 42,
                steps: 30,
                cfg: 6.5,
                sampler_name: 'euler',
                positive: ['6', 0],
                negative: ['7', 0],
            },
        },
        '4': {
            class_type: 'CheckpointLoaderSimple',
            inputs: { ckpt_name: 'model.safetensors' },
        },
        '5': {
            class_type: 'EmptyLatentImage',
            inputs: { width: 832, height: 1216 },
        },
        '6': {
            class_type: 'CLIPTextEncode',
            inputs: { text: 'masterpiece, a castle above the clouds' },
        },
        '7': {
            class_type: 'CLIPTextEncode',
            inputs: { text: 'lowres, blurry' },
        },
    };

    test('reads the node graph from the wrapped /prompt request body', () => {
        const meta = extractImageMeta('comfyui', {
            prompt: JSON.stringify({ prompt: workflow }),
        });

        expect(meta.prompt).toBe('masterpiece, a castle above the clouds');
        expect(meta.negativePrompt).toBe('lowres, blurry');
        expect(meta.model).toBe('model.safetensors');
        expect(meta.width).toBe(832);
        expect(meta.height).toBe(1216);
        expect(meta.steps).toBe(30);
        expect(meta.cfgScale).toBe(6.5);
        expect(meta.seed).toBe(42);
        expect(meta.sampler).toBe('euler');
    });

    test('follows the sampler positive and negative links regardless of node order', () => {
        const reversed = {
            '7': workflow['7'],
            '6': workflow['6'],
            '3': workflow['3'],
        };

        const meta = extractImageMeta('comfyui_runpod', {
            prompt: JSON.stringify({ prompt: reversed }),
        });

        expect(meta.prompt).toBe('masterpiece, a castle above the clouds');
        expect(meta.negativePrompt).toBe('lowres, blurry');
    });

    test('still accepts a bare node graph', () => {
        const meta = extractImageMeta('comfyui', {
            prompt: JSON.stringify(workflow),
        });

        expect(meta.prompt).toBe('masterpiece, a castle above the clouds');
        expect(meta.negativePrompt).toBe('lowres, blurry');
    });
});

describe('extractImageMeta: backend request fields', () => {
    test('nanogpt reads num_steps, scale, and dimensions', () => {
        const meta = extractImageMeta('nanogpt', {
            model: 'nano-model',
            prompt: 'a castle',
            negative_prompt: 'blurry',
            num_steps: 24,
            scale: 6,
            width: 1024,
            height: 768,
        });

        expect(meta.prompt).toBe('a castle');
        expect(meta.negativePrompt).toBe('blurry');
        expect(meta.model).toBe('nano-model');
        expect(meta.steps).toBe(24);
        expect(meta.cfgScale).toBe(6);
        expect(meta.width).toBe(1024);
        expect(meta.height).toBe(768);
    });

    test('aimlapi reads SD parameters and parses an OpenAI-style size', () => {
        const sdLike = extractImageMeta('aimlapi', {
            model: 'flux/schnell',
            prompt: 'a castle',
            steps: 30,
            guidance: 4.5,
            width: 832,
            height: 1216,
            seed: 7,
        });
        expect(sdLike.steps).toBe(30);
        expect(sdLike.cfgScale).toBe(4.5);
        expect(sdLike.width).toBe(832);
        expect(sdLike.height).toBe(1216);
        expect(sdLike.seed).toBe(7);

        const openAiLike = extractImageMeta('aimlapi', {
            model: 'gpt-image-1',
            prompt: 'a castle',
            size: '1024x1024',
        });
        expect(openAiLike.width).toBe(1024);
        expect(openAiLike.height).toBe(1024);
    });

    test('workersai reads the negative prompt and sampling parameters', () => {
        const meta = extractImageMeta('workersai', {
            model: '@cf/model',
            prompt: 'a castle',
            negative_prompt: 'blurry',
            width: 640,
            height: 480,
            steps: 8,
            scale: 3,
            seed: 99,
        });

        expect(meta.negativePrompt).toBe('blurry');
        expect(meta.width).toBe(640);
        expect(meta.height).toBe(480);
        expect(meta.steps).toBe(8);
        expect(meta.cfgScale).toBe(3);
        expect(meta.seed).toBe(99);
    });

    test('zai parses its WxH size string', () => {
        const meta = extractImageMeta('zai', {
            model: 'glm-image',
            prompt: 'a castle',
            size: '1344x768',
        });

        expect(meta.width).toBe(1344);
        expect(meta.height).toBe(768);
    });

    test('chutes reads guidance_scale as the CFG scale', () => {
        const meta = extractImageMeta('chutes', {
            model: 'chutes-model',
            prompt: 'a castle',
            guidance_scale: 5.5,
        });

        expect(meta.cfgScale).toBe(5.5);
    });

    test('stability reads the negative prompt from payload', () => {
        const meta = extractImageMeta('stability', {
            model: 'sd3',
            payload: { prompt: 'a castle', negative_prompt: 'blurry' },
        });

        expect(meta.negativePrompt).toBe('blurry');
    });

    test('falai reads the negative prompt', () => {
        const meta = extractImageMeta('falai', {
            model: 'fal-model',
            prompt: 'a castle',
            negative_prompt: 'blurry',
        });

        expect(meta.negativePrompt).toBe('blurry');
    });

    test('sd_cpp reads the requested model', () => {
        const meta = extractImageMeta('sd_cpp', {
            model: 'sd-model.safetensors',
            prompt: 'a castle',
        });

        expect(meta.model).toBe('sd-model.safetensors');
    });
});

describe('image inspection output', () => {
    let counter = 0;
    const imageData = Buffer.from('fake-png-bytes').toString('base64');

    function newRequest() {
        counter++;
        return {
            user: { profile: { handle: `ri-image-${counter}` } },
            body: {},
        };
    }

    function getEntry(request) {
        return getBufferForHandle(request.user.profile.handle)
            .find(e => e.id === request.__inspectorId) ?? null;
    }

    test('stores the generated image supplied by the dispatch', () => {
        const request = newRequest();
        startImageInspection(request, { source: 'comfyui', prompt: 'a castle' });
        completeImageInspection(request, {
            format: 'png',
            sizeBytes: 14,
            data: imageData,
        });

        const entry = getEntry(request);
        expect(entry.outputImage).toEqual({
            type: 'image',
            mime: 'image/png',
            data: imageData,
        });
        expect(entry.outputFormat).toBe('png');
        expect(entry.outputSizeBytes).toBe(14);
        expect(entry.status).toBe('success');
    });

    test('maps the jpg format onto the image/jpeg mime type', () => {
        const request = newRequest();
        startImageInspection(request, { source: 'comfyui_runpod', prompt: 'a castle' });
        completeImageInspection(request, { format: 'jpg', data: imageData });

        expect(getEntry(request).outputImage.mime).toBe('image/jpeg');
    });

    test('derives the output size from the base64 payload when the dispatch omits it', () => {
        const request = newRequest();
        startImageInspection(request, { source: 'webui', prompt: 'a castle' });
        completeImageInspection(request, { format: 'png', data: imageData });

        const entry = getEntry(request);
        expect(entry.outputSizeBytes).toBe(Buffer.from('fake-png-bytes').length);
        expect(entry.outputImage.data).toBe(imageData);
    });

    test('leaves the image empty when the dispatch has no bytes to record', () => {
        const request = newRequest();
        startImageInspection(request, { source: 'sd_webui', prompt: 'a castle' });
        completeImageInspection(request, { format: 'png', sizeBytes: 100 });

        expect(getEntry(request).outputImage).toBeNull();
    });
});

describe('request inspector proxy redaction', () => {
    let handleSeq = 0;
    let originalHttpAgent;
    let originalHttpsAgent;
    let originalAllProxy;
    let originalNoProxy;

    function makeRequest(networkProxy) {
        handleSeq++;
        return {
            user: { profile: { handle: `ri-proxy-${handleSeq}` } },
            body: {
                chat_completion_source: 'custom',
                model: 'test-model',
                messages: [{ role: 'user', content: 'hi' }],
                ...(networkProxy ? { network_proxy: networkProxy } : {}),
            },
        };
    }

    function enableGlobalProxy(url) {
        initRequestProxy({
            enabled: true,
            url,
            bypass: ['example.invalid'],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
        });
    }

    function disableGlobalProxy() {
        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
        });
    }

    function restoreEnv(key, value) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    beforeEach(() => {
        originalHttpAgent = http.globalAgent;
        originalHttpsAgent = https.globalAgent;
        originalAllProxy = process.env.all_proxy;
        originalNoProxy = process.env.no_proxy;
    });

    afterEach(() => {
        const activeHttpAgent = http.globalAgent;
        const activeHttpsAgent = https.globalAgent;
        try { activeHttpAgent?.destroy?.(); } catch { /* ignore */ }
        if (activeHttpsAgent !== activeHttpAgent) {
            try { activeHttpsAgent?.destroy?.(); } catch { /* ignore */ }
        }
        http.globalAgent = originalHttpAgent;
        https.globalAgent = originalHttpsAgent;
        restoreEnv('all_proxy', originalAllProxy);
        restoreEnv('no_proxy', originalNoProxy);
        disableGlobalProxy();
    });

    test('describeNetworkProxy reports profile, global, and direct proxy scopes without credentials', () => {
        enableGlobalProxy('http://127.0.0.1:3128');
        const profileReq = makeRequest('http://proxy-user:proxy-secret@127.0.0.1:7890');
        expect(describeNetworkProxy(profileReq)).toEqual({
            scope: 'profile',
            url: 'http://127.0.0.1:7890',
        });

        enableGlobalProxy('http://global-user:global-secret@127.0.0.1:3128');
        expect(describeNetworkProxy(makeRequest())).toEqual({
            scope: 'global',
            url: 'http://127.0.0.1:3128',
        });

        disableGlobalProxy();
        expect(describeNetworkProxy(makeRequest())).toEqual({ scope: 'direct', url: '' });
    });

    test('startInspection stores the proxy description without credentials', () => {
        enableGlobalProxy('http://global-user:global-secret@127.0.0.1:3128');
        const req = makeRequest('socks5://proxy-user:proxy-secret@127.0.0.1:1080');

        startInspection(req);
        const entry = getBufferForHandle(req.user.profile.handle).find(e => e.id === req.__inspectorId);

        expect(entry.networkProxy).toEqual({ scope: 'profile', url: 'socks5://127.0.0.1:1080' });
        expect(JSON.stringify(entry)).not.toContain('proxy-secret');
        expect(JSON.stringify(entry)).not.toContain('global-secret');
    });
});
