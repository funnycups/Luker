import rawFetch from 'node-fetch';
import express from 'express';
import { load } from 'cheerio';

import { decode } from 'html-entities';
import { parseRequestedSecretId, resolveRequestSecret, SECRET_KEYS, SecretResolutionError } from './secrets.js';
import { ProbeError, assertNoUrlCredentials } from './backends/model-list-probe-utils.js';
import { trimV1 } from '../util.js';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { redactError, redactText } from '../util/redact.js';
import { setAdditionalHeadersByType } from '../additional-headers.js';
import { TEXTGEN_TYPES } from '../constants.js';
import { getUntrustedRequestAgent } from '../private-request-filter.js';
import {
    ResponseBodyTooLargeError,
    createDisconnectAbortController,
    destroyResponseBody,
    isAbortError,
    readResponseBuffer,
    readResponseJson,
    readResponseText,
} from '../net/read-response-body.js';

const fetch = guardAbortedFetch(rawFetch);

export const router = express.Router();

// Cosplay as browser
const visitHeaders = {
    'Accept': 'text/html',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0',
    'Accept-Language': 'en-US,en;q=0.5',
    'Accept-Encoding': 'gzip, deflate, br',
    'Connection': 'keep-alive',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'TE': 'trailers',
    'DNT': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
};

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function requireCustomSearchUrl(rawUrl) {
    assertNoUrlCredentials(rawUrl);
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new HttpError(400, 'Only HTTP and HTTPS URLs are supported.');
    }
    return parsed;
}

async function readErrorBodySafe(result, signal) {
    try {
        return await readResponseText(result, { signal });
    } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
            throw error;
        }
        destroyResponseBody(result);
        return '';
    }
}

function endAbortedResponse(response) {
    if (!response.headersSent && !response.writableEnded && !response.destroyed) {
        return response.status(499).end();
    }
    return undefined;
}

async function fetchProviderJson(url, init, label, signal = null) {
    let result;
    try {
        result = await fetch(url, signal ? { ...init, signal } : init);
    } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
            throw error;
        }
        throw redactError(error);
    }
    if (!result.ok) {
        const text = redactText(await readErrorBodySafe(result, signal));
        throw new HttpError(result.status >= 500 ? 502 : result.status, `${label} request failed: ${result.status} ${result.statusText}. ${text}`.trim());
    }
    return await readResponseJson(result, { signal });
}

function normalizeWhitespace(text) {
    return String(text || '')
        .replace(/\s+/g, ' ')
        .trim();
}

function stripHtmlTags(text) {
    return String(text || '').replace(/<[^>]*>/g, ' ');
}

function decodeHtmlFragment(text) {
    return normalizeWhitespace(decode(stripHtmlTags(text)));
}

function resolveDuckDuckGoResultUrl(rawHref) {
    let href = String(rawHref || '').trim();
    if (!href) {
        return '';
    }

    if (href.startsWith('//')) {
        href = `https:${href}`;
    }

    try {
        const parsed = new URL(href, 'https://duckduckgo.com');
        const isRedirect = parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname === '/l/';
        if (isRedirect) {
            const target = parsed.searchParams.get('uddg');
            if (target) {
                try {
                    return decodeURIComponent(target);
                } catch {
                    return target;
                }
            }
        }
        return parsed.toString();
    } catch {
        return href;
    }
}

function resolveRelativeResultUrl(rawHref, baseUrl = '') {
    const href = String(rawHref || '').trim();
    if (!href) {
        return '';
    }

    try {
        const parsed = baseUrl ? new URL(href, baseUrl) : new URL(href);
        return parsed.toString();
    } catch {
        return href;
    }
}

function parseDuckDuckGoHtml(html, maxResults = 8) {
    const source = String(html || '');
    const results = [];
    const seenUrls = new Set();
    const $ = load(source);
    const containerSelectors = [
        'article[data-testid="result"]',
        '.result.results_links_deep.web-result',
        '.web-result',
    ];
    const titleSelectors = [
        '[data-testid="result-title-a"]',
        'a.result__a',
        'h2 a',
    ];
    const urlSelectors = [
        '[data-testid="result-extras-url-link"]',
        'a.result__url',
        '.result__extras__url a',
    ];
    const snippetSelectors = [
        '[data-result="snippet"]',
        '.result__snippet',
    ];

    let containers = $();
    for (const selector of containerSelectors) {
        containers = $(selector);
        if (containers.length) {
            break;
        }
    }

    for (const container of containers.toArray()) {
        if (results.length >= maxResults) {
            break;
        }

        const $container = $(container);

        let titleLink = null;
        for (const selector of titleSelectors) {
            const candidate = $container.find(selector).first();
            if (candidate.length) {
                titleLink = candidate;
                break;
            }
        }

        if (!titleLink?.length) {
            continue;
        }

        let urlLink = null;
        for (const selector of urlSelectors) {
            const candidate = $container.find(selector).first();
            if (candidate.length) {
                urlLink = candidate;
                break;
            }
        }

        const rawHref = urlLink?.attr('href') || titleLink.attr('href') || '';
        const titleHtml = titleLink.html() || titleLink.text();
        const title = decodeHtmlFragment(titleHtml);
        const url = resolveDuckDuckGoResultUrl(rawHref);

        if (!title || !url || seenUrls.has(url)) {
            continue;
        }

        let protocol = '';
        try {
            protocol = new URL(url).protocol;
        } catch {
            protocol = '';
        }

        if (protocol !== 'http:' && protocol !== 'https:') {
            continue;
        }

        let snippet = '';
        for (const selector of snippetSelectors) {
            const candidate = $container.find(selector).first();
            const text = normalizeWhitespace(decode(candidate.text() || ''));
            if (text) {
                snippet = text;
                break;
            }
        }

        seenUrls.add(url);
        results.push({ title, url, snippet });
    }

    return results;
}

function parseSearxngHtml(html, baseUrl, maxResults = 8) {
    const source = String(html || '');
    const results = [];
    const seenUrls = new Set();
    const $ = load(source);
    const containers = $('article.result, .result').toArray();

    for (const container of containers) {
        if (results.length >= maxResults) {
            break;
        }

        const $container = $(container);
        const titleLink = $container.find('h3 a, a.result_header, a.url_header, a[data-testid="result-title-a"]').first();
        if (!titleLink.length) {
            continue;
        }

        const rawHref = titleLink.attr('href')
            || $container.find('a.url_header, .url_header a, a.result_url').first().attr('href')
            || '';
        const title = decodeHtmlFragment(titleLink.html() || titleLink.text());
        const url = resolveRelativeResultUrl(rawHref, baseUrl);

        if (!title || !url || seenUrls.has(url)) {
            continue;
        }

        let protocol = '';
        try {
            protocol = new URL(url).protocol;
        } catch {
            protocol = '';
        }

        if (protocol !== 'http:' && protocol !== 'https:') {
            continue;
        }

        const snippet = normalizeWhitespace(decode(
            $container.find('p.content, .content, .result-content, .result-snippet').first().text() || '',
        ));

        seenUrls.add(url);
        results.push({ title, url, snippet });
    }

    return results;
}

