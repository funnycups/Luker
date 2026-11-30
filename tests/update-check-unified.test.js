import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
    checkForUpdates,
    fetchDevBranchStatus,
    fetchLatestNpmDevVersion,
    fetchLatestRelease,
    getGitHubRepository,
    resolveUpdateAction,
} from '../src/updater.js';
import { getVersion } from '../src/util.js';

const tempDirs = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function startHttpStub(handler) {
    const requests = [];
    const server = http.createServer((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        requests.push({ method: request.method, path: url.pathname, search: url.search, url: request.url });
        handler(request, response, url);
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            resolve({
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                requests,
                stop() {
                    return new Promise((stopResolve, stopReject) => {
                        if (!server.listening) {
                            stopResolve();
                            return;
                        }
                        server.close(error => error ? stopReject(error) : stopResolve());
                    });
                },
            });
        });
    });
}

function jsonResponse(response, status, body) {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
}

function makeGitVersion(overrides = {}) {
    return {
        lukerVersion: '2.9.0',
        packageName: '@funnycups/luker',
        gitRevision: 'aaaaaaaaa',
        gitBranch: 'release',
        gitTag: null,
        defaultBranch: 'release',
        isGitRepo: true,
        gitManageable: true,
        deploymentKind: 'git',
        isDocker: false,
        isNpmPackage: false,
        ...overrides,
    };
}

function makePackagedVersion(overrides = {}) {
    return {
        lukerVersion: '2.9.0',
        packageName: '@funnycups/luker',
        gitRevision: 'aaaaaaaaa',
        gitBranch: 'release',
        gitTag: null,
        defaultBranch: null,
        isGitRepo: false,
        gitManageable: false,
        deploymentKind: 'packaged',
        isDocker: false,
        isNpmPackage: false,
        ...overrides,
    };
}

function makeNpmVersion(overrides = {}) {
    return {
        lukerVersion: '2.9.0',
        packageName: '@funnycups/luker',
        gitRevision: null,
        gitBranch: null,
        gitTag: null,
        defaultBranch: null,
        isGitRepo: false,
        gitManageable: false,
        deploymentKind: 'npm',
        isDocker: false,
        isNpmPackage: true,
        ...overrides,
    };
}

function makeDockerVersion(overrides = {}) {
    return {
        lukerVersion: '2.9.0',
        packageName: '@funnycups/luker',
        gitRevision: 'aaaaaaaaa',
        gitBranch: 'release',
        gitTag: null,
        defaultBranch: null,
        isGitRepo: false,
        gitManageable: false,
        deploymentKind: 'docker',
        isDocker: true,
        isNpmPackage: false,
        ...overrides,
    };
}

