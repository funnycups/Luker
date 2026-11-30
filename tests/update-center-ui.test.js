/**
 * @jest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { sharedIcon } from '../public/scripts/lens-shared/ui.js';
import {
    createUpdateCenterController,
    detectUpdateClient,
    ensureUpdateCenterStyles,
    openExternalUpdateUrl,
    showRingOnboardingModal,
    showUpdateCenterModal,
} from '../public/scripts/update-center.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
            gitBlockedReason: null,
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

describe('lens-shared icon additions', () => {
    test('sharedIcon renders distinct paths for download, arrowUp, externalLink, and terminal', () => {
        const infoPath = sharedIcon('info').querySelector('path')?.getAttribute('d');
        const names = ['download', 'arrowUp', 'externalLink', 'terminal'];
        const renderedPaths = names.map((name) => sharedIcon(name).querySelector('path')?.getAttribute('d'));

        for (const pathD of renderedPaths) {
            expect(typeof pathD).toBe('string');
            expect(pathD.length).toBeGreaterThan(5);
            expect(pathD).not.toBe(infoPath);
        }
        expect(new Set(renderedPaths).size).toBe(names.length);
    });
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
            android: { abis: ['arm64-v8a', 'armeabi-v7a'] },
        });

        expect(detectUpdateClient({
            LukerAndroid: { getSupportedAbis: () => JSON.stringify(['arm64-v8a']) },
            location: { hostname: 'luker.example.com' },
        })).toEqual({
            shell: 'android',
            isLocalBackend: false,
            android: { abis: ['arm64-v8a'] },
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

describe('showRingOnboardingModal', () => {
    test('pre-selects prerelease, navigates via arrow keys, uses clean copy, and confirms selected ring', async () => {
        const onConfirm = jest.fn(async () => {});
        const modalPromise = showRingOnboardingModal({ onConfirm });

        const backdrop = document.querySelector('.lw-dialog-backdrop.lw-surface.uc-backdrop');
        expect(backdrop).not.toBeNull();
        expect(backdrop.textContent).not.toMatch(/;/);
        expect(backdrop.textContent).not.toMatch(/\([^)]*\)/);
        expect(backdrop.textContent).not.toMatch(/\b(best|safest)\b/i);

        const radios = Array.from(backdrop.querySelectorAll('[role="radio"]'));
        expect(radios).toHaveLength(3);
        expect(radios.map((el) => el.dataset.ring)).toEqual(['release', 'prerelease', 'dev']);
        expect(radios[1].getAttribute('aria-checked')).toBe('true');
        expect(radios[1].textContent).toContain('Recommended');

        // ArrowDown moves selection from prerelease to dev
        radios[1].focus();
        radios[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        expect(radios[2].getAttribute('aria-checked')).toBe('true');
        expect(radios[1].getAttribute('aria-checked')).toBe('false');
        expect(document.activeElement).toBe(radios[2]);

        // ArrowUp wraps/moves back
        radios[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        expect(radios[1].getAttribute('aria-checked')).toBe('true');

        // Home moves to release
        radios[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
        expect(radios[0].getAttribute('aria-checked')).toBe('true');

        const confirmBtn = /** @type {HTMLButtonElement} */ (backdrop.querySelector('button.lw-btn.is-primary'));
        confirmBtn.click();
        await expect(modalPromise).resolves.toBe('confirmed');
        expect(onConfirm).toHaveBeenCalledWith('release');
        expect(document.querySelector('.uc-backdrop')).toBeNull();
    });

    test('resolves dismissed without calling onConfirm on Cancel, Escape, and backdrop click', async () => {
        const onConfirm = jest.fn();

        const p1 = showRingOnboardingModal({ onConfirm });
        const cancelBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-backdrop .lw-dialog-foot button.lw-btn.is-ghost'));
        cancelBtn.click();
        await expect(p1).resolves.toBe('dismissed');

        const p2 = showRingOnboardingModal({ onConfirm });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await expect(p2).resolves.toBe('dismissed');

        const p3 = showRingOnboardingModal({ onConfirm });
        const backdrop = document.querySelector('.uc-backdrop');
        backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        await expect(p3).resolves.toBe('dismissed');

        expect(onConfirm).not.toHaveBeenCalled();
    });
});

