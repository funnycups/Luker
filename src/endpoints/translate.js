import rawFetch from 'node-fetch';
import express from 'express';
import { lang as bingLang } from 'bing-translate-api';
import urlJoin from 'url-join';
import { Translator } from 'google-translate-api-x';

import { requireRequestSecret, resolveRequestSecret, SecretResolutionError, SECRET_KEYS } from './secrets.js';
import { getConfigValue, uuidv4 } from '../util.js';
import { guardAbortedFetch } from '../util/node-fetch.js';
import {
    ResponseBodyTooLargeError,
    createDisconnectAbortController,
    destroyResponseBody,
    isAbortError,
    readResponseJson,
    readResponseText,
} from '../net/read-response-body.js';

const fetch = guardAbortedFetch(rawFetch);

const DEEPLX_URL_DEFAULT = 'http://127.0.0.1:1188/translate';
const ONERING_URL_DEFAULT = 'http://127.0.0.1:4990/translate';
const LINGVA_DEFAULT = 'https://lingva.ml/api/v1';

export const router = express.Router();

function handleTranslateError(error, response, signal, logPrefix = 'Translation error') {
    if (error instanceof SecretResolutionError) {
        return response.status(error.status).json({ error: error.message });
    }
    if (signal?.aborted || isAbortError(error)) {
        if (!response.headersSent && !response.writableEnded && !response.destroyed) {
            return response.status(499).end();
        }
        return;
    }
    if (error instanceof ResponseBodyTooLargeError) {
        console.error(`${logPrefix}: ${error.message}`);
        return response.status(error.status).send(error.message);
    }
    console.error(`${logPrefix}: ${error?.message || error}`);
    return response.sendStatus(500);
}

async function readTranslateErrorText(result, signal) {
    try {
        return await readResponseText(result, { signal });
    } catch (err) {
        if (signal?.aborted || isAbortError(err)) {
            throw err;
        }
        destroyResponseBody(result);
        return '';
    }
}

