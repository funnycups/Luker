import fetch from '../net/fetch.js';
import { destroyResponseBody } from '../net/read-response-body.js';
import { Router } from 'express';

import { resolveRequestSecret, SecretResolutionError, SECRET_KEYS } from './secrets.js';
import { isHttpsUrlOnDomain } from '../util.js';

const VOLCENGINE_DEFAULT_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
/** Domains that host the Volcengine speech API. */
const VOLCENGINE_DOMAINS = ['bytedance.com', 'volces.com'];

export const router = Router();


router.post('/generate-voice', async (req, res) => {
    try {
        let provider_endpoint = req.body.provider_endpoint;
        if (!provider_endpoint) {
            console.warn('Volcengine endpoint not set, use default endpoint instead');
            provider_endpoint = VOLCENGINE_DEFAULT_ENDPOINT;
        }

        if (!isHttpsUrlOnDomain(provider_endpoint, VOLCENGINE_DOMAINS)) {
            console.warn('Volcengine endpoint must be an HTTPS URL on a Volcengine domain:', VOLCENGINE_DOMAINS.join(', '));
            return res.status(400).send('Volcengine endpoint must be an HTTPS URL on a Volcengine domain');
        }

        const rawAppSecretId = Object.hasOwn(req.body || {}, 'app_secret_id') ? req.body.app_secret_id : '';
        const appId = resolveRequestSecret(req, SECRET_KEYS.VOLCENGINE_APP_ID, { secretId: rawAppSecretId });
        const accessKey = resolveRequestSecret(req, SECRET_KEYS.VOLCENGINE_ACCESS_KEY);

        if (!appId || !accessKey) {
            console.warn('Volcengine generate-voice request missing required parameters appId or accessKey');
            return res.sendStatus(403);
        }

        const resourceId = req.body.resource_id;
        const text = req.body.text;
        const voice_speaker = req.body.voice_speaker;

        if (!resourceId || !text || !voice_speaker) {
            console.warn('Volcengine generate-voice request missing required parameters resourceId or text or voice_speaker');
            return res.sendStatus(400);
        }

        const response = await fetch(provider_endpoint, {
            method: 'POST',
            headers: {
                'X-Api-App-Id': appId || '',
                'X-Api-Access-Key': accessKey || '',
                'X-Api-Resource-Id': resourceId || '',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                'req_params': {
                    'text': text,
                    'speaker': voice_speaker,
                    'audio_params': {
                        'format': 'mp3',
                        'speech_rate': Number.parseInt(req.body.speed || '0'),
                    },
                    'additions': JSON.stringify({
                        'mute_cut_threshold': '400',
                        'mute_cut_remain_ms': '1',
                        'explicit_language': 'crosslingual',
                        'enable_language_detector': true,
                        'disable_markdown_filter': true,
                        'cache_config': {
                            'use_cache': true,
                            'text_type': 1,
                        },
                    }),
                },
            }),
        });

        if (!response.ok) {
            const logid = response.headers.get('X-Tt-Logid') || '';
            destroyResponseBody(response);
            console.warn('Volcengine Request failed', response.status, response.statusText, logid);
            return res.header('X-Tt-Logid', logid).status(500).send(`TTS Generation Failed: ${response.statusText}`);
        }
        const decoder = new TextDecoder();

        if (!response.body) {
            throw new Error('Response body is null');
        }
        const audioChunks = [];
        let buffer = '';
        for await (const chunk of response.body) {
            buffer += decoder.decode(chunk, { stream: true });

            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                if (!line.trim()) continue;

                let parsedLine;
                try {
                    parsedLine = JSON.parse(line);
                } catch (e) {
                    throw new Error(`Error parsing Volcengine TTS stream line: ${e}`);
                }
                const { data, code, message } = parsedLine;
                if (code !== 0 && code !== 20000000) {
                    throw new Error(`Volcengine TTS stream line code ${code}, ${message}`);
                }
                if (data) {
                    audioChunks.push(Buffer.from(data, 'base64'));
                }
            }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
            let parsedFinal;
            try {
                parsedFinal = JSON.parse(buffer);
            } catch (e) {
                throw new Error(`Error parsing final Volcengine TTS stream line: ${e}`);
            }
            const { code, data, message } = parsedFinal;
            if (code !== 0 && code !== 20000000) {
                throw new Error(`Volcengine TTS stream line code ${code}, ${message}`);
            }
            if (data) {
                audioChunks.push(Buffer.from(data, 'base64'));
            }
        }

        const finalAudioData = Buffer.concat(audioChunks);

        res.set('Content-Type', 'audio/mpeg');
        res.status(200).send(finalAudioData);
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error('Volcengine generate-voice fetch failed', error);
        res.status(500).send(`TTS Generation Failed: ${error}`);
    }
});
