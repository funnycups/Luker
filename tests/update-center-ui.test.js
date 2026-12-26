/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    createUpdateCenterController,
    detectUpdateClient,
    openExternalUpdateUrl,
    showUpdateCenterModal,
} from '../public/scripts/update-center.js';

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForSelector(selector, root = document, attempts = 30) {
    for (let i = 0; i < attempts; i++) {
        const found = root.querySelector(selector);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for selector: ${selector}`);
}

function makeResult(overrides = {}) {
    const {
        current: currentOverride,
        target: targetOverride,
        action: actionOverride,
        ...restOverrides
    } = overrides;

    return {
        ringConfigured: true,
        ring: 'prerelease',
        isLatest: false,
        autoPromptSuppressed: false,
        status: 'update_available',
        reason: 'upgrade',
        ...restOverrides,
        current: {
            version: '2.9.0',
            revision: '111111111',
            branch: 'HEAD',
            tag: 'v2.9.0',
            deploymentKind: 'git',
            gitManageable: true,
            packageName: '@funnycups/luker',
            ...(currentOverride || {}),
        },
        target: targetOverride === null
            ? null
            : {
                version: '2.10.0',
                tagName: 'v2.10.0',
                revision: null,
                publishedAt: '2026-11-30T00:00:00Z',
                htmlUrl: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                compareUrl: null,
                releaseNotes: '### Highlights\n\n- Added unified **Update Center** with `tokens.css`.\n- Escapes <script>window.__xss = 1</script>.',
                commitsBehind: null,
                commits: [],
                ...(targetOverride || {}),
            },
        action: {
            kind: 'self-update-git',
            url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
            ...(actionOverride || {}),
        },
    };
}

afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    delete document.documentElement.dataset.theme;
    localStorage.clear();
    delete window.toastr;
    delete window.LukerDesktop;
    delete window.LukerAndroid;
    delete window.LukerIOS;
    delete window.LukerHarmony;
    jest.restoreAllMocks();
});

describe('detectUpdateClient & openExternalUpdateUrl', () => {
    test('detects desktop, android, ios, harmony, and web shells with loopback rule (Review Focus #4)', () => {
        expect(detectUpdateClient({
            LukerDesktop: { platform: 'darwin', arch: 'arm64', installFlavour: '' },
            location: { hostname: 'luker.example.com' },
        })).toEqual({
            shell: 'desktop',
            isLocalBackend: true,
            desktop: { platform: 'darwin', arch: 'arm64', flavour: '' },
        });

        expect(detectUpdateClient({
            LukerAndroid: { getSupportedAbis: () => JSON.stringify(['arm64-v8a', 'armeabi-v7a']) },
            location: { hostname: '127.0.0.1' },
        })).toEqual({
            shell: 'android',
            isLocalBackend: true,
            android: { abis: ['arm64-v8a', 'armeabi-v7a'], flavor: 'full' },
        });

        expect(detectUpdateClient({
            LukerAndroid: { getSupportedAbis: () => JSON.stringify(['arm64-v8a']) },
            location: { hostname: 'luker.example.com' },
        })).toEqual({
            shell: 'android',
            isLocalBackend: false,
            android: { abis: ['arm64-v8a'], flavor: 'full' },
        });

        expect(detectUpdateClient({
            LukerIOS: { openExternalUrl: () => Promise.resolve(true) },
            location: { hostname: 'localhost' },
        })).toEqual({
            shell: 'ios',
            isLocalBackend: true,
        });

        expect(detectUpdateClient({
            LukerIOS: { openExternalUrl: () => Promise.resolve(true) },
            location: { hostname: 'remote.luker.app' },
        })).toEqual({
            shell: 'ios',
            isLocalBackend: false,
        });

        expect(detectUpdateClient({
            LukerHarmony: { openExternalUrl: () => {} },
            location: { hostname: '[::1]' },
        })).toEqual({
            shell: 'harmony',
            isLocalBackend: true,
        });

        expect(detectUpdateClient({
            LukerHarmony: { openExternalUrl: () => {} },
            location: { hostname: 'remote.luker.app' },
        })).toEqual({
            shell: 'harmony',
            isLocalBackend: false,
        });

        expect(detectUpdateClient({
            location: { hostname: '127.0.0.1' },
        })).toEqual({
            shell: 'web',
            isLocalBackend: true,
        });
    });

    test('openExternalUpdateUrl validates http/https and dispatches to LukerIOS, LukerHarmony, or window.open safely', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        const iosOpen = jest.fn(() => Promise.reject(new Error('bridge error')));
        const iosWin = { LukerIOS: { openExternalUrl: iosOpen }, open: jest.fn() };
        expect(openExternalUpdateUrl('javascript:alert(1)', iosWin)).toBe(false);
        expect(openExternalUpdateUrl('data:text/html,x', iosWin)).toBe(false);
        expect(iosOpen).not.toHaveBeenCalled();

        expect(openExternalUpdateUrl('https://github.com/funnycups/Luker/releases', iosWin)).toBe(true);
        expect(iosOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/releases');
        await flushMicrotasks();
        expect(errSpy).toHaveBeenCalled();

        const harmonyOpen = jest.fn();
        expect(openExternalUpdateUrl('https://github.com/funnycups/Luker/commits/release', {
            LukerHarmony: { openExternalUrl: harmonyOpen },
        })).toBe(true);
        expect(harmonyOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/commits/release');

        const winOpen = jest.fn(() => null);
        expect(openExternalUpdateUrl('https://github.com/funnycups/Luker/releases', { open: winOpen })).toBe(true);
        expect(winOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/releases', '_blank', 'noopener,noreferrer');
    });
});

describe('showUpdateCenterModal race guards', () => {
    test('rapid inline ring changes discard stale out-of-order check responses (Review Focus #5)', async () => {
        const resolvers = {};
        const onRingChange = jest.fn((ring) => new Promise((resolve) => {
            resolvers[ring] = resolve;
        }));

        const modalPromise = showUpdateCenterModal({
            initialResult: makeResult({ ring: 'prerelease', target: { tagName: 'v2.10.0-rc.1', version: '2.10.0-rc.1' } }),
            onRingChange,
        });

        const select = /** @type {HTMLSelectElement} */ (document.querySelector('.uc-ring-select'));
        expect(select.value).toBe('prerelease');

        // Rapidly switch release -> dev before release finishes
        select.value = 'release';
        select.dispatchEvent(new Event('change', { bubbles: true }));

        select.value = 'dev';
        select.dispatchEvent(new Event('change', { bubbles: true }));

        // Dev finishes FIRST
        resolvers.dev(makeResult({
            ring: 'dev',
            target: {
                version: null,
                tagName: null,
                revision: 'deadbeef1',
                commitsBehind: 3,
                commits: [{ sha: 'deadbeef1', message: 'feat: dev latest commit', date: '2026-11-30T00:00:00Z', url: null }],
            },
            action: { kind: 'self-update-git', url: 'https://github.com/funnycups/Luker/commits/release' },
        }));
        await waitForSelector('.uc-commits-card');
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('feat: dev latest commit');

        // Stale release resolves AFTER dev -> MUST BE DISCARDED
        resolvers.release(makeResult({
            ring: 'release',
            target: { tagName: 'v2.9.0', version: '2.9.0', releaseNotes: 'Stale Release Notes Should Not Render' },
        }));
        await flushMicrotasks();

        expect(document.querySelector('.uc-dialog')?.textContent).toContain('feat: dev latest commit');
        expect(document.querySelector('.uc-dialog')?.textContent).not.toContain('Stale Release Notes Should Not Render');
        expect(select.value).toBe('dev');

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await modalPromise;
    });

    test('rapid inline ring change also discards stale rejection when newer ring check already succeeded (Review Focus #5)', async () => {
        let rejectStale;
        let resolveLatest;
        const onRingChange = jest.fn((ring) => {
            if (ring === 'release') {
                return new Promise((_resolve, reject) => {
                    rejectStale = reject;
                });
            }
            return new Promise((resolve) => {
                resolveLatest = resolve;
            });
        });

        const modalPromise = showUpdateCenterModal({
            initialResult: makeResult({ ring: 'prerelease' }),
            onRingChange,
        });

        const select = /** @type {HTMLSelectElement} */ (document.querySelector('.uc-ring-select'));
        select.value = 'release';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.value = 'dev';
        select.dispatchEvent(new Event('change', { bubbles: true }));

        resolveLatest(makeResult({
            ring: 'dev',
            status: 'up_to_date',
            reason: null,
            isLatest: true,
            action: { kind: 'none' },
        }));
        await waitForSelector('.uc-status-card');

        rejectStale(new Error('Stale timeout error'));
        await flushMicrotasks();

        expect(document.querySelector('.uc-status-card')).not.toBeNull();
        expect(document.querySelector('.uc-callout.is-danger')).toBeNull();

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await modalPromise;
    });
});

describe('createUpdateCenterController', () => {
    test('suppresses onboarding and startup prompt when !isAdmin() or updateCheckDisabled === true', async () => {
        const fetchImpl = jest.fn();

        const nonAdminCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => false,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: null }),
            fetchImpl,
        });
        await nonAdminCtrl.runStartupCheck({ waitForPrerequisites: async () => {} });
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();
        expect(fetchImpl).not.toHaveBeenCalled();

        const disabledCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: true, updateRing: null }),
            fetchImpl,
        });
        await disabledCtrl.runStartupCheck({ waitForPrerequisites: async () => {} });
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    test('waits for waitForPrerequisites before opening onboarding, persists ring, runs manual check, and transitions to Modal 2 or toast', async () => {
        let releaseGate;
        const gate = new Promise((resolve) => {
            releaseGate = resolve;
        });

        const calls = [];
        const onRingPersisted = jest.fn();
        const toastrSuccess = jest.fn();
        window.toastr = { success: toastrSuccess, error: jest.fn() };

        const fetchImpl = jest.fn(async (url, init) => {
            const body = init?.body ? JSON.parse(init.body) : {};
            calls.push({ url, body });
            if (url === '/api/users/update/ring') {
                return { ok: true, status: 200, json: async () => ({ ring: body.ring, updatedAt: Date.now() }) };
            }
            if (url === '/api/system/update-check') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => makeResult({
                        ring: body.ring,
                        status: 'can_switch_target',
                        reason: 'align_to_tag',
                        isLatest: true,
                        target: { tagName: 'v2.9.0', version: '2.9.0' },
                    }),
                };
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const controller = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: null, lukerVersion: '2.9.0' }),
            onRingPersisted,
            fetchImpl,
            delayImpl: () => Promise.resolve(),
        });

        const runPromise = controller.runStartupCheck({ waitForPrerequisites: () => gate });
        await flushMicrotasks();
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();

        releaseGate();
        await waitForSelector('.uc-onboarding-dialog');
        expect(document.querySelector('[data-ring="prerelease"]')?.getAttribute('aria-checked')).toBe('true');

        // Confirm prerelease -> saves ring -> checks manual: true -> transitions into Modal 2
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog button.popup-btn.is-primary')).click();
        await waitForSelector('.uc-dialog:not(.uc-onboarding-dialog)');

        expect(onRingPersisted).toHaveBeenCalledWith('prerelease');
        expect(calls).toEqual([
            { url: '/api/users/update/ring', body: { ring: 'prerelease' } },
            {
                url: '/api/system/update-check',
                body: { ring: 'prerelease', client: { shell: 'web', isLocalBackend: true }, manual: true },
            },
        ]);
        expect(document.querySelector('.uc-dialog .popup-foot button.popup-btn.is-primary')?.textContent).toContain('Switch to v2.9.0');

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await runPromise;

        // Up-to-date path after onboarding shows toast instead of Modal 2
        const toastController = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: null, lukerVersion: '2.9.0' }),
            fetchImpl: jest.fn(async (url, init) => {
                const body = JSON.parse(init.body);
                if (url === '/api/users/update/ring') {
                    return { ok: true, status: 200, json: async () => ({ ring: body.ring, updatedAt: Date.now() }) };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => makeResult({ ring: body.ring, status: 'up_to_date', reason: null, isLatest: true, action: { kind: 'none' } }),
                };
            }),
        });
        const p2 = toastController.openManualCheck();
        await waitForSelector('.uc-onboarding-dialog');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog button.popup-btn.is-primary')).click();
        await p2;
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();
        expect(toastrSuccess).toHaveBeenCalledTimes(1);
    });

    test('changeRingFromSettings saves ring and either toasts on up_to_date or opens Modal 2', async () => {
        const toastrSuccess = jest.fn();
        window.toastr = { success: toastrSuccess, error: jest.fn() };
        const onRingPersisted = jest.fn();

        const fetchImpl = jest.fn(async (url, init) => {
            const body = JSON.parse(init.body);
            if (url === '/api/users/update/ring') {
                return { ok: true, status: 200, json: async () => ({ ring: body.ring, updatedAt: Date.now() }) };
            }
            if (body.ring === 'release') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => makeResult({ ring: 'release', status: 'up_to_date', reason: null, isLatest: true, action: { kind: 'none' } }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => makeResult({ ring: 'dev', status: 'update_available', reason: 'upgrade', isLatest: false }),
            };
        });

        const controller = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'prerelease', lukerVersion: '2.9.0' }),
            onRingPersisted,
            fetchImpl,
        });

        await controller.changeRingFromSettings('release');
        expect(onRingPersisted).toHaveBeenCalledWith('release');
        expect(toastrSuccess).toHaveBeenCalledTimes(1);
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();

        const p = controller.changeRingFromSettings('dev');
        await waitForSelector('.uc-dialog');
        expect(onRingPersisted).toHaveBeenCalledWith('dev');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await p;
    });

    test('startup check with configured ring opens Modal 2 once on update_available and suppresses autoPromptSuppressed or non-upgrade states', async () => {
        const suppressedCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'release', lukerVersion: '2.9.0' }),
            fetchImpl: jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => makeResult({ ring: 'release', status: 'update_available', autoPromptSuppressed: true }),
            })),
        });
        await suppressedCtrl.runStartupCheck();
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();

        const canSwitchCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'release', lukerVersion: '2.9.0' }),
            fetchImpl: jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => makeResult({ ring: 'release', status: 'can_switch_target', reason: 'align_to_tag', isLatest: true }),
            })),
        });
        await canSwitchCtrl.runStartupCheck();
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();

        const activeCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'prerelease', lukerVersion: '2.9.0' }),
            fetchImpl: jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => makeResult({ ring: 'prerelease', status: 'update_available', autoPromptSuppressed: false }),
            })),
        });
        const firstRun = activeCtrl.runStartupCheck();
        await waitForSelector('.uc-dialog');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await firstRun;

        // Second call in same session must not re-open modal
        await activeCtrl.runStartupCheck();
        expect(document.querySelector('dialog.popup.uc-dialog')).toBeNull();
    });

    test('openManualCheck surfaces HTTP errors in Modal 2 error card instead of swallowing them', async () => {
        const controller = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'release', lukerVersion: '2.9.0' }),
            fetchImpl: jest.fn(async () => ({
                ok: false,
                status: 502,
                json: async () => ({ error: 'Bad Gateway from upstream' }),
            })),
        });
        const p = controller.openManualCheck();
        await waitForSelector('.uc-callout.is-danger');
        expect(document.querySelector('.uc-callout.is-danger')?.textContent).toContain('Bad Gateway from upstream');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await p;
    });

    test('out-of-order POST /api/users/update/ring writes cannot clobber knownRing or onRingPersisted', async () => {
        const ringResolvers = new Map();
        const checkCalls = [];
        const onRingPersisted = jest.fn();
        const toastrSuccess = jest.fn();
        window.toastr = { success: toastrSuccess, error: jest.fn() };

        const fetchImpl = jest.fn((url, init) => {
            const body = JSON.parse(init.body);
            if (url === '/api/users/update/ring') {
                return new Promise((resolve) => {
                    if (!ringResolvers.has(body.ring)) {
                        ringResolvers.set(body.ring, []);
                    }
                    ringResolvers.get(body.ring).push(() => resolve({
                        ok: true,
                        status: 200,
                        json: async () => ({ ring: body.ring, updatedAt: Date.now() }),
                    }));
                });
            }
            if (url === '/api/system/update-check') {
                checkCalls.push(body.ring);
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => makeResult({
                        ring: body.ring,
                        status: body.ring === 'prerelease' ? 'update_available' : 'up_to_date',
                        reason: body.ring === 'prerelease' ? 'upgrade' : null,
                        isLatest: body.ring !== 'prerelease',
                        action: body.ring === 'prerelease' ? { kind: 'self-update-git' } : { kind: 'none' },
                    }),
                });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const controller = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'prerelease', lukerVersion: '2.9.0' }),
            onRingPersisted,
            fetchImpl,
        });

        // 1) Overlapping inline ring switches inside Modal 2
        const modalPromise = controller.openManualCheck();
        await waitForSelector('.uc-ring-select');
        const select = /** @type {HTMLSelectElement} */ (document.querySelector('.uc-ring-select'));

        select.value = 'release';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.value = 'dev';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        // Dev /ring finishes first; stale release /ring finishes second
        ringResolvers.get('dev').shift()();
        await waitForSelector('.uc-status-card');
        ringResolvers.get('release').shift()();
        await flushMicrotasks();

        expect(onRingPersisted).toHaveBeenCalledTimes(1);
        expect(onRingPersisted).toHaveBeenCalledWith('dev');
        expect(checkCalls).toEqual(['prerelease', 'dev']);

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await modalPromise;

        // 2) Overlapping changeRingFromSettings calls
        onRingPersisted.mockClear();
        checkCalls.length = 0;

        const pRelease = controller.changeRingFromSettings('release');
        const pDev = controller.changeRingFromSettings('dev');
        await flushMicrotasks();
        ringResolvers.get('dev').shift()();
        await pDev;
        ringResolvers.get('release').shift()();
        await pRelease;

        expect(onRingPersisted).toHaveBeenCalledTimes(1);
        expect(onRingPersisted).toHaveBeenCalledWith('dev');
        expect(checkCalls).toEqual(['dev']);
        expect(toastrSuccess).toHaveBeenCalledTimes(1);
    });

    test('stale null onRingChange preserves modal state without rendering false up_to_date and thrown errors revert inline select', async () => {
        let mode = 'null';
        const modalPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'prerelease',
                status: 'update_available',
                target: { tagName: 'v2.10.0-rc.1', version: '2.10.0-rc.1', releaseNotes: 'Prerelease RC notes stay intact' },
            }),
            onRingChange: async () => {
                if (mode === 'null') {
                    return null;
                }
                throw new Error('HTTP 500 saving channel');
            },
        });
        const select = /** @type {HTMLSelectElement} */ (document.querySelector('.uc-ring-select'));
        select.value = 'release';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        expect(document.querySelector('.uc-status-card')).toBeNull();
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('Prerelease RC notes stay intact');
        expect(select.value).toBe('prerelease');

        mode = 'throw';
        select.value = 'dev';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await waitForSelector('.uc-callout.is-danger');
        expect(document.querySelector('.uc-callout.is-danger')?.textContent).toContain('HTTP 500 saving channel');
        expect(select.value).toBe('prerelease');

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await modalPromise;
    });

    test('controller stale inline ring switch syncs select without false up_to_date and HTTP 500 reverts inline select', async () => {
        let resolveInlineRingPersist;
        let ringEndpointStatus = 200;
        window.toastr = { success: jest.fn(), error: jest.fn() };
        const ctrlFetch = jest.fn((url, init) => {
            const body = JSON.parse(init.body);
            if (url === '/api/users/update/ring') {
                if (ringEndpointStatus !== 200) {
                    return Promise.resolve({
                        ok: false,
                        status: ringEndpointStatus,
                        json: async () => ({ error: 'Database unavailable' }),
                    });
                }
                if (body.ring === 'release') {
                    return new Promise((resolve) => {
                        resolveInlineRingPersist = () => resolve({
                            ok: true,
                            status: 200,
                            json: async () => ({ ring: 'release', updatedAt: Date.now() }),
                        });
                    });
                }
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({ ring: body.ring, updatedAt: Date.now() }),
                });
            }
            if (url === '/api/system/update-check') {
                if (body.ring === 'dev') {
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        json: async () => makeResult({
                            ring: 'dev',
                            status: 'up_to_date',
                            reason: null,
                            isLatest: true,
                            action: { kind: 'none' },
                        }),
                    });
                }
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => makeResult({
                        ring: body.ring,
                        status: 'update_available',
                        target: { tagName: 'v2.10.0-rc.2', version: '2.10.0-rc.2', releaseNotes: `Notes for ${body.ring}` },
                    }),
                });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const controller = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'prerelease', lukerVersion: '2.9.0' }),
            fetchImpl: ctrlFetch,
        });

        const openPromise = controller.openManualCheck();
        await waitForSelector('.uc-release-card');
        const ctrlSelect = /** @type {HTMLSelectElement} */ (document.querySelector('.uc-ring-select'));
        ctrlSelect.value = 'release';
        ctrlSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        await controller.changeRingFromSettings('dev');
        resolveInlineRingPersist();
        await flushMicrotasks();

        expect(document.querySelector('.uc-status-card')).toBeNull();
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('Notes for prerelease');
        expect(ctrlSelect.value).toBe('dev');

        ringEndpointStatus = 500;
        ctrlSelect.value = 'release';
        ctrlSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await waitForSelector('.uc-callout.is-danger');
        expect(document.querySelector('.uc-callout.is-danger')?.textContent).toContain('Database unavailable');
        expect(ctrlSelect.value).toBe('dev');

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .popup-ibtn')).click();
        await openPromise;
    });

    test('concurrent ring switch during background runStartupCheck and onboarding confirm suppresses stale Modal 2 and toast', async () => {
        let resolveBgCheck;
        const bgFetch = jest.fn((url, init) => {
            const body = JSON.parse(init.body);
            if (url === '/api/system/update-check' && body.manual === false) {
                return new Promise((resolve) => {
                    resolveBgCheck = () => resolve({
                        ok: true,
                        status: 200,
                        json: async () => makeResult({
                            ring: body.ring,
                            status: 'update_available',
                            autoPromptSuppressed: false,
                        }),
                    });
                });
            }
            if (url === '/api/users/update/ring') {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({ ring: body.ring, updatedAt: Date.now() }),
                });
            }
            return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => makeResult({
                    ring: body.ring,
                    status: 'up_to_date',
                    reason: null,
                    isLatest: true,
                    action: { kind: 'none' },
                }),
            });
        });

        window.toastr = { success: jest.fn(), error: jest.fn() };
        const bgCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: 'prerelease', lukerVersion: '2.9.0' }),
            fetchImpl: bgFetch,
        });

        const startupPromise = bgCtrl.runStartupCheck();
        await flushMicrotasks();
        await bgCtrl.changeRingFromSettings('release');
        resolveBgCheck();
        const startupOutcome = await startupPromise;

        expect(startupOutcome).toBeNull();
        expect(document.querySelector('.uc-dialog')).toBeNull();

        let resolveOnboardingPersist;
        const onbFetch = jest.fn((url, init) => {
            const body = JSON.parse(init.body);
            if (url === '/api/users/update/ring' && body.ring === 'prerelease') {
                return new Promise((resolve) => {
                    resolveOnboardingPersist = () => resolve({
                        ok: true,
                        status: 200,
                        json: async () => ({ ring: 'prerelease', updatedAt: Date.now() }),
                    });
                });
            }
            if (url === '/api/users/update/ring') {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({ ring: body.ring, updatedAt: Date.now() }),
                });
            }
            return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => makeResult({
                    ring: body.ring,
                    status: 'up_to_date',
                    reason: null,
                    isLatest: true,
                    action: { kind: 'none' },
                }),
            });
        });

        const toastrSuccess = jest.fn();
        window.toastr = { success: toastrSuccess, error: jest.fn() };
        const onbCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: false, updateRing: null, lukerVersion: '2.9.0' }),
            fetchImpl: onbFetch,
        });

        const onbPromise = onbCtrl.runStartupCheck();
        await waitForSelector('.uc-onboarding-dialog');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog button.popup-btn.is-primary')).click();
        await flushMicrotasks();
        await onbCtrl.changeRingFromSettings('dev');
        expect(toastrSuccess).toHaveBeenCalledTimes(1);
        expect(toastrSuccess.mock.calls[0][0]).toContain('Dev');

        resolveOnboardingPersist();
        await onbPromise;
        expect(toastrSuccess).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.uc-dialog')).toBeNull();
    });
});
