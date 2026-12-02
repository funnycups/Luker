import { afterEach, describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
    executeServerUpdate,
    getGitUpdateStatus,
    startGitUpdate,
} from '../src/updater.js';

const tempDirs = [];
const activeStubs = [];
const originalPath = process.env.PATH;

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function git(cwd, args) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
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
            const stub = {
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                requests,
                stop() {
                    return new Promise((stopResolve, stopReject) => {
                        if (!server.listening) {
                            stopResolve();
                            return;
                        }
                        server.close(error => (error ? stopReject(error) : stopResolve()));
                    });
                },
            };
            activeStubs.push(stub);
            resolve(stub);
        });
    });
}

function jsonResponse(response, status, body) {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
}

function createBareAndClone({ defaultBranch = 'release' } = {}) {
    const rootDir = makeTempDir('luker-git-rings-');
    const bareDir = path.join(rootDir, 'remote.git');
    const seedDir = path.join(rootDir, 'seed');
    const workDir = path.join(rootDir, 'work');

    fs.mkdirSync(bareDir, { recursive: true });
    git(bareDir, ['init', '--bare', '-q', '-b', defaultBranch]);

    git(rootDir, ['clone', '-q', bareDir, seedDir]);
    git(seedDir, ['config', 'user.email', 'test@example.com']);
    git(seedDir, ['config', 'user.name', 'Test User']);
    git(seedDir, ['checkout', '-q', '-B', defaultBranch]);

    const commitFile = (relPath, content, message) => {
        const absPath = path.join(seedDir, relPath);
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, content, 'utf8');
        git(seedDir, ['add', relPath]);
        git(seedDir, ['commit', '-q', '-m', message]);
        return git(seedDir, ['rev-parse', 'HEAD']);
    };

    const tagHead = (tagName, annotated = false) => {
        if (annotated) {
            git(seedDir, ['tag', '-a', tagName, '-m', `Release ${tagName}`]);
        } else {
            git(seedDir, ['tag', tagName]);
        }
        git(seedDir, ['push', '-q', 'origin', tagName]);
    };

    const pushBranch = () => {
        git(seedDir, ['push', '-q', '-u', 'origin', defaultBranch]);
    };

    // Initial commit c0 on default branch so clone succeeds with origin/HEAD set.
    const c0 = commitFile('version.txt', '2.8.0\n', 'chore: release 2.8.0');
    tagHead('v2.8.0', true);
    pushBranch();

    git(rootDir, ['clone', '-q', bareDir, workDir]);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'user.name', 'Test User']);

    return {
        rootDir,
        bareDir,
        seedDir,
        workDir,
        c0,
        commitFile,
        tagHead,
        pushBranch,
    };
}

