import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import express from 'express';
import wavefile from 'wavefile';
import mime from 'mime-types';
import fetch from '../net/fetch.js';
import { encodeMultipartFormData } from '../net/multipart.js';
import { getPipeline, isLocalInferenceUnavailable, sendLocalInferenceUnavailable } from '../transformers.js';
import { forwardFetchResponse } from '../util.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import { requireRequestSecret, resolveRequestSecret, SECRET_KEYS, SecretResolutionError } from './secrets.js';
import { router as fishAudioRouter } from './fish-audio.js';

export const router = express.Router();

/**
 * Gets the audio data from a base64-encoded audio file.
 * @param {string} audio Base64-encoded audio
 * @returns {Float64Array} Audio data
 */
function getWaveFile(audio) {
    const wav = new wavefile.WaveFile();
    wav.fromDataURI(audio);
    wav.toBitDepth('32f');
    wav.toSampleRate(16000);
    let audioData = wav.getSamples();
    if (Array.isArray(audioData)) {
        if (audioData.length > 1) {
            const SCALING_FACTOR = Math.sqrt(2);

            // Merge channels (into first channel to save memory)
            for (let i = 0; i < audioData[0].length; ++i) {
                audioData[0][i] = SCALING_FACTOR * (audioData[0][i] + audioData[1][i]) / 2;
            }
        }

        // Select first channel
        audioData = audioData[0];
    }

    return audioData;
}

