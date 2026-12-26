/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';
import {
    buildObjectPatchOperations,
    buildObjectPatchOperationsAsync,
} from '../public/scripts/lib/object-patch-worker.js';
import { cloneAsJsonWire } from '../public/scripts/util/json-clone.js';
import { resetResourceReads } from '../public/scripts/resource-read.js';
import { TRANSIENT_SESSION_HEADER } from '../public/scripts/lib/transient-session.js';
import {
    fetchReferenceImage,
    promoteLocalReferenceImage,
} from '../public/scripts/extensions/stable-diffusion/character-sources-client.js';
import {
    CHARACTER_PROFILES_NAMESPACE,
    createCharacterProfileStore,
} from '../public/scripts/extensions/stable-diffusion/character-archive/store.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
globalThis.Response ??= class Response {};
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
    'getPerformanceWatchdog',
    'handleBeforeUnload',
    'isChatTransitionInProgress',
    'isRunningInLukerAndroidApp',
    'isRunningInLukerHarmonyApp',
    'listPresetDocuments',
    'maybeApplyCharacterBoundPreset',
    'readPresetDocument',
    'registerStartupOnboardingPrompt',
    'shouldWarnBeforeUnload',
    'syncAfterBatchLorebooksMutated',
    'wasFirstRunAtBoot',
    'whenFirstRunOnboardingDone',
];

function installJQuery() {
    function jQuery(target) {
        if (typeof target === 'function') return undefined;
        const api = {
            length: 0,
            on: () => api,
            off: () => api,
            val: () => api,
            prop: () => api,
            attr: () => '',
            addClass: () => api,
            removeClass: () => api,
            toggleClass: () => api,
            toggle: () => api,
            show: () => api,
            hide: () => api,
            empty: () => api,
            append: () => api,
            text: () => api,
            each: () => api,
            find: () => api,
            children: () => ({ filter: () => ({ length: 0 }) }),
            trigger: () => api,
        };
        return api;
    }
    jQuery.escapeSelector = (s) => String(s ?? '');
    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
}
installJQuery();

globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};

const emittedEvents = [];

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [{ avatar: 'Alice.png', name: 'Alice', data: { extensions: {} } }],
    this_chid: 0,
    chat: [],
    chat_metadata: {},
    cloneAsJsonWire,
    buildObjectPatchOperations,
    buildObjectPatchOperationsAsync,
    event_types: {
        IMAGE_GENERATION_STARTED: 'image_generation_started',
        IMAGE_GENERATION_ENDED: 'image_generation_ended',
    },
    eventSource: {
        on: jest.fn(),
        off: jest.fn(),
        once: jest.fn(),
        makeFirst: jest.fn(),
        emit: jest.fn(async (evt, ...args) => {
            emittedEvents.push([evt, ...args]);
        }),
    },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompts: {},
    getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-sd' }),
    main_api: 'openai',
    max_context: 4096,
    name1: 'Traveler',
    name2: 'Alice',
    online_status: 'connected',
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: () => {},
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../public/scripts/RossAscends-mods.js');
const {
    extension_settings,
    patchGlobalState,
    setGlobalState,
    updateGlobalState,
} = await import('../public/scripts/extensions.js');
const { saveBase64AsFile } = await import('../public/scripts/utils.js');
const { getActiveActivities } = await import('../public/scripts/activity-guard.js');
const { getContext } = await import('../public/scripts/st-context.js');
globalThis.Luker = { getContext };
await import('../public/scripts/lukerContext.js');
const {
    createIllustrationBridge,
    createImageGenerationService,
} = await import('../public/scripts/extensions/stable-diffusion/index.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

function makeJsonResponse(body, status = 200, statusText = 'OK') {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: {
            get: (key) => (String(key).toLowerCase() === 'content-type' ? 'application/json' : null),
        },
        text: async () => text,
        json: async () => JSON.parse(text),
    };
}