function normalizeSearxngApiResults(rawRows = [], maxResults = 8) {
    if (!Array.isArray(rawRows)) {
        return [];
    }

    const results = [];
    const seenUrls = new Set();
    for (const row of rawRows) {
        if (results.length >= maxResults) {
            break;
        }

        const title = normalizeWhitespace(row?.title || '');
        const url = normalizeWhitespace(row?.url || '');
        const snippet = normalizeWhitespace(row?.content || row?.snippet || '');
        if (!title || !url || seenUrls.has(url)) {
            continue;
        }

        let protocol = '';
        try {
            protocol = new URL(url).protocol;
        } catch {
            protocol = '';
        }

        if (protocol !== 'http:' && protocol !== 'https:') {
            continue;
        }

        seenUrls.add(url);
        results.push({ title, url, snippet });
    }

    return results;
}

function normalizeBraveApiResults(rawRows = [], maxResults = 8) {
    if (!Array.isArray(rawRows)) {
        return [];
    }

    const results = [];
    const seenUrls = new Set();
    for (const row of rawRows) {
        if (results.length >= maxResults) {
            break;
        }

        const title = normalizeWhitespace(row?.title || '');
        const url = normalizeWhitespace(row?.url || '');
        const snippet = normalizeWhitespace(row?.description || row?.snippet || '');
        if (!title || !url || seenUrls.has(url)) {
            continue;
        }

        let protocol = '';
        try {
            protocol = new URL(url).protocol;
        } catch {
            protocol = '';
        }

        if (protocol !== 'http:' && protocol !== 'https:') {
            continue;
        }

        seenUrls.add(url);
        results.push({ title, url, snippet });
    }

    return results;
}

const TIME_RANGE_TBS = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };

function normalizeApiResults(rawRows = [], accessors = {}, maxResults = 8) {
    if (!Array.isArray(rawRows)) {
        return [];
    }

    const pick = (row, accessor) => (typeof accessor === 'function' ? accessor(row) : row?.[accessor]);

    const results = [];
    const seenUrls = new Set();
    for (const row of rawRows) {
        if (results.length >= maxResults) {
            break;
        }

        const title = normalizeWhitespace(pick(row, accessors.title) || '');
        const url = normalizeWhitespace(pick(row, accessors.url) || '');
        const snippet = normalizeWhitespace(pick(row, accessors.snippet) || '');
        if (!title || !url || seenUrls.has(url)) {
            continue;
        }

        let protocol = '';
        try {
            protocol = new URL(url).protocol;
        } catch {
            protocol = '';
        }

        if (protocol !== 'http:' && protocol !== 'https:') {
            continue;
        }

        seenUrls.add(url);
        results.push({ title, url, snippet });
    }

    return results;
}

function buildTavilyRequest({ query, maxResults, safeSearch, timeRange, options = {}, apiKey, raw = false }) {
    const searchDepth = options.searchDepth || 'basic';
    const body = {
        query,
        api_key: apiKey,
        search_depth: searchDepth,
        topic: options.topic || 'general',
        include_answer: options.includeAnswer === 'off' ? false : (options.includeAnswer || false),
        include_raw_content: false,
        include_images: Boolean(options.includeImages),
        include_image_descriptions: false,
        include_domains: [],
        exclude_domains: [],
        max_results: maxResults,
    };
    if (timeRange) {
        body.time_range = timeRange;
    }
    if (!raw && searchDepth !== 'fast' && searchDepth !== 'ultra-fast') {
        body.safe_search = Boolean(safeSearch) && safeSearch !== 'off';
    }
    return {
        url: 'https://api.tavily.com/search',
        init: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        },
    };
}

function normalizeTavilyResults(raw, maxResults = 8) {
    return normalizeApiResults(raw?.results, { title: 'title', url: 'url', snippet: 'content' }, maxResults);
}

function buildExaRequest({ query, maxResults, safeSearch, region, options = {}, apiKey }) {
    const body = {
        query,
        type: options.searchType || 'auto',
        numResults: maxResults,
    };
    if (options.category) {
        body.category = options.category;
    }
    const userLocation = region || options.region || '';
    if (userLocation) {
        body.userLocation = userLocation;
    }
    if (options.contents === 'highlights') {
        body.contents = { highlights: true };
    } else if (options.contents === 'text') {
        body.contents = { text: true };
    }
    if (safeSearch && safeSearch !== 'off') {
        body.moderation = true;
    }
    return {
        url: 'https://api.exa.ai/search',
        init: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
            body: JSON.stringify(body),
        },
    };
}

function normalizeExaResults(raw, maxResults = 8) {
    return normalizeApiResults(raw?.results, {
        title: 'title',
        url: 'url',
        snippet: (row) => (Array.isArray(row?.highlights) ? row.highlights.join(' ') : (row?.text || '')),
    }, maxResults);
}

function buildSerperRequest({ query, maxResults, timeRange, region, options = {}, apiKey, raw = false, hasExplicitMaxResults = false }) {
    const resultType = options.resultType || 'web';
    const path = resultType === 'news' ? '/news' : (resultType === 'images' ? '/images' : '/search');
    const body = { q: query };
    if (!raw || hasExplicitMaxResults) {
        body.num = maxResults;
    }
    const country = region || options.region || '';
    if (country) {
        body.gl = country;
    }
    if (options.language) {
        body.hl = options.language;
    }
    if (TIME_RANGE_TBS[timeRange]) {
        body.tbs = TIME_RANGE_TBS[timeRange];
    }
    return {
        url: `https://google.serper.dev${path}`,
        init: {
            method: 'POST',
            headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        },
    };
}

function normalizeSerperResults(raw, maxResults = 8, resultType = 'web') {
    const rows = resultType === 'news' ? raw?.news : raw?.organic;
    return normalizeApiResults(rows, { title: 'title', url: 'link', snippet: 'snippet' }, maxResults);
}

function buildSerpapiRequest({ query, maxResults, safeSearch, timeRange, region, options = {}, apiKey, raw = false }) {
    const url = new URL('https://serpapi.com/search.json');
    url.searchParams.set('engine', 'google');
    url.searchParams.set('q', query);
    url.searchParams.set('api_key', apiKey);
    if (options.resultType === 'news') {
        url.searchParams.set('tbm', 'nws');
    }
    const country = region || options.region || '';
    if (country) {
        url.searchParams.set('gl', country);
    }
    if (options.language) {
        url.searchParams.set('hl', options.language);
    }
    if (TIME_RANGE_TBS[timeRange]) {
        url.searchParams.set('tbs', TIME_RANGE_TBS[timeRange]);
    }
    if (!raw && safeSearch && safeSearch !== 'off') {
        url.searchParams.set('safe', 'active');
    }
    return { url: url.toString(), init: { method: 'GET' } };
}

function normalizeSerpapiResults(raw, maxResults = 8, resultType = 'web') {
    const rows = resultType === 'news' ? raw?.news_results : raw?.organic_results;
    return normalizeApiResults(rows, { title: 'title', url: 'link', snippet: 'snippet' }, maxResults);
}

function buildZaiRequest({ query, maxResults, options = {}, apiKey, raw = false, hasExplicitMaxResults = false }) {
    const body = {
        search_engine: 'search-prime',
        search_query: query,
    };
    if (!raw || hasExplicitMaxResults) {
        body.count = maxResults;
    }
    if (options.recency && options.recency !== 'noLimit') {
        body.search_recency_filter = options.recency;
    }
    return {
        url: 'https://api.z.ai/api/paas/v4/web_search',
        init: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify(body),
        },
    };
}