router.post('/libre', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const key = resolveRequestSecret(request, SECRET_KEYS.LIBRE);
        const url = resolveRequestSecret(request, SECRET_KEYS.LIBRE_URL, { secretId: null });

        if (!url) {
            console.warn('LibreTranslate URL is not configured.');
            return response.sendStatus(400);
        }

        if (request.body.lang === 'zh-CN') {
            request.body.lang = 'zh';
        }

        if (request.body.lang === 'zh-TW') {
            request.body.lang = 'zt';
        }

        if (request.body.lang === 'pt-BR' || request.body.lang === 'pt-PT') {
            request.body.lang = 'pt';
        }

        const text = request.body.text;
        const lang = request.body.lang;

        if (!text || !lang) {
            return response.sendStatus(400);
        }

        console.debug('Input text: ' + text);

        const result = await fetch(url, {
            method: 'POST',
            body: JSON.stringify({
                q: text,
                source: 'auto',
                target: lang,
                format: 'text',
                api_key: key,
            }),
            headers: { 'Content-Type': 'application/json' },
            signal,
        });

        if (!result.ok) {
            const error = await readTranslateErrorText(result, signal);
            console.warn('LibreTranslate error: ', result.statusText, error);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const json = await readResponseJson(result, { signal });
        console.debug('Translated text: ' + json.translatedText);

        return response.send(json.translatedText);
    } catch (error) {
        return handleTranslateError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.post('/google', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        if (request.body.lang === 'pt-BR') {
            request.body.lang = 'pt';
        }

        const text = String(request.body.text ?? '');
        const lang = String(request.body.lang ?? '');

        if (!text || !lang) {
            return response.sendStatus(400);
        }

        console.debug('Input text: ' + text);

        const boundedRequest = async (url, init = {}) => {
            const res = await fetch(url, { ...init, signal });
            return {
                ok: res.ok,
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
                text: () => readResponseText(res, { signal }),
                json: () => readResponseJson(res, { signal }),
            };
        };
        const translator = new Translator({ to: lang, requestFunction: boundedRequest });
        const translatedText = await translator.translate(text).then(result => result.text);

        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        console.debug('Translated text: ' + translatedText);
        return response.send(translatedText);
    } catch (error) {
        return handleTranslateError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.post('/yandex', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        if (request.body.lang === 'pt-PT') {
            request.body.lang = 'pt';
        }

        if (request.body.lang === 'zh-CN' || request.body.lang === 'zh-TW') {
            request.body.lang = 'zh';
        }

        const chunks = request.body.chunks;
        const lang = request.body.lang;

        if (!chunks || !lang) {
            return response.sendStatus(400);
        }

        // reconstruct original text to log
        let inputText = '';

        const params = new URLSearchParams();
        for (const chunk of chunks) {
            params.append('text', chunk);
            inputText += chunk;
        }
        params.append('lang', lang);
        const ucid = uuidv4().replaceAll('-', '');

        console.debug('Input text: ' + inputText);

        const result = await fetch(`https://translate.yandex.net/api/v1/tr.json/translate?ucid=${ucid}&srv=android&format=text`, {
            method: 'POST',
            body: params,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            signal,
        });

        if (!result.ok) {
            const error = await readTranslateErrorText(result, signal);
            console.warn('Yandex error: ', result.statusText, error);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const json = await readResponseJson(result, { signal });
        const translated = json.text.join();
        console.debug('Translated text: ' + translated);

        return response.send(translated);
    } catch (error) {
        return handleTranslateError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.post('/lingva', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const secretUrl = resolveRequestSecret(request, SECRET_KEYS.LINGVA_URL);
        const baseUrl = secretUrl || LINGVA_DEFAULT;

        if (!secretUrl && baseUrl === LINGVA_DEFAULT) {
            console.warn('Lingva URL is using default value.', LINGVA_DEFAULT);
        }

        if (request.body.lang === 'zh-CN' || request.body.lang === 'zh-TW') {
            request.body.lang = 'zh';
        }

        if (request.body.lang === 'pt-BR' || request.body.lang === 'pt-PT') {
            request.body.lang = 'pt';
        }

        const text = request.body.text;
        const lang = request.body.lang;

        if (!text || !lang) {
            return response.sendStatus(400);
        }

        console.debug('Input text: ' + text);

        const url = urlJoin(baseUrl, 'auto', lang, encodeURIComponent(text));
        const result = await fetch(url, { signal });

        if (!result.ok) {
            const error = await readTranslateErrorText(result, signal);
            console.warn('Lingva error: ', result.statusText, error);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await readResponseJson(result, { signal });
        console.debug('Translated text: ' + data.translation);
        return response.send(data.translation);
    } catch (error) {
        return handleTranslateError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.post('/deepl', requireRequestSecret(SECRET_KEYS.DEEPL), async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const key = request.resolvedSecret;

        if (request.body.lang === 'zh-CN' || request.body.lang === 'zh-TW') {
            request.body.lang = 'ZH';
        }

        const text = request.body.text;
        const lang = request.body.lang;
        const formality = getConfigValue('deepl.formality', 'default');

        if (!text || !lang) {
            return response.sendStatus(400);
        }

        console.debug('Input text: ' + text);

        const params = new URLSearchParams();
        params.append('text', text);
        params.append('target_lang', lang);

        if (['de', 'fr', 'it', 'es', 'nl', 'ja', 'ru', 'pt-BR', 'pt-PT'].includes(lang)) {
            params.append('formality', formality);
        }

        const endpoint = request.body.endpoint === 'pro'
            ? 'https://api.deepl.com/v2/translate'
            : 'https://api-free.deepl.com/v2/translate';

        const result = await fetch(endpoint, {
            method: 'POST',
            body: params,
            headers: {
                'Accept': 'application/json',
                'Authorization': `DeepL-Auth-Key ${key}`,
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            signal,
        });

        if (!result.ok) {
            const error = await readTranslateErrorText(result, signal);
            console.warn('DeepL error: ', result.statusText, error);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const json = await readResponseJson(result, { signal });
        console.debug('Translated text: ' + json.translations[0].text);

        return response.send(json.translations[0].text);
    } catch (error) {
        return handleTranslateError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.post('/onering', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const secretUrl = resolveRequestSecret(request, SECRET_KEYS.ONERING_URL);
        const url = secretUrl || ONERING_URL_DEFAULT;

        if (!url) {
            console.warn('OneRing URL is not configured.');
            return response.sendStatus(400);
        }

        if (!secretUrl && url === ONERING_URL_DEFAULT) {
            console.info('OneRing URL is using default value.', ONERING_URL_DEFAULT);
        }

        if (request.body.lang === 'pt-BR' || request.body.lang === 'pt-PT') {
            request.body.lang = 'pt';
        }

        const text = request.body.text;
        const from_lang = request.body.from_lang;
        const to_lang = request.body.to_lang;

        if (!text || !from_lang || !to_lang) {
            return response.sendStatus(400);
        }

        const params = new URLSearchParams();
        params.append('text', text);
        params.append('from_lang', from_lang);
        params.append('to_lang', to_lang);

        console.debug('Input text: ' + text);

        const fetchUrl = new URL(url);
        fetchUrl.search = params.toString();

        const result = await fetch(fetchUrl, {
            method: 'GET',
            signal,
        });

        if (!result.ok) {
            const error = await readTranslateErrorText(result, signal);
            console.warn('OneRing error: ', result.statusText, error);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await readResponseJson(result, { signal });
        console.debug('Translated text: ' + data.result);

        return response.send(data.result);
    } catch (error) {
        return handleTranslateError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.post('/deeplx', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const secretUrl = resolveRequestSecret(request, SECRET_KEYS.DEEPLX_URL);
        const url = secretUrl || DEEPLX_URL_DEFAULT;

        if (!url) {
            console.warn('DeepLX URL is not configured.');
            return response.sendStatus(400);
        }

        if (!secretUrl && url === DEEPLX_URL_DEFAULT) {
            console.info('DeepLX URL is using default value.', DEEPLX_URL_DEFAULT);
        }

        const text = request.body.text;
        let lang = request.body.lang;
        if (request.body.lang === 'zh-CN' || request.body.lang === 'zh-TW') {
            lang = 'ZH';
        }

        if (!text || !lang) {
            return response.sendStatus(400);
        }

        console.debug('Input text: ' + text);

        const result = await fetch(url, {
            method: 'POST',
            body: JSON.stringify({
                text: text,
                source_lang: 'auto',
                target_lang: lang,
            }),
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
            },
            signal,
        });

        if (!result.ok) {
            const error = await readTranslateErrorText(result, signal);
            console.warn('DeepLX error: ', result.statusText, error);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const json = await readResponseJson(result, { signal });
        console.debug('Translated text: ' + json.data);

        return response.send(json.data);
    } catch (error) {
        return handleTranslateError(error, response, signal, 'DeepLX translation error');
    } finally {
        cleanup();
    }
});

const BING_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Edg/122.0.0.0';
// downstream-limit(protocol): Bing web translator endpoint enforces 3000 chars on EPT mode, 5000 chars on cn.bing.com, and 1000 chars on standard ttranslatev3
const BING_EPT_MAX_CHARS = 3000;
// downstream-limit(protocol): cn.bing.com ttranslatev3 endpoint rejects request payloads above 5000 characters
const BING_CN_MAX_CHARS = 5000;
// downstream-limit(protocol): global bing.com ttranslatev3 endpoint rejects non-EPT payloads above 1000 characters
const BING_STD_MAX_CHARS = 1000;
const BING_EPT_LANGS = new Set([
    'af', 'sq', 'am', 'ar', 'hy', 'az', 'bn', 'bs', 'bg', 'ca', 'zh-Hans', 'zh-Hant',
    'hr', 'cs', 'da', 'prs', 'nl', 'en', 'et', 'fil', 'fi', 'fr', 'de', 'el', 'gu',
    'ht', 'he', 'hi', 'hu', 'is', 'id', 'iu', 'ga', 'it', 'ja', 'kn', 'kk', 'km',
    'ko', 'ku', 'lo', 'lv', 'lt', 'mg', 'ms', 'ml', 'mt', 'mr', 'my', 'mi', 'ne',
    'nb', 'or', 'ps', 'fa', 'pl', 'pt', 'pt-PT', 'pa', 'ro', 'ru', 'sm', 'sr-Cyrl',
    'sr-Latn', 'sk', 'sl', 'es', 'sw', 'sv', 'ta', 'te', 'th', 'to', 'tr', 'uk',
    'ur', 'vi', 'cy',
]);

/** @type {{ IG: string, IID: string, subdomain: string, key: number, token: string, tokenTs: number, tokenExpiryInterval: number, count: number } | null} */
let bingGlobalConfig = null;

function buildBingUrl(subdomain, suffix) {
    const prefix = subdomain ? `${subdomain}.` : '';
    return `https://${prefix}bing.com${suffix}`;
}

async function ensureBingGlobalConfig(signal) {
    if (bingGlobalConfig && (Date.now() - bingGlobalConfig.tokenTs) <= bingGlobalConfig.tokenExpiryInterval) {
        return bingGlobalConfig;
    }

    let subdomain = bingGlobalConfig?.subdomain || '';
    const pageRes = await fetch(buildBingUrl(subdomain, '/translator'), {
        headers: { 'user-agent': BING_USER_AGENT },
        signal,
    });
    if (!pageRes.ok) {
        const errText = await readTranslateErrorText(pageRes, signal);
        throw new Error(`Bing translator bootstrap failed (${pageRes.status}): ${errText}`);
    }

    if (typeof pageRes.url === 'string') {
        const subMatch = /^https?:\/\/(\w+)\.bing\.com/i.exec(pageRes.url);
        if (subMatch && subMatch[1].toLowerCase() !== 'bing') {
            subdomain = subMatch[1];
        }
    }

    const html = await readResponseText(pageRes, { signal });
    const igMatch = /IG:"([^"]+)"/.exec(html);
    const iidMatch = /data-iid="([^"]+)"/.exec(html);
    const abuseMatch = /params_AbusePreventionHelper\s?=\s?([^\]]+\])/.exec(html);
    if (!igMatch?.[1] || !iidMatch?.[1] || !abuseMatch?.[1]) {
        throw new Error('Failed to extract Bing translator session parameters.');
    }
    const [key, token, tokenExpiryInterval] = JSON.parse(abuseMatch[1]);
    if (!key || !token || !tokenExpiryInterval) {
        throw new Error('Bing translator session parameters are incomplete.');
    }

    bingGlobalConfig = {
        IG: igMatch[1],
        IID: iidMatch[1],
        subdomain,
        key: Number(key),
        token: String(token),
        tokenTs: Number(key),
        tokenExpiryInterval: Number(tokenExpiryInterval),
        count: 0,
    };
    return bingGlobalConfig;
}

async function requestBingTranslation(rawText, targetLang, signal) {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) {
        return '';
    }

    const cfg = await ensureBingGlobalConfig(signal);
    const fromCode = bingLang.getLangCode('auto-detect');
    if (!bingLang.isSupported(targetLang)) {
        throw new Error(`The language '${targetLang}' is not supported by Bing translator.`);
    }
    let toCode = bingLang.getLangCode(targetLang);
    if (toCode === 'auto-detect') {
        toCode = 'en';
    }

    const canUseEpt = trimmed.length <= BING_EPT_MAX_CHARS
        && [fromCode, toCode].every(code => code === 'auto-detect' || BING_EPT_LANGS.has(code));
    if (!canUseEpt) {
        const maxChars = cfg.subdomain === 'cn' ? BING_CN_MAX_CHARS : BING_STD_MAX_CHARS;
        if (trimmed.length > maxChars) {
            throw new Error(`The supported maximum text length for Bing translator is ${maxChars} characters.`);
        }
    }

    const sfxPart = canUseEpt ? `&SFX=${++cfg.count}&ref=TThis&edgepdftranslator=1` : '';
    const requestUrl = `${buildBingUrl(cfg.subdomain, '/ttranslatev3?isVertical=1&')}&IG=${encodeURIComponent(cfg.IG)}&IID=${encodeURIComponent(cfg.IID)}${sfxPart}`;
    const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'user-agent': BING_USER_AGENT,
        referer: buildBingUrl(cfg.subdomain, '/translator'),
    };
    const buildForm = (extra = {}) => {
        const params = new URLSearchParams();
        params.set('fromLang', fromCode);
        params.set('to', toCode);
        params.set('text', trimmed);
        params.set('token', cfg.token);
        params.set('key', String(cfg.key));
        params.set('tryFetchingGenderDebiasedTranslations', 'true');
        for (const [k, v] of Object.entries(extra)) {
            params.set(k, String(v));
        }
        return params;
    };

    const apiRes = await fetch(requestUrl, {
        method: 'POST',
        headers,
        body: buildForm(),
        signal,
    });

    const contentType = String(apiRes.headers?.get?.('content-type') || '').toLowerCase();
    if (!apiRes.ok) {
        const errBody = await readTranslateErrorText(apiRes, signal);
        throw new Error(`Bing translation HTTP ${apiRes.status}: ${errBody}`);
    }

    if (contentType.includes('application/json')) {
        const payload = await readResponseJson(apiRes, { signal });
        if (payload?.ShowCaptcha || payload?.StatusCode === 401 || payload?.statusCode) {
            throw new Error(`Bing translation error: ${JSON.stringify(payload)}`);
        }
        return payload?.[0]?.translations?.[0]?.text ?? '';
    }

    // Consume or release non-JSON response before checking gender-debiased follow-up.
    await readResponseText(apiRes, { signal });
    if (apiRes.headers?.get?.('isgenderdebiasedtranslation')) {
        const gdRes = await fetch(requestUrl, {
            method: 'POST',
            headers,
            body: buildForm({ isGenderDebiasViewPresent: 'true' }),
            signal,
        });
        if (!gdRes.ok) {
            const errBody = await readTranslateErrorText(gdRes, signal);
            throw new Error(`Bing gender-debiased translation HTTP ${gdRes.status}: ${errBody}`);
        }
        const gdPayload = await readResponseJson(gdRes, { signal });
        return gdPayload?.masculineTranslation ?? '';
    }

    throw new Error('Unexpected response format from Bing translation endpoint.');
}

router.post('/bing', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const text = request.body.text;
        let lang = request.body.lang;

        if (request.body.lang === 'zh-CN') {
            lang = 'zh-Hans';
        }

        if (request.body.lang === 'zh-TW') {
            lang = 'zh-Hant';
        }

        if (request.body.lang === 'pt-BR') {
            lang = 'pt';
        }

        if (!text || !lang) {
            return response.sendStatus(400);
        }

        console.debug('Input text: ' + text);

        const translatedText = await requestBingTranslation(text, lang, signal);
        console.debug('Translated text: ' + translatedText);
        return response.send(translatedText);
    } catch (error) {
        return handleTranslateError(error, response, signal);
    } finally {
        cleanup();
    }
});