describe('temporary image transport wiring', () => {
    const origFetch = globalThis.fetch;

    beforeEach(() => {
        resetResourceReads();
        emittedEvents.length = 0;
        extension_settings.sd = {
            source: 'togetherai',
            model: 'black-forest-labs/FLUX.1-schnell',
            steps: 4,
            width: 512,
            height: 512,
            seed: -1,
            scale: 7,
            refine_mode: false,
            expand: false,
            translate: false,
            prompt_prefix: '',
            negative_prompt: '',
        };
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.clearAllMocks();
    });

    test('dispatched image backends forward transientSessionId headers on both backend generation and image upload while keeping global activity tracking silent', async () => {
        const requests = [];
        let activeDuringRequest = -1;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            requests.push({ url: String(url), headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
            if (String(url) === '/api/sd/together/generate') {
                activeDuringRequest = getActiveActivities().length;
                return makeJsonResponse({ format: 'png', data: 'aGVsbG8=' });
            }
            if (String(url) === '/api/images/upload') {
                return makeJsonResponse({ path: '/user/images/_sandbox_tmp/generated.png' });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const bridge = createIllustrationBridge();
        const bridgePath = await bridge.generateImage('silver moonlight courtyard', {
            transientSessionId: 'ts_bridge_01',
        });

        expect(bridgePath).toBe('/user/images/_sandbox_tmp/generated.png');
        expect(activeDuringRequest).toBe(0);
        expect(emittedEvents).toEqual([]);
        expect(requests).toHaveLength(2);
        expect(requests[0].url).toBe('/api/sd/together/generate');
        expect(requests[0].headers[TRANSIENT_SESSION_HEADER]).toBe('ts_bridge_01');
        expect(requests[1].url).toBe('/api/images/upload');
        expect(requests[1].headers[TRANSIENT_SESSION_HEADER]).toBe('ts_bridge_01');

        // Image generation service also forwards transientSessionId and suppresses global tracking
        requests.length = 0;
        const service = createImageGenerationService();
        const serviceOut = await service.generate({
            prompt: 'lantern over canal',
            skipPromptPrefix: true,
            transientSessionId: 'ts_service_02',
        });

        expect(serviceOut.imagePath).toBe('/user/images/_sandbox_tmp/generated.png');
        expect(activeDuringRequest).toBe(0);
        expect(emittedEvents).toEqual([]);
        expect(requests[0].headers[TRANSIENT_SESSION_HEADER]).toBe('ts_service_02');
        expect(requests[1].headers[TRANSIENT_SESSION_HEADER]).toBe('ts_service_02');

        // Tracked non-transient generation DOES acquire activity lease and emit start/end lifecycle events
        requests.length = 0;
        await service.generate({
            prompt: 'tracked illustration',
            skipPromptPrefix: true,
        });
        expect(activeDuringRequest).toBe(1);
        expect(getActiveActivities()).toHaveLength(0);
        expect(emittedEvents.map(([evt]) => evt)).toEqual([
            'image_generation_started',
            'image_generation_ended',
        ]);
        expect(requests[0].headers[TRANSIENT_SESSION_HEADER]).toBeUndefined();
    });

    test('global state writes forward transientSessionId through setGlobalState, patchGlobalState, and updateGlobalState', async () => {
        const stateWriteCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const urlStr = String(url);
            if (urlStr === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (urlStr.startsWith('/api/state/get')) {
                return makeJsonResponse({ ok: true, data: { count: 1 } });
            }
            if (urlStr === '/api/state/set' || urlStr === '/api/state/patch') {
                stateWriteCalls.push({ url: urlStr, headers: init.headers || {} });
                return makeJsonResponse({ ok: true, applied: 1, created: false });
            }
            throw new Error(`Unexpected fetch URL: ${urlStr}`);
        });

        const setRes = await setGlobalState('sd_ns', { count: 1 }, { transientSessionId: 'ts_state_set' });
        expect(setRes.ok).toBe(true);

        const patchRes = await patchGlobalState(
            'sd_ns',
            [{ op: 'replace', path: '/count', value: 2 }],
            { transientSessionId: 'ts_state_patch' },
        );
        expect(patchRes.ok).toBe(true);

        const updateRes = await updateGlobalState(
            'sd_ns',
            (cur) => ({ ...cur, count: 3 }),
            { transientSessionId: 'ts_state_update' },
        );
        expect(updateRes.ok).toBe(true);

        expect(stateWriteCalls).toEqual([
            { url: '/api/state/set', headers: expect.objectContaining({ [TRANSIENT_SESSION_HEADER]: 'ts_state_set' }) },
            { url: '/api/state/patch', headers: expect.objectContaining({ [TRANSIENT_SESSION_HEADER]: 'ts_state_patch' }) },
            { url: '/api/state/patch', headers: expect.objectContaining({ [TRANSIENT_SESSION_HEADER]: 'ts_state_update' }) },
        ]);
    });

    test('saveBase64AsFile forwards optional transientSessionId without changing ordinary folder or filename rules', async () => {
        const uploads = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            uploads.push({
                url: String(url),
                headers: init.headers || {},
                body: JSON.parse(init.body),
            });
            return makeJsonResponse({ path: '/user/images/Alice/scene_01.png' });
        });

        const saved = await saveBase64AsFile('aGVsbG8=', 'Alice', 'scene.01', 'png', null, {
            transientSessionId: 'ts_upload_99',
        });

        expect(saved).toBe('/user/images/Alice/scene_01.png');
        expect(uploads).toEqual([
            {
                url: '/api/images/upload',
                headers: expect.objectContaining({
                    'X-CSRF-Token': 'csrf-sd',
                    [TRANSIENT_SESSION_HEADER]: 'ts_upload_99',
                }),
                body: {
                    image: 'aGVsbG8=',
                    format: 'png',
                    ch_name: 'Alice',
                    filename: 'scene_01',
                },
            },
        ]);
    });

    test('reference downloads and local promotions forward staging and transientSessionId ownership', async () => {
        const calls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            calls.push({
                url: String(url),
                headers: init.headers || {},
                body: JSON.parse(init.body),
            });
            return makeJsonResponse({ path: '/user/images/_sandbox_tmp/ref.png' });
        });

        const ctx = getContext();
        await fetchReferenceImage({
            context: ctx,
            imageUrl: 'https://img.example/ref.png',
            refererUrl: 'https://img.example/page',
            profileId: 'char_alice',
            staging: true,
            transientSessionId: 'ts_ref_fetch',
        });

        await promoteLocalReferenceImage({
            context: ctx,
            sourcePath: '/user/images/_sandbox_tmp/raw.png',
            profileId: 'char_alice',
            staging: true,
            transientSessionId: 'ts_ref_promote',
        });

        expect(calls).toEqual([
            {
                url: '/api/sd/character-sources/fetch-image',
                headers: expect.objectContaining({
                    'X-CSRF-Token': 'csrf-sd',
                    [TRANSIENT_SESSION_HEADER]: 'ts_ref_fetch',
                }),
                body: {
                    imageUrl: 'https://img.example/ref.png',
                    refererUrl: 'https://img.example/page',
                    profileId: 'char_alice',
                    staging: true,
                },
            },
            {
                url: '/api/sd/character-sources/promote-local-image',
                headers: expect.objectContaining({
                    'X-CSRF-Token': 'csrf-sd',
                    [TRANSIENT_SESSION_HEADER]: 'ts_ref_promote',
                }),
                body: {
                    sourcePath: '/user/images/_sandbox_tmp/raw.png',
                    profileId: 'char_alice',
                    staging: true,
                },
            },
        ]);
    });

    test('character profile store upsertProfile and deleteProfile pass transientSessionId through updateGlobalState', async () => {
        let serverDoc = null;
        const patchHeaders = [];

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const urlStr = String(url);
            if (urlStr === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (urlStr === `/api/state/get?account=default-user&namespace=${CHARACTER_PROFILES_NAMESPACE}`) {
                return makeJsonResponse({ ok: true, data: serverDoc });
            }
            if (urlStr === '/api/state/patch') {
                patchHeaders.push(init.headers || {});
                const parsed = JSON.parse(init.body);
                if (!serverDoc) serverDoc = {};
                for (const op of parsed.operations) {
                    if (op.op === 'add' || op.op === 'replace') {
                        if (op.path === '/version') serverDoc.version = op.value;
                        if (op.path === '/profiles') serverDoc.profiles = op.value;
                        if (op.path.startsWith('/profiles/')) {
                            const id = op.path.slice('/profiles/'.length);
                            serverDoc.profiles = serverDoc.profiles || {};
                            serverDoc.profiles[id] = op.value;
                        }
                    } else if (op.op === 'remove' && op.path.startsWith('/profiles/')) {
                        const id = op.path.slice('/profiles/'.length);
                        delete serverDoc.profiles?.[id];
                    }
                }
                return makeJsonResponse({ ok: true, applied: parsed.operations.length, created: false });
            }
            throw new Error(`Unexpected fetch URL: ${urlStr}`);
        });

        const store = createCharacterProfileStore(getContext());
        const saved = await store.upsertProfile(
            { id: 'char_lyra', name: 'Lyra', appearanceSummary: 'silver hair' },
            1700000000000,
            { transientSessionId: 'ts_profile_upsert' },
        );
        expect(saved.id).toBe('char_lyra');

        const deleted = await store.deleteProfile('char_lyra', {
            transientSessionId: 'ts_profile_delete',
        });
        expect(deleted).toBe(true);

        expect(patchHeaders).toEqual([
            expect.objectContaining({ [TRANSIENT_SESSION_HEADER]: 'ts_profile_upsert' }),
            expect.objectContaining({ [TRANSIENT_SESSION_HEADER]: 'ts_profile_delete' }),
        ]);
    });
});