async function waitForGitUpdateFinish(runId) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        const status = getGitUpdateStatus();
        if (status.runId === runId && !status.running) {
            return status;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for runId ${runId}`);
}

afterEach(async () => {
    process.env.PATH = originalPath;
    while (activeStubs.length > 0) {
        await activeStubs.pop().stop();
    }
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('ring-aware git self-update execution', () => {
    test('release ring checks out exact tag (detached HEAD) and does not pull newer unreleased commits on origin/release', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0', true);
        const c2 = fixture.commitFile('unreleased.txt', 'ahead commit\n', 'feat: unreleased dev commit');
        fixture.pushBranch();

        // Start working clone on detached v2.8.0.
        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.8.0']);

        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases/latest')) {
                jsonResponse(res, 200, {
                    tag_name: 'v2.9.0',
                    name: 'Luker v2.9.0',
                    html_url: 'https://example.invalid/releases/tag/v2.9.0',
                    published_at: '2026-11-28T00:00:00Z',
                    body: 'Release notes',
                    assets: [],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });

        const logs = [];
        const first = await executeServerUpdate({
            ring: 'release',
            repoDir: fixture.workDir,
            apiBase: stub.baseUrl,
            skipDependencyInstall: true,
            onLog: entry => logs.push(entry),
        });

        expect(first).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: fixture.c0,
            currentHead: c1,
            targetVersion: '2.9.0',
        });
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c1);
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).not.toBe(c2);
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
        expect(git(fixture.workDir, ['tag', '--points-at', 'HEAD'])).toBe('v2.9.0');
        expect(fs.existsSync(path.join(fixture.workDir, 'unreleased.txt'))).toBe(false);
        expect(logs.length).toBeGreaterThan(0);

        // Running again on release ring stays on v2.9.0 and does not advance to c2.
        const second = await executeServerUpdate({
            ring: 'release',
            repoDir: fixture.workDir,
            apiBase: stub.baseUrl,
            skipDependencyInstall: true,
        });

        expect(second).toMatchObject({
            updated: false,
            restartRecommended: false,
            previousHead: c1,
            currentHead: c1,
        });
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c1);
    });

    test('prerelease ring checks out prerelease tag (e.g. v2.9.1-rc.1) accurately', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        const c2 = fixture.commitFile('version.txt', '2.9.1-rc.1\n', 'chore: rc 1');
        fixture.tagHead('v2.9.1-rc.1');
        fixture.commitFile('dev-only.txt', 'dev\n', 'feat: post-rc commit');
        fixture.pushBranch();

        git(fixture.workDir, ['fetch', '-q', 'origin', '--tags']);
        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.9.0']);

        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases')) {
                jsonResponse(res, 200, [
                    {
                        tag_name: 'v2.9.1-rc.1',
                        name: 'Luker v2.9.1-rc.1',
                        html_url: 'https://example.invalid/releases/tag/v2.9.1-rc.1',
                        published_at: '2026-11-29T00:00:00Z',
                        prerelease: true,
                        draft: false,
                        body: 'RC notes',
                        assets: [],
                    },
                    {
                        tag_name: 'v2.9.0',
                        name: 'Luker v2.9.0',
                        html_url: 'https://example.invalid/releases/tag/v2.9.0',
                        published_at: '2026-11-28T00:00:00Z',
                        prerelease: false,
                        draft: false,
                        body: 'Stable notes',
                        assets: [],
                    },
                ]);
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });

        const result = await executeServerUpdate({
            ring: 'prerelease',
            repoDir: fixture.workDir,
            apiBase: stub.baseUrl,
            skipDependencyInstall: true,
        });

        expect(result).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c1,
            currentHead: c2,
            targetVersion: '2.9.1-rc.1',
        });
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c2);
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
        expect(git(fixture.workDir, ['tag', '--points-at', 'HEAD'])).toBe('v2.9.1-rc.1');
        expect(fs.readFileSync(path.join(fixture.workDir, 'version.txt'), 'utf8')).toBe('2.9.1-rc.1\n');
    });

    test('switching from dev (ahead of tag on release branch) to release ring checks out target tag cleanly', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        const c2 = fixture.commitFile('unreleased.txt', 'dev work\n', 'feat: dev work ahead of tag');
        fixture.pushBranch();

        git(fixture.workDir, ['pull', '-q', '--ff-only']);
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('release');
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c2);

        const result = await executeServerUpdate({
            ring: 'release',
            targetTag: '2.9.0',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(result).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c2,
            currentHead: c1,
            targetVersion: '2.9.0',
        });
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c1);
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
        expect(git(fixture.workDir, ['tag', '--points-at', 'HEAD'])).toBe('v2.9.0');
    });

    test('switching from detached tag to dev ring re-attaches release branch and fast-forwards to origin/release', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        const c2 = fixture.commitFile('dev.txt', 'latest dev commit\n', 'feat: latest dev');
        fixture.pushBranch();

        git(fixture.workDir, ['fetch', '-q', 'origin', '--tags']);
        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.9.0']);
        // Also ensure work works when local release branch does not exist yet.
        git(fixture.workDir, ['branch', '-D', 'release']);

        const result = await executeServerUpdate({
            ring: 'dev',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(result).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c1,
            currentHead: c2,
        });
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('release');
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c2);
        expect(fs.readFileSync(path.join(fixture.workDir, 'dev.txt'), 'utf8')).toBe('latest dev commit\n');
    });

    test('switching from detached tag to dev ring when tag equals origin/release re-attaches branch with updated: true and restartRecommended: false', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        fixture.pushBranch();

        git(fixture.workDir, ['fetch', '-q', 'origin', '--tags']);
        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.9.0']);

        const result = await executeServerUpdate({
            ring: 'dev',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(result).toMatchObject({
            updated: true,
            restartRecommended: false,
            previousHead: c1,
            currentHead: c1,
        });
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('release');
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c1);
    });

    test('dirty working tree is stashed before tag checkout and restored via stash pop after', async () => {
        const fixture = createBareAndClone();
        fixture.commitFile('notes.txt', 'base note\n', 'docs: add notes');
        fixture.tagHead('v2.8.1');
        fixture.pushBranch();
        const cTarget = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        fixture.pushBranch();

        git(fixture.workDir, ['fetch', '-q', 'origin', '--tags']);
        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.8.1']);
        fs.writeFileSync(path.join(fixture.workDir, 'notes.txt'), 'local modified note\n', 'utf8');
        fs.writeFileSync(path.join(fixture.workDir, 'local-untracked.txt'), 'untracked secret\n', 'utf8');

        const result = await executeServerUpdate({
            ring: 'release',
            targetTag: 'v2.9.0',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(result.updated).toBe(true);
        expect(result.currentHead).toBe(cTarget);
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(cTarget);
        expect(fs.readFileSync(path.join(fixture.workDir, 'version.txt'), 'utf8')).toBe('2.9.0\n');
        expect(fs.readFileSync(path.join(fixture.workDir, 'notes.txt'), 'utf8')).toBe('local modified note\n');
        expect(fs.readFileSync(path.join(fixture.workDir, 'local-untracked.txt'), 'utf8')).toBe('untracked secret\n');
        expect(git(fixture.workDir, ['stash', 'list'])).toBe('');
    });

    test('stash pop conflict fails visibly without dropping the stash and mentions git stash list', async () => {
        const fixture = createBareAndClone();
        fixture.commitFile('shared.txt', 'base line\n', 'chore: add shared file');
        fixture.tagHead('v2.8.1');
        fixture.pushBranch();
        const cTarget = fixture.commitFile('shared.txt', 'upstream v2.9.0 line\n', 'chore: update shared file in v2.9.0');
        fixture.tagHead('v2.9.0');
        fixture.pushBranch();

        git(fixture.workDir, ['fetch', '-q', 'origin', '--tags']);
        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.8.1']);
        fs.writeFileSync(path.join(fixture.workDir, 'shared.txt'), 'local conflicting line\n', 'utf8');

        const logs = [];
        let caughtError = null;
        try {
            await executeServerUpdate({
                ring: 'release',
                targetTag: 'v2.9.0',
                repoDir: fixture.workDir,
                skipDependencyInstall: true,
                onLog: entry => logs.push(entry),
            });
        } catch (error) {
            caughtError = error;
        }

        expect(caughtError).toBeInstanceOf(Error);
        expect(caughtError.message).toMatch(/git stash list/i);
        expect(caughtError.message).toContain('shared.txt');
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(cTarget);

        const stashList = git(fixture.workDir, ['stash', 'list']);
        expect(stashList).not.toBe('');
        expect(stashList).toContain('luker-update-');
        expect(logs.some(entry => entry.level === 'error' && entry.message.includes('shared.txt'))).toBe(true);
    });

    test('updates a custom local branch on dev and release rings without requiring local branch name release', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        const c2 = fixture.commitFile('dev.txt', 'ahead dev commit\n', 'feat: dev ahead of tag');
        fixture.pushBranch();

        // Simulate a user who switched to a differently named local branch without upstream configured.
        git(fixture.workDir, ['checkout', '-q', '-b', 'luker']);
        git(fixture.workDir, ['branch', '-D', 'release']);

        const devResult = await executeServerUpdate({
            ring: 'dev',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(devResult).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: fixture.c0,
            currentHead: c2,
        });
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('luker');
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c2);
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', '@{u}'])).toBe('origin/release');

        const releaseResult = await executeServerUpdate({
            ring: 'release',
            targetTag: 'v2.9.0',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(releaseResult).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c2,
            currentHead: c1,
            targetVersion: '2.9.0',
        });
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c1);
        expect(git(fixture.workDir, ['tag', '--points-at', 'HEAD'])).toBe('v2.9.0');
        expect(git(fixture.workDir, ['rev-parse', 'refs/heads/luker'])).toBe(c2);
    });

    test('updates from an untagged detached HEAD on both release and dev rings', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('work.txt', 'untagged\n', 'feat: untagged commit');
        const c2 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        const c3 = fixture.commitFile('latest.txt', 'latest\n', 'feat: post-release dev commit');
        fixture.pushBranch();

        git(fixture.workDir, ['fetch', '-q', 'origin']);
        git(fixture.workDir, ['checkout', '-q', '--detach', c1]);

        const releaseResult = await executeServerUpdate({
            ring: 'release',
            targetTag: 'v2.9.0',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(releaseResult).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c1,
            currentHead: c2,
            targetVersion: '2.9.0',
        });
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c2);

        git(fixture.workDir, ['checkout', '-q', '--detach', c1]);
        const devResult = await executeServerUpdate({
            ring: 'dev',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });

        expect(devResult).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c1,
            currentHead: c3,
        });
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('release');
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c3);
    });

    test('uses the Luker remote and preserves unrelated origin branches in a dual-remote checkout', async () => {
        const lukerFixture = createBareAndClone({ defaultBranch: 'release' });
        const c1 = lukerFixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        lukerFixture.tagHead('v2.9.0', true);
        const c2 = lukerFixture.commitFile('luker-dev.txt', 'latest luker dev\n', 'feat: latest luker');
        lukerFixture.pushBranch();

        const rootDir = makeTempDir('luker-dual-remote-');
        const otherBare = path.join(rootDir, 'other.git');
        const otherSeed = path.join(rootDir, 'other-seed');
        const workDir = path.join(rootDir, 'work');

        fs.mkdirSync(otherBare, { recursive: true });
        git(otherBare, ['init', '--bare', '-q', '-b', 'release']);
        git(rootDir, ['clone', '-q', otherBare, otherSeed]);
        git(otherSeed, ['config', 'user.email', 'test@example.com']);
        git(otherSeed, ['config', 'user.name', 'Test User']);
        fs.writeFileSync(path.join(otherSeed, 'upstream-base.txt'), 'base\n', 'utf8');
        git(otherSeed, ['add', 'upstream-base.txt']);
        git(otherSeed, ['commit', '-q', '-m', 'chore: upstream base']);
        const otherHead = git(otherSeed, ['rev-parse', 'HEAD']);
        git(otherSeed, ['push', '-q', '-u', 'origin', 'release']);

        // Clone the other repo as origin (with its own local release branch), then add Luker as remote 'luker'.
        git(rootDir, ['clone', '-q', otherBare, workDir]);
        git(workDir, ['config', 'user.email', 'test@example.com']);
        git(workDir, ['config', 'user.name', 'Test User']);
        git(workDir, ['config', `url.${lukerFixture.bareDir}.insteadOf`, 'https://github.com/funnycups/Luker.git']);
        git(workDir, ['remote', 'add', 'luker', 'https://github.com/funnycups/Luker.git']);
        git(workDir, ['fetch', '-q', 'luker']);
        git(workDir, ['checkout', '-q', '-b', 'luker', lukerFixture.c0]);
        git(workDir, ['branch', '--set-upstream-to=luker/release', 'luker']);

        // 1. dev ring updates local 'luker' from 'luker/release' without touching origin's local 'release'.
        const devResult = await executeServerUpdate({
            ring: 'dev',
            repoDir: workDir,
            skipDependencyInstall: true,
        });
        expect(devResult).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: lukerFixture.c0,
            currentHead: c2,
        });
        expect(git(workDir, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/luker');
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(c2);
        expect(git(workDir, ['rev-parse', 'refs/heads/release'])).toBe(otherHead);

        // 2. release ring fetches and checks out Luker tag from remote 'luker'.
        const releaseResult = await executeServerUpdate({
            ring: 'release',
            targetTag: 'v2.9.0',
            repoDir: workDir,
            skipDependencyInstall: true,
        });
        expect(releaseResult).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c2,
            currentHead: c1,
            targetVersion: '2.9.0',
        });
        expect(git(workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(c1);

        // 3. Switching from detached tag back to dev reattaches to local 'luker' (tracking luker/release), not origin's 'release'.
        const reattachResult = await executeServerUpdate({
            ring: 'dev',
            repoDir: workDir,
            skipDependencyInstall: true,
        });
        expect(reattachResult).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: c1,
            currentHead: c2,
        });
        expect(git(workDir, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/luker');
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(c2);
        expect(git(workDir, ['rev-parse', 'refs/heads/release'])).toBe(otherHead);
    });

    test('recovers when origin/HEAD and branch upstream point to a pruned branch after switching origin URL', async () => {
        const rootDir = makeTempDir('luker-stale-origin-head-');
        const oldBare = path.join(rootDir, 'old.git');
        const lukerBare = path.join(rootDir, 'luker.git');
        const seedDir = path.join(rootDir, 'seed');
        const workDir = path.join(rootDir, 'work');

        fs.mkdirSync(oldBare, { recursive: true });
        fs.mkdirSync(lukerBare, { recursive: true });
        git(oldBare, ['init', '--bare', '-q', '-b', 'staging']);
        git(lukerBare, ['init', '--bare', '-q', '-b', 'release']);

        git(rootDir, ['clone', '-q', oldBare, seedDir]);
        git(seedDir, ['config', 'user.email', 'test@example.com']);
        git(seedDir, ['config', 'user.name', 'Test User']);
        git(seedDir, ['checkout', '-q', '-B', 'staging']);
        fs.writeFileSync(path.join(seedDir, 'version.txt'), '2.8.0\n', 'utf8');
        git(seedDir, ['add', 'version.txt']);
        git(seedDir, ['commit', '-q', '-m', 'chore: shared base']);
        const baseHead = git(seedDir, ['rev-parse', 'HEAD']);
        git(seedDir, ['push', '-q', '-u', 'origin', 'staging']);

        // Push Luker's release branch (with a newer commit) to lukerBare.
        git(seedDir, ['remote', 'add', 'luker', lukerBare]);
        git(seedDir, ['checkout', '-q', '-b', 'release']);
        fs.writeFileSync(path.join(seedDir, 'version.txt'), '2.9.0\n', 'utf8');
        git(seedDir, ['add', 'version.txt']);
        git(seedDir, ['commit', '-q', '-m', 'feat: luker update']);
        const lukerHead = git(seedDir, ['rev-parse', 'HEAD']);
        git(seedDir, ['push', '-q', 'luker', 'release']);

        // Clone oldBare -> local branch is 'staging', origin/HEAD -> origin/staging, upstream -> origin/staging.
        git(rootDir, ['clone', '-q', oldBare, workDir]);
        git(workDir, ['config', 'user.email', 'test@example.com']);
        git(workDir, ['config', 'user.name', 'Test User']);
        // Switch origin URL to lukerBare without updating origin/HEAD or upstream tracking.
        git(workDir, ['remote', 'set-url', 'origin', lukerBare]);

        const result = await executeServerUpdate({
            ring: 'dev',
            repoDir: workDir,
            skipDependencyInstall: true,
        });

        expect(result).toMatchObject({
            updated: true,
            restartRecommended: true,
            previousHead: baseHead,
            currentHead: lukerHead,
        });
        expect(git(workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('staging');
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(lukerHead);
        expect(git(workDir, ['rev-parse', '--abbrev-ref', '@{u}'])).toBe('origin/release');
    });

    test('startGitUpdate delegates to executeServerUpdate and reports ring-aware status/logs', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('version.txt', '2.9.0\n', 'chore: release 2.9.0');
        fixture.tagHead('v2.9.0');
        fixture.commitFile('dev-only.txt', 'ahead\n', 'feat: ahead');
        fixture.pushBranch();

        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.8.0']);

        const started = startGitUpdate({
            ring: 'release',
            targetTag: 'v2.9.0',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });
        expect(started.started).toBe(true);

        const finalStatus = await waitForGitUpdateFinish(started.runId);
        expect(finalStatus).toMatchObject({
            runId: started.runId,
            running: false,
            status: 'succeeded',
            updated: true,
            restartRecommended: true,
            lastError: null,
        });
        expect(finalStatus.logs.length).toBeGreaterThan(0);
        expect(git(fixture.workDir, ['rev-parse', 'HEAD'])).toBe(c1);
    });

    test('dev ring rebases diverged local commits on release branch and reports no-op when already up to date', async () => {
        const fixture = createBareAndClone();
        const c1 = fixture.commitFile('upstream.txt', 'upstream change\n', 'feat: upstream dev commit');
        fixture.pushBranch();

        // Create a local unpushed commit on release branch touching a different file.
        fs.writeFileSync(path.join(fixture.workDir, 'local-only.txt'), 'local change\n', 'utf8');
        git(fixture.workDir, ['add', 'local-only.txt']);
        git(fixture.workDir, ['commit', '-q', '-m', 'feat: local commit']);

        const rebased = await executeServerUpdate({
            ring: 'dev',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });
        expect(rebased.updated).toBe(true);
        expect(rebased.restartRecommended).toBe(true);
        expect(git(fixture.workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('release');
        expect(git(fixture.workDir, ['merge-base', 'HEAD', c1])).toBe(c1);
        expect(fs.readFileSync(path.join(fixture.workDir, 'upstream.txt'), 'utf8')).toBe('upstream change\n');
        expect(fs.readFileSync(path.join(fixture.workDir, 'local-only.txt'), 'utf8')).toBe('local change\n');

        // Already up to date (behindCount === 0) returns updated: false without touching HEAD.
        const headBeforeNoop = git(fixture.workDir, ['rev-parse', 'HEAD']);
        const noop = await executeServerUpdate({
            ring: 'dev',
            repoDir: fixture.workDir,
            skipDependencyInstall: true,
        });
        expect(noop).toEqual({
            updated: false,
            restartRecommended: false,
            previousHead: headBeforeNoop,
            currentHead: headBeforeNoop,
        });
    });

    test('runs npm install --omit=dev when package.json changed and restores stash on pre-checkout failure', async () => {
        const fixture = createBareAndClone();
        fixture.commitFile('package.json', '{"name":"demo","version":"2.9.0"}\n', 'chore: bump package.json');
        fixture.tagHead('v2.9.0');
        fixture.pushBranch();

        const binDir = makeTempDir('luker-git-npm-bin-');
        const npmCaptureFile = path.join(binDir, 'npm-args.json');
        const npmBinPath = path.join(binDir, 'npm');
        fs.writeFileSync(
            npmBinPath,
            `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(npmCaptureFile)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));\n`,
            { mode: 0o755 },
        );
        process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;

        const failStub = await startHttpStub((_req, res) => {
            jsonResponse(res, 500, { message: 'GitHub API error' });
        });

        git(fixture.workDir, ['checkout', '-q', '--detach', 'refs/tags/v2.8.0']);
        fs.writeFileSync(path.join(fixture.workDir, 'scratch.txt'), 'preserve me\n', 'utf8');

        // Pre-checkout HTTP failure restores the stashed dirty file cleanly.
        await expect(executeServerUpdate({
            ring: 'release',
            repoDir: fixture.workDir,
            apiBase: failStub.baseUrl,
        })).rejects.toThrow(/500/);
        expect(fs.readFileSync(path.join(fixture.workDir, 'scratch.txt'), 'utf8')).toBe('preserve me\n');
        expect(git(fixture.workDir, ['stash', 'list'])).toBe('');

        // Successful checkout across package.json change invokes npm install --no-audit --no-fund --omit=dev in repoDir.
        const updated = await executeServerUpdate({
            ring: 'release',
            targetTag: 'v2.9.0',
            repoDir: fixture.workDir,
        });
        expect(updated.updated).toBe(true);
        const captured = JSON.parse(fs.readFileSync(npmCaptureFile, 'utf8'));
        expect(fs.realpathSync(captured.cwd)).toBe(fs.realpathSync(fixture.workDir));
        expect(captured.args).toEqual(['install', '--no-audit', '--no-fund', '--omit=dev']);
    });
});