function normalizeZaiResults(raw, maxResults = 8) {
    return normalizeApiResults(raw?.search_result, { title: 'title', url: 'link', snippet: 'content' }, maxResults);
}

function buildDeepseekRequest({ query, maxResults, apiKey }) {
    return {
        url: 'https://api.deepseek.com/v1/tools/search',
        init: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify({ query, count: maxResults }),
        },
    };
}

function normalizeDeepseekResults(raw, maxResults = 8) {
    return normalizeApiResults(raw?.results, {
        title: 'title',
        url: 'url',
        snippet: (row) => row?.summary || row?.snippet || '',
    }, maxResults);
}

async function fetchDdgResults({ query, maxResults, safeSearch, timeRange, region, signal = null }) {
    const safeSearchMap = { off: '-2', moderate: '-1', strict: '1' };
    const timeRangeMap = { day: 'd', week: 'w', month: 'm', year: 'y' };
    const searchUrl = new URL('https://duckduckgo.com/html/');
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('kp', safeSearchMap[safeSearch] || '-1');
    if (region) {
        searchUrl.searchParams.set('kl', region);
    }
    if (timeRangeMap[timeRange]) {
        searchUrl.searchParams.set('df', timeRangeMap[timeRange]);
    }
    const result = await fetch(searchUrl, { headers: visitHeaders, ...(signal ? { signal } : {}) });
    if (!result.ok) {
        const text = await readErrorBodySafe(result, signal);
        throw new HttpError(502, `DDG request failed: ${result.statusText} ${text}`.trim());
    }
    return parseDuckDuckGoHtml(await readResponseText(result, { signal }), maxResults);
}

async function fetchBraveResults({ query, maxResults, safeSearch, timeRange, apiKey, signal = null }) {
    const safeSearchMap = { off: 'off', moderate: 'moderate', strict: 'strict' };
    const freshnessMap = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
    const searchUrl = new URL('https://api.search.brave.com/res/v1/web/search');
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('count', String(maxResults));
    searchUrl.searchParams.set('safesearch', safeSearchMap[safeSearch] || 'moderate');
    if (freshnessMap[timeRange]) {
        searchUrl.searchParams.set('freshness', freshnessMap[timeRange]);
    }
    const raw = await fetchProviderJson(searchUrl, {
        headers: { 'Accept': 'application/json', 'Accept-Encoding': 'gzip', 'X-Subscription-Token': apiKey },
    }, 'Brave Search', signal);
    return normalizeBraveApiResults(raw?.web?.results, maxResults);
}

async function fetchSearxngResults({ query, maxResults, safeSearch, timeRange, options = {}, signal = null }) {
    const baseUrl = normalizeWhitespace(options.baseUrl || '');
    if (!baseUrl) {
        throw new HttpError(400, 'SearXNG instance URL is required.');
    }
    const safeSearchMap = { off: '0', moderate: '1', strict: '2' };
    const timeRangeMap = { day: 'day', week: 'week', month: 'month', year: 'year' };
    let normalizedBaseUrl = '';
    try {
        normalizedBaseUrl = requireCustomSearchUrl(baseUrl).toString();
    } catch {
        throw new HttpError(400, 'Invalid SearXNG instance URL.');
    }
    const buildUrl = ({ json = false } = {}) => {
        const url = new URL('/search', normalizedBaseUrl);
        url.searchParams.set('q', query);
        if (safeSearchMap[safeSearch]) {
            url.searchParams.set('safesearch', safeSearchMap[safeSearch]);
        }
        if (timeRangeMap[timeRange]) {
            url.searchParams.set('time_range', timeRangeMap[timeRange]);
        }
        if (json) {
            url.searchParams.set('format', 'json');
        }
        return url;
    };
    const jsonResult = await fetch(buildUrl({ json: true }), {
        headers: { ...visitHeaders, 'Accept': 'application/json' },
        ...(signal ? { signal } : {}),
    });
    if (jsonResult.ok && String(jsonResult.headers.get('content-type') || '').includes('application/json')) {
        return normalizeSearxngApiResults((await readResponseJson(jsonResult, { signal }))?.results, maxResults);
    }
    destroyResponseBody(jsonResult);
    const searchResult = await fetch(buildUrl(), {
        headers: visitHeaders,
        ...(signal ? { signal } : {}),
    });
    if (!searchResult.ok) {
        const text = await readErrorBodySafe(searchResult, signal);
        throw new HttpError(502, `SearXNG request failed: ${searchResult.statusText} ${text}`.trim());
    }
    return parseSearxngHtml(await readResponseText(searchResult, { signal }), normalizedBaseUrl, maxResults);
}

const SEARCH_ADAPTERS = {
    ddg: {
        async execute(ctx) {
            return { raw: null, results: await fetchDdgResults(ctx) };
        },
    },
    searxng: {
        async execute(ctx) {
            return { raw: null, results: await fetchSearxngResults(ctx) };
        },
    },
    brave: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.BRAVE_SEARCH, { required: true });
            return { raw: null, results: await fetchBraveResults({ ...ctx, apiKey }) };
        },
    },
    tavily: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.TAVILY, { required: true });
            const { url, init } = buildTavilyRequest({ ...ctx, apiKey });
            const raw = await fetchProviderJson(url, init, 'Tavily', ctx.signal);
            return { raw, results: normalizeTavilyResults(raw, ctx.maxResults) };
        },
    },
    exa: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.EXA, { required: true });
            const { url, init } = buildExaRequest({ ...ctx, apiKey });
            const raw = await fetchProviderJson(url, init, 'Exa', ctx.signal);
            return { raw, results: normalizeExaResults(raw, ctx.maxResults) };
        },
    },
    serper: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.SERPER, { required: true });
            const { url, init } = buildSerperRequest({ ...ctx, apiKey });
            const raw = await fetchProviderJson(url, init, 'Serper', ctx.signal);
            return { raw, results: normalizeSerperResults(raw, ctx.maxResults, ctx.options?.resultType || 'web') };
        },
    },
    serpapi: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.SERPAPI, { required: true });
            const { url, init } = buildSerpapiRequest({ ...ctx, apiKey });
            const raw = await fetchProviderJson(url, init, 'SerpApi', ctx.signal);
            return { raw, results: normalizeSerpapiResults(raw, ctx.maxResults, ctx.options?.resultType || 'web') };
        },
    },
    zai: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.ZAI_SEARCH, { required: true });
            const { url, init } = buildZaiRequest({ ...ctx, apiKey });
            const raw = await fetchProviderJson(url, init, 'Z.AI', ctx.signal);
            return { raw, results: normalizeZaiResults(raw, ctx.maxResults) };
        },
    },
    deepseek: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.DEEPSEEK_SEARCH, { required: true });
            const { url, init } = buildDeepseekRequest({ ...ctx, apiKey });
            const raw = await fetchProviderJson(url, init, 'DeepSeek Search', ctx.signal);
            return { raw: null, results: normalizeDeepseekResults(raw, ctx.maxResults) };
        },
    },
};

