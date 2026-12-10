// SPDX-License-Identifier: AGPL-3.0-or-later

import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../src/constants.js';
import { getNamedDocRepo, initStorage } from '../src/storage/index.js';
import {
    assertTransientMediaMutation,
    assertTransientMediaRead,
    assertTransientMediaRouteRead,
    closeTransientSession,
    completeTransientPromotion,
    createTransientSession,
    deleteTransientImage,
    promoteTransientImages,
    recoverTransientSessions,
    rollbackTransientPromotion,
    TRANSIENT_SESSION_HEADER,
    writeTransientImage,
} from '../src/transient-sessions.js';
import { currentScopeForResources } from './harness/storage-scope.js';

const NAMESPACE = 'sd_character_profiles';
const HANDLE = 'default-user';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function buildRelativeDirectories(relativeDataRoot, handle) {
    const directories = structuredClone(USER_DIRECTORY_TEMPLATE);
    for (const key in directories) {
        directories[key] = path.join(relativeDataRoot, handle, USER_DIRECTORY_TEMPLATE[key]);
    }
    return directories;
}

function makeRequest(directories, sessionId) {
    return {
        headers: { [TRANSIENT_SESSION_HEADER.toLowerCase()]: sessionId },
        user: {
            profile: { handle: HANDLE },
            directories,
        },
    };
}

describe('transient sessions with relative dataRoot', () => {
    let directories;
    let activeSessions;

    beforeEach(async () => {
        activeSessions = [];
        const dir = await currentScopeForResources().directory('transient-relative-root');
        const relativeDataRoot = path.relative(process.cwd(), dir.path);
        if (path.isAbsolute(relativeDataRoot)) {
            throw new Error(`Expected relative dataRoot from cwd, got: ${relativeDataRoot}`);
        }

        directories = buildRelativeDirectories(relativeDataRoot, HANDLE);
        if (path.isAbsolute(directories.root) || path.isAbsolute(directories.userImages)) {
            throw new Error(`Expected relative user directories, got: ${directories.root}`);
        }

        await fs.mkdir(directories.userImages, { recursive: true });
        await fs.mkdir(directories.states, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (handle) => {
                if (handle !== HANDLE) {
                    throw new Error(`Unexpected handle: ${handle}`);
                }
                return directories;
            },
        });
    });

    afterEach(async () => {
        for (const session of activeSessions) {
            if (session.state !== 'closed') {
                await closeTransientSession(session).catch(() => {});
            }
        }
    });

    test('supports staging, route read, read/mutation guards, promote, complete, and close', async () => {
        const owner = { readyState: 1, OPEN: 1 };
        const session = await createTransientSession({ userHandle: HANDLE, directories, owner });
        activeSessions.push(session);

        const stagedPath = await writeTransientImage(session, 'ref.png', PNG_BYTES);
        expect(stagedPath).toBe(`/user/images/_sandbox_tmp/${session.id}/ref.png`);

        const request = makeRequest(directories, session.id);
        expect(assertTransientMediaRouteRead(request, `_sandbox_tmp/${session.id}/ref.png`)).toBe(session);
        expect(assertTransientMediaRead(request, stagedPath)).toBe(session);
        expect(assertTransientMediaMutation(request, path.join(directories.root, stagedPath))).toBe(session);

        const promoted = await promoteTransientImages(session, [stagedPath], { namespace: NAMESPACE });
        expect(promoted.images).toHaveLength(1);
        const promotedPath = promoted.images[0].imagePath;
        expect(promotedPath).toMatch(new RegExp(`^/user/images/_references/${promoted.promotionId}-0\\.png$`));

        await getNamedDocRepo().save(HANDLE, 'globalStates', NAMESPACE, {
            profiles: [{ id: 'char_1', referenceImages: [{ imagePath: promotedPath }] }],
        });

        const settled = await completeTransientPromotion(session, promoted.promotionId);
        expect(settled.retained).toEqual([promotedPath]);

        owner.readyState = 3;
        await closeTransientSession(session);
        await expect(fs.stat(session.directory)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.stat(path.join(directories.root, promotedPath))).resolves.toBeDefined();
    });

    test('supports rollback, delete, and startup journal recovery with relative directories', async () => {
        const owner = { readyState: 1, OPEN: 1 };
        const session = await createTransientSession({ userHandle: HANDLE, directories, owner });
        activeSessions.push(session);

        const rollbackSource = await writeTransientImage(session, 'rollback.png', PNG_BYTES);
        const deletableSource = await writeTransientImage(session, 'delete.png', PNG_BYTES);
        const unreferencedSource = await writeTransientImage(session, 'orphan.png', PNG_BYTES);

        const rolledPromotion = await promoteTransientImages(session, [rollbackSource], { namespace: NAMESPACE });
        const rolledTarget = path.join(directories.root, rolledPromotion.images[0].imagePath);
        await expect(fs.stat(rolledTarget)).resolves.toBeDefined();
        await rollbackTransientPromotion(session, rolledPromotion.promotionId);
        await expect(fs.stat(rolledTarget)).rejects.toMatchObject({ code: 'ENOENT' });

        await deleteTransientImage(session, path.join(directories.root, deletableSource));
        await expect(fs.stat(path.join(directories.root, deletableSource))).rejects.toMatchObject({ code: 'ENOENT' });

        const crashedPromotion = await promoteTransientImages(session, [unreferencedSource], { namespace: NAMESPACE });
        const crashedTarget = path.join(directories.root, crashedPromotion.images[0].imagePath);
        await expect(fs.stat(crashedTarget)).resolves.toBeDefined();

        // Simulate startup recovery of a persisted session journal on relative directories.
        const recoveredSessionDir = path.join(directories.userImages, '_sandbox_tmp', '11111111-2222-4333-8444-555555555555');
        await fs.mkdir(recoveredSessionDir, { recursive: true });
        await fs.writeFile(path.join(recoveredSessionDir, 'recover.png'), PNG_BYTES);
        const recoveredRefName = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee-0.png';
        const recoveredRefPath = path.join(directories.userImages, '_references', recoveredRefName);
        await fs.writeFile(recoveredRefPath, PNG_BYTES);
        await fs.writeFile(path.join(recoveredSessionDir, 'session.json'), JSON.stringify({
            version: 1,
            id: '11111111-2222-4333-8444-555555555555',
            userHandle: HANDLE,
            state: 'open',
            files: ['/user/images/_sandbox_tmp/11111111-2222-4333-8444-555555555555/recover.png'],
            promotions: [{
                id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
                namespace: NAMESPACE,
                images: [{
                    sourcePath: '/user/images/_sandbox_tmp/11111111-2222-4333-8444-555555555555/recover.png',
                    imagePath: `/user/images/_references/${recoveredRefName}`,
                }],
            }],
        }));

        const recovery = await recoverTransientSessions([directories]);
        expect(recovery.failures).toEqual([]);
        await expect(fs.stat(recoveredSessionDir)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.stat(recoveredRefPath)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.stat(session.directory)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.stat(crashedTarget)).rejects.toMatchObject({ code: 'ENOENT' });
    });
});