describe('unified upstream update check engine', () => {
    const activeStubs = [];

    afterEach(async () => {
        jest.restoreAllMocks();
        while (activeStubs.length > 0) {
            await activeStubs.pop().stop();
        }
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
    });

    test('fetchLatestRelease includes Markdown body in returned release payload', async () => {
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases/latest')) {
                jsonResponse(res, 200, {
                    tag_name: 'v2.10.0',
                    name: 'Luker v2.10.0',
                    html_url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    published_at: '2026-11-30T00:00:00Z',
                    body: '## Highlights\n- Unified Update Center',
                    assets: [],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(stub);

        const release = await fetchLatestRelease({ apiBase: stub.baseUrl });
        expect(release.body).toBe('## Highlights\n- Unified Update Center');
    });

    test('short-circuits without network calls when updateCheckDisabled is true or ring is unset', async () => {
        const stub = await startHttpStub((_req, res) => {
            jsonResponse(res, 500, { message: 'should not be called' });
        });
        activeStubs.push(stub);

        const disabledResult = await checkForUpdates({
            updateCheckDisabled: true,
            apiBase: stub.baseUrl,
        });
        expect(disabledResult).toMatchObject({
            ringConfigured: false,
            ring: null,
            updateCheckDisabled: true,
            isLatest: true,
            status: 'up_to_date',
            reason: null,
            action: { kind: 'none' },
        });
        expect(stub.requests).toHaveLength(0);

        const unsetResult = await checkForUpdates({
            savedRing: null,
            updateCheckDisabled: false,
            versionInfo: makeGitVersion(),
            apiBase: stub.baseUrl,
        });
        expect(unsetResult).toEqual({
            ringConfigured: false,
            ring: null,
            isLatest: true,
            autoPromptSuppressed: true,
            status: 'up_to_date',
            reason: null,
            current: {
                version: '2.9.0',
                revision: 'aaaaaaaaa',
                branch: 'release',
                tag: null,
                deploymentKind: 'git',
                gitManageable: true,
                gitBlockedReason: null,
                packageName: '@funnycups/luker',
            },
            target: null,
            action: { kind: 'none' },
        });
        expect(stub.requests).toHaveLength(0);
    });

    test('handles release and prerelease comparison outcomes across self-updating and packaged targets', async () => {
        const repository = getGitHubRepository();
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/releases/latest`) {
                jsonResponse(res, 200, {
                    tag_name: 'v2.9.0',
                    name: 'Luker v2.9.0',
                    html_url: 'https://github.com/funnycups/Luker/releases/tag/v2.9.0',
                    published_at: '2026-11-20T00:00:00Z',
                    body: 'Stable 2.9.0 notes',
                    assets: [],
                });
                return;
            }
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/releases`) {
                jsonResponse(res, 200, [
                    {
                        tag_name: 'v2.10.0-rc.1',
                        name: 'Luker v2.10.0-rc.1',
                        html_url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0-rc.1',
                        published_at: '2026-11-29T00:00:00Z',
                        prerelease: true,
                        draft: false,
                        body: 'RC release notes',
                        assets: [],
                    },
                    {
                        tag_name: 'v2.9.0',
                        name: 'Luker v2.9.0',
                        html_url: 'https://github.com/funnycups/Luker/releases/tag/v2.9.0',
                        published_at: '2026-11-20T00:00:00Z',
                        prerelease: false,
                        draft: false,
                        body: 'Stable 2.9.0 notes',
                        assets: [],
                    },
                ]);
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(stub);

        // 1. prerelease ring finds v2.10.0-rc.1 upgrade
        const rcUpgrade = await checkForUpdates({
            ring: 'prerelease',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({ lukerVersion: '2.9.0' }),
            apiBase: stub.baseUrl,
        });
        expect(rcUpgrade.status).toBe('update_available');
        expect(rcUpgrade.reason).toBe('upgrade');
        expect(rcUpgrade.isLatest).toBe(false);
        expect(rcUpgrade.target.tagName).toBe('v2.10.0-rc.1');
        expect(rcUpgrade.target.releaseNotes).toBe('RC release notes');
        expect(rcUpgrade.action.kind).toBe('self-update-git');

        // 2. release ring when git checkout has unreleased commits past v2.9.0 (gitTag: null)
        const alignTag = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({ lukerVersion: '2.9.0', gitTag: null }),
            apiBase: stub.baseUrl,
        });
        expect(alignTag.status).toBe('can_switch_target');
        expect(alignTag.reason).toBe('align_to_tag');
        expect(alignTag.isLatest).toBe(true);
        expect(alignTag.action.kind).toBe('self-update-git');

        // 3. release ring when git checkout is detached right on tag v2.9.0
        const exactTag = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({ lukerVersion: '2.9.0', gitBranch: 'HEAD', gitTag: 'v2.9.0' }),
            apiBase: stub.baseUrl,
        });
        expect(exactTag.status).toBe('up_to_date');
        expect(exactTag.reason).toBeNull();
        expect(exactTag.isLatest).toBe(true);
        expect(exactTag.action.kind).toBe('none');

        // 4. release ring when running 2.10.0-rc.1 on gitManageable or npm -> can_switch_target ahead_of_ring
        const gitAhead = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({ lukerVersion: '2.10.0-rc.1', gitTag: 'v2.10.0-rc.1', gitBranch: 'HEAD' }),
            apiBase: stub.baseUrl,
        });
        expect(gitAhead.status).toBe('can_switch_target');
        expect(gitAhead.reason).toBe('ahead_of_ring');
        expect(gitAhead.isLatest).toBe(true);
        expect(gitAhead.action.kind).toBe('self-update-git');

        const npmAhead = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            versionInfo: makeNpmVersion({ lukerVersion: '2.10.0-rc.1' }),
            apiBase: stub.baseUrl,
        });
        expect(npmAhead.status).toBe('can_switch_target');
        expect(npmAhead.reason).toBe('ahead_of_ring');
        expect(npmAhead.isLatest).toBe(true);
        expect(npmAhead.action.kind).toBe('self-update-npm');

        // 5. Desktop / Android / Docker running 2.10.0-rc.1 on release ring -> up_to_date ahead_of_ring
        const desktopAhead = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'desktop', isLocalBackend: true, desktop: { platform: 'darwin', arch: 'arm64' } },
            versionInfo: makePackagedVersion({ lukerVersion: '2.10.0-rc.1' }),
            apiBase: stub.baseUrl,
        });
        expect(desktopAhead.status).toBe('up_to_date');
        expect(desktopAhead.reason).toBe('ahead_of_ring');
        expect(desktopAhead.isLatest).toBe(true);
        expect(desktopAhead.action.kind).toBe('none');

        const dockerAhead = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            versionInfo: makeDockerVersion({ lukerVersion: '2.10.0-rc.1' }),
            apiBase: stub.baseUrl,
        });
        expect(dockerAhead.status).toBe('up_to_date');
        expect(dockerAhead.reason).toBe('ahead_of_ring');
        expect(dockerAhead.action.kind).toBe('none');
    });

    test('npm dev ring reads dist-tags.dev, opportunistically loads compare commits, and tolerates compare errors', async () => {
        const repository = getGitHubRepository();
        let failCompare = false;
        const npmStub = await startHttpStub((_req, res, url) => {
            if (decodeURIComponent(url.pathname) === '/@funnycups/luker') {
                jsonResponse(res, 200, {
                    'dist-tags': {
                        latest: '2.9.0',
                        dev: '2.9.1-0.dev.20261128.42.g8d9ac4c',
                    },
                });
                return;
            }
            jsonResponse(res, 404, { error: 'Not found' });
        });
        const ghStub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/compare/a1b2c3d...8d9ac4c`) {
                if (failCompare) {
                    jsonResponse(res, 500, { message: 'GitHub unavailable' });
                    return;
                }
                jsonResponse(res, 200, {
                    ahead_by: 2,
                    html_url: 'https://github.com/funnycups/Luker/compare/a1b2c3d...8d9ac4c',
                    commits: [
                        {
                            sha: '111111111abcdef0000000000000000000000001',
                            html_url: 'https://github.com/funnycups/Luker/commit/111111111',
                            commit: {
                                message: 'feat: first dev commit\n\nextra body',
                                committer: { date: '2026-11-28T10:00:00Z' },
                            },
                        },
                        {
                            sha: '8d9ac4c12abcdef0000000000000000000000002',
                            html_url: 'https://github.com/funnycups/Luker/commit/8d9ac4c12',
                            commit: {
                                message: 'fix: second dev commit',
                                committer: { date: '2026-11-28T12:00:00Z' },
                            },
                        },
                    ],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(npmStub, ghStub);

        const direct = await fetchLatestNpmDevVersion({
            packageName: '@funnycups/luker',
            registryBase: npmStub.baseUrl,
        });
        expect(direct).toEqual({
            version: '2.9.1-0.dev.20261128.42.g8d9ac4c',
            revision: '8d9ac4c',
        });

        const withCommits = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeNpmVersion({
                lukerVersion: '2.9.1-0.dev.20261127.40.ga1b2c3d',
                gitRevision: 'a1b2c3d',
                gitBranch: 'dev',
            }),
            apiBase: ghStub.baseUrl,
            npmRegistryBase: npmStub.baseUrl,
        });
        expect(withCommits.status).toBe('update_available');
        expect(withCommits.reason).toBe('upgrade');
        expect(withCommits.isLatest).toBe(false);
        expect(withCommits.target.version).toBe('2.9.1-0.dev.20261128.42.g8d9ac4c');
        expect(withCommits.target.revision).toBe('8d9ac4c');
        expect(withCommits.target.commitsBehind).toBe(2);
        expect(withCommits.target.commits).toHaveLength(2);
        expect(withCommits.target.commits[0]).toEqual({
            sha: '8d9ac4c12',
            message: 'fix: second dev commit',
            date: '2026-11-28T12:00:00Z',
            url: 'https://github.com/funnycups/Luker/commit/8d9ac4c12',
        });
        expect(withCommits.action.kind).toBe('self-update-npm');

        // Compare preview failure leaves commits: [] without failing the npm check
        failCompare = true;
        const withoutCommits = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeNpmVersion({
                lukerVersion: '2.9.1-0.dev.20261127.40.ga1b2c3d',
                gitRevision: 'a1b2c3d',
                gitBranch: 'dev',
            }),
            apiBase: ghStub.baseUrl,
            npmRegistryBase: npmStub.baseUrl,
        });
        expect(withoutCommits.status).toBe('update_available');
        expect(withoutCommits.target.version).toBe('2.9.1-0.dev.20261128.42.g8d9ac4c');
        expect(withoutCommits.target.commits).toEqual([]);
        expect(withoutCommits.action.kind).toBe('self-update-npm');

        // Already on latest npm dev snapshot
        const upToDate = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeNpmVersion({
                lukerVersion: '2.9.1-0.dev.20261128.42.g8d9ac4c',
                gitRevision: '8d9ac4c',
                gitBranch: 'dev',
            }),
            apiBase: ghStub.baseUrl,
            npmRegistryBase: npmStub.baseUrl,
        });
        expect(upToDate.status).toBe('up_to_date');
        expect(upToDate.isLatest).toBe(true);
        expect(upToDate.action.kind).toBe('none');
    });

    test('dev ring handles compare ahead_by, detached tag reattach, legacy missing metadata, and shallow commits fallback', async () => {
        const repository = getGitHubRepository();
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/compare/revbehind1...release`) {
                jsonResponse(res, 200, {
                    ahead_by: 3,
                    html_url: 'https://github.com/funnycups/Luker/compare/revbehind1...release',
                    commits: [
                        {
                            sha: '9c1b4f0123456789abcdef0123456789abcdef01',
                            html_url: 'https://github.com/funnycups/Luker/commit/9c1b4f012',
                            commit: {
                                message: 'feat: latest dev commit',
                                committer: { date: '2026-11-29T12:00:00Z' },
                            },
                        },
                    ],
                });
                return;
            }
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/compare/revsame00...release`) {
                jsonResponse(res, 200, {
                    ahead_by: 0,
                    behind_by: 0,
                    html_url: 'https://github.com/funnycups/Luker/compare/revsame00...release',
                    commits: [],
                });
                return;
            }
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/commits`) {
                jsonResponse(res, 200, [
                    {
                        sha: 'fedcba9876543210fedcba9876543210fedcba98',
                        html_url: 'https://github.com/funnycups/Luker/commit/fedcba987',
                        commit: {
                            message: 'chore: release tip',
                            committer: { date: '2026-11-29T14:00:00Z' },
                        },
                    },
                ]);
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(stub);

        // 1. Compare ahead_by > 0
        const behind = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeDockerVersion({ gitRevision: 'revbehind1' }),
            apiBase: stub.baseUrl,
        });
        expect(behind.status).toBe('update_available');
        expect(behind.reason).toBe('upgrade');
        expect(behind.isLatest).toBe(false);
        expect(behind.target.commitsBehind).toBe(3);
        expect(behind.target.revision).toBe('9c1b4f012');
        expect(behind.target.commits[0].sha).toBe('9c1b4f012');
        expect(behind.action.kind).toBe('docker-instructions');
        expect(behind.action.dockerImage).toBe('ghcr.io/funnycups/luker:dev');

        // 2. Compare ahead_by === 0 on detached tag git checkout -> reattach_branch
        const detachedReattach = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({
                gitRevision: 'revsame00',
                gitBranch: 'HEAD',
                gitTag: 'v2.9.0',
                gitManageable: true,
            }),
            apiBase: stub.baseUrl,
        });
        expect(detachedReattach.status).toBe('can_switch_target');
        expect(detachedReattach.reason).toBe('reattach_branch');
        expect(detachedReattach.isLatest).toBe(true);
        expect(detachedReattach.action.kind).toBe('self-update-git');

        // 3. Legacy packaged app without .luker-build-meta.json (currentRevision: null)
        for (const manualFlag of [false, true]) {
            const legacyIos = await checkForUpdates({
                ring: 'dev',
                manual: manualFlag,
                updateCheckDisabled: false,
                client: { shell: 'ios', isLocalBackend: true },
                versionInfo: makePackagedVersion({ gitRevision: null, gitBranch: null }),
                apiBase: stub.baseUrl,
            });
            expect(legacyIos.status).toBe('revision_unknown');
            expect(legacyIos.reason).toBe('missing_build_metadata');
            expect(legacyIos.isLatest).toBe(true);
            expect(legacyIos.target.commits).toHaveLength(1);
            expect(legacyIos.action).toEqual({
                kind: 'external-actions',
                url: 'https://github.com/funnycups/Luker/actions/workflows/ios-ipa.yml',
                workflowUrl: 'https://github.com/funnycups/Luker/actions/workflows/ios-ipa.yml',
            });
        }

        const legacyHarmony = await checkForUpdates({
            ring: 'dev',
            manual: true,
            updateCheckDisabled: false,
            client: { shell: 'harmony', isLocalBackend: true },
            versionInfo: makePackagedVersion({ gitRevision: null, gitBranch: null }),
            apiBase: stub.baseUrl,
        });
        expect(legacyHarmony.status).toBe('revision_unknown');
        expect(legacyHarmony.action).toEqual({
            kind: 'external-repo',
            url: 'https://github.com/funnycups/Luker/commits/release',
        });

        // 4. Shallow git clone (no origin/release) with known revision -> /commits fallback
        const shallowDir = makeTempDir('luker-shallow-clone-');
        fs.writeFileSync(path.join(shallowDir, 'package.json'), JSON.stringify({ name: '@funnycups/luker', version: '2.9.0' }));
        execFileSync('git', ['init', '-q', '-b', 'release'], { cwd: shallowDir });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: shallowDir });
        execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: shallowDir });
        execFileSync('git', ['add', 'package.json'], { cwd: shallowDir });
        execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: shallowDir });

        const shallowBehind = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({ gitRevision: '123456789', repoDir: shallowDir }),
            apiBase: stub.baseUrl,
        });
        expect(shallowBehind.status).toBe('update_available');
        expect(shallowBehind.reason).toBe('upgrade');
        expect(shallowBehind.isLatest).toBe(false);

        const shallowEqual = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({ gitRevision: 'fedcba987', repoDir: shallowDir }),
            apiBase: stub.baseUrl,
        });
        expect(shallowEqual.status).toBe('up_to_date');
        expect(shallowEqual.isLatest).toBe(true);
    });

    test('dev ring treats empty /commits as up_to_date and falls back to rawCommits.length when compare ahead_by is null', async () => {
        const repository = getGitHubRepository();
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/compare/nullcount1...release`) {
                jsonResponse(res, 200, {
                    ahead_by: null,
                    behind_by: null,
                    html_url: 'https://github.com/funnycups/Luker/compare/nullcount1...release',
                    commits: [
                        {
                            sha: '111111111abcdef0000000000000000000000001',
                            html_url: 'https://github.com/funnycups/Luker/commit/111111111',
                            commit: { message: 'feat: first commit', committer: { date: '2026-11-29T10:00:00Z' } },
                        },
                        {
                            sha: '222222222abcdef0000000000000000000000002',
                            html_url: 'https://github.com/funnycups/Luker/commit/222222222',
                            commit: { message: 'feat: second commit', committer: { date: '2026-11-29T11:00:00Z' } },
                        },
                    ],
                });
                return;
            }
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/commits`) {
                jsonResponse(res, 200, []);
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(stub);

        const emptyCommitsResult = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeDockerVersion({ gitRevision: 'abc123456' }),
            apiBase: stub.baseUrl,
        });
        expect(emptyCommitsResult.status).toBe('up_to_date');
        expect(emptyCommitsResult.reason).toBeNull();
        expect(emptyCommitsResult.isLatest).toBe(true);
        expect(emptyCommitsResult.target.revision).toBeNull();
        expect(emptyCommitsResult.target.commits).toEqual([]);
        expect(emptyCommitsResult.action).toEqual({ kind: 'none' });

        const nullAheadResult = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeDockerVersion({ gitRevision: 'nullcount1' }),
            apiBase: stub.baseUrl,
        });
        expect(nullAheadResult.status).toBe('update_available');
        expect(nullAheadResult.reason).toBe('upgrade');
        expect(nullAheadResult.isLatest).toBe(false);
        expect(nullAheadResult.target.commitsBehind).toBe(2);
        expect(nullAheadResult.target.revision).toBe('222222222');
    });

    test('local git checkout with unpushed commit computes git merge-base HEAD origin/release on Compare 404', async () => {
        const repository = getGitHubRepository();
        const bareDir = makeTempDir('luker-bare-remote-');
        const workDir = makeTempDir('luker-work-clone-');

        execFileSync('git', ['init', '--bare', '-q', '-b', 'release', bareDir]);
        execFileSync('git', ['clone', '-q', bareDir, workDir]);
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir });
        execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workDir });
        fs.writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: '@funnycups/luker', version: '2.9.0' }));
        execFileSync('git', ['add', 'package.json'], { cwd: workDir });
        execFileSync('git', ['commit', '-q', '-m', 'base commit'], { cwd: workDir });
        execFileSync('git', ['push', '-q', '-u', 'origin', 'release'], { cwd: workDir });
        const baseFullSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, encoding: 'utf8' }).trim();

        // Create an unpushed local commit on top of origin/release
        fs.writeFileSync(path.join(workDir, 'local.txt'), 'local unpushed work\n');
        execFileSync('git', ['add', 'local.txt'], { cwd: workDir });
        execFileSync('git', ['commit', '-q', '-m', 'local unpushed commit'], { cwd: workDir });

        const versionInfo = await getVersion({ baseDir: workDir, env: {}, isDockerRuntime: false });
        expect(versionInfo.deploymentKind).toBe('git');
        expect(versionInfo.gitManageable).toBe(true);

        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/compare/${versionInfo.gitRevision}...release`) {
                jsonResponse(res, 404, { message: 'Not Found' });
                return;
            }
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/compare/${baseFullSha}...release`) {
                jsonResponse(res, 200, {
                    ahead_by: 1,
                    html_url: `https://github.com/funnycups/Luker/compare/${baseFullSha}...release`,
                    commits: [
                        {
                            sha: 'abcdef0123456789abcdef0123456789abcdef01',
                            html_url: 'https://github.com/funnycups/Luker/commit/abcdef012',
                            commit: {
                                message: 'feat: upstream commit after base',
                                committer: { date: '2026-11-30T01:00:00Z' },
                            },
                        },
                    ],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Unexpected path' });
        });
        activeStubs.push(stub);

        const status = await fetchDevBranchStatus({
            currentRevision: versionInfo.gitRevision,
            defaultBranch: versionInfo.defaultBranch,
            isGitRepo: true,
            repoDir: workDir,
            apiBase: stub.baseUrl,
        });
        expect(status.source).toBe('compare');
        expect(status.aheadBy).toBe(1);
        expect(status.targetRevision).toBe('abcdef012');
        expect(stub.requests.map(r => r.path)).toEqual([
            `/repos/${repository.owner}/${repository.repo}/compare/${versionInfo.gitRevision}...release`,
            `/repos/${repository.owner}/${repository.repo}/compare/${baseFullSha}...release`,
        ]);
    });

    test('resolves exact platform actions across all 7 targets and handles remote Android backend + custom git branches', async () => {
        const repository = getGitHubRepository();
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/releases/latest`) {
                jsonResponse(res, 200, {
                    tag_name: 'v2.10.0',
                    name: 'Luker v2.10.0',
                    html_url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
                    published_at: '2026-11-30T00:00:00Z',
                    body: 'Release 2.10.0',
                    assets: [
                        { name: 'Luker-v2.10.0-mac-arm64.dmg', browser_download_url: 'https://example.invalid/Luker.dmg', size: 100 },
                        { name: 'app-arm64-v8a-release.apk', browser_download_url: 'https://example.invalid/arm64.apk', size: 200 },
                    ],
                });
                return;
            }
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/compare/oldrev123...release`) {
                jsonResponse(res, 200, {
                    ahead_by: 2,
                    html_url: 'https://github.com/funnycups/Luker/compare/oldrev123...release',
                    commits: [
                        {
                            sha: 'newrev1234567890abcdef1234567890abcdef12',
                            html_url: 'https://github.com/funnycups/Luker/commit/newrev123',
                            commit: { message: 'feat: dev update', committer: { date: '2026-11-30T00:00:00Z' } },
                        },
                    ],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(stub);

        // Desktop: matched asset -> desktop-install, missing asset -> external-release, dev -> external-actions
        const desktopInstall = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'desktop', isLocalBackend: true, desktop: { platform: 'darwin', arch: 'arm64' } },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(desktopInstall.action).toMatchObject({
            kind: 'desktop-install',
            asset: { name: 'Luker-v2.10.0-mac-arm64.dmg', url: 'https://example.invalid/Luker.dmg', size: 100 },
        });

        const desktopMissing = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'desktop', isLocalBackend: true, desktop: { platform: 'linux', arch: 'x64', flavour: 'rpm' } },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(desktopMissing.action).toEqual({
            kind: 'external-release',
            url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
            asset: null,
        });

        const desktopDev = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            client: { shell: 'desktop', isLocalBackend: true, desktop: { platform: 'darwin', arch: 'arm64' } },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(desktopDev.action).toEqual({
            kind: 'external-actions',
            url: 'https://github.com/funnycups/Luker/actions/workflows/desktop-release.yml',
            workflowUrl: 'https://github.com/funnycups/Luker/actions/workflows/desktop-release.yml',
        });

        // Android local vs Android remote (Review Focus #4)
        const androidLocal = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'android', isLocalBackend: true, android: { abis: ['arm64-v8a'] } },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(androidLocal.action).toMatchObject({
            kind: 'android-install',
            asset: { name: 'app-arm64-v8a-release.apk' },
        });

        const androidDev = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            client: { shell: 'android', isLocalBackend: true, android: { abis: ['arm64-v8a'] } },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(androidDev.action).toEqual({
            kind: 'external-actions',
            url: 'https://github.com/funnycups/Luker/actions/workflows/android-apk.yml',
            workflowUrl: 'https://github.com/funnycups/Luker/actions/workflows/android-apk.yml',
        });

        const androidRemote = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'android', isLocalBackend: false, android: { abis: ['arm64-v8a'] } },
            versionInfo: makeGitVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(androidRemote.action.kind).toBe('self-update-git');

        // iOS local
        const iosRelease = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'ios', isLocalBackend: true },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(iosRelease.action).toEqual({
            kind: 'external-release',
            url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
        });

        const iosDev = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            client: { shell: 'ios', isLocalBackend: true },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(iosDev.action).toEqual({
            kind: 'external-actions',
            url: 'https://github.com/funnycups/Luker/actions/workflows/ios-ipa.yml',
            workflowUrl: 'https://github.com/funnycups/Luker/actions/workflows/ios-ipa.yml',
        });

        // HarmonyOS local
        const harmonyRelease = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'harmony', isLocalBackend: true },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(harmonyRelease.action).toEqual({
            kind: 'external-release',
            url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
        });

        const harmonyDev = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            client: { shell: 'harmony', isLocalBackend: true },
            versionInfo: makePackagedVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(harmonyDev.action).toEqual({
            kind: 'external-repo',
            url: 'https://github.com/funnycups/Luker/commits/release',
        });

        // Docker
        const dockerRelease = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            versionInfo: makeDockerVersion({ lukerVersion: '2.9.0' }),
            apiBase: stub.baseUrl,
        });
        expect(dockerRelease.action).toEqual({
            kind: 'docker-instructions',
            url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
            dockerImage: 'ghcr.io/funnycups/luker:v2.10.0',
            dockerCommands: ['docker pull ghcr.io/funnycups/luker:v2.10.0'],
        });

        const dockerDev = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeDockerVersion({ lukerVersion: '2.9.0', gitRevision: 'oldrev123' }),
            apiBase: stub.baseUrl,
        });
        expect(dockerDev.action).toEqual({
            kind: 'docker-instructions',
            url: 'https://github.com/funnycups/Luker/commits/release',
            dockerImage: 'ghcr.io/funnycups/luker:dev',
            dockerCommands: ['docker pull ghcr.io/funnycups/luker:dev'],
        });

        // Packaged web
        const packagedWebDev = resolveUpdateAction({
            status: 'update_available',
            ring: 'dev',
            client: { shell: 'web' },
            current: { deploymentKind: 'packaged', gitManageable: false },
            target: { htmlUrl: 'https://github.com/funnycups/Luker/commits/release' },
            releaseAssets: [],
            repository,
        });
        expect(packagedWebDev).toEqual({
            kind: 'external-repo',
            url: 'https://github.com/funnycups/Luker/commits/release',
        });

        // Custom git branch (gitManageable: false) suppresses auto-prompt and populates gitBlockedReason
        const customBranchRelease = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({
                lukerVersion: '2.9.0',
                gitBranch: 'feat/custom',
                gitManageable: false,
            }),
            apiBase: stub.baseUrl,
        });
        expect(customBranchRelease.status).toBe('update_available');
        expect(customBranchRelease.autoPromptSuppressed).toBe(true);
        expect(customBranchRelease.current.gitBlockedReason).toContain('feat/custom');
        expect(customBranchRelease.action).toEqual({
            kind: 'external-release',
            url: 'https://github.com/funnycups/Luker/releases/tag/v2.10.0',
        });

        const customBranchDev = await checkForUpdates({
            ring: 'dev',
            updateCheckDisabled: false,
            versionInfo: makeGitVersion({
                lukerVersion: '2.9.0',
                gitRevision: 'oldrev123',
                gitBranch: 'HEAD',
                gitTag: null,
                gitManageable: false,
            }),
            apiBase: stub.baseUrl,
        });
        expect(customBranchDev.autoPromptSuppressed).toBe(true);
        expect(customBranchDev.current.gitBlockedReason).toMatch(/untagged detached HEAD/i);
        expect(customBranchDev.action).toEqual({
            kind: 'external-repo',
            url: 'https://github.com/funnycups/Luker/commits/release',
        });

        // Desktop running from a non-default git branch updates via desktop installer, not git pull
        const desktopOnCustomBranch = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: { shell: 'desktop', isLocalBackend: true, desktop: { platform: 'darwin', arch: 'arm64' } },
            versionInfo: makeGitVersion({
                lukerVersion: '2.9.0',
                gitBranch: 'feat/custom',
                gitManageable: false,
            }),
            apiBase: stub.baseUrl,
        });
        expect(desktopOnCustomBranch.status).toBe('update_available');
        expect(desktopOnCustomBranch.autoPromptSuppressed).toBe(false);
        expect(desktopOnCustomBranch.current.gitBlockedReason).toBeNull();
        expect(desktopOnCustomBranch.action).toMatchObject({
            kind: 'desktop-install',
            asset: { name: 'Luker-v2.10.0-mac-arm64.dmg' },
        });
    });

    test('surfaces structured error payload on manual network/API errors without swallowing them', async () => {
        const stub = await startHttpStub((_req, res) => {
            jsonResponse(res, 503, { message: 'Service Unavailable' });
        });
        activeStubs.push(stub);

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        const manualResult = await checkForUpdates({
            ring: 'release',
            manual: true,
            updateCheckDisabled: false,
            versionInfo: makeGitVersion(),
            apiBase: stub.baseUrl,
        });

        expect(manualResult).toMatchObject({
            ringConfigured: true,
            ring: 'release',
            updateCheckFailed: true,
            isLatest: true,
            autoPromptSuppressed: true,
            status: 'error',
            reason: null,
            target: null,
            action: { kind: 'none' },
        });
        expect(manualResult.updateCheckError).toContain('503');
        expect(warnSpy).not.toHaveBeenCalled();

        const bgResult = await checkForUpdates({
            ring: 'release',
            manual: false,
            updateCheckDisabled: false,
            versionInfo: makeGitVersion(),
            apiBase: stub.baseUrl,
        });
        expect(bgResult.status).toBe('error');
        expect(bgResult.updateCheckFailed).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    test('resolves versionInfo and updateCheckDisabled lazily when omitted and handles npm fallback edge cases', async () => {
        const repository = getGitHubRepository();
        const ghStub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/releases/latest`) {
                jsonResponse(res, 200, {
                    tag_name: 'v9.9.9',
                    name: 'Luker v9.9.9',
                    html_url: 'https://github.com/funnycups/Luker/releases/tag/v9.9.9',
                    published_at: '2026-11-30T00:00:00Z',
                    body: 'Lazy util resolution release',
                    assets: [],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        const npmStub = await startHttpStub((_req, res, url) => {
            const decoded = decodeURIComponent(url.pathname);
            if (decoded === '/@funnycups/luker') {
                jsonResponse(res, 200, {
                    'dist-tags': { dev: '2.10.0-alpha.1' },
                    versions: {
                        '2.10.0-alpha.1': { gitHead: 'abcdef1234567890abcdef1234567890abcdef12' },
                    },
                });
                return;
            }
            if (decoded === '/missing-pkg') {
                jsonResponse(res, 404, { error: 'Not found' });
                return;
            }
            jsonResponse(res, 500, { error: 'Registry down' });
        });
        activeStubs.push(ghStub, npmStub);

        const lazyResult = await checkForUpdates({
            ring: 'release',
            apiBase: ghStub.baseUrl,
        });
        expect(lazyResult.status).toBe('update_available');
        expect(lazyResult.current.deploymentKind).toBe('git');
        expect(lazyResult.target.releaseNotes).toBe('Lazy util resolution release');

        await expect(fetchLatestNpmDevVersion({
            packageName: '@funnycups/luker',
            registryBase: npmStub.baseUrl,
        })).resolves.toEqual({
            version: '2.10.0-alpha.1',
            revision: 'abcdef123',
        });

        await expect(fetchLatestNpmDevVersion({
            packageName: 'missing-pkg',
            registryBase: npmStub.baseUrl,
        })).resolves.toBeNull();

        await expect(fetchLatestNpmDevVersion({
            packageName: 'error-pkg',
            registryBase: npmStub.baseUrl,
        })).rejects.toThrow('500');

        const androidRemoteDocker = resolveUpdateAction({
            status: 'update_available',
            ring: 'release',
            client: { shell: 'android', isLocalBackend: false, android: { abis: ['arm64-v8a'] } },
            current: { deploymentKind: 'docker', gitManageable: false },
            target: { tagName: 'v9.9.9', htmlUrl: 'https://github.com/funnycups/Luker/releases/tag/v9.9.9' },
            releaseAssets: [{ name: 'app-arm64-v8a-release.apk', url: 'https://example.invalid/a.apk', size: 10 }],
            repository,
        });
        expect(androidRemoteDocker).toEqual({
            kind: 'docker-instructions',
            url: 'https://github.com/funnycups/Luker/releases/tag/v9.9.9',
            dockerImage: 'ghcr.io/funnycups/luker:v9.9.9',
            dockerCommands: ['docker pull ghcr.io/funnycups/luker:v9.9.9'],
        });

        const androidMissingApk = resolveUpdateAction({
            status: 'update_available',
            ring: 'prerelease',
            client: { shell: 'android', isLocalBackend: true, android: { abis: ['arm64-v8a'] } },
            current: { deploymentKind: 'packaged', gitManageable: false },
            target: { tagName: 'v9.9.9', htmlUrl: 'https://github.com/funnycups/Luker/releases/tag/v9.9.9' },
            releaseAssets: [],
            repository,
        });
        expect(androidMissingApk).toEqual({
            kind: 'external-release',
            url: 'https://github.com/funnycups/Luker/releases/tag/v9.9.9',
            asset: null,
        });
    });
});