export const SEARCH_PROVIDER_IDS = Object.keys(SEARCH_ADAPTERS);

function summarizeVisitErrorBody(text, maxChars = 240) {
    const normalized = decodeHtmlFragment(text || '');
    if (!normalized) {
        return '';
    }
    if (normalized.length <= maxChars) {
        return normalized;
    }
    return `${normalized.slice(0, maxChars - 3).trim()}...`;
}

function isHtmlLikeContentType(contentType = '') {
    const normalized = String(contentType || '').toLowerCase();
    return normalized.includes('text/html') || normalized.includes('application/xhtml+xml');
}

function escapeHtml(text) {
    return String(text || '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll('\'', '&#39;');
}

function validateVisitUrl(url) {
    const urlObj = new URL(url);

    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
        throw new Error('Invalid protocol');
    }

    if (urlObj.username || urlObj.password) {
        throw new Error('URLs containing embedded credentials are not allowed');
    }

    return urlObj;
}

function extractJinaReaderField(text, label, endLabels = []) {
    const source = String(text || '').replace(/\r\n/g, '\n');
    const startMarker = `${label}:`;
    const startIndex = source.indexOf(startMarker);

    if (startIndex === -1) {
        return '';
    }

    const valueStart = startIndex + startMarker.length;
    let valueEnd = source.length;

    for (const endLabel of endLabels) {
        const endIndex = source.indexOf(`${endLabel}:`, valueStart);
        if (endIndex !== -1 && endIndex < valueEnd) {
            valueEnd = endIndex;
        }
    }

    return source.slice(valueStart, valueEnd).trim();
}

function parseJinaReaderPayload(text) {
    const source = String(text || '').replace(/\r\n/g, '\n').trim();
    const title = normalizeWhitespace(extractJinaReaderField(source, 'Title', ['URL Source', 'Published Time', 'Warning', 'Markdown Content']));
    const content = extractJinaReaderField(source, 'Markdown Content').trim() || source;
    return { title, content };
}

function renderReaderHtml(title, content) {
    const normalizedTitle = normalizeWhitespace(title) || 'Visited Page';
    const normalizedContent = String(content || '').trim();

    return [
        '<!doctype html>',
        '<html>',
        '<head>',
        '  <meta charset="utf-8" />',
        `  <title>${escapeHtml(normalizedTitle)}</title>`,
        '</head>',
        '<body>',
        `  <pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(normalizedContent)}</pre>`,
        '</body>',
        '</html>',
    ].join('\n');
}

async function fetchViaJinaReader(url, { signal = null } = {}) {
    const readerUrl = `https://r.jina.ai/${url}`;
    const result = await fetch(readerUrl, {
        headers: {
            'Accept': 'text/plain, text/markdown;q=0.9, */*;q=0.1',
            'User-Agent': visitHeaders['User-Agent'],
        },
        ...(signal ? { signal } : {}),
    });

    if (!result.ok) {
        const bodyText = await readErrorBodySafe(result, signal);
        const bodySummary = summarizeVisitErrorBody(bodyText);
        const message = bodySummary
            ? `Jina Reader failed: upstream returned ${result.status} ${result.statusText}. ${bodySummary}`
            : `Jina Reader failed: upstream returned ${result.status} ${result.statusText}.`;
        throw new Error(message);
    }

    const text = await readResponseText(result, { signal });
    const parsed = parseJinaReaderPayload(text);
    const content = String(parsed.content || '').trim();

    if (!content) {
        throw new Error('Jina Reader returned empty content.');
    }

    return {
        title: parsed.title,
        content,
    };
}

/**
 * Extract the transcript of a YouTube video
 * @param {string} videoPageBody HTML of the video page
 * @param {string} lang Language code
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<string>} Transcript text
 */
async function extractTranscript(videoPageBody, lang, { signal = null } = {}) {
    const RE_XML_TRANSCRIPT = /<text start="([^"]*)" dur="([^"]*)">([^<]*)<\/text>/g;
    const splittedHTML = videoPageBody.split('"captions":');

    if (splittedHTML.length <= 1) {
        if (videoPageBody.includes('class="g-recaptcha"')) {
            throw new Error('Too many requests');
        }
        if (!videoPageBody.includes('"playabilityStatus":')) {
            throw new Error('Video is not available');
        }
        throw new Error('Transcript not available');
    }

    const captions = (() => {
        try {
            return JSON.parse(splittedHTML[1].split(',"videoDetails')[0].replace('\n', ''));
        } catch (e) {
            return undefined;
        }
    })()?.playerCaptionsTracklistRenderer;

    if (!captions) {
        throw new Error('Transcript disabled');
    }

    if (!('captionTracks' in captions)) {
        throw new Error('Transcript not available');
    }

    if (lang && !captions.captionTracks.some(track => track.languageCode === lang)) {
        throw new Error('Transcript not available in this language');
    }

    const transcriptURL = (lang ? captions.captionTracks.find(track => track.languageCode === lang) : captions.captionTracks[0]).baseUrl;
    const transcriptResponse = await fetch(transcriptURL, {
        headers: {
            ...(lang && { 'Accept-Language': lang }),
            'User-Agent': visitHeaders['User-Agent'],
        },
        ...(signal ? { signal } : {}),
    });

    if (!transcriptResponse.ok) {
        destroyResponseBody(transcriptResponse);
        throw new Error('Transcript request failed');
    }

    const transcriptBody = await readResponseText(transcriptResponse, { signal });
    const results = [...transcriptBody.matchAll(RE_XML_TRANSCRIPT)];
    const transcript = results.map((result) => ({
        text: result[3],
        duration: parseFloat(result[2]),
        offset: parseFloat(result[1]),
        lang: lang ?? captions.captionTracks[0].languageCode,
    }));
    // The text is double-encoded
    const transcriptText = transcript.map((line) => decode(decode(line.text))).join(' ');
    return transcriptText;
}

function normalizeMaxResults(value) {
    return Math.max(1, Math.floor(Number(value ?? 8) || 8));
}

function buildSearchContext(request, { query, provider, raw = false, signal = null }) {
    const body = request.body || {};
    return {
        provider,
        query,
        maxResults: normalizeMaxResults(body.max_results ?? body.maxResults ?? 8),
        safeSearch: String(body.safe_search ?? body.safeSearch ?? 'moderate').trim().toLowerCase(),
        timeRange: String(body.time_range ?? body.timeRange ?? '').trim().toLowerCase(),
        region: String(body.region || '').trim(),
        options: body.options && typeof body.options === 'object' ? body.options : {},
        directories: request.user?.directories,
        request,
        raw,
        hasExplicitMaxResults: body.max_results != null || body.maxResults != null,
        signal,
    };
}

router.post('/query', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const provider = String(request.body.provider || '').trim().toLowerCase();
        const adapter = SEARCH_ADAPTERS[provider];
        if (!adapter) {
            return response.status(400).send(`Unknown provider: ${provider}`);
        }
        const query = String(request.body.query || '').trim();
        if (!query) {
            return response.status(400).send('Query is required');
        }
        const ctx = buildSearchContext(request, { query, provider, signal });
        const { results } = await adapter.execute(ctx);
        return response.json({
            provider,
            query,
            result_count: results.length,
            results,
        });
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        const safeError = redactError(error);
        console.error('Search query failed', safeError);
        return response.status(safeError?.status || 500).send(safeError?.message || 'Search failed');
    } finally {
        cleanup();
    }
});