router.post('/recognize', async (req, res) => {
    try {
        const TASK = 'automatic-speech-recognition';
        const { model, audio, lang } = req.body;
        const pipe = await getPipeline(TASK, model);
        const wav = getWaveFile(audio);
        const start = performance.now();
        const result = await pipe(wav, { language: lang || null, task: 'transcribe' });
        const end = performance.now();
        console.info(`Execution duration: ${(end - start) / 1000} seconds`);
        console.info('Transcribed audio:', result.text);

        return res.json({ text: result.text });
    } catch (error) {
        if (isLocalInferenceUnavailable(error)) {
            return sendLocalInferenceUnavailable(res, error);
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

router.post('/synthesize', async (req, res) => {
    try {
        const TASK = 'text-to-speech';
        const { text, model, speaker } = req.body;
        const pipe = await getPipeline(TASK, model);
        const speaker_embeddings = speaker
            ? new Float32Array(new Uint8Array(Buffer.from(speaker.startsWith('data:') ? speaker.split(',')[1] : speaker, 'base64')).buffer)
            : null;
        const start = performance.now();
        const result = await pipe(text, { speaker_embeddings: speaker_embeddings });
        const end = performance.now();
        console.debug(`Execution duration: ${(end - start) / 1000} seconds`);

        const wav = new wavefile.WaveFile();
        wav.fromScratch(1, result.sampling_rate, '32f', result.audio);
        const buffer = wav.toBuffer();

        res.set('Content-Type', 'audio/wav');
        return res.send(Buffer.from(buffer));
    } catch (error) {
        if (isLocalInferenceUnavailable(error)) {
            return sendLocalInferenceUnavailable(res, error);
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

const pollinations = express.Router();

pollinations.post('/voices', async (req, res) => {
    try {
        const model = req.body.model || 'openai-audio';

        const response = await fetch('https://gen.pollinations.ai/text/models');

        if (!response.ok) {
            throw new Error('Failed to fetch Pollinations models');
        }

        const data = await response.json();

        if (!Array.isArray(data)) {
            throw new Error('Invalid data format received from Pollinations');
        }

        const audioModelData = data.find(m => m.name === model || m.aliases?.includes(model));
        if (!audioModelData || !Array.isArray(audioModelData.voices)) {
            throw new Error('No voices found for the specified model');
        }

        const voices = audioModelData.voices;
        return res.json(voices);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

pollinations.post('/generate', requireRequestSecret(SECRET_KEYS.POLLINATIONS), async (req, res) => {
    try {
        const key = req.resolvedSecret;

        const text = req.body.text;
        const model = req.body.model || 'openai-audio';
        const voice = req.body.voice || 'alloy';

        console.debug('Pollinations TTS request', { text, model, voice });

        const response = await fetch('https://gen.pollinations.ai/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${key}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                model: model,
                stream: false,
                modalities: ['text', 'audio'],
                seed: Math.floor(Math.random() * Math.pow(2, 32)),
                audio: {
                    format: 'mp3',
                    voice: voice,
                },
                messages: [{
                    role: 'user',
                    content: text,
                }],
            }),
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`Failed to generate audio from Pollinations: ${text}`);
        }

        /** @type {any} */
        const data = await response.json();
        const audioData = data?.choices?.[0]?.message?.audio?.data;

        if (!audioData) {
            console.warn('Pollinations TTS audio data is missing from the response');
            return res.sendStatus(500);
        }

        res.set('Content-Type', 'audio/mpeg');
        return res.send(Buffer.from(audioData, 'base64'));
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

router.use('/pollinations', pollinations);
router.use('/fish-audio', fishAudioRouter);

function unlinkIfExists(filePath) {
    if (!filePath) return;
    try {
        fs.unlinkSync(filePath);
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            console.warn('Failed to remove uploaded audio file:', filePath, error);
        }
    }
}

const elevenlabs = express.Router();

elevenlabs.post('/voices', requireRequestSecret(SECRET_KEYS.ELEVENLABS), async (req, res) => {
    try {
        const apiKey = req.resolvedSecret;

        const response = await fetch('https://api.elevenlabs.io/v1/voices', {
            headers: {
                'xi-api-key': apiKey,
            },
        });

        if (!response.ok) {
            const text = await response.text();
            console.warn(`ElevenLabs voices fetch failed: HTTP ${response.status} - ${text}`);
            return res.sendStatus(500);
        }

        const responseJson = await response.json();
        return res.json(responseJson);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

elevenlabs.post('/voice-settings', requireRequestSecret(SECRET_KEYS.ELEVENLABS), async (req, res) => {
    try {
        const apiKey = req.resolvedSecret;

        const response = await fetch('https://api.elevenlabs.io/v1/voices/settings/default', {
            headers: {
                'xi-api-key': apiKey,
            },
        });

        if (!response.ok) {
            const text = await response.text();
            console.warn(`ElevenLabs voice settings fetch failed: HTTP ${response.status} - ${text}`);
            return res.sendStatus(500);
        }
        const responseJson = await response.json();
        return res.json(responseJson);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

elevenlabs.post('/synthesize', requireRequestSecret(SECRET_KEYS.ELEVENLABS), async (req, res) => {
    try {
        const apiKey = req.resolvedSecret;

        const { voiceId, request } = req.body;

        if (!voiceId || !request) {
            console.warn('ElevenLabs synthesis request missing voiceId or request body');
            return res.sendStatus(400);
        }

        console.debug('ElevenLabs TTS request:', request);

        const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
            method: 'POST',
            headers: {
                'xi-api-key': apiKey,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(request),
        });

        if (!response.ok) {
            const text = await response.text();
            console.warn(`ElevenLabs synthesis failed: HTTP ${response.status} - ${text}`);
            return res.sendStatus(500);
        }

        res.set('Content-Type', 'audio/mpeg');
        await forwardFetchResponse(response, res);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

elevenlabs.post('/history', requireRequestSecret(SECRET_KEYS.ELEVENLABS), async (req, res) => {
    try {
        const apiKey = req.resolvedSecret;

        const response = await fetch('https://api.elevenlabs.io/v1/history', {
            headers: {
                'xi-api-key': apiKey,
            },
        });

        if (!response.ok) {
            const text = await response.text();
            console.warn(`ElevenLabs history fetch failed: HTTP ${response.status} - ${text}`);
            return res.sendStatus(500);
        }

        const responseJson = await response.json();
        return res.json(responseJson);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

elevenlabs.post('/history-audio', requireRequestSecret(SECRET_KEYS.ELEVENLABS), async (req, res) => {
    try {
        const apiKey = req.resolvedSecret;

        const { historyItemId } = req.body;
        if (!historyItemId) {
            console.warn('ElevenLabs history audio request missing historyItemId');
            return res.sendStatus(400);
        }

        console.debug('ElevenLabs history audio request for ID:', historyItemId);

        const response = await fetch(`https://api.elevenlabs.io/v1/history/${historyItemId}/audio`, {
            headers: {
                'xi-api-key': apiKey,
            },
        });

        if (!response.ok) {
            const text = await response.text();
            console.warn(`ElevenLabs history audio fetch failed: HTTP ${response.status} - ${text}`);
            return res.sendStatus(500);
        }

        res.set('Content-Type', 'audio/mpeg');
        await forwardFetchResponse(response, res);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

elevenlabs.post('/voices/add', requireRequestSecret(SECRET_KEYS.ELEVENLABS), async (req, res) => {
    try {
        const apiKey = req.resolvedSecret;

        const { name, description, labels, files } = req.body;

        const parts = [
            { name: 'name', value: name || 'Custom Voice' },
            { name: 'description', value: description || 'Uploaded via Luker' },
            { name: 'labels', value: labels || '' },
        ];

        for (const fileData of (files || [])) {
            const [mimeType, base64Data] = /^data:(.+);base64,(.+)$/.exec(fileData)?.slice(1) || [];
            if (!mimeType || !base64Data) {
                console.warn('Invalid audio file data provided for ElevenLabs voice upload');
                continue;
            }
            const buffer = Buffer.from(base64Data, 'base64');
            parts.push({
                name: 'files',
                buffer,
                filename: `audio.${mime.extension(mimeType) || 'wav'}`,
                contentType: mimeType,
            });
        }
        const multipart = encodeMultipartFormData(parts);

        console.debug('ElevenLabs voice upload request:', { name, description, labels, files: files?.length || 0 });

        const response = await fetch('https://api.elevenlabs.io/v1/voices/add', {
            method: 'POST',
            headers: {
                'xi-api-key': apiKey,
                ...multipart.headers,
            },
            body: multipart.body,
        });

        if (!response.ok) {
            const text = await response.text();
            console.warn(`ElevenLabs voice upload failed: HTTP ${response.status} - ${text}`);
            return res.sendStatus(500);
        }

        const responseJson = await response.json();
        return res.json(responseJson);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

elevenlabs.post('/recognize', uploadAvatarMiddleware, async (req, res) => {
    try {
        const apiKey = resolveRequestSecret(req, SECRET_KEYS.ELEVENLABS, { required: true });

        if (!req.file) {
            console.warn('No audio file found');
            return res.sendStatus(400);
        }

        console.info('Processing audio file with ElevenLabs', req.file.path);
        const audioBuffer = await fs.promises.readFile(req.file.path);
        const multipart = encodeMultipartFormData([
            { name: 'file', buffer: audioBuffer, filename: 'audio.wav', contentType: 'audio/wav' },
            { name: 'model_id', value: String(req.body.model ?? '') },
        ]);

        const response = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
            method: 'POST',
            headers: {
                'xi-api-key': apiKey,
                ...multipart.headers,
            },
            body: multipart.body,
        });

        if (!response.ok) {
            const text = await response.text();
            console.warn(`ElevenLabs speech recognition failed: HTTP ${response.status} - ${text}`);
            return res.sendStatus(500);
        }

        const responseJson = await response.json();
        console.debug('ElevenLabs speech recognition response:', responseJson);
        return res.json(responseJson);
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return res.sendStatus(500);
    } finally {
        unlinkIfExists(req.file?.path);
    }
});

router.use('/elevenlabs', elevenlabs);
