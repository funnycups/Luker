import { describe, test, expect, jest } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    ensureBundledSkillsPopulatedForUser,
    getBundledSkillsDefaultRoot,
    resetBundledSkillPopulateState,
    setBundledSkillsDefaultRoot,
} from '../../src/skills/bundled.js';
import { setReadOnly } from '../../src/storage/index.js';
import { createLukerVfs } from '../../src/ai/vfs/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

const EXPECTED_SKILLS = [
    'luker-authoring-playbooks',
    'luker-troubleshooting',
    'luker-ui-and-code-map',
    'luker-vfs-and-schemas',
];

describe('Bundled Workbench Assistant Skills (default/skills/workbench/)', () => {
    test('lazy bundled-skill populate deduplicates concurrent calls, retries after failure, skips read-only mode, and seeds VFS /skills', async () => {
        const defaultRoot = join(REPO_ROOT, 'default');
        const tempRoot = mkdtempSync(join(os.tmpdir(), 'luker-bundled-lazy-'));
        const handle = `lazy-user-${Date.now()}`;
        const userRoot = join(tempRoot, handle);

        try {
            resetBundledSkillPopulateState(handle);
            setReadOnly(false);

            // 1. Failure does not poison populatedUsers; subsequent attempt retries and succeeds
            let attempts = 0;
            const flakyPopulate = jest.fn(async () => {
                attempts += 1;
                if (attempts === 1) {
                    throw new Error('transient disk error');
                }
                return { populated: true, installed: 4, replaced: 0, alreadyInstalled: 0 };
            });

            await expect(ensureBundledSkillsPopulatedForUser({
                handle,
                userRoot,
                defaultRoot,
                runGated: false,
                populateFn: flakyPopulate,
            })).rejects.toThrow('transient disk error');

            // 2. Concurrent calls share a single in-flight promise
            let releaseSecond;
            const gate = new Promise((r) => { releaseSecond = r; });
            const dedupPopulate = jest.fn(async () => {
                await gate;
                return { populated: true, installed: 4, replaced: 0, alreadyInstalled: 0 };
            });
            const p1 = ensureBundledSkillsPopulatedForUser({ handle, userRoot, defaultRoot, runGated: false, populateFn: dedupPopulate });
            const p2 = ensureBundledSkillsPopulatedForUser({ handle, userRoot, defaultRoot, runGated: false, populateFn: dedupPopulate });
            releaseSecond();
            const [r1, r2] = await Promise.all([p1, p2]);
            expect(dedupPopulate).toHaveBeenCalledTimes(1);
            expect(r1.populated).toBe(true);
            expect(r2.populated).toBe(true);

            // Subsequent call hits memoized cache
            const r3 = await ensureBundledSkillsPopulatedForUser({ handle, userRoot, defaultRoot, runGated: false, populateFn: dedupPopulate });
            expect(r3.cached).toBe(true);
            expect(dedupPopulate).toHaveBeenCalledTimes(1);

            // 3. Read-only mode skips without poisoning cache
            const roHandle = `${handle}-ro`;
            const roRoot = join(tempRoot, roHandle);
            resetBundledSkillPopulateState(roHandle);
            setReadOnly(true);
            const roRes = await ensureBundledSkillsPopulatedForUser({ handle: roHandle, userRoot: roRoot, defaultRoot, runGated: false });
            expect(roRes.skipped).toBe(true);
            setReadOnly(false);

            // 4. VFS /skills mount populates bundled workbench skills on first read
            const vfs = createLukerVfs({
                owner: { handle: roHandle, directories: { root: roRoot } },
                defaultRoot,
            });
            const wbSkills = await vfs.readdir('/skills/workbench');
            expect(wbSkills).toEqual(EXPECTED_SKILLS);

            // 5. Default bundled root is null unless explicitly injected via setBundledSkillsDefaultRoot
            expect(getBundledSkillsDefaultRoot()).toBeNull();
            setBundledSkillsDefaultRoot(defaultRoot);
            expect(getBundledSkillsDefaultRoot()).toBe(defaultRoot);
            setBundledSkillsDefaultRoot(null);
            expect(getBundledSkillsDefaultRoot()).toBeNull();
        } finally {
            setBundledSkillsDefaultRoot(null);
            setReadOnly(false);
            resetBundledSkillPopulateState();
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });
});