router.post('/serpapi', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const query = String(request.body.query || '').trim();
        if (!query) {
            return response.sendStatus(400);
        }
        const ctx = buildSearchContext(request, { query, provider: 'serpapi', raw: true, signal });
        const { raw } = await SEARCH_ADAPTERS.serpapi.execute(ctx);
        return response.json(raw);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        const safeError = redactError(error);
        return response.status(safeError?.status || 500).send(safeError?.message || '');
    } finally {
        cleanup();
    }
});

router.post('/ddg', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const query = String(request.body.query || '').trim();
        if (!query) {
            return response.sendStatus(400);
        }
        const ctx = buildSearchContext(request, { query, provider: 'ddg', signal });
        const { results } = await SEARCH_ADAPTERS.ddg.execute(ctx);
        return response.json({
            provider: 'ddg',
            query,
            result_count: results.length,
            results,
        });
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        if (error instanceof ResponseBodyTooLargeError) {
            return response.status(error.status).send(error.message);
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

/**
 * Get the transcript of a YouTube video
 * @copyright https://github.com/Kakulukian/youtube-transcript (MIT License)
 */
router.post('/transcript', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const id = request.body.id;
        const lang = request.body.lang;
        const json = request.body.json;

        if (!id) {
            console.error('Id is required for /transcript');
            return response.sendStatus(400);
        }

        const videoPageResponse = await fetch(`https://www.youtube.com/watch?v=${id}`, {
            headers: {
                ...(lang && { 'Accept-Language': lang }),
                'User-Agent': visitHeaders['User-Agent'],
            },
            signal,
        });

        const videoPageBody = await readResponseText(videoPageResponse, { signal });

        try {
            const transcriptText = await extractTranscript(videoPageBody, lang, { signal });
            return json
                ? response.json({ transcript: transcriptText, html: videoPageBody })
                : response.send(transcriptText);
        } catch (error) {
            if (signal.aborted || isAbortError(error) || error instanceof ResponseBodyTooLargeError) {
                throw error;
            }
            if (json) {
                return response.json({ html: videoPageBody, transcript: '' });
            }
            throw error;
        }
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        if (error instanceof ResponseBodyTooLargeError) {
            return response.status(error.status).send(error.message);
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

router.post('/searxng', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const { baseUrl, query, preferences, categories } = request.body;

        if (!baseUrl || !query) {
            console.error('Missing required parameters for /searxng');
            return response.sendStatus(400);
        }

        console.debug('SearXNG query', baseUrl, query);

        const mainPageUrl = requireCustomSearchUrl(baseUrl);
        const mainPageRequest = await fetch(mainPageUrl, { headers: visitHeaders, signal });

        if (!mainPageRequest.ok) {
            destroyResponseBody(mainPageRequest);
            console.error('SearXNG request failed', mainPageRequest.statusText);
            return response.sendStatus(500);
        }

        const mainPageText = await readResponseText(mainPageRequest, { signal });
        const clientHref = mainPageText.match(/href="(\/client.+\.css)"/)?.[1];

        if (clientHref) {
            const clientUrl = new URL(clientHref, mainPageUrl);
            if (clientUrl.origin === mainPageUrl.origin) {
                const clientRes = await fetch(clientUrl, { headers: visitHeaders, signal });
                destroyResponseBody(clientRes);
            }
        }

        const searchUrl = new URL('/search', mainPageUrl);
        const searchParams = new URLSearchParams();
        searchParams.append('q', query);
        if (preferences) {
            searchParams.append('preferences', preferences);
        }
        if (categories) {
            searchParams.append('categories', categories);
        }
        searchUrl.search = searchParams.toString();

        const searchResult = await fetch(searchUrl, { headers: visitHeaders, signal });

        if (!searchResult.ok) {
            const text = await readErrorBodySafe(searchResult, signal);
            console.error('SearXNG request failed', searchResult.statusText, text);
            return response.sendStatus(500);
        }

        const data = await readResponseText(searchResult, { signal });
        return response.send(data);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        if (error instanceof HttpError || error instanceof ProbeError || error instanceof ResponseBodyTooLargeError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error('SearXNG request failed', error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

router.post('/tavily', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const query = String(request.body.query || '').trim();
        if (!query) {
            return response.sendStatus(400);
        }
        const ctx = buildSearchContext(request, { query, provider: 'tavily', raw: true, signal });
        ctx.options = { ...ctx.options, includeAnswer: true, includeImages: Boolean(request.body.include_images) };
        ctx.maxResults = normalizeMaxResults(request.body.max_results ?? request.body.maxResults ?? 10);
        const { raw } = await SEARCH_ADAPTERS.tavily.execute(ctx);
        return response.json(raw);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        return response.status(error?.status || 500).send(error?.message || '');
    } finally {
        cleanup();
    }
});

router.post('/koboldcpp', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const { query, url } = request.body;

        if (!url) {
            console.error('No URL provided for KoboldCpp search');
            return response.sendStatus(400);
        }

        console.debug('KoboldCpp search query', query);

        const rawUrl = String(url).trim();
        const baseUrl = trimV1(rawUrl);
        requireCustomSearchUrl(baseUrl);
        // This route only serves KoboldCpp, so only its key may be attached.
        const strictSecretId = request.body?.strict_secret_id === true || request.body?.strict_secret_id === 'true';

        const args = {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ q: query }),
            signal,
        };

        setAdditionalHeadersByType(args.headers, TEXTGEN_TYPES.KOBOLDCPP, baseUrl, request.user.directories, parseRequestedSecretId(request), strictSecretId);
        const result = await fetch(`${baseUrl}/api/extra/websearch`, args);

        if (!result.ok) {
            const text = await readErrorBodySafe(result, signal);
            console.error('KoboldCpp request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        const data = await readResponseJson(result, { signal });
        console.debug('KoboldCpp search response', data);
        return response.json(data);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        if (error instanceof HttpError || error instanceof ResponseBodyTooLargeError) {
            return response.status(error.status).json({ error: error.message });
        }
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

router.post('/serper', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const query = String(request.body.query || '').trim();
        if (!query) {
            return response.sendStatus(400);
        }
        const ctx = buildSearchContext(request, { query, provider: 'serper', raw: true, signal });
        if (request.body.images) {
            ctx.options = { ...ctx.options, resultType: 'images' };
        }
        const { raw } = await SEARCH_ADAPTERS.serper.execute(ctx);
        return response.json(raw);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        return response.status(error?.status || 500).send(error?.message || '');
    } finally {
        cleanup();
    }
});

router.post('/brave', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const query = String(request.body.query || '').trim();
        if (!query) {
            return response.sendStatus(400);
        }
        const ctx = buildSearchContext(request, { query, provider: 'brave', signal });
        const { results } = await SEARCH_ADAPTERS.brave.execute(ctx);
        return response.json({
            provider: 'brave',
            query,
            result_count: results.length,
            results,
        });
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        return response.status(error?.status || 500).send(error?.message || '');
    } finally {
        cleanup();
    }
});

router.post('/zai', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const query = String(request.body.query || '').trim();
        if (!query) {
            return response.sendStatus(400);
        }
        const ctx = buildSearchContext(request, { query, provider: 'zai', raw: true, signal });
        const { raw } = await SEARCH_ADAPTERS.zai.execute(ctx);
        return response.json(raw);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        return response.status(error?.status || 500).send(error?.message || '');
    } finally {
        cleanup();
    }
});

