import { Buffer } from 'node:buffer';

import fetch from '../net/fetch.js';
import express from 'express';

import { requireRequestSecret, SECRET_KEYS } from './secrets.js';
import { readAllChunks, trimTrailingSlash } from '../util.js';
import { runLukerDispatch } from '../luker-dispatch/runner.js';
import { createTextDispatchPipeline } from '../luker-dispatch/text-pipeline.js';
import { dispatchNovelAI } from '../luker-dispatch/providers/novelai.js';
import { dispatchSdNovelImage, importNovelVibeFile } from '../luker-dispatch/providers/sd/novel-image.js';

const TEXT_NOVELAI = 'https://text.novelai.net';
const IMAGE_NOVELAI = 'https://image.novelai.net';

function resolveNovelCustomUrl(body) {
    return String(body?.novel_url || '').trim()
        || String(body?.api_url || '').trim()
        || String(body?.base_url || '').trim();
}

export const router = express.Router();

router.post('/status', requireRequestSecret(SECRET_KEYS.NOVEL), async function (req, res) {
    if (!req.body) return res.sendStatus(400);
    const api_key_novel = req.resolvedSecret;

    try {
        const baseHost = trimTrailingSlash(resolveNovelCustomUrl(req.body) || IMAGE_NOVELAI) || IMAGE_NOVELAI;
        const response = await fetch(baseHost + '/user/subscription', {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + api_key_novel,
            },
        });

        if (response.ok) {
            const data = await response.json();
            return res.send(data);
        } else if (response.status == 401) {
            console.error('NovelAI Access Token is incorrect.');
            return res.send({ error: true });
        } else {
            console.warn('NovelAI returned an error:', response.statusText);
            return res.send({ error: true });
        }
    } catch (error) {
        console.error(error);
        return res.send({ error: true });
    }
});

router.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'novelai',
    select: () => dispatchNovelAI,
    pipeline: createTextDispatchPipeline({ endpoint: 'novelai' }),
}));

router.post('/generate-image', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/novel',
    select: () => dispatchSdNovelImage,
}));

router.post('/import-vibe', async (req, res) => {
    try {
        const imported = await importNovelVibeFile({
            directories: req.user?.directories,
            fileName: req.body?.fileName,
            content: req.body?.content,
        });
        return res.json(imported);
    } catch (error) {
        console.error('NovelAI import-vibe failed:', error);
        return res.status(400).send(String(error?.message || error));
    }
});

router.post('/generate-voice', requireRequestSecret(SECRET_KEYS.NOVEL), async (request, response) => {
    const token = request.resolvedSecret;

    const text = request.body.text;
    const voice = request.body.voice;

    if (!text || !voice) {
        return response.sendStatus(400);
    }

    try {
        // text.novelai.net only accepts POST here. The old GET request on api.novelai.net was turned off.
        const result = await fetch(`${TEXT_NOVELAI}/ai/generate-voice`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Accept': 'audio/mpeg',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                text: text,
                voice: -1,
                seed: voice,
                opus: false,
                version: 'v2',
            }),
        });

        if (!result.ok) {
            const errorText = await result.text();
            console.error('NovelAI returned an error.', result.statusText, errorText);
            return response.sendStatus(500);
        }

        const chunks = await readAllChunks(result.body);
        const buffer = Buffer.concat(chunks.map(chunk => new Uint8Array(chunk)));
        response.setHeader('Content-Type', 'audio/mpeg');
        return response.send(buffer);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