describe('showUpdateCenterModal', () => {
    test('renders release notes safely without XSS and renders platform-specific primary actions', async () => {
        const result = makeResult({
            ring: 'release',
            current: { version: '2.9.0', deploymentKind: 'git', gitManageable: true },
            target: { tagName: 'v2.10.0', version: '2.10.0' },
            action: { kind: 'self-update-git', url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0' },
        });
        const p = showUpdateCenterModal({ initialResult: result });
        const dialog = document.querySelector('.uc-dialog');
        expect(dialog).not.toBeNull();
        expect(dialog.querySelector('.uc-range-pill')?.textContent).toContain('v2.9.0 → v2.10.0');
        expect(dialog.querySelector('.uc-env-strip')?.textContent).toContain('Node.js · Git');
        expect(dialog.querySelectorAll('script')).toHaveLength(0);
        expect(dialog.textContent).toContain('<script>window.__xss = 1</script>');
        expect(dialog.querySelector('strong')?.textContent).toBe('Update Center');
        expect(dialog.querySelector('.lw-dialog-foot button.lw-btn.is-primary')?.textContent).toContain('Update Now');
        /** @type {HTMLButtonElement} */ (dialog.querySelector('.uc-head .lw-ibtn')).click();
        await p;

        const cases = [
            { kind: 'desktop-install', label: 'Download and Install', win: { LukerDesktop: { platform: 'darwin', arch: 'arm64', installFlavour: '' } } },
            { kind: 'android-install', label: 'Download APK', win: { LukerAndroid: { getSupportedAbis: () => '["arm64-v8a"]' }, location: { hostname: '127.0.0.1' } } },
            { kind: 'external-release', label: 'Open Release Page', win: { location: { hostname: '127.0.0.1' } } },
            { kind: 'docker-instructions', label: 'Copy Pull Command', win: { location: { hostname: '127.0.0.1' } } },
        ];
        for (const c of cases) {
            const mp = showUpdateCenterModal({
                initialResult: makeResult({
                    action: {
                        kind: c.kind,
                        url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                        asset: { name: 'Luker-v2.10.0', url: 'https://example.invalid/asset', size: 1024 },
                        dockerImage: 'ghcr.io/funnycups/luker:v2.10.0',
                        dockerCommands: ['docker pull ghcr.io/funnycups/luker:v2.10.0'],
                    },
                }),
                win: c.win,
            });
            const btn = document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary');
            expect(btn?.textContent).toContain(c.label);
            /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
            await mp;
        }
    });

    test('renders dev commits, App dev GitHub Actions callout, and HarmonyOS dev manual build note', async () => {
        const devTarget = {
            version: null,
            tagName: null,
            revision: '9c1b4f012',
            htmlUrl: 'https://github.com/funnycups/Luker/commits/release',
            compareUrl: 'https://github.com/funnycups/Luker/compare/111111111...9c1b4f012',
            releaseNotes: null,
            commitsBehind: 2,
            commits: [
                { sha: '9c1b4f012', message: 'feat: unify update center', date: '2026-11-30T00:00:00Z', url: 'https://github.com/funnycups/Luker/commit/9c1b4f012' },
                { sha: '7a2d1e001', message: 'fix: tighten ring parser', date: '2026-11-29T00:00:00Z', url: 'https://github.com/funnycups/Luker/commit/7a2d1e001' },
            ],
        };

        const iosDevPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'dev',
                current: { version: '2.9.0', revision: '111111111', branch: 'release', tag: null, deploymentKind: 'packaged', gitManageable: false },
                target: devTarget,
                action: { kind: 'external-actions', url: 'https://github.com/funnycups/Luker/actions/workflows/ios-ipa.yml', workflowUrl: 'https://github.com/funnycups/Luker/actions/workflows/ios-ipa.yml' },
            }),
            win: { LukerIOS: { openExternalUrl: jest.fn() }, location: { hostname: '127.0.0.1' } },
        });
        const iosDialog = document.querySelector('.uc-dialog');
        expect(iosDialog.textContent).toContain('2 commits behind');
        expect(iosDialog.textContent).toContain('feat: unify update center');
        expect(iosDialog.textContent).toContain('GitHub Actions');
        expect(iosDialog.querySelector('.lw-dialog-foot button.lw-btn.is-primary')?.textContent).toContain('Open GitHub Actions');
        /** @type {HTMLButtonElement} */ (iosDialog.querySelector('.uc-head .lw-ibtn')).click();
        await iosDevPromise;

        const harmonyDevPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'dev',
                current: { version: '2.9.0', revision: '111111111', branch: 'release', tag: null, deploymentKind: 'packaged', gitManageable: false },
                target: devTarget,
                action: { kind: 'external-repo', url: 'https://github.com/funnycups/Luker/commits/release' },
            }),
            win: { LukerHarmony: { openExternalUrl: jest.fn() }, location: { hostname: '127.0.0.1' } },
        });
        const harmonyDialog = document.querySelector('.uc-dialog');
        expect(harmonyDialog.textContent).toContain('HarmonyOS');
        expect(harmonyDialog.querySelector('.lw-dialog-foot button.lw-btn.is-primary')?.textContent).toContain('View Repository Commits');
        /** @type {HTMLButtonElement} */ (harmonyDialog.querySelector('.uc-head .lw-ibtn')).click();
        await harmonyDevPromise;
    });

    test('renders can_switch_target variants, revision_unknown, gitBlockedReason, and error Retry', async () => {
        const alignPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                status: 'can_switch_target',
                reason: 'align_to_tag',
                isLatest: true,
                current: { version: '2.9.0', branch: 'release', tag: null, deploymentKind: 'git', gitManageable: true },
                target: { tagName: 'v2.9.0', version: '2.9.0' },
                action: { kind: 'self-update-git', url: 'https://github.com/funnycups/Luker/releases/tag/v2.9.0' },
            }),
        });
        expect(document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')?.textContent).toContain('Switch to v2.9.0');
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('unreleased commits');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await alignPromise;

        const reattachPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'dev',
                status: 'can_switch_target',
                reason: 'reattach_branch',
                isLatest: true,
                current: { version: '2.9.0', branch: 'HEAD', tag: 'v2.9.0', deploymentKind: 'git', gitManageable: true },
                target: { version: null, tagName: null, revision: '111111111', commits: [] },
                action: { kind: 'self-update-git', url: 'https://github.com/funnycups/Luker/commits/release' },
            }),
        });
        expect(document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')?.textContent).toContain('Switch to Dev Branch');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await reattachPromise;

        const unknownPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'dev',
                status: 'revision_unknown',
                reason: 'missing_build_metadata',
                isLatest: true,
                current: { version: '2.9.0', revision: null, branch: null, tag: null, deploymentKind: 'packaged', gitManageable: false },
                target: { version: null, tagName: null, revision: '9c1b4f012', commits: [{ sha: '9c1b4f012', message: 'feat: latest', date: '2026-11-30T00:00:00Z', url: null }] },
                action: { kind: 'external-actions', url: 'https://github.com/funnycups/Luker/actions/workflows/android-apk.yml', workflowUrl: 'https://github.com/funnycups/Luker/actions/workflows/android-apk.yml' },
            }),
            win: { LukerAndroid: { getSupportedAbis: () => '["arm64-v8a"]' }, location: { hostname: '127.0.0.1' } },
        });
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('commit tracking metadata');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await unknownPromise;

        const blockedPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                status: 'update_available',
                current: {
                    version: '2.9.0',
                    branch: 'feat/custom',
                    deploymentKind: 'git',
                    gitManageable: false,
                    gitBlockedReason: 'Automatic update only runs on the \'release\' branch or a release tag. Currently on branch \'feat/custom\'.',
                },
                action: { kind: 'external-release', url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0' },
            }),
        });
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('Currently on branch \'feat/custom\'');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await blockedPromise;

        const onRetryCheck = jest.fn(async () => makeResult({
            status: 'up_to_date',
            reason: null,
            isLatest: true,
            action: { kind: 'none' },
        }));
        const errorPromise = showUpdateCenterModal({
            initialResult: makeResult({
                status: 'error',
                reason: null,
                isLatest: true,
                updateCheckFailed: true,
                updateCheckError: 'GitHub API rate limit exceeded (403).',
                target: null,
                action: { kind: 'none' },
            }),
            onRetryCheck,
        });
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('GitHub API rate limit exceeded (403).');
        const retryBtn = Array.from(document.querySelectorAll('.uc-dialog button')).find((b) => b.textContent.includes('Retry'));
        expect(retryBtn).toBeDefined();
        retryBtn.click();
        await waitForSelector('.uc-status-card');
        expect(onRetryCheck).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('Luker is up to date.');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await errorPromise;
    });

    test('desktop in-place download updates progress, locks close while running, cleans up onUpdateProgress(null) across retries (Review Focus #3)', async () => {
        let progressListener = null;
        let attempt = 0;
        let resolveFirst;
        let resolveSecond;
        const onUpdateProgress = jest.fn((cb) => {
            progressListener = cb;
        });
        const installUpdateFromUrl = jest.fn(() => {
            attempt += 1;
            if (attempt === 1) {
                return new Promise((_resolve, reject) => {
                    resolveFirst = reject;
                });
            }
            return new Promise((resolve) => {
                resolveSecond = resolve;
            });
        });

        const win = {
            LukerDesktop: {
                platform: 'darwin',
                arch: 'arm64',
                installFlavour: '',
                installUpdateFromUrl,
                onUpdateProgress,
            },
            location: { hostname: '127.0.0.1' },
        };

        const modalPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                current: { version: '2.9.0', deploymentKind: 'packaged', gitManageable: false },
                action: {
                    kind: 'desktop-install',
                    url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    asset: { name: 'Luker-v2.10.0-mac-arm64.dmg', url: 'https://example.invalid/Luker.dmg', size: 10 * 1024 * 1024 },
                },
            }),
            win,
        });

        const primaryBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary'));
        primaryBtn.click();
        await waitForSelector('.uc-progress-track');

        const closeBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn'));
        expect(closeBtn.disabled).toBe(true);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.querySelector('.uc-backdrop')).not.toBeNull();

        progressListener({ received: 5 * 1024 * 1024, total: 10 * 1024 * 1024 });
        expect(document.querySelector('.uc-progress-meta')?.textContent).toContain('50%');
        expect(document.querySelector('.uc-progress-meta')?.textContent).toContain('5.0 MB / 10.0 MB');

        // Fail first attempt -> must clear listener via onUpdateProgress(null)
        resolveFirst(new Error('HTTP 404 download error'));
        await waitForSelector('.uc-callout.is-danger');
        expect(onUpdateProgress).toHaveBeenLastCalledWith(null);
        expect(progressListener).toBeNull();
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('HTTP 404 download error');

        // Retry second attempt -> registers fresh listener cleanly without duplicate callbacks
        const retryBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary'));
        expect(retryBtn.textContent).toContain('Retry');
        retryBtn.click();
        await waitForSelector('.uc-progress-track');
        expect(typeof progressListener).toBe('function');

        progressListener({ received: 10 * 1024 * 1024, total: 10 * 1024 * 1024 });
        expect(document.querySelector('.uc-progress-meta')?.textContent).toContain('100%');
        resolveSecond({ path: '/tmp/Luker.dmg' });
        await waitForSelector('.uc-callout.is-ok');

        expect(onUpdateProgress).toHaveBeenLastCalledWith(null);
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('Installer downloaded and opened.');

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await modalPromise;
        expect(onUpdateProgress.mock.calls.filter(([arg]) => arg === null).length).toBeGreaterThanOrEqual(2);
    });

    test('Node streaming log viewer renders polled logs, restart banner, and failure logs + Retry', async () => {
        let pollStep = 0;
        let startAttempt = 0;
        const onRunAction = jest.fn(async () => {
            startAttempt += 1;
            return { started: true, runId: startAttempt };
        });
        const fetchUpdateStatus = jest.fn(async () => {
            pollStep += 1;
            if (startAttempt === 1) {
                if (pollStep === 1) {
                    return {
                        git: {
                            runId: 1,
                            running: true,
                            status: 'running',
                            logs: [{ id: 1, timestamp: Date.now(), level: 'info', message: 'Fetching remote updates...' }],
                            latestLogId: 1,
                        },
                    };
                }
                return {
                    git: {
                        runId: 1,
                        running: false,
                        status: 'failed',
                        lastError: 'Automatic update only runs on release.',
                        logs: [{ id: 2, timestamp: Date.now(), level: 'error', message: 'Automatic update only runs on release.' }],
                        latestLogId: 2,
                    },
                };
            }
            return {
                git: {
                    runId: 2,
                    running: false,
                    status: 'succeeded',
                    updated: true,
                    restartRecommended: true,
                    lastError: null,
                    logs: [{ id: 3, timestamp: Date.now(), level: 'info', message: 'Checked out v2.10.0.' }],
                    latestLogId: 3,
                },
            };
        });

        const modalPromise = showUpdateCenterModal({
            initialResult: makeResult(),
            onRunAction,
            fetchUpdateStatus,
            delayImpl: () => Promise.resolve(),
        });

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        await waitForSelector('.uc-callout.is-danger');
        expect(document.querySelector('.uc-log-viewer')?.textContent).toContain('Fetching remote updates...');
        expect(document.querySelector('.uc-log-viewer')?.textContent).toContain('Automatic update only runs on release.');

        // Retry succeeds with restart banner & Copy Logs works
        const retryBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary'));
        retryBtn.click();
        await waitForSelector('.uc-callout.is-warn');
        expect(document.querySelector('.uc-log-viewer')?.textContent).toContain('Checked out v2.10.0.');
        expect(document.querySelector('.uc-callout.is-warn')?.textContent).toMatch(/restart/i);

        const writeText = jest.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText },
            configurable: true,
        });
        const copyLogsBtn = Array.from(document.querySelectorAll('.uc-log-head button')).find((b) => b.textContent.includes('Copy Logs'));
        expect(copyLogsBtn).toBeDefined();
        copyLogsBtn.click();
        await flushMicrotasks();
        expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Checked out v2.10.0.'));

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await modalPromise;
    });

    test('Docker Copy Pull Command, Android APK handoff, iOS and HarmonyOS external links work cleanly', async () => {
        const writeText = jest.fn(async () => {});
        const dockerPromise = showUpdateCenterModal({
            initialResult: makeResult({
                current: { deploymentKind: 'docker', gitManageable: false },
                action: {
                    kind: 'docker-instructions',
                    url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    dockerImage: 'ghcr.io/funnycups/luker:v2.10.0',
                    dockerCommands: ['docker pull ghcr.io/funnycups/luker:v2.10.0'],
                },
            }),
            win: { navigator: { clipboard: { writeText } }, location: { hostname: '127.0.0.1' } },
        });
        const copyBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary'));
        copyBtn.click();
        await flushMicrotasks();
        expect(writeText).toHaveBeenCalledWith('docker pull ghcr.io/funnycups/luker:v2.10.0');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await dockerPromise;

        const installApkFromUrl = jest.fn();
        const androidPromise = showUpdateCenterModal({
            initialResult: makeResult({
                current: { deploymentKind: 'packaged', gitManageable: false },
                action: {
                    kind: 'android-install',
                    url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    asset: { name: 'app-arm64-v8a-release.apk', url: 'https://example.invalid/app.apk', size: 1000 },
                },
            }),
            win: { LukerAndroid: { installApkFromUrl, getSupportedAbis: () => '["arm64-v8a"]' }, location: { hostname: '127.0.0.1' } },
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        await waitForSelector('.uc-callout.is-ok');
        expect(installApkFromUrl).toHaveBeenCalledWith('https://example.invalid/app.apk', 'app-arm64-v8a-release.apk');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await androidPromise;

        const iosOpen = jest.fn(async () => true);
        const iosPromise = showUpdateCenterModal({
            initialResult: makeResult({
                current: { deploymentKind: 'packaged', gitManageable: false },
                action: { kind: 'external-release', url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0' },
            }),
            win: { LukerIOS: { openExternalUrl: iosOpen }, location: { hostname: '127.0.0.1' } },
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        expect(iosOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/releases/tag/v2.10.0');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await iosPromise;

        const harmonyOpen = jest.fn();
        const harmonyPromise = showUpdateCenterModal({
            initialResult: makeResult({
                current: { deploymentKind: 'packaged', gitManageable: false },
                action: { kind: 'external-repo', url: 'https://github.com/funnycups/Luker/commits/release' },
            }),
            win: { LukerHarmony: { openExternalUrl: harmonyOpen }, location: { hostname: '127.0.0.1' } },
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        expect(harmonyOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/commits/release');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await harmonyPromise;
    });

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

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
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

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await modalPromise;
    });

    test('desktop appimage replacement renders restart note and ahead_of_ring renders note on non-self-updating platform', async () => {
        const appImagePromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                current: { version: '2.9.0', deploymentKind: 'packaged', gitManageable: false },
                action: {
                    kind: 'desktop-install',
                    url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    asset: { name: 'Luker-v2.10.0-linux-x64.AppImage', url: 'https://example.invalid/Luker.AppImage', size: 1024 },
                },
            }),
            win: {
                LukerDesktop: {
                    platform: 'linux',
                    arch: 'x64',
                    installFlavour: 'appimage',
                    installUpdateFromUrl: jest.fn(async () => ({ path: '/tmp/Luker.AppImage' })),
                    onUpdateProgress: jest.fn(),
                },
                location: { hostname: '127.0.0.1' },
            },
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        await waitForSelector('.uc-callout.is-ok');
        expect(document.querySelector('.uc-callout.is-ok')?.textContent).toContain('Restart Luker to use the new version.');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await appImagePromise;

        const aheadPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                status: 'up_to_date',
                reason: 'ahead_of_ring',
                isLatest: true,
                current: { version: '2.11.0', deploymentKind: 'packaged', gitManageable: false },
                target: { version: '2.10.0', tagName: 'v2.10.0' },
                action: { kind: 'none' },
            }),
        });
        expect(document.querySelector('.uc-status-card')).not.toBeNull();
        expect(document.querySelector('.uc-dialog')?.textContent).toContain('installed version is newer');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await aheadPromise;
    });

    test('desktop validation failure renders error callout cleanly and total === 0 clears indeterminate progress on completion', async () => {
        // Missing LukerDesktop bridge -> inline error callout + Retry, no unhandled rejection, no indeterminate spinner
        const missingBridgePromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                current: { version: '2.9.0', deploymentKind: 'packaged', gitManageable: false },
                action: {
                    kind: 'desktop-install',
                    url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    asset: { name: 'Luker-v2.10.0.dmg', url: 'https://example.invalid/Luker.dmg', size: 0 },
                },
            }),
            win: { location: { hostname: '127.0.0.1' } },
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        await waitForSelector('.uc-callout.is-danger');
        expect(document.querySelector('.uc-callout.is-danger')?.textContent).toContain('Desktop update bridge is unavailable.');
        expect(document.querySelector('.uc-progress-fill.is-indeterminate')).toBeNull();
        expect(document.querySelector('.uc-dialog')?.textContent).not.toContain('Starting download…');
        expect(document.querySelector('.uc-progress-track')?.getAttribute('aria-valuenow')).toBe('0');
        expect(document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')?.textContent).toContain('Retry');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await missingBridgePromise;

        // Invalid asset URL -> inline error callout without unhandled rejection
        const badUrlPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                current: { version: '2.9.0', deploymentKind: 'packaged', gitManageable: false },
                action: {
                    kind: 'desktop-install',
                    url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    asset: { name: 'Luker-v2.10.0.dmg', url: 'javascript:alert(1)', size: 0 },
                },
            }),
            win: {
                LukerDesktop: {
                    platform: 'darwin',
                    arch: 'arm64',
                    installFlavour: '',
                    installUpdateFromUrl: jest.fn(),
                    onUpdateProgress: jest.fn(),
                },
                location: { hostname: '127.0.0.1' },
            },
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        await waitForSelector('.uc-callout.is-danger');
        expect(document.querySelector('.uc-callout.is-danger')?.textContent).toContain('Release does not include a compatible installer asset.');
        expect(document.querySelector('.uc-progress-fill.is-indeterminate')).toBeNull();
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await badUrlPromise;

        // Chunked download with total === 0 completing -> drops is-indeterminate and Starting download…
        let progressCb = null;
        let resolveInstall;
        const chunkedPromise = showUpdateCenterModal({
            initialResult: makeResult({
                ring: 'release',
                current: { version: '2.9.0', deploymentKind: 'packaged', gitManageable: false },
                action: {
                    kind: 'desktop-install',
                    url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    asset: { name: 'Luker-v2.10.0.dmg', url: 'https://example.invalid/Luker.dmg', size: 0 },
                },
            }),
            win: {
                LukerDesktop: {
                    platform: 'darwin',
                    arch: 'arm64',
                    installFlavour: '',
                    installUpdateFromUrl: jest.fn(() => new Promise((resolve) => {
                        resolveInstall = resolve;
                    })),
                    onUpdateProgress: (cb) => { progressCb = cb; },
                },
                location: { hostname: '127.0.0.1' },
            },
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')).click();
        await waitForSelector('.uc-progress-fill.is-indeterminate');
        expect(document.querySelector('.uc-progress-meta')?.textContent).toBe('Starting download…');

        progressCb({ received: 0, total: 0 });
        resolveInstall({ path: '/tmp/Luker.dmg' });
        await waitForSelector('.uc-callout.is-ok');
        expect(document.querySelector('.uc-progress-fill.is-indeterminate')).toBeNull();
        expect(document.querySelector('.uc-progress-meta')?.textContent).toBe('Update Complete');
        expect(document.querySelector('.uc-progress-track')?.getAttribute('aria-valuenow')).toBe('100');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await chunkedPromise;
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
        expect(document.querySelector('.uc-backdrop')).toBeNull();
        expect(fetchImpl).not.toHaveBeenCalled();

        const disabledCtrl = createUpdateCenterController({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            isAdmin: () => true,
            getVersionData: () => ({ updateCheckDisabled: true, updateRing: null }),
            fetchImpl,
        });
        await disabledCtrl.runStartupCheck({ waitForPrerequisites: async () => {} });
        expect(document.querySelector('.uc-backdrop')).toBeNull();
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
        expect(document.querySelector('.uc-backdrop')).toBeNull();

        releaseGate();
        await waitForSelector('.uc-onboarding-dialog');
        expect(document.querySelector('[data-ring="prerelease"]')?.getAttribute('aria-checked')).toBe('true');

        // Confirm prerelease -> saves ring -> checks manual: true -> transitions into Modal 2
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog button.lw-btn.is-primary')).click();
        await waitForSelector('.uc-dialog:not(.uc-onboarding-dialog)');

        expect(onRingPersisted).toHaveBeenCalledWith('prerelease');
        expect(calls).toEqual([
            { url: '/api/users/update/ring', body: { ring: 'prerelease' } },
            {
                url: '/api/system/update-check',
                body: { ring: 'prerelease', client: { shell: 'web', isLocalBackend: true }, manual: true },
            },
        ]);
        expect(document.querySelector('.uc-dialog .lw-dialog-foot button.lw-btn.is-primary')?.textContent).toContain('Switch to v2.9.0');

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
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
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog button.lw-btn.is-primary')).click();
        await p2;
        expect(document.querySelector('.uc-backdrop')).toBeNull();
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
        expect(document.querySelector('.uc-backdrop')).toBeNull();

        const p = controller.changeRingFromSettings('dev');
        await waitForSelector('.uc-dialog');
        expect(onRingPersisted).toHaveBeenCalledWith('dev');
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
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
        expect(document.querySelector('.uc-backdrop')).toBeNull();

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
        expect(document.querySelector('.uc-backdrop')).toBeNull();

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
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
        await firstRun;

        // Second call in same session must not re-open modal
        await activeCtrl.runStartupCheck();
        expect(document.querySelector('.uc-backdrop')).toBeNull();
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
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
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

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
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

    test('onboarding roving tabindex excludes unselected radio cards and Tab wraps cleanly across dialog bounds', async () => {
        const focusModal = showRingOnboardingModal({ onConfirm: async () => {} });
        const radios = Array.from(document.querySelectorAll('.uc-onboarding-dialog [role="radio"]'));
        const confirmBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog button.lw-btn.is-primary'));
        const closeOnboardingBtn = /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog .uc-head .lw-ibtn'));

        expect(radios.map((el) => el.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
        confirmBtn.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(closeOnboardingBtn);
        closeOnboardingBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(confirmBtn);

        closeOnboardingBtn.click();
        await focusModal;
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

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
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

        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-dialog .uc-head .lw-ibtn')).click();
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
        /** @type {HTMLButtonElement} */ (document.querySelector('.uc-onboarding-dialog button.lw-btn.is-primary')).click();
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

describe('styles, security, and CSS invariants', () => {
    test('ensureUpdateCenterStyles injects tokens, whats-new, and update-center stylesheets once', () => {
        const links1 = ensureUpdateCenterStyles();
        const links2 = ensureUpdateCenterStyles();
        expect(links1.length).toBeGreaterThanOrEqual(3);
        expect(links2).toHaveLength(links1.length);
        expect(document.querySelectorAll('#lw-update-center-css')).toHaveLength(1);
    });

    test('update-center.js has zero innerHTML, zero unescaped semicolons in tr keys, and update-center.css qualifies .lw-dialog-backdrop.uc-backdrop with mobile rules', () => {
        const jsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/update-center.js'), 'utf8');
        const cssSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/css/update-center.css'), 'utf8');

        expect(jsSrc).not.toMatch(/\binnerHTML\b/);
        expect(jsSrc).not.toMatch(/\binsertAdjacentHTML\b/);
        for (const match of jsSrc.matchAll(/\btr\(\s*'([^']*)'/g)) {
            expect(match[1]).not.toContain(';');
        }
        expect(cssSrc).toContain('.lw-dialog-backdrop.uc-backdrop');
        expect(cssSrc).toContain('@media (max-width: 720px)');
    });

    test('all Update Center, User Settings, and Welcome keys are present in zh-cn and zh-tw with expected channel labels', () => {
        const jsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/update-center.js'), 'utf8');
        const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
        const welcomeHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/templates/welcome.html'), 'utf8');
        const zhCn = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/locales/zh-cn.json'), 'utf8'));
        const zhTw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/locales/zh-tw.json'), 'utf8'));

        const requiredKeys = new Set([
            'Update Channel',
            'Not set',
            'Release',
            'Pre-release',
            'Dev',
            'Check for Updates',
        ]);
        for (const match of jsSrc.matchAll(/\btr\(\s*'([^']*)'/g)) {
            requiredKeys.add(match[1]);
        }

        for (const key of requiredKeys) {
            expect(Object.hasOwn(zhCn, key)).toBe(true);
            expect(Object.hasOwn(zhTw, key)).toBe(true);
            expect(zhCn[key]).toBeTruthy();
            expect(zhTw[key]).toBeTruthy();
        }

        expect(zhCn.Release).toBe('正式版');
        expect(zhTw.Release).toBe('正式版');
        expect(indexHtml).toContain('id="luker_update_controls"');
        expect(indexHtml).toContain('id="luker_update_ring"');
        expect(indexHtml).toContain('id="luker_check_update_button"');
        expect(welcomeHtml).toContain('class="luker_welcome_update_trigger"');
        expect(welcomeHtml).toContain('href="https://luker.cups.moe"');
    });
});