router.post('/visit', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const url = request.body.url;
        const html = Boolean(request.body.html ?? true);
        const reader = String(request.body.reader || '').trim().toLowerCase();

        if (!url) {
            console.error('No url provided for /visit');
            return response.sendStatus(400);
        }

        try {
            validateVisitUrl(url);
        } catch (error) {
            const reason = summarizeVisitErrorBody(error?.message || '') || 'Invalid URL';
            console.error('Invalid url provided for /visit', url, reason);
            return response.status(400).send(`Invalid URL: ${reason}`);
        }

        console.info('Visiting web URL', url);

        let jinaFallbackWarning = '';
        if (reader === 'jina') {
            try {
                const readerResult = await fetchViaJinaReader(url, { signal });

                if (html) {
                    response.setHeader('Content-Type', 'text/html; charset=utf-8');
                    return response.send(renderReaderHtml(readerResult.title, readerResult.content));
                }

                response.setHeader('Content-Type', 'text/plain; charset=utf-8');
                return response.send(readerResult.content);
            } catch (error) {
                if (signal.aborted || isAbortError(error)) {
                    throw error;
                }
                const rawReason = summarizeVisitErrorBody(error?.message || '') || 'Jina Reader request failed';
                jinaFallbackWarning = rawReason.replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7E]/g, '').trim() || 'Jina Reader request failed';
                console.warn('Jina Reader request failed, falling back to direct visit', rawReason);
            }
        }

        // The URL checks above only guard the literal input. The agent enforces the actual network
        // boundary: it blocks connections to private addresses after DNS resolution, on every redirect
        // hop, and pins the connection to the validated IP to prevent DNS rebinding.
        const result = await fetch(url, { headers: visitHeaders, agent: getUntrustedRequestAgent(), signal });

        if (!result.ok) {
            const bodyText = await readErrorBodySafe(result, signal);
            const bodySummary = summarizeVisitErrorBody(bodyText);
            const message = bodySummary
                ? `Visit failed: upstream returned ${result.status} ${result.statusText}. ${bodySummary}`
                : `Visit failed: upstream returned ${result.status} ${result.statusText}.`;
            console.error(message);
            const status = result.status >= 500 ? 502 : result.status;
            return response.status(status).send(message);
        }

        if (jinaFallbackWarning) {
            response.setHeader('X-Luker-Visit-Mode', 'direct-fallback');
            response.setHeader('X-Luker-Visit-Reader-Warning', jinaFallbackWarning);
        }

        const contentType = String(result.headers.get('content-type'));

        if (html) {
            if (!isHtmlLikeContentType(contentType)) {
                destroyResponseBody(result);
                const message = `Visit failed: upstream content-type is ${contentType || 'unknown'}, expected HTML.`;
                console.error(message);
                return response.status(415).send(message);
            }

            const text = await readResponseText(result, { signal });
            return response.send(text);
        }

        response.setHeader('Content-Type', contentType || 'application/octet-stream');
        const buffer = await readResponseBuffer(result, { signal });
        return response.send(buffer);
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        console.error(error);
        if (error instanceof ResponseBodyTooLargeError) {
            return response.status(error.status).send(`Visit request failed: ${error.message}`);
        }
        const message = summarizeVisitErrorBody(error?.message || '') || 'Visit request failed.';
        const isTimeout = String(error?.type || '').toLowerCase() === 'request-timeout' || /timeout/i.test(String(error?.message || ''));
        return response.status(isTimeout ? 504 : 502).send(`Visit request failed: ${message}`);
    } finally {
        cleanup();
    }
});

const IMAGE_SEARCH_UNSUPPORTED_PROVIDER_IDS = new Set(['exa', 'zai', 'deepseek']);

function isValidHttpUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function normalizeImageSearchRows(rawRows = [], accessors = {}, maxResults = 8, source = '') {
    if (!Array.isArray(rawRows)) {
        return [];
    }
    const pick = (row, accessor) => (typeof accessor === 'function' ? accessor(row) : row?.[accessor]);
    const results = [];
    const seen = new Set();

    for (const row of rawRows) {
        if (results.length >= maxResults) {
            break;
        }
        const imageUrl = normalizeWhitespace(pick(row, accessors.imageUrl) || '');
        if (!imageUrl || seen.has(imageUrl) || !isValidHttpUrl(imageUrl)) {
            continue;
        }
        const thumbnailCandidate = normalizeWhitespace(pick(row, accessors.thumbnailUrl) || '');
        const thumbnailUrl = isValidHttpUrl(thumbnailCandidate) ? thumbnailCandidate : imageUrl;
        const pageCandidate = normalizeWhitespace(pick(row, accessors.pageUrl) || '');
        const pageUrl = isValidHttpUrl(pageCandidate) ? pageCandidate : '';
        const title = normalizeWhitespace(pick(row, accessors.title) || '') || imageUrl;
        const rawW = Number(pick(row, accessors.width));
        const rawH = Number(pick(row, accessors.height));

        seen.add(imageUrl);
        results.push({
            title,
            imageUrl,
            thumbnailUrl,
            pageUrl,
            ...(Number.isFinite(rawW) && rawW > 0 ? { width: Math.round(rawW) } : {}),
            ...(Number.isFinite(rawH) && rawH > 0 ? { height: Math.round(rawH) } : {}),
            ...(source ? { source } : {}),
        });
    }
    return results;
}

async function fetchDdgImageResults({ query, maxResults, safeSearch, region, signal = null }) {
    const landingUrl = new URL('https://duckduckgo.com/');
    landingUrl.searchParams.set('q', query);
    landingUrl.searchParams.set('iax', 'images');
    landingUrl.searchParams.set('ia', 'images');
    const landingRes = await fetch(landingUrl, { headers: visitHeaders, ...(signal ? { signal } : {}) });
    if (!landingRes.ok) {
        destroyResponseBody(landingRes);
        throw new HttpError(502, `DuckDuckGo image token request failed (${landingRes.status}).`);
    }
    const landingHtml = await readResponseText(landingRes, { signal });
    const vqdMatch = /vqd=['"]?([0-9]+-[0-9a-zA-Z_-]+)['"]?/.exec(landingHtml);
    if (!vqdMatch) {
        throw new HttpError(502, 'DuckDuckGo image search did not return a query token.');
    }

    const safeMap = { off: '-1', moderate: '1', strict: '1' };
    const imageApiUrl = new URL('https://duckduckgo.com/i.js');
    imageApiUrl.searchParams.set('l', region || 'us-en');
    imageApiUrl.searchParams.set('o', 'json');
    imageApiUrl.searchParams.set('q', query);
    imageApiUrl.searchParams.set('vqd', vqdMatch[1]);
    imageApiUrl.searchParams.set('p', safeMap[safeSearch] || '1');

    const raw = await fetchProviderJson(imageApiUrl, {
        headers: { ...visitHeaders, 'Accept': 'application/json', 'Referer': 'https://duckduckgo.com/' },
    }, 'DuckDuckGo Images', signal);

    return normalizeImageSearchRows(raw?.results, {
        title: 'title',
        imageUrl: 'image',
        thumbnailUrl: 'thumbnail',
        pageUrl: 'url',
        width: 'width',
        height: 'height',
    }, maxResults, 'ddg');
}

async function fetchBraveImageResults({ query, maxResults, safeSearch, apiKey, signal = null }) {
    const safeSearchMap = { off: 'off', moderate: 'strict', strict: 'strict' };
    const searchUrl = new URL('https://api.search.brave.com/res/v1/images/search');
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('count', String(maxResults));
    searchUrl.searchParams.set('safesearch', safeSearchMap[safeSearch] || 'strict');
    const raw = await fetchProviderJson(searchUrl, {
        headers: { 'Accept': 'application/json', 'Accept-Encoding': 'gzip', 'X-Subscription-Token': apiKey },
    }, 'Brave Images', signal);

    return normalizeImageSearchRows(raw?.results, {
        title: 'title',
        imageUrl: row => row?.properties?.url || row?.thumbnail?.src,
        thumbnailUrl: row => row?.thumbnail?.src || row?.properties?.url,
        pageUrl: 'url',
        width: row => row?.properties?.width,
        height: row => row?.properties?.height,
    }, maxResults, 'brave');
}

async function fetchSearxngImageResults({ query, maxResults, safeSearch, options = {}, signal = null }) {
    const baseUrl = normalizeWhitespace(options.baseUrl || '');
    if (!baseUrl) {
        throw new HttpError(400, 'SearXNG instance URL is required.');
    }
    let normalizedBaseUrl = '';
    try {
        normalizedBaseUrl = requireCustomSearchUrl(baseUrl).toString();
    } catch {
        throw new HttpError(400, 'Invalid SearXNG instance URL.');
    }
    const safeSearchMap = { off: '0', moderate: '1', strict: '2' };
    const url = new URL('/search', normalizedBaseUrl);
    url.searchParams.set('q', query);
    url.searchParams.set('categories', 'images');
    url.searchParams.set('format', 'json');
    if (safeSearchMap[safeSearch]) {
        url.searchParams.set('safesearch', safeSearchMap[safeSearch]);
    }
    const raw = await fetchProviderJson(url, {
        headers: { ...visitHeaders, 'Accept': 'application/json' },
    }, 'SearXNG Images', signal);

    return normalizeImageSearchRows(raw?.results, {
        title: 'title',
        imageUrl: row => resolveRelativeResultUrl(row?.img_src || row?.thumbnail_src || '', normalizedBaseUrl),
        thumbnailUrl: row => resolveRelativeResultUrl(row?.thumbnail_src || row?.img_src || '', normalizedBaseUrl),
        pageUrl: row => resolveRelativeResultUrl(row?.url || '', normalizedBaseUrl),
        width: row => {
            const m = /^(\d+)\s*x\s*(\d+)$/i.exec(String(row?.resolution || '').trim());
            return m ? Number(m[1]) : row?.width;
        },
        height: row => {
            const m = /^(\d+)\s*x\s*(\d+)$/i.exec(String(row?.resolution || '').trim());
            return m ? Number(m[2]) : row?.height;
        },
    }, maxResults, 'searxng');
}

const IMAGE_SEARCH_ADAPTERS = {
    ddg: {
        async execute(ctx) {
            return await fetchDdgImageResults(ctx);
        },
    },
    searxng: {
        async execute(ctx) {
            return await fetchSearxngImageResults(ctx);
        },
    },
    brave: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.BRAVE_SEARCH, { required: true });
            return await fetchBraveImageResults({ ...ctx, apiKey });
        },
    },
    tavily: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.TAVILY, { required: true });
            const { url, init } = buildTavilyRequest({
                ...ctx,
                apiKey,
                options: { ...ctx.options, includeImages: true },
            });
            const parsedBody = JSON.parse(init.body);
            parsedBody.include_images = true;
            parsedBody.include_image_descriptions = true;
            init.body = JSON.stringify(parsedBody);
            const raw = await fetchProviderJson(url, init, 'Tavily Images', ctx.signal);
            const fallbackPageUrl = raw?.results?.[0]?.url || '';
            const rawImages = Array.isArray(raw?.images) ? raw.images : [];
            return normalizeImageSearchRows(rawImages, {
                title: item => (typeof item === 'object' && item?.description ? item.description : ctx.query),
                imageUrl: item => (typeof item === 'string' ? item : item?.url),
                thumbnailUrl: item => (typeof item === 'string' ? item : item?.url),
                pageUrl: () => fallbackPageUrl,
            }, ctx.maxResults, 'tavily');
        },
    },
    serper: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.SERPER, { required: true });
            const { url, init } = buildSerperRequest({
                ...ctx,
                apiKey,
                hasExplicitMaxResults: true,
                options: { ...ctx.options, resultType: 'images' },
            });
            const raw = await fetchProviderJson(url, init, 'Serper Images', ctx.signal);
            return normalizeImageSearchRows(raw?.images, {
                title: 'title',
                imageUrl: 'imageUrl',
                thumbnailUrl: 'thumbnailUrl',
                pageUrl: 'link',
                width: 'imageWidth',
                height: 'imageHeight',
            }, ctx.maxResults, 'serper');
        },
    },
    serpapi: {
        async execute(ctx) {
            const apiKey = resolveRequestSecret(ctx.request, SECRET_KEYS.SERPAPI, { required: true });
            const reqSpec = buildSerpapiRequest({ ...ctx, apiKey });
            const parsedUrl = new URL(reqSpec.url);
            parsedUrl.searchParams.set('engine', 'google_images');
            parsedUrl.searchParams.delete('tbm');
            const raw = await fetchProviderJson(parsedUrl.toString(), reqSpec.init, 'SerpApi Images', ctx.signal);
            return normalizeImageSearchRows(raw?.images_results, {
                title: 'title',
                imageUrl: row => row?.original || row?.thumbnail,
                thumbnailUrl: row => row?.thumbnail || row?.original,
                pageUrl: 'link',
                width: 'original_width',
                height: 'original_height',
            }, ctx.maxResults, 'serpapi');
        },
    },
};

const MIN_CANDIDATE_IMAGE_DIMENSION_PX = 64; // filters <64px UI badges and emoticons from portrait candidate extraction

function pickBestSrcsetCandidate(srcsetRaw) {
    const entries = String(srcsetRaw || '')
        .split(',')
        .map(part => part.trim())
        .filter(Boolean);
    let bestUrl = '';
    let bestScore = -1;
    for (const entry of entries) {
        const tokens = entry.split(/\s+/);
        const candidateUrl = tokens[0] || '';
        if (!candidateUrl || candidateUrl.startsWith('data:')) {
            continue;
        }
        const descriptor = tokens[1] || '1x';
        let score = 1;
        const wMatch = /^(\d+(?:\.\d+)?)w$/i.exec(descriptor);
        const xMatch = /^(\d+(?:\.\d+)?)x$/i.exec(descriptor);
        if (wMatch) {
            score = Number(wMatch[1]) * 100;
        } else if (xMatch) {
            score = Number(xMatch[1]) * 1000;
        }
        if (score >= bestScore) {
            bestScore = score;
            bestUrl = candidateUrl;
        }
    }
    return bestUrl;
}

function upgradeWikiThumbnailUrl(rawUrl) {
    // Convert Fandom/Wikia scaled revision URLs (.../revision/latest/scale-to-width-down/300?cb=...) to full revision URL.
    return String(rawUrl || '').replace(/(\/revision\/latest)\/scale-to-width-down\/\d+/i, '$1');
}

function extractCandidateImagesFromHtml(html, pageUrl) {
    const $ = load(String(html || ''));
    const pageTitle = normalizeWhitespace(
        $('title').first().text()
        || $('meta[property="og:title"]').attr('content')
        || '',
    );

    const images = [];
    const seen = new Set();

    const pushCandidate = ({ rawUrl, alt = '', caption = '', width, height }) => {
        const trimmed = String(rawUrl || '').trim();
        if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('javascript:')) {
            return;
        }
        const resolved = upgradeWikiThumbnailUrl(resolveRelativeResultUrl(trimmed, pageUrl));
        if (!isValidHttpUrl(resolved) || seen.has(resolved)) {
            return;
        }
        const w = Number(width);
        const h = Number(height);
        if ((Number.isFinite(w) && w > 0 && w < MIN_CANDIDATE_IMAGE_DIMENSION_PX)
            || (Number.isFinite(h) && h > 0 && h < MIN_CANDIDATE_IMAGE_DIMENSION_PX)) {
            return;
        }
        seen.add(resolved);
        images.push({
            imageUrl: resolved,
            alt: normalizeWhitespace(alt),
            caption: normalizeWhitespace(caption),
            ...(Number.isFinite(w) && w >= MIN_CANDIDATE_IMAGE_DIMENSION_PX ? { width: Math.round(w) } : {}),
            ...(Number.isFinite(h) && h >= MIN_CANDIDATE_IMAGE_DIMENSION_PX ? { height: Math.round(h) } : {}),
        });
    };

    for (const [selector, label] of [
        ['meta[property="og:image"]', 'og:image'],
        ['meta[name="twitter:image"]', 'twitter:image'],
        ['meta[property="twitter:image"]', 'twitter:image'],
    ]) {
        const metaVal = $(selector).first().attr('content');
        if (metaVal) {
            pushCandidate({ rawUrl: metaVal, alt: '', caption: label });
        }
    }

    const imgElements = [
        ...$('.portable-infobox img, .infobox img, .pi-image img, .thumbinner img').toArray(),
        ...$('img').toArray(),
    ];

    for (const el of imgElements) {
        const $img = $(el);
        const srcsetBest = pickBestSrcsetCandidate($img.attr('srcset') || $img.attr('data-srcset') || '');
        const dataSrc = $img.attr('data-src') || $img.attr('data-original') || '';
        const plainSrc = $img.attr('src') || '';
        const chosenRaw = srcsetBest
            || (plainSrc && !plainSrc.startsWith('data:') ? plainSrc : '')
            || dataSrc;
        if (!chosenRaw) {
            continue;
        }

        const captionText = $img.closest('figure, .pi-item, .thumbinner')
            .find('figcaption, .pi-caption, .thumbcaption')
            .first()
            .text() || '';

        pushCandidate({
            rawUrl: chosenRaw,
            alt: $img.attr('alt') || '',
            caption: captionText,
            width: $img.attr('width'),
            height: $img.attr('height'),
        });
    }

    return {
        pageTitle,
        pageUrl,
        images,
    };
}

router.post('/images', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const provider = String(request.body?.provider || '').trim().toLowerCase();
        if (IMAGE_SEARCH_UNSUPPORTED_PROVIDER_IDS.has(provider)) {
            return response.status(400).json({
                error: `Image search is not supported by provider "${provider}".`,
                code: 'IMAGE_SEARCH_UNSUPPORTED_BY_PROVIDER',
                provider,
            });
        }
        const adapter = IMAGE_SEARCH_ADAPTERS[provider];
        if (!adapter) {
            return response.status(400).json({
                error: `Unknown image search provider: ${provider}`,
                code: 'UNKNOWN_SEARCH_PROVIDER',
            });
        }
        const query = String(request.body?.query || '').trim();
        if (!query) {
            return response.status(400).json({
                error: 'Query is required.',
                code: 'SEARCH_QUERY_REQUIRED',
            });
        }

        const ctx = buildSearchContext(request, { query, provider, signal });
        if (request.body?.baseUrl && !ctx.options.baseUrl) {
            ctx.options = { ...ctx.options, baseUrl: String(request.body.baseUrl).trim() };
        }

        const results = await adapter.execute(ctx);
        return response.json({
            provider,
            query,
            result_count: results.length,
            results,
        });
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        const safeError = redactError(error);
        console.error('Image search failed', safeError);
        return response.status(safeError?.status || 500).json({
            error: safeError?.message || 'Image search failed',
        });
    } finally {
        cleanup();
    }
});

router.post('/page-images', async (request, response) => {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const url = String(request.body?.url || '').trim();
        if (!url) {
            return response.status(400).json({ error: 'URL is required.' });
        }

        try {
            validateVisitUrl(url);
        } catch (error) {
            const reason = summarizeVisitErrorBody(error?.message || '') || 'Invalid URL';
            return response.status(400).json({ error: `Invalid URL: ${reason}` });
        }

        const result = await fetch(url, {
            headers: visitHeaders,
            agent: getUntrustedRequestAgent(),
            signal,
        });

        if (!result.ok) {
            const bodyText = await readErrorBodySafe(result, signal);
            const summary = summarizeVisitErrorBody(bodyText);
            const status = result.status >= 500 ? 502 : result.status;
            return response.status(status).json({
                error: summary
                    ? `Page fetch failed (${result.status} ${result.statusText}): ${summary}`
                    : `Page fetch failed (${result.status} ${result.statusText}).`,
            });
        }

        const contentType = String(result.headers.get('content-type') || '');
        if (!isHtmlLikeContentType(contentType)) {
            destroyResponseBody(result);
            return response.status(415).json({
                error: `Expected HTML content-type, received ${contentType || 'unknown'}.`,
            });
        }

        const html = await readResponseText(result, { signal });
        return response.json(extractCandidateImagesFromHtml(html, url));
    } catch (error) {
        if (signal.aborted || isAbortError(error)) {
            return endAbortedResponse(response);
        }
        console.error('Page image extraction failed', error);
        if (error instanceof ResponseBodyTooLargeError) {
            return response.status(error.status).json({ error: error.message });
        }
        const message = summarizeVisitErrorBody(error?.message || '') || 'Page image extraction failed.';
        return response.status(502).json({ error: message });
    } finally {
        cleanup();
    }
});

export {
    validateVisitUrl,
    extractCandidateImagesFromHtml,
    normalizeApiResults,
    buildTavilyRequest,
    normalizeTavilyResults,
    buildExaRequest,
    normalizeExaResults,
    buildSerperRequest,
    normalizeSerperResults,
    buildSerpapiRequest,
    normalizeSerpapiResults,
    buildZaiRequest,
    normalizeZaiResults,
    buildDeepseekRequest,
    normalizeDeepseekResults,
};
